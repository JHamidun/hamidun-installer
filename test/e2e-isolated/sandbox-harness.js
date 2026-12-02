'use strict';

const fs = require('fs');
const path = require('path');
const os = require('os');
const assert = require('assert');
const { spawn, spawnSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..', '..');
// Capture these BEFORE any test replaces process.env.
const REAL_HOME = os.homedir();
const REAL_LOCALAPPDATA = process.env.LOCALAPPDATA;
const REAL_ENV = { ...process.env };
const realEnv = name => REAL_ENV[Object.keys(REAL_ENV).find(key => key.toUpperCase() === name.toUpperCase())];
const activeSandboxes = new Set();

function fingerprint(target, listChildren = true) {
  let stat;
  try { stat = fs.lstatSync(target); } catch (error) {
    if (error.code === 'ENOENT') return { exists: false };
    throw error;
  }
  const result = { exists: true, mtimeMs: stat.mtimeMs, ctimeMs: stat.ctimeMs,
    size: stat.size, mode: stat.mode, directory: stat.isDirectory() };
  if (stat.isSymbolicLink()) result.link = fs.readlinkSync(target);
  else if (stat.isDirectory() && listChildren) {
    result.files = fs.readdirSync(target)
      .filter(name => !/^ntuser\.dat/i.test(name))
      .sort()
      .map(name => ({ name, ...fingerprint(path.join(target, name), false) }));
  }
  return result;
}

class HostSentinel {
  constructor(monitoredPaths = [REAL_HOME,
    ...['.claude', '.codex', '.brain'].map(name => path.join(REAL_HOME, name)),
    ...(REAL_LOCALAPPDATA ? [path.join(REAL_LOCALAPPDATA, 'hermes')] : [])]) {
    this.initialPath = process.env.PATH;
    this.monitoredPaths = monitoredPaths;
    this.snapshots = new Map(monitoredPaths.map(target => [target, fingerprint(target)]));
  }
  verifyZeroMutation() {
    if (process.env.PATH !== this.initialPath) throw new Error('HOST MUTATION VIOLATION: PATH changed');
    for (const [target, snapshot] of this.snapshots) {
      const current = fingerprint(target);
      if (JSON.stringify(current) !== JSON.stringify(snapshot)) {
        const before = new Map((snapshot.files || []).map(file => [file.name, file]));
        const after = new Map((current.files || []).map(file => [file.name, file]));
        const changed = [...new Set([...before.keys(), ...after.keys()])]
          .filter(name => JSON.stringify(before.get(name)) !== JSON.stringify(after.get(name)));
        throw new Error(`HOST MUTATION VIOLATION: ${target} metadata or top-level file list changed` +
          (changed.length ? `; changed entries: ${changed.join(', ')}` : ''));
      }
    }
    return true;
  }
}

const sentinel = new HostSentinel();

function isInside(root, target) {
  const rel = path.relative(path.resolve(root), path.resolve(target));
  return rel === '' || (!rel.startsWith('..' + path.sep) && rel !== '..' && !path.isAbsolute(rel));
}

function createSandbox(name = 'test') {
  const sandboxDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-e2e-sandbox-'));
  const paths = {
    root: sandboxDir, userProfile: path.join(sandboxDir, 'home'),
    appData: path.join(sandboxDir, 'appdata'), localAppData: path.join(sandboxDir, 'localappdata'),
    hermesDir: path.join(sandboxDir, 'localappdata', 'hermes'), nomadDir: path.join(sandboxDir, 'nomad'),
    // os.tmpdir() must cover every store: the product rejects memory outside it.
    tempDir: sandboxDir, receiptsDir: path.join(sandboxDir, 'receipts'),
    memoryDir: path.join(sandboxDir, 'memory'), aiMemoryDir: path.join(sandboxDir, 'ai-memory'),
    configDir: path.join(sandboxDir, 'config'), logsDir: path.join(sandboxDir, 'logs')
  };
  const sandbox = {
    runId: name, paths, env: null,
    cleanup() {
      // Delete only the exact mkdtemp result; never follow a substituted root link.
      const stat = fs.existsSync(sandboxDir) && fs.lstatSync(sandboxDir);
      if (stat && stat.isSymbolicLink()) throw new Error(`Sandbox root was replaced by a link: ${sandboxDir}`);
      fs.rmSync(sandboxDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
      activeSandboxes.delete(sandbox);
    }
  };
  activeSandboxes.add(sandbox);
  try {
    for (const dir of Object.values(paths)) fs.mkdirSync(dir, { recursive: true });
    const env = { ...process.env };
    // Windows environment names are case-insensitive. Do not inherit profile overrides or secrets.
    for (const key of Object.keys(env)) {
      if (/^(HOME|USERPROFILE|APPDATA|LOCALAPPDATA|HOMEDRIVE|HOMEPATH|TEMP|TMP|TMPDIR|HM_.*|AI_MEMORY_HOME|XDG_.*|HERMES_HOME|DEEPSEEK_.*|KIMI_.*|MOONSHOT_.*|NODE_OPTIONS|NODE_PATH|NODE_EXTRA_CA_CERTS|NODE_TLS_REJECT_UNAUTHORIZED|.*PROXY)$/i.test(key) ||
          /TOKEN|SECRET|PASSWORD|API_KEY|CREDENTIAL/i.test(key)) delete env[key];
    }
    Object.assign(env, {
      HM_DRY_RUN: '1', HM_TEST_MODE: 'isolated', HM_SANDBOX_DIR: sandboxDir,
      HOME: paths.userProfile, USERPROFILE: paths.userProfile,
      APPDATA: paths.appData, LOCALAPPDATA: paths.localAppData,
      HOMEDRIVE: path.parse(paths.userProfile).root.replace(/[\\/]$/, ''),
      HOMEPATH: paths.userProfile.slice(path.parse(paths.userProfile).root.length - 1),
      TEMP: paths.tempDir, TMP: paths.tempDir, TMPDIR: paths.tempDir,
      XDG_CONFIG_HOME: paths.configDir, XDG_CACHE_HOME: paths.tempDir, XDG_DATA_HOME: paths.localAppData,
      HERMES_HOME: paths.hermesDir, HM_MEMORY_DIR: paths.memoryDir, AI_MEMORY_HOME: paths.aiMemoryDir,
      HM_LOG_DIR: paths.logsDir, HM_RECEIPTS_DIR: paths.receiptsDir, NO_PROXY: '127.0.0.1,localhost'
    });
    sandbox.env = env;
    return sandbox;
  } catch (error) { sandbox.cleanup(); throw error; }
}

function replaceEnvironment(env) {
  for (const key of Object.keys(process.env)) if (!(key in env)) delete process.env[key];
  Object.assign(process.env, env);
}

function cleanupAll() {
  const errors = [];
  for (const sandbox of [...activeSandboxes].reverse()) {
    try { sandbox.cleanup(); } catch (error) { errors.push(error); }
  }
  if (errors.length) throw new AggregateError(errors, 'Sandbox cleanup failed');
}

let hooksInstalled = false;
function installCleanupHooks() {
  if (hooksInstalled) return;
  hooksInstalled = true;
  process.once('exit', () => {
    try { cleanupAll(); sentinel.verifyZeroMutation(); } catch (error) {
      console.error(error.message); process.exitCode = 1;
    }
  });
  for (const [signal, code] of [['SIGINT', 130], ['SIGTERM', 143]]) {
    process.once(signal, () => { process.exit(code); });
  }
}

function beginIsolation(name) {
  const previous = { ...process.env };
  const sandbox = createSandbox(name);
  installCleanupHooks();
  replaceEnvironment(sandbox.env);
  let closed = false;
  return { ...sandbox, cleanup() {
    if (closed) return;
    closed = true;
    try { sandbox.cleanup(); } finally { replaceEnvironment(previous); }
  } };
}

async function withSandbox(name, fn) {
  const sandbox = beginIsolation(name);
  try { return await fn(sandbox); } finally { sandbox.cleanup(); }
}

function runNodeSync(sandbox, file, args = []) {
  return spawnSync(process.execPath, [file, ...args], {
    cwd: sandbox.paths.root, env: sandbox.env, encoding: 'utf8', windowsHide: true,
    timeout: 10000, maxBuffer: 2 * 1024 * 1024
  });
}

function runNode(sandbox, file, args = []) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [file, ...args], {
      cwd: sandbox.paths.root, env: sandbox.env, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe']
    });
    let stdout = '', stderr = '', timedOut = false;
    const timer = setTimeout(() => { timedOut = true; child.kill(); }, 10000);
    child.stdout.setEncoding('utf8').on('data', data => { stdout += data; });
    child.stderr.setEncoding('utf8').on('data', data => { stderr += data; });
    child.once('error', error => { clearTimeout(timer); reject(error); });
    child.once('close', (status, signal) => {
      clearTimeout(timer);
      if (timedOut) reject(new Error(`Runtime timed out: ${path.basename(file)}; ${stderr}`));
      else resolve({ status, signal, stdout, stderr });
    });
  });
}

