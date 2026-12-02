'use strict';

// Only the Electron host boundary is substituted. Product load errors propagate.
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const Module = require('module');
const { ROOT, isInside } = require('../sandbox-harness');

if (!process.env.HM_SANDBOX_DIR || !isInside(process.env.HM_SANDBOX_DIR, process.env.HM_MEMORY_DIR || ROOT) ||
    !isInside(process.env.HM_SANDBOX_DIR, process.env.AI_MEMORY_HOME || ROOT)) {
  throw new Error('Activate the sandbox before loading product modules');
}

const decision = require('../../../src/decision');
const memory = require('../../../src/memory');
const nika = require('../../../src/nika-chat');
const failureExplain = require('../../../src/failure-explain');
const i18n = require('../../../src/i18n');
const aiDriverpack = require('../../../src/ai-driverpack');
const streamParser = require('../../../src/ai-driverpack/stream-parser');
const components = require('../../../components.json');

function loadPreload(invoke = async (channel, payload) => ({ channel, payload })) {
  const exposed = {}, listeners = new Map();
  const electron = {
    contextBridge: { exposeInMainWorld(name, api) {
      if (Object.hasOwn(exposed, name)) throw new Error(`Duplicate bridge: ${name}`);
      exposed[name] = api;
    } },
    ipcRenderer: {
      invoke,
      on(channel, handler) { listeners.set(channel, handler); },
      removeListener(channel, handler) { if (listeners.get(channel) === handler) listeners.delete(channel); }
    }
  };
  const filename = path.join(ROOT, 'src', 'preload.js');
  const preload = new Module(filename, module);
  preload.filename = filename;
  preload.paths = Module._nodeModulePaths(path.dirname(filename));
  const realRequire = Module.createRequire(filename);
  preload.require = id => id === 'electron' ? electron : realRequire(id);
  preload._compile(fs.readFileSync(filename, 'utf8'), filename);
  return { exposed, listeners };
}

function loadRendererI18n() {
  const context = vm.createContext({ window: {} });
  context.self = context.window;
  for (const relative of ['src/i18n.js', 'src/renderer/locales-bundle.js']) {
    const filename = path.join(ROOT, relative);
    vm.runInContext(fs.readFileSync(filename, 'utf8'), context, { filename, timeout: 2000 });
  }
  return context.window.HMI18n;
}

function freshNika() {
  delete require.cache[require.resolve('../../../src/nika-chat')];
  return require('../../../src/nika-chat');
}

module.exports = { decision, memory, nika, freshNika, failureExplain, i18n, aiDriverpack,
  streamParser, components, loadPreload, loadRendererI18n };
