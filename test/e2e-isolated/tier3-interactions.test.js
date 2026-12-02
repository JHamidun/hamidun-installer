'use strict';

const assert = require('assert/strict');
const fs = require('fs');
const path = require('path');
const { ROOT, withSandbox } = require('./sandbox-harness');
const product = require('./mocks/contract-adapter');

const INSTALLER_KEYS = [
  'bootstrap', 'runComponent', 'detectState', 'uninstallComponent', 'uninstallAll', 'onLog',
  'onRemoteProgress', 'probeRemote', 'openExternal', 'openPath', 'saveStartHere', 'readStartHere',
  'revealPath', 'launchCursor', 'launchVsCode', 'launchCourse', 'nomadSetKey', 'openClaudeTerminal',
  'detectUserWarning', 'saveCredentials', 'sendTelemetry', 'onStepStall', 'skipStep', 'supportReport',
  'netCheck', 'applyProxy', 'packSummary', 'revealCatalog', 'macSelfHeal', 'macSelfHealStatus', 'quit',
  'explainFailure', 'askNika', 'diagnoseLogEntry', 'queryMemory', 'recordMemory', 'getMemoryStats'
];
const DIAGNOSTIC_KEYS = ['explainFailure', 'askNika', 'diagnoseLogEntry', 'queryMemory', 'recordMemory', 'getMemoryStats'];

