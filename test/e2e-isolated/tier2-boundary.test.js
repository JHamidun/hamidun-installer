'use strict';

const assert = require('assert/strict');
const fs = require('fs');
const path = require('path');
const { ROOT, withSandbox, runNodeSync, runNode, HostSentinel, isInside, createSandbox } = require('./sandbox-harness');
const product = require('./mocks/contract-adapter');
const { runtimeJSON, runtimePath } = require('./tier1-features.test');

function getTier2Tests() {
  const tests = [];
  const add = (id, featureId, name, fn) => tests.push({ id, tier: 2, featureId, name,
    fn: () => withSandbox(id, fn) });

  add('T2.stream.buffer', 'F07,F08', 'Real parser accepts UTF-8 Buffer chunks without losing Cyrillic', () => {
    const chunks = ['При', 'вет, ', 'мир! 🚀'].map(content => Buffer.from('data: ' + JSON.stringify({ choices: [{ delta: { content } }] }) + '\n\n'));
    assert.equal(chunks.map(chunk => product.streamParser.parseStreamChunk(chunk).content).join(''), 'Привет, мир! 🚀');
  });
  add('T2.stream.keepalive', 'F07,F08', 'SSE keep-alive comments never enter visible output or reasoning', () => {
    const parsed = product.streamParser.parseStreamChunk(': keep-alive\r\n\r\ndata: {"choices":[{"delta":{"reasoning_content":"мысль","content":"ответ"}}]}\r\n\r\ndata: [DONE]\r\n\r\n');
    assert.equal(parsed.content, 'ответ');
    assert.equal(parsed.reasoningContent, 'мысль');
    assert.equal(parsed.done, true);
    const heartbeat = product.streamParser.parseStreamChunk(': keep-alive\n\n');
    assert.equal(heartbeat.content, '');
    assert.equal(heartbeat.reasoningContent, '');
  });
  add('T2.stream.null', 'F07,F08', 'Null and DONE parser input has no visible text', () => {
    for (const input of [null, undefined, 'data: [DONE]']) {
      const parsed = product.streamParser.parseStreamChunk(input);
      assert.equal(parsed.content, '');
      assert.equal(parsed.reasoningContent, '');
    }
  });
  add('T2.stream.fragmented', 'F07,F08', 'Stateful production parser preserves Cyrillic across every UTF-8 byte boundary', () => {
    const parser = product.streamParser.createStreamParser();
    const wire = Buffer.from(': keep-alive\r\n\r\ndata: ' + JSON.stringify({ choices: [{ delta: {
      reasoning_content: 'Думаю 🚀', content: 'Привет, мир'
    } }] }) + '\r\n\r\ndata: [DONE]\r\n\r\n');
    const output = [];
    for (let i = 0; i < wire.length; i++) output.push(parser.push(wire.subarray(i, i + 1)));
    output.push(parser.end());
    assert.equal(output.map(chunk => chunk.content).join(''), 'Привет, мир');
    assert.equal(output.map(chunk => chunk.reasoningContent).join(''), 'Думаю 🚀');
    assert.equal(parser.done, true);
  });
  add('T2.memory.cyrillic', 'F13', 'Two distinct Cyrillic slugs persist separately across CLI processes', sandbox => {
    const first = runtimeJSON(sandbox, ['remember', '--slug', 'кот', '--content', 'кошка-маркер']);
    const second = runtimeJSON(sandbox, ['remember', '--slug', 'дом', '--content', 'жилище-маркер']);
    assert.notEqual(first.path, second.path, 'Different Cyrillic slugs must not overwrite the same file');
    assert.notEqual(first.slug, second.slug);
    assert.match(fs.readFileSync(first.path, 'utf8'), /кошка-маркер/);
    assert.match(fs.readFileSync(second.path, 'utf8'), /жилище-маркер/);
    assert.equal(runtimeJSON(sandbox, ['stats']).layers.L2_notesCount, 2);
    assert.ok(runtimeJSON(sandbox, ['recall', 'кошка-маркер']).layer2_notes.some(n => n.slug === first.slug));
    assert.ok(runtimeJSON(sandbox, ['recall', 'жилище-маркер']).layer2_notes.some(n => n.slug === second.slug));
  });
  for (const [id, args, expected] of [
    ['yes', ['yesno', 'yes safe ready proceed'], 'yes'],
    ['no', ['yesno', 'no unsafe deny stop'], 'no'],
    ['bug', ['classify', 'crash error exception', '--labels', 'bug,feature,docs'], 'bug'],
    ['security', ['classify', 'security secret token injection', '--labels', 'bug,security,docs'], 'security']
  ]) {
    add(`T2.memory.classify.${id}`, 'F12,F13', `Real offline CLI classification: ${id}`, sandbox => {
      const result = runtimeJSON(sandbox, args);
      assert.equal(result.ok, true);
      assert.equal(result.choice, expected);
      assert.ok(result.confidence > 0.5 && result.confidence <= 1);
    });
  }
  for (const provider of ['deepseek', 'kimi']) {
    add(`T2.${provider}.setkey`, provider === 'deepseek' ? 'F07' : 'F08', `${provider}: set-key without value rejects before any network call or config mutation`, async sandbox => {
      const { withProviderMock } = require('./tier4-scenarios.test');
      await withProviderMock(sandbox, provider, async ({ requests, configFile }) => {
        const before = fs.readFileSync(configFile);
        const result = await runNode(sandbox, runtimePath(provider + '-agent'), ['set-key']);
        assert.notEqual(result.status, 0, result.stdout);
        assert.match(result.stderr + result.stdout, /usage|requires|provide|missing|empty|argument|set-key/i);
        assert.equal(requests.length, 0, 'set-key was incorrectly sent as a chat prompt');
        assert.deepEqual(fs.readFileSync(configFile), before);
      });
    });
  }

  for (const [id, line] of [
    ['blank', ''], ['progress', 'Downloading package 100%'],
    ['network-ok', 'Network connection established successfully'],
    ['checksum-ok', 'SHA-256 verification passed'], ['cargo-ok', 'cargo installed successfully'],
    ['unlocked', 'File is unlocked; lock released successfully'],
    ['quarantine-ok', 'Gatekeeper quarantine removed successfully']
  ]) {
    add(`T2.decision.benign.${id}`, 'F12', `Harmless log must not suggest repairs: ${line || '(blank)'}`, () => {
      const diagnosis = product.decision.diagnoseLogEntry(line);
      assert.equal(diagnosis.requiresRemediation, false, JSON.stringify(diagnosis));
      assert.equal(diagnosis.actionId, undefined);
    });
  }
  add('T2.explain.redos', 'F05', 'Real failure explainer handles a 32 KB adversarial line in <100 ms', sandbox => {
    // Separate process also bounds a regression that would otherwise hang the entire runner.
    const source = `const {performance}=require('perf_hooks'); const p=require(${JSON.stringify(path.join(ROOT, 'src', 'failure-explain.js'))});
      p.explainFailure({code:'1',rawLog:'warmup'});
      const rawLog='error: '+'a'.repeat(32768)+' permission denied';
      const start=performance.now(); const answer=p.explainFailure({code:'1',rawLog,platform:'win32'});
      console.log(JSON.stringify({ms:performance.now()-start,answer}));`;
    const child = runNodeSync(sandbox, '-e', [source]);
    assert.ifError(child.error);
    assert.equal(child.status, 0, child.stderr);
    const result = JSON.parse(child.stdout);
    assert.ok(result.answer.summary && result.answer.steps.length);
    assert.ok(result.ms < 100, `32 KB explanation took ${result.ms.toFixed(2)} ms`);
    return { explainMs: +result.ms.toFixed(3), limitMs: 100 };
  });
  add('T2.nika.rate', 'F15', 'Real Nika accepts 30 requests and rate-limits the 31st', () => {
    product.memory.initMemory();
    const nika = product.freshNika();
    for (let i = 0; i < 30; i++) assert.equal(nika.askNika({ question: 'xyzzy', lang: 'en' }).ok, true, `call ${i + 1}`);
    const limited = nika.askNika({ question: 'xyzzy', lang: 'en' });
    assert.equal(limited.ok, false);
    assert.match(limited.answer, /rate limit/i);
  });
  add('T2.nika.secrets', 'F15,F13', 'Nika never returns fake API keys from questions, logs, steps or memory', sandbox => {
    product.memory.initMemory();
    const nika = product.freshNika();
    const fakeSecret = 'sk-test-only-1234567890ABCDEFGHIJKLMNOPQRSTUVWXYZ';
    for (const payload of [
      { question: `error API_KEY=${fakeSecret}`, historyLines: [`Authorization: Bearer ${fakeSecret}`] },
      { intent: 'diagnose', failedSteps: [`API_KEY=${fakeSecret}`], currentStep: `token=${fakeSecret}` }
    ]) {
      const reply = nika.askNika({ ...payload, lang: 'en' });
      assert.equal(reply.ok, true);
      assert.ok(!JSON.stringify(reply).includes(fakeSecret), 'Nika leaked a secret');
    }
    const walk = dir => fs.readdirSync(dir, { withFileTypes: true }).flatMap(e => e.isDirectory() ? walk(path.join(dir, e.name)) : [path.join(dir, e.name)]);
    for (const file of walk(sandbox.env.HM_MEMORY_DIR)) assert.ok(!fs.readFileSync(file, 'utf8').includes(fakeSecret), file);
  });
  add('T2.i18n.interpolation', 'F10', 'Real HTML catalog interpolation escapes parameters; plain-text API preserves text', () => {
    const params = { count: '<img onerror="boom">' };
    const text = product.i18n.tHtml('select.summary', params, 'en');
    assert.ok(text.includes('&lt;img'));
    assert.ok(!text.includes('<img'));
    assert.ok(product.i18n.t('select.summary', params, 'en').includes(params.count));
    assert.equal(product.i18n.setLocale('unsupported'), 'ru');
    assert.equal(product.i18n.t('app.title'), product.i18n.catalogs.ru.app.title);
  });
  add('T2.sentinel.mutations', 'F16', 'Sentinel rejects product memory writes and top-level metadata mutations in a sandbox', sandbox => {
    const dir = sandbox.paths.memoryDir;
    product.memory.initMemory();
    const guard = new HostSentinel([dir]);
    assert.equal(guard.verifyZeroMutation(), true);
    assert.equal(product.memory.recordMemory(2, 'sentinel-marker', 'A real product write'), true);
    assert.throws(() => guard.verifyZeroMutation(), /HOST MUTATION/);
    const listingGuard = new HostSentinel([dir]);
    const stat = fs.statSync(dir);
    fs.writeFileSync(path.join(dir, 'new-file'), 'new');
    fs.utimesSync(dir, stat.atime, stat.mtime);
    assert.throws(() => listingGuard.verifyZeroMutation(), /HOST MUTATION/);
    const mtimeGuard = new HostSentinel([dir]);
    fs.utimesSync(dir, stat.atime, new Date(Math.trunc(stat.mtimeMs) + 2000));
    assert.throws(() => mtimeGuard.verifyZeroMutation(), /HOST MUTATION/);
  });
  add('T2.sandbox.cleanup', 'F16', 'Sandbox redirects all profile/memory paths and is removed even when a test throws', async () => {
    let root;
    await assert.rejects(withSandbox('intentional-failure', sandbox => {
      root = sandbox.paths.root;
      for (const key of ['HOME', 'USERPROFILE', 'APPDATA', 'LOCALAPPDATA', 'HM_MEMORY_DIR', 'AI_MEMORY_HOME', 'TEMP', 'TMPDIR']) {
        assert.ok(isInside(root, process.env[key]), key);
      }
      product.memory.initMemory();
      product.memory.recordMemory(2, 'cleanup', 'must be deleted');
      throw new Error('intentional fixture failure');
    }), /intentional fixture failure/);
    assert.equal(fs.existsSync(root), false);
    const independent = createSandbox('independent');
    try { assert.notEqual(independent.paths.root, root); } finally { independent.cleanup(); }
  });
  return tests;
}
module.exports = { getTier2Tests };
