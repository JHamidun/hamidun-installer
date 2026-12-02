'use strict';

const assert = require('assert/strict');
const fs = require('fs');
const path = require('path');
const { ROOT, withSandbox, runNodeSync, isInside } = require('./sandbox-harness');
const product = require('./mocks/contract-adapter');
const LOCALES = ['ru', 'en', 'ar', 'fr', 'pt', 'es'];
const runtimePath = name => path.join(ROOT, 'src', 'ai-driverpack', 'runtimes', name + '.mjs');

function runtimeJSON(sandbox, args) {
  const child = runNodeSync(sandbox, runtimePath('ai-memory-runtime'), args);
  assert.ifError(child.error);
  assert.equal(child.status, 0, child.stderr || child.stdout);
  return JSON.parse(child.stdout);
}

function leafKeys(object, prefix = '') {
  return Object.entries(object).flatMap(([key, value]) => {
    const full = prefix ? prefix + '.' + key : key;
    return value && typeof value === 'object' ? leafKeys(value, full) : [full];
  }).sort();
}

function getTier1Tests() {
  const tests = [];
  const add = (id, featureId, name, fn) => tests.push({ id, tier: 1, featureId, name,
    fn: () => withSandbox(id, fn) });

  add('T1.stream.delta', 'F07,F08', 'Production parser separates reasoning_content and Cyrillic answer', () => {
    const parsed = product.streamParser.parseStreamChunk('data: ' + JSON.stringify({
      choices: [{ delta: { reasoning_content: 'Проверяю гипотезу', content: 'Привет, мир! 🚀' } }]
    }));
    assert.equal(parsed.reasoningContent, 'Проверяю гипотезу');
    assert.equal(parsed.content, 'Привет, мир! 🚀');
  });
  add('T1.stream.done', 'F07,F08', 'Production parser handles SSE frames and [DONE]', () => {
    const parsed = product.streamParser.parseStreamChunk('data: {"choices":[{"delta":{"content":"Ответ"}}]}\n\ndata: [DONE]\n\n');
    assert.equal(parsed.content, 'Ответ');
    assert.equal(parsed.done, true);
  });
  add('T1.stream.think', 'F07', 'Production parser separates <think> from visible answer', () => {
    const parsed = product.streamParser.parseStreamChunk('<think>причина</think>решение');
    assert.equal(parsed.reasoningContent, 'причина');
    assert.equal(parsed.content, 'решение');
  });

  add('T1.memory.cli', 'F13', 'Real memory CLI persists a note, recalls it in another process, reports stats', sandbox => {
    const saved = runtimeJSON(sandbox, ['remember', '--slug', 'release-note', '--title', 'Кириллица', '--content', 'маркер-сохранения']);
    assert.equal(saved.ok, true);
    assert.ok(isInside(sandbox.env.AI_MEMORY_HOME, saved.path));
    assert.match(fs.readFileSync(saved.path, 'utf8'), /маркер-сохранения/);
    const recall = runtimeJSON(sandbox, ['recall', 'маркер-сохранения']);
    assert.ok(recall.layer2_notes.some(note => note.slug === saved.slug && note.snippet.includes('маркер-сохранения')));
    const stats = runtimeJSON(sandbox, ['stats']);
    assert.equal(stats.home, sandbox.env.AI_MEMORY_HOME);
    assert.equal(stats.layers.L2_notesCount, 1);
    assert.equal(stats.layers.L3_graphNodes, 1);
    for (const key of ['L1_hotIndex', 'L4_trajectories', 'L5_sessions']) {
      assert.ok(isInside(sandbox.env.AI_MEMORY_HOME, stats.layers[key]));
      assert.ok(fs.statSync(stats.layers[key]).isFile());
    }
  });
  for (const provider of ['deepseek', 'kimi']) {
    add(`T1.${provider}.version`, provider === 'deepseek' ? 'F07' : 'F08', `${provider} real CLI --version`, sandbox => {
      const child = runNodeSync(sandbox, runtimePath(provider + '-agent'), ['--version']);
      assert.ifError(child.error);
      assert.equal(child.status, 0, child.stderr);
      assert.match(child.stdout, new RegExp(provider + '-code \\d+\\.\\d+\\.\\d+'));
      assert.equal(fs.existsSync(path.join(sandbox.paths.userProfile, '.ai-driverpack')), false);
    });
  }

  for (let layer = 1; layer <= 5; layer++) {
    add(`T1.memory.layer${layer}`, 'F13', `Product memory layer ${layer} writes, reloads and queries its sandbox store`, sandbox => {
      const memory = product.memory;
      assert.equal(memory.initMemory().memoryDir, sandbox.env.HM_MEMORY_DIR);
      const marker = `persisted_layer_${layer}`;
      const saved = layer === 5
        ? memory.recordMemory({ type: 'session', payload: { eventType: marker, status: 'persisted' } })
        : memory.recordMemory(layer, marker, 'проверенный результат ' + marker);
      assert.equal(saved, true);
      memory.initMemory();
      const found = memory.queryMemory(marker, layer);
      assert.equal(found.layer, layer);
      assert.ok(JSON.stringify(found).includes(marker), JSON.stringify(found));
      assert.ok(fs.readdirSync(sandbox.env.HM_MEMORY_DIR).length > 0);
    });
  }

  const errorCases = [
    ['lock', 'Error: EBUSY: resource locked, unlink python.exe', 'win32', 'file_lock'],
    ['network', 'Error: connect ETIMEDOUT api.example.invalid', 'win32', 'network_timeout'],
    ['quarantine', 'spctl: rejected com.apple.quarantine AppTranslocation', 'darwin', 'quarantine_gatekeeper'],
    ['integrity', 'БЕЗОПАСНОСТЬ: НЕ СОВПАЛ SHA-256; checksums.json', 'win32', 'integrity_error'],
    ['binary', 'error: cargo rustc compiler missing', 'darwin', 'dependency_missing']
  ];
  for (const [id, line, platform, category] of errorCases) {
    add(`T1.decision.${id}`, 'F12', `Real decision engine diagnoses ${id}`, () => {
      const diagnosis = product.decision.diagnoseLogEntry(line, [], { platform });
      assert.equal(diagnosis.canonicalCategory, category);
      assert.equal(diagnosis.requiresRemediation, true);
      assert.ok(diagnosis.confidence >= 0.7 && diagnosis.confidence <= 1);
      assert.ok(diagnosis.actionId && diagnosis.suggestedPill);
    });
    add(`T1.explain.${id}`, 'F05', `Real failure explainer explains ${id} and supplies remediation`, () => {
      const explanation = product.failureExplain.explainFailure({ code: '1', rawLog: line, platform, lang: 'en' });
      assert.ok(explanation.summary.length > 10);
      assert.ok(explanation.steps.length > 0);
      assert.ok(explanation.steps.every(step => typeof step === 'string' && step.length > 3));
      assert.ok(explanation.quickActionId);
      assert.notEqual(explanation.kind, 'generic-failure', JSON.stringify(explanation));
    });
  }

  const localizedAnswers = {
    ru: /Подсказка Ники/, en: /Nika Setup Assistant/, ar: /مساعدة نيكا/,
    fr: /Assistance d’installation Nika/, pt: /Assistente de Instalação Nika/, es: /Asistente de Instalación Nika/
  };
  for (const locale of LOCALES) {
    add(`T1.nika.${locale}`, 'F15,F10', `Real Nika answers in ${locale}`, () => {
      product.memory.initMemory();
      const response = product.freshNika().askNika({ question: 'xyzzy', lang: locale });
      assert.equal(response.ok, true);
      assert.match(response.answer, localizedAnswers[locale]);
      assert.ok(response.quickPrompts.length > 0);
    });
    add(`T1.locale.${locale}`, 'F10,F11', `${locale}: source JSON matches renderer bundle, complete keys and 27 components`, () => {
      const catalog = JSON.parse(fs.readFileSync(path.join(ROOT, 'src', 'locales', locale + '.json'), 'utf8'));
      const russian = JSON.parse(fs.readFileSync(path.join(ROOT, 'src', 'locales', 'ru.json'), 'utf8'));
      const renderer = product.loadRendererI18n();
      assert.deepEqual(leafKeys(catalog), leafKeys(russian));
      assert.deepEqual(JSON.parse(JSON.stringify(renderer.catalogs[locale])), catalog);
      const components = product.components.groups.flatMap(group => group.components).filter(component => !component.hidden);
      assert.equal(components.length, 27);
      assert.equal(new Set(components.map(c => c.id)).size, 27);
      for (const component of components) {
        for (const field of ['name', 'desc', 'brief']) {
          const key = `comps.${component.id}.${field}`;
          assert.ok(typeof catalog.comps?.[component.id]?.[field] === 'string' && catalog.comps[component.id][field].trim(), key);
          assert.equal(renderer.t(key, {}, locale), catalog.comps[component.id][field]);
          assert.equal(product.i18n.t(key, {}, locale), catalog.comps[component.id][field]);
        }
      }
      assert.equal(renderer.getDirection(locale), locale === 'ar' ? 'rtl' : 'ltr');
    });
  }

  add('T1.resources', 'F06,F07,F08,F13', 'Real package resource mappings and all runtime files pass preflight gate', () => {
    const result = require('../../tools/preflight-build').checkDriverpackResources();
    assert.equal(result.level, 'ok', result.lines.join('\n'));
  });
  add('T1.encoding.ps1', 'F01,F02', 'Every Windows script has UTF-8 BOM and CRLF (Windows PowerShell 5.1)', () => {
    const failures = [];
    const dir = path.join(ROOT, 'scripts', 'windows');
    const files = fs.readdirSync(dir).filter(name => name.endsWith('.ps1'));
    assert.ok(files.length > 0);
    for (const name of files) {
      const bytes = fs.readFileSync(path.join(dir, name));
      if (!bytes.subarray(0, 3).equals(Buffer.from([0xef, 0xbb, 0xbf]))) failures.push(name + ': missing UTF-8 BOM');
      const text = bytes.toString('utf8');
      if (/(?<!\r)\n|\r(?!\n)/.test(text) || !text.includes('\r\n')) failures.push(name + ': not CRLF');
    }
    assert.deepEqual(failures, []);
  });
  add('T1.encoding.sh', 'F03,F04', 'Every macOS shell script uses LF and has no BOM', () => {
    const dir = path.join(ROOT, 'scripts', 'macos');
    const files = fs.readdirSync(dir).filter(name => name.endsWith('.sh'));
    assert.ok(files.length > 0);
    const failures = files.filter(name => {
      const text = fs.readFileSync(path.join(dir, name), 'utf8');
      return text.startsWith('\ufeff') || text.includes('\r') || !text.includes('\n');
    });
    assert.deepEqual(failures, []);
  });
  return tests;
}

module.exports = { getTier1Tests, runtimePath, runtimeJSON, LOCALES };