function getTier3Tests() {
  const tests = [];
  const add = (id, featureId, name, fn) => tests.push({ id, tier: 3, featureId, name,
    fn: () => withSandbox(id, fn) });

  add('T3.preload.keys', 'F15', 'Real preload exposes exactly the approved installer and NikaDiagnostics keys', () => {
    const { exposed } = product.loadPreload();
    assert.deepEqual(Object.keys(exposed).sort(), ['NikaDiagnostics', 'installer']);
    assert.deepEqual(Object.keys(exposed.installer).sort(), [...INSTALLER_KEYS].sort());
    assert.deepEqual(Object.keys(exposed.NikaDiagnostics).sort(), [...DIAGNOSTIC_KEYS].sort());
    for (const api of Object.values(exposed)) for (const method of Object.values(api)) assert.equal(typeof method, 'function');
  });
  const calls = [
    ['diagnoseLogEntry', ['Error: EBUSY', ['previous'], { lang: 'en' }], 'nika-diagnose-log-entry', { line: 'Error: EBUSY', history: ['previous'], options: { lang: 'en' } }],
    ['explainFailure', [{ code: '1', rawLog: 'ETIMEDOUT' }], 'nika-explain-failure', { code: '1', rawLog: 'ETIMEDOUT' }],
    ['recordMemory', [{ type: 'project', payload: { id: 'test' } }], 'memory-record', { type: 'project', payload: { id: 'test' } }],
    ['askNika', [{ question: 'hello', lang: 'en' }], 'nika-ask', { question: 'hello', lang: 'en' }],
    ['getMemoryStats', [], 'memory-stats', undefined]
  ];
  for (const [name, args, channel, payload] of calls) {
    add(`T3.preload.${name}`, 'F15,F13', `Both real preload bridges return promises and forward ${name} unchanged`, async () => {
      const { exposed } = product.loadPreload();
      for (const api of Object.values(exposed)) {
        const pending = api[name](...args);
        assert.equal(typeof pending.then, 'function');
        assert.deepEqual(await pending, { channel, payload });
      }
    });
  }
  add('T3.preload.query', 'F13,F15', 'Both preload memory query channels preserve query and layer', async () => {
    const { exposed } = product.loadPreload();
    assert.deepEqual(await exposed.installer.queryMemory('маркер', 4), { channel: 'memory-query', payload: { query: 'маркер', layer: 4 } });
    assert.deepEqual(await exposed.NikaDiagnostics.queryMemory('маркер', 4), { channel: 'nika-query-memory', payload: { query: 'маркер', layer: 4 } });
  });
  add('T3.preload.events', 'F15', 'Preload subscriptions forward payloads and unsubscribe exact listeners', () => {
    const { exposed, listeners } = product.loadPreload();
    for (const [method, channel] of [['onLog', 'component-log'], ['onRemoteProgress', 'remote-progress'], ['onStepStall', 'step-stall']]) {
      const received = [];
      const off = exposed.installer[method](payload => received.push(payload));
      listeners.get(channel)({ ignoredElectronEvent: true }, { id: 'node', pct: 42 });
      assert.deepEqual(received, [{ id: 'node', pct: 42 }]);
      off();
      assert.equal(listeners.has(channel), false);
    }
  });
  add('T3.nika.diagnosis', 'F12,F15', 'Nika uses the real decision/explanation path for an actionable Windows file lock', () => {
    product.memory.initMemory();
    const line = 'Error: EBUSY: resource locked, unlink python.exe';
    const response = product.freshNika().askNika({ question: line, platform: 'win32', lang: 'en' });
    assert.equal(response.ok, true);
    assert.equal(response.severity, 'FIX_READY');
    assert.equal(response.suggestedActionId, 'release_file_lock');
    assert.match(response.answer, /lock|another process/i);
  });
  add('T3.driverpack.registry', 'F07,F08,F09', 'Real registry disables an existing Hermes installation and persists chosen harnesses', sandbox => {
    const available = product.aiDriverpack.getAvailableHarnesses({ hostHasHermes: true });
    const hermes = available.find(h => h.id === 'hermes');
    assert.equal(hermes.disabled, true);
    assert.equal(hermes.installed, true);
    assert.ok(hermes.tooltip);
    assert.ok(available.some(h => h.id === 'deepseek' && !h.disabled));
    assert.ok(available.some(h => h.id === 'kimi' && !h.disabled));
    const target = path.join(sandbox.paths.configDir, 'ai-harnesses.json');
    assert.equal(product.aiDriverpack.saveHarnessConfig(available, target), true);
    assert.deepEqual(JSON.parse(fs.readFileSync(target, 'utf8')).harnesses, available);
  });
  add('T3.preflight.negative', 'F06,F17', 'Preflight rejects each missing/empty runtime, missing mappings and exclusion filters', sandbox => {
    const { checkDriverpackResources, runPreflight } = require('../../tools/preflight-build');
    const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
    const files = ['src/versions.json', ...['deepseek-agent', 'kimi-agent', 'ai-memory-runtime'].map(name => `src/ai-driverpack/runtimes/${name}.mjs`)];
    for (const file of files) {
      const target = path.join(sandbox.paths.root, file);
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.copyFileSync(path.join(ROOT, file), target);
    }
    const options = { root: sandbox.paths.root, pkg };
    assert.equal(checkDriverpackResources(options).level, 'ok');
    for (const file of files) {
      const target = path.join(sandbox.paths.root, file);
      fs.rmSync(target);
      assert.equal(checkDriverpackResources(options).level, 'fail', file + ' missing');
      fs.writeFileSync(target, '');
      assert.equal(checkDriverpackResources(options).level, 'fail', file + ' empty');
      fs.copyFileSync(path.join(ROOT, file), target);
    }
    for (const source of ['src/ai-driverpack/runtimes', 'src/versions.json']) {
      const broken = structuredClone(pkg);
      broken.build.extraResources = broken.build.extraResources.filter(entry => entry.from !== source);
      assert.equal(checkDriverpackResources({ ...options, pkg: broken }).level, 'fail', source);
      // Lite and --skip-config/--skip-size must not bypass the new gate.
      assert.equal(runPreflight({ ...options, pkg: broken, lite: true, skipSize: true, skipConfig: true }).level, 'fail');
    }
    const excluded = structuredClone(pkg);
    excluded.build.extraResources.find(entry => entry.from === 'src/ai-driverpack/runtimes').filter = ['**/*', '!kimi-agent.mjs'];
    assert.equal(checkDriverpackResources({ ...options, pkg: excluded }).level, 'fail');
  });
  return tests;
}
module.exports = { getTier3Tests };