// Find an installed browser; never download one or reuse a personal browser profile.
async function launchBrowser(sandbox) {
  const { chromium } = require(path.join(ROOT, 'node_modules', 'playwright-core'));
  const candidates = [chromium.executablePath()];
  for (const base of [realEnv('ProgramFiles'), realEnv('ProgramFiles(x86)'), REAL_LOCALAPPDATA].filter(Boolean)) {
    candidates.push(path.join(base, 'Microsoft', 'Edge', 'Application', 'msedge.exe'));
    candidates.push(path.join(base, 'Google', 'Chrome', 'Application', 'chrome.exe'));
  }
  candidates.push('/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge', '/usr/bin/chromium', '/usr/bin/chromium-browser', '/usr/bin/google-chrome');
  const caches = [REAL_ENV.PLAYWRIGHT_BROWSERS_PATH,
    REAL_LOCALAPPDATA && path.join(REAL_LOCALAPPDATA, 'ms-playwright'),
    path.join(REAL_HOME, '.cache', 'ms-playwright'), path.join(REAL_HOME, 'Library', 'Caches', 'ms-playwright')];
  for (const cache of caches.filter(p => p && fs.existsSync(p))) {
    for (const name of fs.readdirSync(cache).filter(n => /^chromium[-_]/.test(n)).sort().reverse()) {
      for (const rel of ['chrome-win/chrome.exe', 'chrome-win64/chrome.exe', 'chrome-linux/chrome',
        'chrome-linux64/chrome', 'chrome-mac/Chromium.app/Contents/MacOS/Chromium',
        'chrome-headless-shell-win64/headless_shell.exe', 'chrome-headless-shell-linux64/headless_shell']) {
        candidates.push(path.join(cache, name, rel));
      }
    }
  }
  // Prefer the automation browser over consumer browsers affected by machine policy.
  const installed = [...new Set(candidates)].filter(p => fs.existsSync(p))
    .sort((a, b) => Number(!/ms-playwright|chromium/i.test(a)) - Number(!/ms-playwright|chromium/i.test(b)));
  if (!installed.length) throw new Error('No installed Edge, Chrome or Playwright Chromium found');
  const failures = [];
  for (const executablePath of installed) {
    try {
      const browser = await chromium.launch({ executablePath, headless: true, env: sandbox.env, timeout: 15000,
        downloadsPath: path.join(sandbox.paths.root, 'downloads'), tracesDir: path.join(sandbox.paths.root, 'traces') });
      console.log(`[browser] ${executablePath}`);
      return browser;
    } catch (error) {
      failures.push(`${executablePath}: ${error.message.split('\n')[0]}`);
      console.error(`[browser] Could not launch ${executablePath}; trying next installed candidate`);
    }
  }
  throw new Error('Installed browsers failed to launch:\n' + failures.join('\n'));
}

function assertDryRunActive() { assert.strictEqual(process.env.HM_DRY_RUN, '1'); }
module.exports = { ROOT, REAL_HOME, HostSentinel, sentinel, createSandbox, beginIsolation,
  withSandbox, cleanupAll, isInside, runNodeSync, runNode, launchBrowser, assertDryRunActive };
