#!/usr/bin/env node
'use strict';

// node test/e2e-isolated/runner.js [--tier=1..6] [--feature=F07] [--only=<regex over test ids>] [--json]
const fs = require('fs');
const net = require('net');
const path = require('path');
const assert = require('assert/strict');
const { spawn, spawnSync } = require('child_process');
const { performance } = require('perf_hooks');
const { ROOT, beginIsolation, cleanupAll, sentinel, withSandbox, isInside } = require('./sandbox-harness');

// ---- Tier 5: local-decision (ONNX router, UserPromptSubmit hook, installers, uninstall plan) -------------------------
// Every test runs in its own sandbox: profile, CLAUDE_HOME and AI_MEMORY_HOME live under the mkdtemp root, the router
// never starts its warm server (SKILL_ROUTER_NO_DAEMON=1), and the installers run in mock mode without network.
const RT = path.join(ROOT, 'src', 'ai-driverpack', 'runtimes');
const ROUTER = path.join(RT, 'claude-decision-router.py');
const HOOK = path.join(RT, 'skill-decision-hook.mjs');
const RUNTIME = path.join(RT, 'ai-memory-runtime.mjs');
const PS1 = path.join(ROOT, 'scripts', 'windows', 'local-decision.ps1');
const MODEL_FILES = ['model_quantized.onnx', 'tokenizer.json', 'config.json', 'tokenizer_config.json', 'special_tokens_map.json'];
const SKILLS = {
  'video-editor': 'Видеомонтаж готового футажа: паузы, субтитры, склейка. Триггеры: «вырежи паузы», «склей видео». НЕ AI-генерация→video-generation.',
  'video-generation': 'AI-видео из текста и картинки. Триггеры: «сгенерируй видео», «оживи картинку». НЕ: монтаж→video-editor.',
  'pdf-tools': 'PDF: текст, склейка и разрезание. Триггеры: «вытащи текст из pdf», «разрежь pdf».'
};
const SLOW = 240000;

let pythonPath;
function python() {
  if (pythonPath !== undefined) return pythonPath;
  const win = process.platform === 'win32';
  pythonPath = null;
  for (const dir of String(process.env.PATH || '').split(path.delimiter)) {
    if (!dir || (win && /[\\/]WindowsApps[\\/]?$/i.test(dir))) continue;
    for (const name of win ? ['python.exe', 'python3.exe'] : ['python3', 'python']) {
      try { if (fs.statSync(path.join(dir, name)).isFile()) { pythonPath = path.join(dir, name); return pythonPath; } } catch { /* next */ }
    }
  }
  return pythonPath;
}
const needPython = () => { const p = python(); if (!p) throw new Error('Python 3 not found on PATH'); return p; };
const lastJson = text => {
  const lines = String(text || '').split(/\r?\n/).map(l => l.trim()).filter(Boolean);
  for (let i = lines.length - 1; i >= 0; i--) { try { return JSON.parse(lines[i]); } catch { /* next */ } }
  return null;
};
const write = (file, text) => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, text); };
const claudeOf = sandbox => path.join(sandbox.paths.userProfile, '.claude');

function seedSkills(claudeHome) {
  for (const [name, desc] of Object.entries(SKILLS)) {
    write(path.join(claudeHome, 'skills', name, 'SKILL.md'), `---\nname: ${name}\ndescription: "${desc}"\n---\n\n# ${name}\n`);
  }
}
function seedNotes(claudeHome) {
  const dir = path.join(claudeHome, 'projects', 'demo', 'memory');
  write(path.join(dir, 'MEMORY.md'), '# index\n');
  write(path.join(dir, 'deploy-old.md'), '---\nname: deploy-old\ndescription: deploy checklist for the staging server\nstatus: superseded\nsuperseded_by: deploy-new\n---\nold\n');
  write(path.join(dir, 'deploy-new.md'), '---\nname: deploy-new\ndescription: deploy checklist for the staging server, current\nsupersedes: [[deploy-old]]\n---\nnew\n');
}
function fakeModel(dir) { for (const f of MODEL_FILES) write(path.join(dir, f), 'not a real model: ' + f + '\n'); }

function routerEnv(sandbox, extra = {}) {
  return { ...sandbox.env, CLAUDE_HOME: claudeOf(sandbox), SKILL_ROUTER_NO_DAEMON: '1', ...extra };
}
function runRouter(sandbox, args, input, extra) {
  const r = spawnSync(needPython(), ['-I', ROUTER, ...args], { cwd: sandbox.paths.root, env: routerEnv(sandbox, extra),
    input: input === undefined ? '' : input, encoding: 'utf8', timeout: SLOW, windowsHide: true, maxBuffer: 8 * 1024 * 1024 });
  assert.ifError(r.error);
  assert.ok(!/Traceback \(most recent call last\)/.test(r.stderr), 'router printed a traceback:\n' + r.stderr);
  return { ...r, json: lastJson(r.stdout) };
}
function runHook(sandbox, prompt, extra = {}) {
  const hook = path.join(claudeOf(sandbox), 'hooks', 'skill-decision-hook.mjs');
  const env = { ...sandbox.env, HM_TEST_SANDBOX: '1', SKILL_ROUTER_NO_DAEMON: '1',
    SKILL_HOOK_HARD_STOP_MS: '200000', SKILL_HOOK_ROUTER_TIMEOUT_MS: '190000', ...extra };
  const t0 = performance.now();
  const r = spawnSync(process.execPath, [hook], { cwd: sandbox.paths.root, env, encoding: 'utf8', timeout: SLOW, windowsHide: true,
    input: JSON.stringify({ hook_event_name: 'UserPromptSubmit', prompt }) });
  assert.ifError(r.error);
  return { ...r, ms: performance.now() - t0 };
}
function deployHook(sandbox, { permit = true, router = true } = {}) {
  const ch = claudeOf(sandbox);
  write(path.join(ch, 'hooks', 'skill-decision-hook.mjs'), fs.readFileSync(HOOK));
  if (router) write(path.join(ch, 'scripts', 'skill_decision_router.py'), fs.readFileSync(ROUTER));
  const pack = path.join(sandbox.paths.userProfile, '.ai-driverpack');
  if (permit) write(path.join(pack, 'local-decision.json'), '{"component": "local-decision"}\n');
  write(path.join(pack, 'decision-python.txt'), needPython() + '\n');
}
function runPs1(sandbox, extra = {}, { dry = false, utf8 = false } = {}) {
  const env = { ...sandbox.env, HM_TEST_SANDBOX: '1', ...extra };
  if (!dry) delete env.HM_DRY_RUN;
  const ps = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  // utf8: Windows PowerShell 5.1 writes a redirected stdout in the OEM code page (CP866 on a Russian Windows — Cyrillic read
  // as UTF-8 is garbage, «» become <>; on an English one it is «?»). A test that reads the TEXT sets the console encoding to
  // UTF-8 first, then runs the very same script and hands its exit code on unchanged; a script that does not even parse
  // (or throws) still ends with 1, as under -File.
  const args = utf8
    ? ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command',
      '[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding $false; $global:LASTEXITCODE = 0; ' +
      'try { & $env:HM_T_PS1 } catch { Write-Host $_; exit 1 }; exit $LASTEXITCODE']
    : ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', PS1];
  const r = spawnSync(ps, args, { cwd: sandbox.paths.root, env: utf8 ? { ...env, HM_T_PS1: PS1 } : env, encoding: 'utf8', timeout: SLOW,
    windowsHide: true });
  assert.ifError(r.error);
  return r;
}
// %USERPROFILE%\AppData\Roaming of a redirected profile is created by the Windows PowerShell host itself, not by a script.
const scriptTree = dir => tree(dir).filter(n => !/^AppData\//.test(n));
function tree(dir) {
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap(e => e.isDirectory()
    ? [e.name + '/', ...tree(path.join(dir, e.name)).map(n => e.name + '/' + n)] : [e.name]).sort();
}
const ourHookGroups = settings => ((settings.hooks || {}).UserPromptSubmit || [])
  .filter(g => (g.hooks || []).some(h => /skill-decision-hook\.mjs/.test(String(h.command))));

// ---- T5.security helpers: router module calls, asynchronous children, a fake warm server -----------------------------
// The router module itself (loaded from its file, `if __name__` guard keeps main() quiet) for one-off probes.
function routerPy(sandbox, code, extra = {}, routerPath = ROUTER) {
  const prelude = 'import importlib.util, json, os, stat, sys, time\n' +
    'spec = importlib.util.spec_from_file_location("router", sys.argv[1]); r = importlib.util.module_from_spec(spec); spec.loader.exec_module(r)\n';
  const res = spawnSync(needPython(), ['-I', '-c', prelude + code, routerPath], { cwd: sandbox.paths.root, env: routerEnv(sandbox, extra),
    encoding: 'utf8', timeout: SLOW, windowsHide: true });
  assert.ifError(res.error);
  assert.equal(res.status, 0, res.stdout + res.stderr);
  return lastJson(res.stdout);
}
// Store of the current env: id, state path and the canonical homes; the private ipc directory is created by the router.
const storeOf = (sandbox, extra = {}) => routerPy(sandbox, 'r._ensure_private_dir(r.ipc_dir())\n' +
  'print(json.dumps({"sid": r.store_id(), "state": r.p_server_state(), "home": r.norm_path(r.claude_home()), "mem": r.norm_path(r.ai_memory_home())}))', extra);
// Pass-3: the router client trusts a state file only when it is private ITSELF (one link, 0600 / its own protected DACL —
// what atomic_write() gives the real server's state), so a hand-written state gets the same treatment.
function writeState(file, store, port, overrides = {}) {
  fs.writeFileSync(file, JSON.stringify({ pid: 1, port, token: 'tok-' + store.sid, store_id: store.sid, home: store.home,
    ai_memory_home: store.mem, version: '1.0.0', started: 0, ...overrides }), { mode: 0o600 });
  privatize(file);
}
// Own protected owner-only DACL on a file (router _win_restrict_path), 0600 on POSIX.
function privatize(file) {
  if (process.platform !== 'win32') { fs.chmodSync(file, 0o600); return; }
  const prelude = 'import importlib.util, sys\nspec = importlib.util.spec_from_file_location("router", sys.argv[1]); r = importlib.util.module_from_spec(spec); spec.loader.exec_module(r)\n';
  const res = spawnSync(needPython(), ['-I', '-c', prelude + 'r._win_restrict_path(sys.argv[2], is_dir=False)', ROUTER, file],
    { encoding: 'utf8', timeout: 60000, windowsHide: true });
  assert.ifError(res.error);
  assert.equal(res.status, 0, res.stdout + res.stderr);
}
// Windows: an explicit Everyone (S-1-1-0) read ACE on a file — the permissive child ACE a private directory does not remove.
const ICACLS = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'icacls.exe');
function grantEveryone(file) {
  const res = spawnSync(ICACLS, [file, '/grant', '*S-1-1-0:(R)'], { encoding: 'utf8', timeout: 60000, windowsHide: true });
  assert.ifError(res.error);
  assert.equal(res.status, 0, res.stdout + res.stderr);
}
// Not private: an explicit Everyone ACE on Windows, 0644 on POSIX.
const loosen = file => (process.platform === 'win32' ? grantEveryone(file) : fs.chmodSync(file, 0o644));
const everyoneIn = acl => acl.rules.some(x => x.sid === 'S-1-1-0');
// Private file, inspected: one link and, on Windows, a protected DACL without Everyone; on POSIX 0600 or stricter.
function assertPrivateFile(file, label = file) {
  assert.equal(fs.lstatSync(file).nlink, 1, label + ': one hard link');
  if (process.platform === 'win32') {
    const a = winAcl(file);
    assert.equal(a.protected, true, label + ': protected DACL ' + JSON.stringify(a.rules));
    assert.ok(!everyoneIn(a) && a.rules.every(x => x.allow), label + ': ' + JSON.stringify(a.rules));
  } else {
    assert.equal(fs.lstatSync(file).mode & 0o077, 0, label + ': owner-only mode');
  }
}
// ---- Pass-3 closure helpers: hard-link victims outside the managed trees, whole security descriptors ------------------
const lexists = p => { try { fs.lstatSync(p); return true; } catch { return false; } };
function icacls(target, ...args) {
  const res = spawnSync(ICACLS, [target, ...args], { encoding: 'utf8', timeout: 60000, windowsHide: true });
  assert.ifError(res.error);
  assert.equal(res.status, 0, res.stdout + res.stderr);
}
// Windows: owner, group and DACL of several paths as SDDL in ONE PowerShell ({path: sddl}); no module cmdlets needed.
function winSddls(paths) {
  const ps = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  const script = "foreach ($p in ($env:HM_SDDL_PATHS -split '\\|')) { " +
    "$a = if ([System.IO.Directory]::Exists($p)) { [System.IO.Directory]::GetAccessControl($p) } else { [System.IO.File]::GetAccessControl($p) }; " +
    "[Console]::Out.WriteLine($p + [char]9 + $a.GetSecurityDescriptorSddlForm([System.Security.AccessControl.AccessControlSections]'Owner, Group, Access')) }";
  const r = spawnSync(ps, ['-NoProfile', '-NonInteractive', '-Command', script], { encoding: 'utf8', timeout: 60000, windowsHide: true,
    env: { ...process.env, HM_SDDL_PATHS: paths.join('|') } });
  assert.ifError(r.error);
  assert.equal(r.status, 0, r.stdout + r.stderr);
  const out = {};
  for (const line of r.stdout.split(/\r?\n/)) { const i = line.indexOf('\t'); if (i > 0) out[line.slice(0, i)] = line.slice(i + 1); }
  for (const p of paths) assert.ok(out[p], 'no SDDL for ' + p + ': ' + r.stdout + r.stderr);
  return out;
}
// Victims of a hard link, outside .claude and .ai-driverpack. Windows: an INHERITED marker (Users read, handed down by
// their own directory — what a propagating directory DACL change, SetNamedSecurityInfo, would rewrite) and an EXPLICIT one
// (Guests read — what an in-place SetAccessControl through our name would rewrite). POSIX: 0644, the peer's own mode.
function victimDir(root) {
  const dir = path.join(root, 'outside-victims');
  fs.mkdirSync(dir, { recursive: true });
  if (process.platform === 'win32') icacls(dir, '/grant', '*S-1-5-32-545:(OI)(CI)(R)');
  return dir;
}
function markedVictim(dir, name, bytes) {
  const p = path.join(dir, name);
  fs.writeFileSync(p, bytes);
  if (process.platform === 'win32') icacls(p, '/grant', '*S-1-5-32-546:(R)');
  else fs.chmodSync(p, 0o644);
  return p;
}
// Our managed name becomes a SECOND hard link of the victim (whatever lay there before is dropped).
function hardlinkInto(victim, managed) {
  try { fs.unlinkSync(managed); } catch (e) { if (e.code !== 'ENOENT') throw e; }
  fs.mkdirSync(path.dirname(managed), { recursive: true });
  fs.linkSync(victim, managed);
  assert.equal(fs.lstatSync(managed).nlink, 2, 'hard link planted: ' + managed);
}
// Identity of a victim: bytes, link count and (Windows) the whole security descriptor — compared before and after.
function victimState(files) {
  const sddl = process.platform === 'win32' ? winSddls(files) : {};
  return Object.fromEntries(files.map(f => [f, { bytes: fs.readFileSync(f).toString('base64'), mode: fs.lstatSync(f).mode & 0o7777,
    sddl: sddl[f] || '' }]));
}
// A block of local-decision.sh between «// >>> <tag>» and «// <<< <tag>», run in a VM against mocked fs / os / child_process
// metadata — the very text the script hands to node -e. Returns { code, stderr } (code: what process.exit was called with).
function runShBlock(tag, { platform, uid = 501, user = 'alice', stats = {}, dirs = {}, acl = {}, args = [], calls = null }) {
  const src = fs.readFileSync(SH, 'utf8');
  const a = src.indexOf('// >>> ' + tag);
  const b = src.indexOf('// <<< ' + tag);
  assert.ok(a >= 0 && b > a, 'local-decision.sh block «' + tag + '» not found');
  let stderr = '';
  const enoent = p => Object.assign(new Error('ENOENT: ' + p), { code: 'ENOENT' });
  const fakeFs = {
    lstatSync: p => {
      const s = stats[p];
      if (!s) throw enoent(p);
      return { isSymbolicLink: () => !!s.link, isDirectory: () => !s.link && !s.file, isFile: () => !s.link && !!s.file,
        uid: s.uid === undefined ? uid : s.uid, mode: s.mode, nlink: s.nlink === undefined ? 1 : s.nlink };
    },
    readdirSync: p => { if (!dirs[p]) throw enoent(p); return dirs[p]; }
  };
  // /bin/ls -lde -- <path>... : one long-listing line per path, then its numbered ACL entries (macOS format). `calls`
  // collects the path list of every call (Pass-4: the file privacy gate lists all its files in ONE call).
  const fakeCp = { execFileSync: (cmd, argv) => {
    // (argv comes from the VM realm: compare items, a cross-realm array never deep-equals a local one)
    assert.equal(cmd, '/bin/ls');
    assert.ok(argv.length >= 3 && argv[0] === '-lde' && argv[1] === '--', 'ls -lde -- <paths>');
    const paths = Array.from(argv).slice(2);
    if (calls) calls.push(paths);
    return paths.map(p => ((stats[p] || {}).file ? '-rw-------+ 1 ' : 'drwx------+ 5 ') + user + '  staff  160 Nov 16 10:00 ' + p + '\n' +
      (acl[p] || []).map((l, i) => ' ' + i + ': ' + l + '\n').join('')).join('');
  } };
  const proc = { platform, argv: ['node', ...args], geteuid: () => uid, stderr: { write: s => { stderr += s; } },
    exit: code => { throw { hmExit: code }; } };
  // The mocked metadata is keyed by POSIX-style paths on every platform: join them the same way.
  const mods = { fs: fakeFs, os: { userInfo: () => ({ username: user }) }, child_process: fakeCp, path: path.posix, crypto: require('crypto') };
  const ctx = require('vm').createContext({ require: m => { if (!mods[m]) throw new Error('unexpected require ' + m); return mods[m]; }, process: proc });
  try { require('vm').runInContext(src.slice(a, b), ctx); return { code: 0, stderr }; }
  catch (e) { if (e && typeof e === 'object' && 'hmExit' in e) return { code: e.hmExit, stderr }; throw e; }
}
// keepStdin: stdin stays open (the child blocks reading it) until the caller ends it — a helper that must stay alive.
function runAsync(cmd, args, { cwd, env, input = '', killMs = 60000, keepStdin = false }) {
  let child = null;
  const done = new Promise((resolve, reject) => {
    const clean = { ...env };
    for (const k of Object.keys(clean)) if (clean[k] === undefined) delete clean[k];
    const t0 = performance.now();
    child = spawn(cmd, args, { cwd, env: clean, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
    let out = '', err = '';
    const kill = setTimeout(() => child.kill(), killMs);
    child.stdout.on('data', d => { out += d; });
    child.stderr.on('data', d => { err += d; });
    child.on('error', reject);
    child.on('close', status => { clearTimeout(kill); resolve({ status, stdout: out, stderr: err, ms: performance.now() - t0, json: lastJson(out) }); });
    child.stdin.on('error', () => { /* child gone */ });
    if (!keepStdin) child.stdin.end(input);
    else if (input) child.stdin.write(input);
  });
  done.child = child;
  return done;
}
// A failed test must not leave its server running inside the sandbox (Windows: EBUSY on cleanup hides the real error).
async function reap(proc) {
  if (!proc) return;
  const c = proc.child;
  if (c && c.exitCode === null && c.signalCode === null) { try { c.kill(); } catch { /* gone */ } }
  try { await proc; } catch { /* already reported */ }
}
// The installed hook with the warm path ENABLED (no SKILL_ROUTER_NO_DAEMON) and production limits unless `extra` stretches them.
const hookAsync = (sandbox, prompt, extra = {}) => runAsync(process.execPath, [path.join(claudeOf(sandbox), 'hooks', 'skill-decision-hook.mjs')],
  { cwd: sandbox.paths.root, env: { ...sandbox.env, HM_TEST_SANDBOX: '1', SKILL_ROUTER_NO_DAEMON: undefined, CLAUDE_HOME: claudeOf(sandbox), ...extra },
    input: JSON.stringify({ hook_event_name: 'UserPromptSubmit', prompt }) });
const routerAsync = (sandbox, args, extra = {}) => runAsync(needPython(), ['-I', ROUTER, ...args],
  { cwd: sandbox.paths.root, env: { ...routerEnv(sandbox, extra), SKILL_ROUTER_NO_DAEMON: undefined } });
// Fake warm server on 127.0.0.1: records every request line; reply(req) → object to send, or null to stay silent.
function fakeServer(reply) {
  return new Promise(resolve => {
    const requests = [];
    const sockets = new Set();
    const srv = net.createServer(sock => {
      sockets.add(sock);
      let buf = '';
      sock.setEncoding('utf8');
      sock.on('error', () => { /* client gone */ });
      sock.on('close', () => sockets.delete(sock));
      sock.on('data', chunk => {
        buf += chunk;
        const i = buf.indexOf('\n');
        if (i < 0) return;
        let req = null;
        try { req = JSON.parse(buf.slice(0, i)); } catch { /* not JSON */ }
        requests.push(req);
        const out = reply(req);
        if (out) sock.end(JSON.stringify(out) + '\n');
      });
    });
    srv.listen(0, '127.0.0.1', () => resolve({ port: srv.address().port, requests,
      close: () => new Promise(done => { for (const s of sockets) s.destroy(); srv.close(() => done()); }) }));
  });
}
// One request line to a real server; resolves { reply, ms, closedWithoutReply }.
function tcpRequest(port, line, { timeoutMs = 5000, trickleMs = 0 } = {}) {
  return new Promise(resolve => {
    const t0 = performance.now();
    let buf = '';
    let timer = null;
    const sock = net.connect({ host: '127.0.0.1', port });
    const done = extra => { clearInterval(timer); sock.destroy(); resolve({ reply: lastJson(buf), ms: performance.now() - t0, ...extra }); };
    sock.setEncoding('utf8');
    sock.setTimeout(timeoutMs, () => done({ timedOut: true }));
    sock.on('error', () => done({ error: true }));
    sock.on('data', d => { buf += d; if (buf.includes('\n')) done({}); });
    sock.on('end', () => done({ closedWithoutReply: !buf }));
    sock.on('connect', () => {
      if (!trickleMs) { sock.write(line); return; }
      let i = 0;   // slow client: one byte per tick, never the newline
      timer = setInterval(() => { if (i < line.length) sock.write(line[i++]); }, trickleMs);
    });
  });
}
const sleep = ms => new Promise(r => setTimeout(r, ms));
async function waitFor(pred, ms, step = 25) {
  const end = Date.now() + ms;
  while (Date.now() < end) { if (await pred()) return true; await sleep(step); }
  return !!(await pred());
}
// Windows: DACL of a path as SIDs (.NET, no module autoload needed).
function winAcl(target) {
  const ps = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  const script = "$p = $env:HM_ACL_PATH; $isDir = [System.IO.Directory]::Exists($p); " +
    "$a = if ($isDir) { [System.IO.Directory]::GetAccessControl($p) } else { [System.IO.File]::GetAccessControl($p) }; " +
    "$rules = @($a.GetAccessRules($true, $true, [System.Security.Principal.SecurityIdentifier]) | ForEach-Object { @{ sid = $_.IdentityReference.Value; inherited = $_.IsInherited; allow = ($_.AccessControlType -eq 'Allow') } }); " +
    "ConvertTo-Json -Compress -Depth 4 @{ protected = $a.AreAccessRulesProtected; me = [System.Security.Principal.WindowsIdentity]::GetCurrent().User.Value; rules = $rules }";
  const r = spawnSync(ps, ['-NoProfile', '-NonInteractive', '-Command', script], { encoding: 'utf8', timeout: 60000, windowsHide: true,
    env: { ...process.env, HM_ACL_PATH: target } });
  assert.ifError(r.error);
  return JSON.parse(r.stdout.trim());
}
const bashPath = () => { const r = spawnSync('bash', ['--version'], { encoding: 'utf8', windowsHide: true }); return !r.error && r.status === 0 ? 'bash' : null; };
const SH = path.join(ROOT, 'scripts', 'macos', 'local-decision.sh');
// Python harness: the real serve() loop of the router with a stub encoder (no onnxruntime in tests). Notes always look
// "similar" (cosine 0.99), so without the conversational gate «ok» would come back with a memory hit.
const SERVE_HARNESS = [
  'class Enc:',
  '    def encode(self, texts, batch=16, cancel=None):',
  '        if cancel is not None and cancel(): raise r.Cancelled("stop")',
  '        return [[1.0] for _ in texts]',
  'class Sem:',
  '    def __init__(self, model_dir=""):',
  '        self.enc = Enc(); self.skill_keys = []; self.skill_mat = None; self.note_keys = []; self.note_mat = None',
  '        self.encoded = {"skills": 0, "notes": 0}',
  '    def sync(self, index, cancel=None):',
  '        if cancel is not None and cancel(): raise r.Cancelled("stop")',
  '        self.note_keys = [k for k, e in index.notes.items() if not e.get("superseded")]; self.note_mat = [[1.0]]',
  '    def sims(self, vec, keys, mat):',
  '        return {k: 0.99 for k in keys}',
  'r.Semantic = Sem',
  'r.onnx_available = lambda model_dir="": ""',
  'sys.exit(r.serve(120, True))'
].join('\n');
// ---- Pass-4 helpers ----------------------------------------------------------------------------------------------------
// LD_DIRFD_PY of local-decision.sh — the very text the script hands to python -c — run against an in-memory POSIX file
// system (inodes, link counts, modes, uids, macOS ACL entries with inheritance) that implements the dir_fd calls; /bin/ls
// -lde, /bin/chmod -h -N and curl are fakes over the same tree. Every mutating call made by PATH (no dir_fd) is recorded:
// LD_DIRFD_PY must make none. Prints one JSON object of results.
const DIRFD_HARNESS = String.raw`
import hashlib, io, json, os as REAL_OS, posixpath, stat, subprocess as REAL_SUB, sys, types
# Every module LD_DIRFD_PY imports is loaded HERE, with the real os: below, sys.modules["os"] is the fake file system while
# the code is compiled, and a first import of secrets (random: from os import urandom) would bind to the fake.
import errno, random, re, secrets, time
src = open(sys.argv[1], encoding="utf-8").read()
start = src.index("LD_DIRFD_PY='") + len("LD_DIRFD_PY='")
CODE = src[start:src.index("\n'\n", start)]
UID = 501
STICKY, FORCE, GETFAIL = [False], [False], [False]
class Node:
    seq = [100]
    def __init__(self, kind, mode, uid=UID, data=b""):
        Node.seq[0] += 1
        self.ino, self.kind, self.mode, self.uid, self.nlink, self.mtime = Node.seq[0], kind, mode, uid, 1, 1
        self.data, self.entries = bytearray(data), ({} if kind == "d" else None)
        self.acl, self.inherit, self.name = [], [], ""
ROOT = Node("d", 0o755, uid=0)
PATHMUT, EVENTS, CALLS, DOWNLOADS = [], [], [], {}
IDS = {"alice": 501, "other": 502, "bob": 503, "staff": 20, "everyone": 12}
def ace(who, action, rights, *flags, uid=None):
    """One acl_to_text() entry: kind:uuid:name:id:action[,flag...]:rights (macOS Libc acl_translate.c)."""
    kind, name = who.split(":")
    i = IDS[name] if uid is None else uid
    uu = ("FFFFEEEE-DDDD-CCCC-BBBB-AAAA%08X" if kind == "user" else "ABCDEFAB-CDEF-ABCD-EFAB-CDEF%08X") % i
    return "%s:%s:%s:%d:%s:%s" % (kind, uu, name, i, ",".join((action,) + flags), rights)
FOREIGN = ace("user:bob", "allow", "read", "inherited")
def ev(op, n, *extra):
    EVENTS.append((op, n.ino, n.name) + extra)
class FS:
    O_RDONLY, O_WRONLY, O_RDWR, O_NONBLOCK, O_NOFOLLOW, O_CREAT, O_EXCL = 0, 1, 2, 0x4, 0x100, 0x200, 0x800
    O_DIRECTORY, O_CLOEXEC, SEEK_SET = 0x100000, 0x1000000, 0
    path = posixpath
    def __init__(self):
        self.fds, self.next = {}, 10
    def geteuid(self):
        return UID
    def lookup(self, p, dir_fd):
        if p.startswith("/"):
            cur = ROOT
        elif dir_fd is None:
            raise AssertionError("relative path without dir_fd: " + p)
        else:
            cur = self.fds[dir_fd][0]
            if cur.kind != "d":
                raise NotADirectoryError(20, "Not a directory", p)
        parts = [s for s in p.split("/") if s]
        if not parts:
            return None, "", cur
        for s in parts[:-1]:
            nxt = cur.entries.get(s)
            if nxt is None:
                raise FileNotFoundError(2, "No such file or directory", p)
            if nxt.kind != "d":
                raise NotADirectoryError(20, "Not a directory", p)
            cur = nxt
        return cur, parts[-1], cur.entries.get(parts[-1])
    def mut(self, op, p, by_fd):
        if by_fd is None:
            PATHMUT.append([op, p])
    def newfd(self, node):
        self.next += 1
        self.fds[self.next] = [node, 0]
        return self.next
    def open(self, p, flags, mode=0o777, *, dir_fd=None):
        parent, name, node = self.lookup(p, dir_fd)
        if node is None:
            if not flags & self.O_CREAT or flags & self.O_DIRECTORY:
                raise FileNotFoundError(2, "No such file or directory", p)
            self.mut("create", p, dir_fd)
            node = Node("f", mode & 0o700)
            node.name = name
            # Born with what its directory hands down (file_inherit); FORCE: an entry no directory can withhold.
            node.acl = list(parent.inherit) + ([FOREIGN] if FORCE[0] else [])
            parent.entries[name] = node
            ev("create", node)
            return self.newfd(node)
        if flags & self.O_CREAT and flags & self.O_EXCL:
            raise FileExistsError(17, "File exists", p)
        if node.kind == "l":
            raise OSError(62, "Too many levels of symbolic links", p)
        if flags & self.O_DIRECTORY and node.kind != "d":
            raise NotADirectoryError(20, "Not a directory", p)
        if flags & 3:
            self.mut("open-write", p, dir_fd)
        return self.newfd(node)
    def close(self, fd):
        del self.fds[fd]
    def st(self, n):
        kind = {"d": stat.S_IFDIR, "f": stat.S_IFREG, "l": stat.S_IFLNK}[n.kind]
        return types.SimpleNamespace(st_mode=kind | n.mode, st_ino=n.ino, st_dev=1, st_nlink=n.nlink, st_uid=n.uid,
                                     st_size=len(n.data), st_mtime=float(n.mtime), st_mtime_ns=n.mtime * 1000)
    def fstat(self, fd):
        return self.st(self.fds[fd][0])
    def stat(self, p, *, dir_fd=None, follow_symlinks=True):
        _, _, node = self.lookup(p, dir_fd)
        if node is None:
            raise FileNotFoundError(2, "No such file or directory", p)
        if node.kind == "l" and follow_symlinks:
            raise AssertionError("stat follows a symlink: " + p)
        return self.st(node)
    def read(self, fd, n):
        node, pos = self.fds[fd]
        chunk = bytes(node.data[pos:pos + n])
        self.fds[fd][1] = pos + len(chunk)
        return chunk
    def write(self, fd, data):
        node, pos = self.fds[fd]
        b = bytes(data)
        ev("write", node, list(node.acl))          # the ACL the inode carries while payload bytes land in it
        node.data[pos:pos + len(b)] = b
        self.fds[fd][1] = pos + len(b)
        node.mtime += 1
        return len(b)
    def fchmod(self, fd, mode):
        node = self.fds[fd][0]
        ev("fchmod", node)
        node.mode = mode & 0o7777
    def fsync(self, fd):
        pass
    def ftruncate(self, fd, n):
        del self.fds[fd][0].data[n:]
    def lseek(self, fd, pos, how):
        self.fds[fd][1] = pos
        return pos
    def mkdir(self, p, mode=0o777, *, dir_fd=None):
        parent, name, node = self.lookup(p, dir_fd)
        if node is not None:
            raise FileExistsError(17, "File exists", p)
        self.mut("mkdir", p, dir_fd)
        d = Node("d", mode & 0o700)
        d.name = name
        d.acl, d.inherit = list(parent.inherit), list(parent.inherit)   # directory_inherit: handed further down too
        parent.entries[name] = d
        ev("mkdir", d)
    def rmdir(self, p, *, dir_fd=None):
        parent, name, node = self.lookup(p, dir_fd)
        if node is None or node.kind != "d" or node.entries:
            raise OSError(66, "Directory not empty or missing", p)
        self.mut("rmdir", p, dir_fd)
        del parent.entries[name]
    def unlink(self, p, *, dir_fd=None):
        parent, name, node = self.lookup(p, dir_fd)
        if node is None:
            raise FileNotFoundError(2, "No such file or directory", p)
        if node.kind == "d":
            raise IsADirectoryError(21, "Is a directory", p)
        self.mut("unlink", p, dir_fd)
        del parent.entries[name]
        node.nlink -= 1
    def link(self, s, d, *, src_dir_fd=None, dst_dir_fd=None, follow_symlinks=True):
        _, _, node = self.lookup(s, src_dir_fd)
        dp, dn, dnode = self.lookup(d, dst_dir_fd)
        if node is None:
            raise FileNotFoundError(2, "No such file or directory", s)
        if dnode is not None:
            raise FileExistsError(17, "File exists", d)
        self.mut("link", d, src_dir_fd if dst_dir_fd is not None else None)
        dp.entries[dn] = node
        node.nlink += 1
    def replace(self, s, d, *, src_dir_fd=None, dst_dir_fd=None):
        sp, sn, node = self.lookup(s, src_dir_fd)
        dp, dn, dnode = self.lookup(d, dst_dir_fd)
        if node is None:
            raise FileNotFoundError(2, "No such file or directory", s)
        if dnode is not None and dnode.kind == "d":
            raise IsADirectoryError(21, "Is a directory", d)
        self.mut("rename", d, src_dir_fd if dst_dir_fd is not None else None)
        ev("replace", node, dn)
        del sp.entries[sn]
        if dnode is not None:
            dnode.nlink -= 1
        dp.entries[dn] = node
        node.name = dn
    rename = replace
    def listdir(self, fd):
        return sorted(self.fds[fd][0].entries)
fs = FS()
def node(p):
    return fs.lookup(p, None)[2]
class Sub:
    """subprocess for LD_DIRFD_PY: ANY metadata tool (run) is a mutation by path and is recorded as one; Popen is curl, which
    must write to its stdout only (--output -) — anything else is recorded too."""
    DEVNULL, PIPE, SubprocessError = -3, -1, REAL_SUB.SubprocessError
    def run(self, argv, **kw):
        argv = list(argv)
        CALLS.append(argv)
        PATHMUT.append(["subprocess"] + argv[:1])
        return types.SimpleNamespace(returncode=1, stdout=b"")
    def Popen(self, argv, **kw):
        argv = list(argv)
        CALLS.append(argv)
        if argv[-2] != "--" or "-o" in argv or "--output" not in argv or argv[argv.index("--output") + 1] != "-":
            PATHMUT.append(["subprocess"] + argv[:1])
        return types.SimpleNamespace(stdout=io.BytesIO(DOWNLOADS.get(argv[-1], b"")), poll=lambda: 0, wait=lambda: 0, kill=lambda: None)
sys.modules["pwd"] = types.SimpleNamespace(getpwuid=lambda uid: types.SimpleNamespace(pw_name="alice"))
saved = sys.modules["os"]
sys.modules["os"] = fs
try:
    ns = {"__name__": "ld_dirfd"}
    exec(compile(CODE, "LD_DIRFD_PY", "exec"), ns)
finally:
    sys.modules["os"] = saved
# The two native calls of LD_DIRFD_PY (acl_get_fd_np + acl_to_text, acl_set_fd_np) — doubles bound to the DESCRIPTOR.
def fake_get(fd):
    n = fs.fds[fd][0]
    ev("acl_get", n)
    if GETFAIL[0]:
        return None
    return "!#acl 1\n" + "".join(a + "\n" for a in n.acl) if n.acl else ""
def fake_clear(fd):
    n = fs.fds[fd][0]
    ev("acl_clear", n)
    if STICKY[0]:
        return False
    n.acl, n.inherit = [], []
    return True
ns["subprocess"], ns["DARWIN"] = Sub(), True
ns["_darwin_acl_get_fd"], ns["_darwin_acl_clear_fd"] = fake_get, fake_clear
def call(fn, *args, stdin=b""):
    so, se, si = sys.stdout, sys.stderr, sys.stdin
    ob, eb = io.BytesIO(), io.BytesIO()
    wo, we, wi = io.TextIOWrapper(ob, encoding="utf-8"), io.TextIOWrapper(eb, encoding="utf-8"), io.TextIOWrapper(io.BytesIO(stdin), encoding="utf-8")
    sys.stdout, sys.stderr, sys.stdin = wo, we, wi
    code = 0
    try:
        fn(*args)
    except SystemExit as e:
        code = e.code if isinstance(e.code, int) else 1
    except OSError as e:
        code, _ = 1, eb.write(("OSError " + str(e)).encode("utf-8"))
    finally:
        wo.flush()
        we.flush()
        sys.stdout, sys.stderr, sys.stdin = so, se, si
    res = {"code": code, "out": ob.getvalue().decode("utf-8"), "err": eb.getvalue().decode("utf-8")}
    wo.detach(), we.detach(), wi.detach()
    return res
def run(op, *args, stdin=b""):
    return call(ns["OPS"][op], *args, stdin=stdin)
def mk(p, kind="d", mode=0o700, data=b"", uid=UID):
    parent, name, _ = fs.lookup(p, None)
    n = Node(kind, mode, uid=uid, data=data)
    n.name = name
    parent.entries[name] = n
    return n
def mark():
    PATHMUT.clear()
    CALLS.clear()
    EVENTS.clear()
def clean():
    return {"pathMutations": list(PATHMUT), "subprocess": len(CALLS)}
def ops_on(ino):
    return [e[0] for e in EVENTS if e[1] == ino]
def before_payload(ino):
    """Every operation on this inode up to its first payload byte."""
    t = ops_on(ino)
    return t[:t.index("write")] if "write" in t else t
def exposed():
    """Payload bytes written while the inode carried ANY ACL entry."""
    return [[e[2], e[3]] for e in EVENTS if e[0] == "write" and e[3]]
def stripped_before_first_file(si):
    """The stage si lost its inherited entry (acl_clear on its descriptor) before the first file was created after it."""
    k_made = next(k for k, e in enumerate(EVENTS) if e[1] == si and e[0] == "mkdir")
    k_clear = next((k for k, e in enumerate(EVENTS) if e[1] == si and e[0] == "acl_clear"), None)
    k_file = next((k for k, e in enumerate(EVENTS) if k > k_made and e[0] == "create"), None)
    return k_clear is not None and k_file is not None and k_made < k_clear < k_file
def temps(prefix=".hm."):
    seen = []
    for e in EVENTS:
        if e[0] in ("create", "mkdir") and e[2].startswith(prefix) and e[1] not in seen:
            seen.append(e[1])
    return seen
H = "/Users/alice"
C, G = H + "/.claude", H + "/.claude/memory-graph"
for p, m in [("/Users", 0o755), (H, 0o755), (C, 0o755), (C + "/hooks", 0o755), (C + "/scripts", 0o755), (G, 0o700), (G + "/cache", 0o700),
             (G + "/onnx", 0o700), (G + "/ipc", 0o700), (H + "/.ai-driverpack", 0o700), (H + "/.ai-driverpack/owned", 0o700), ("/mock", 0o755)]:
    mk(p, mode=m, uid=0 if p == "/Users" else UID)
MODELS = ["model_quantized.onnx", "tokenizer.json", "config.json", "tokenizer_config.json", "special_tokens_map.json"]
for n in MODELS:
    mk("/mock/" + n, "f", 0o644, ("mock " + n).encode())
R = {}
# 1. The predicates on the very DESCRIPTOR (acl_private_fd, acl_ancestor_fd): a foreign allow entry (also inherited, also
# «alice» under another uid) is not private; own allow and deny entries are; an unparsable entry or an unreadable ACL fail
# closed; an ancestor only refuses foreign write rights. acl_make_private_fd strips on the descriptor or refuses.
probe = mk(G + "/probe.json", "f", 0o600, b"x")
pfd = fs.open(G + "/probe.json", fs.O_RDONLY)
def pv(lines, anc=False):
    probe.acl = list(lines)
    return ns["acl_ancestor_fd" if anc else "acl_private_fd"](pfd)
R["acl"] = {"foreign": pv([ace("user:other", "allow", "read")]), "clean": pv([]), "own": pv([ace("user:alice", "allow", "read,write")]),
            "ownOtherUid": pv([ace("user:alice", "allow", "read", uid=777)]), "deny": pv([ace("group:everyone", "deny", "delete")]),
            "inherited": pv([FOREIGN]), "garbage": pv(["nonsense"]),
            "ancRead": pv([ace("group:staff", "allow", "read,list,search", "file_inherit", "directory_inherit")], True),
            "ancWrite": pv([ace("group:staff", "allow", "list,add_file")], True),
            "ancOnlyInherit": pv([ace("user:bob", "allow", "write", "file_inherit", "only_inherit")], True)}
GETFAIL[0] = True
R["acl"]["getfail"] = pv([])
GETFAIL[0] = False
probe.acl = [FOREIGN]
mark()
R["acl"]["make"] = call(ns["acl_make_private_fd"], pfd, "probe")["code"]
R["acl"]["stripped"], R["acl"]["makeOps"] = probe.acl, ops_on(probe.ino)
STICKY[0] = True
probe.acl = [FOREIGN]
R["acl"]["sticky"] = call(ns["acl_make_private_fd"], pfd, "probe")["code"]
STICKY[0] = False
fs.close(pfd)
del node(G).entries["probe.json"]
# 2. legacy: a 0600 one-link notes_vectors.json readable by another account through its ACL is re-made (same bytes, no ACL);
# a clean one stays the very same file; the first-release cache goes; a cache file with a foreign entry is re-made too.
notes = mk(G + "/notes_vectors.json", "f", 0o600, b"{\"meta\": []}\n")
notes.acl = [ace("user:other", "allow", "read")]
npz = mk(G + "/notes_vectors.npz", "f", 0o600, b"PK npz")
mk(G + "/skills_router_meta.json", "f", 0o644, b"{}")
cache = mk(G + "/cache/notes_vectors_0123456789abcdef.json", "f", 0o600, b"{\"c\": 1}")
cache.acl = [ace("group:staff", "allow", "read")]
ipcf = mk(G + "/ipc/server_0123456789abcdef.json", "f", 0o600, b"{}")
mark()
r = run("legacy", H)
nn, cn = node(G + "/notes_vectors.json"), node(G + "/cache/notes_vectors_0123456789abcdef.json")
R["legacy"] = dict(r, notesNew=nn is not notes, notesAcl=nn.acl, notesBytes=bytes(nn.data).decode(), notesMode=nn.mode,
                   npzSame=node(G + "/notes_vectors.npz") is npz, retired=node(G + "/skills_router_meta.json") is None,
                   cacheNew=cn is not cache, cacheAcl=cn.acl, ipcSame=node(G + "/ipc/server_0123456789abcdef.json") is ipcf,
                   exposed=exposed(), **clean())
# 3. memory-graph is a PRIVATE directory: 0755 or a foreign allow entry on it stops every walk through it.
node(G).mode = 0o755
R["graph755"] = run("legacy", H)
node(G).mode = 0o700
node(G).acl = [ace("group:staff", "allow", "read")]
R["graphAcl"] = run("legacy", H)
node(G).acl = []
# 4. settings.json (0600) in ~/.claude, whose ACL hands «user:bob» down to every new file AND directory: the hook is added,
# .bak keeps the original; both temp files are born inside a private stage whose inherited entry is stripped on its
# descriptor BEFORE any file exists in it, so no payload byte ever lands in an inode that carries an ACL entry.
claude = node(C)
claude.acl = [ace("user:bob", "allow", "read,list,search", "file_inherit", "directory_inherit")]
claude.inherit = [FOREIGN]
original = b"{\n  \"model\": \"x\"\n}\n"
mk(C + "/settings.json", "f", 0o600, original)
HOOKP = C + "/hooks/skill-decision-hook.mjs"
mark()
r = run("settings", H, HOOKP)
s, b = node(C + "/settings.json"), node(C + "/settings.json.bak")
stages, tmps = temps(".hm-stage."), temps(".hm.")
R["settings1"] = dict(r, data=json.loads(bytes(s.data)), acl=s.acl, mode=s.mode, bak=bytes(b.data).decode() if b else None,
                      bakAcl=b.acl if b else None, bakLinks=b.nlink if b else None, links=s.nlink, exposed=exposed(),
                      stages=[before_payload(i) for i in stages], tmps=[before_payload(i) for i in tmps],
                      stageFirst=[stripped_before_first_file(si) for si in stages],
                      leftovers=[n for n in claude.entries if n.startswith(".hm")], **clean())
R["settings2"] = run("settings", H, HOOKP)
d = json.loads(bytes(node(C + "/settings.json").data))
for g in d["hooks"]["UserPromptSubmit"]:
    for h in g.get("hooks", []):
        if "skill-decision-hook.mjs" in h.get("command", ""):
            h["timeout"] = 2
node(C + "/settings.json").data = bytearray(json.dumps(d, indent=2).encode())
r = run("settings", H, HOOKP)
R["settings3"] = dict(r, bak=bytes(node(C + "/settings.json.bak").data).decode(),
                      timeouts=[h["timeout"] for g in json.loads(bytes(node(C + "/settings.json").data))["hooks"]["UserPromptSubmit"]
                                for h in g["hooks"] if "skill-decision-hook" in h["command"]])
node(C + "/settings.json").data = bytearray(b"{nope")
R["settingsBad"] = run("settings", H, HOOKP)["code"]
node(C + "/settings.json").data = bytearray(b"{\"a\": NaN}")
R["settingsNaN"] = run("settings", H, HOOKP)["code"]
# 4b. FORCE: every new file is born with a foreign entry no directory can withhold — the temp itself is stripped on its
# descriptor and re-read BEFORE its first payload byte: open -> fchmod -> acl_get -> acl_clear -> acl_get -> write -> replace.
node(C + "/settings.json").data = bytearray(b"{}\n")
FORCE[0] = True
mark()
r = run("settings", H, HOOKP)
FORCE[0] = False
tmp_inos = [i for i in temps(".hm.")]
R["settingsForced"] = dict(r, acl=node(C + "/settings.json").acl, exposed=exposed(), tmps=[ops_on(i) for i in tmp_inos], **clean())
# 4c. The entry cannot be removed (acl_set_fd_np fails): nothing is written, nothing published, nothing left behind.
node(C + "/settings.json").data = bytearray(b"{}\n")
STICKY[0] = True
before = node(C + "/settings.json")
mark()
r = run("settings", H, HOOKP)
STICKY[0] = False
R["settingsSticky"] = dict(r, same=node(C + "/settings.json") is before and bytes(before.data) == b"{}\n", writes=[e for e in EVENTS if e[0] == "write"],
                           leftovers=[n for n in claude.entries if n.startswith(".hm")])
# 4d. Ancestor replacement in mid-flight: once the temp exists, ~/.claude is moved away and a decoy tree takes its name with
# same-named entries (stage, temp, settings.json) carrying a foreign entry. Every ACL operation and the publication stay on
# the descriptors: the decoy keeps its entries and ACLs, the real directory gets the stripped file, nothing by path.
SWAP = {"armed": True}
def swap_get(fd):
    n = fs.fds[fd][0]
    if SWAP.get("armed") and n.kind == "f" and n.name.startswith(".hm."):
        SWAP["armed"] = False
        home = node(H)
        orig = home.entries[".claude"]
        decoy = Node("d", 0o755)
        home.entries[".claude"], home.entries[".claude-moved"] = decoy, orig
        for sn in [k for k in orig.entries if k.startswith(".hm-stage.")]:
            ds = Node("d", 0o700)
            decoy.entries[sn] = ds
            dt = Node("f", 0o600, data=b"decoy temp")
            dt.acl = [FOREIGN]
            ds.entries[n.name] = dt
        dset = Node("f", 0o600, data=b"decoy settings")
        dset.acl = [FOREIGN]
        decoy.entries["settings.json"] = dset
        SWAP.update(orig=orig, decoy=decoy)
    return fake_get(fd)
node(C + "/settings.json").data = bytearray(b"{}\n")
claude.inherit = [FOREIGN]
ns["_darwin_acl_get_fd"] = swap_get
mark()
r = run("settings", H, HOOKP)
ns["_darwin_acl_get_fd"] = fake_get
decoy, orig = SWAP.get("decoy"), SWAP.get("orig")
def tree_of(d):
    return {k: [v.acl, bytes(v.data).decode()] if v.kind == "f" else tree_of(v) for k, v in sorted(d.entries.items())}
R["swap"] = dict(r, swapped=decoy is not None, decoy=tree_of(decoy) if decoy else None,
                 published=[orig.entries["settings.json"].acl, "skill-decision-hook.mjs" in bytes(orig.entries["settings.json"].data).decode()] if orig else None,
                 leftovers=[n for n in orig.entries if n.startswith(".hm")] if orig else None, exposed=exposed(), **clean())
if orig is not None:
    node(H).entries[".claude"] = orig
    del node(H).entries[".claude-moved"]
claude.acl, claude.inherit = [], []
# 5. memory_vec.py (0644): patched under dir_fd, the original kept as .bak (one link each), mode kept; a re-run needs nothing.
mv_text = b"from pathlib import Path\nMEM = Path.home() / \".claude\" / \"projects\" / \"C--Users-someone\" / \"memory\"\n"
mk(C + "/scripts/memory_vec.py", "f", 0o644, mv_text)
mark()
r = run("memvec", H)
m2, mb = node(C + "/scripts/memory_vec.py"), node(C + "/scripts/memory_vec.py.bak")
R["memvec1"] = dict(r, patched="CLAUDE_MEMORY_DIR" in bytes(m2.data).decode(), mode=m2.mode, links=m2.nlink,
                    bak=bytes(mb.data).decode() if mb else None, bakLinks=mb.nlink if mb else None, **clean())
R["memvec2"] = run("memvec", H)
# 6. The model: mock install under dir_fd (stage made private on its descriptor, every staged file stripped while EMPTY —
# FORCE gives each a foreign entry at birth), a foreign config.json kept as .bak; models-ok accepts the result and refuses a
# foreign ACL entry or 0644; a real download streams curl stdout into the stage descriptor; a tampered body is never placed.
onnx = G + "/onnx"
mk(onnx + "/config.json", "f", 0o644, b"foreign model config")
SPEC = ("\n".join("r/%s %s - -" % (n, n) for n in MODELS) + "\n").encode()
FORCE[0] = True
mark()
r = run("install-models", H, "0", "/mock", "https://hf.invalid", stdin=SPEC)
FORCE[0] = False
bak = node(onnx + "/config.json.bak")
staged = [e[1] for e in EVENTS if e[0] == "create" and e[2] in MODELS]
R["install"] = dict(r, placed={n: [bytes(node(onnx + "/" + n).data).decode(), node(onnx + "/" + n).mode, node(onnx + "/" + n).nlink, node(onnx + "/" + n).acl]
                               for n in MODELS if node(onnx + "/" + n)},
                    bak=bytes(bak.data).decode() if bak else None, stages=[n for n in node(onnx).entries if n.startswith(".hm-stage.")],
                    stagedOps=[before_payload(i) for i in staged], exposed=exposed(), **clean())
R["modelsOk"] = run("models-ok", H, "1", stdin=SPEC)["code"]
node(onnx + "/tokenizer.json").acl = [ace("user:other", "allow", "read")]
R["modelsOkAcl"] = run("models-ok", H, "1", stdin=SPEC)["code"]
node(onnx + "/tokenizer.json").acl = []
node(onnx + "/tokenizer.json").mode = 0o644
R["modelsOk644"] = run("models-ok", H, "1", stdin=SPEC)["code"]
node(onnx + "/tokenizer.json").mode = 0o600
body = b"real special tokens"
DOWNLOADS["https://hf.invalid/x/special_tokens_map.json"] = body
spec1 = ("x/special_tokens_map.json special_tokens_map.json %d %s\n" % (len(body), hashlib.sha256(body).hexdigest())).encode()
old = node(onnx + "/special_tokens_map.json")
mark()
r = run("install-models", H, "1", "-", "https://hf.invalid", stdin=spec1)
new = node(onnx + "/special_tokens_map.json")
R["download"] = dict(r, bytes=bytes(new.data).decode(), replaced=new is not old, mode=new.mode,
                     curl=[c for c in CALLS if c and c[0].endswith("curl")], stages=[n for n in node(onnx).entries if n.startswith(".hm-stage.")],
                     pathMutations=list(PATHMUT))
R["downloadOk"] = run("models-ok", H, "", stdin=spec1)["code"]
DOWNLOADS["https://hf.invalid/x/special_tokens_map.json"] = b"tampered bytes!"
spec2 = ("x/special_tokens_map.json special_tokens_map.json %d %s\n" % (15, hashlib.sha256(b"what we expect!").hexdigest())).encode()
r = run("install-models", H, "1", "-", "https://hf.invalid", stdin=spec2)
R["tampered"] = dict(r, same=node(onnx + "/special_tokens_map.json") is new, stages=[n for n in node(onnx).entries if n.startswith(".hm-stage.")])
# 7. write: the permit through dir_fd, 0600, one link.
r = run("write", H, ".ai-driverpack", "local-decision.json", "600", stdin=b"{\"ready\": true}\n")
pm = node(H + "/.ai-driverpack/local-decision.json")
R["write"] = dict(r, bytes=bytes(pm.data).decode() if pm else None, mode=pm.mode if pm else None)
# 8. bootstrap-dirs (shell step 4) on a fresh profile whose $HOME hands a read entry down: ancestors are created 0700 and
# keep the (read-only) entry, every private directory is created 0700 and stripped on its descriptor — all by dir_fd.
H2 = "/Users/carol"
home2 = mk(H2, mode=0o755)
home2.acl = [ace("group:everyone", "deny", "delete")]
home2.inherit = [ace("user:bob", "allow", "read,list,search", "inherited", "file_inherit", "directory_inherit")]
mark()
r = run("bootstrap-dirs", H2)
plan = [rel for rel, _ in ns["DIR_PLAN"]]
R["boot"] = dict(r, dirs={rel: [node(H2 + "/" + rel).mode, node(H2 + "/" + rel).acl] if node(H2 + "/" + rel) else None for rel in plan}, **clean())
mark()
r = run("bootstrap-dirs", H2)
R["bootAgain"] = dict(r, made=[e for e in EVENTS if e[0] == "mkdir"])
R["checkOk"] = run("check-dirs", H2, "1")["code"]
g2 = node(H2 + "/.claude/memory-graph")
g2.mode, g2.acl = 0o755, [ace("group:staff", "allow", "read")]           # a first-release memory-graph: safe to repair
R["checkBefore"] = [run("check-dirs", H2, "")["code"], run("check-dirs", H2, "1")["code"], g2.mode]
mark()
r = run("bootstrap-dirs", H2)
R["bootRepair"] = dict(r, mode=g2.mode, acl=g2.acl, **clean())
g2.mode = 0o775                                                          # writable for the group: never repaired
R["boot775"] = dict(run("bootstrap-dirs", H2), mode=g2.mode)
g2.mode = 0o700
c2 = node(H2 + "/.claude/memory-graph/cache")
c2.mode = 0o755                                                          # an existing private dir must be private already
R["bootCache755"] = dict(run("bootstrap-dirs", H2), mode=c2.mode)
c2.mode = 0o700
node(H2 + "/.claude").acl = [ace("group:staff", "allow", "list,add_file")]
R["bootAncestorWrite"] = run("bootstrap-dirs", H2)["code"]
node(H2 + "/.claude").acl = []
# 9. Step 3 read-only checks through the descriptors: hook-registered, permit-ready, privacy-ready.
cmd = "node \"" + HOOKP + "\""
def settings_with(timeout, command=cmd):
    node(C + "/settings.json").data = bytearray(json.dumps({"hooks": {"UserPromptSubmit": [{"hooks": [{"type": "command", "command": command, "timeout": timeout}]}]}}).encode())
settings_with(1)
mark()
R["hookReg"] = {"ok": run("hook-registered", H, HOOKP)["code"]}
settings_with(2)
R["hookReg"]["timeout2"] = run("hook-registered", H, HOOKP)["code"]
settings_with(1, "node \"/elsewhere/skill-decision-hook.mjs\"")
R["hookReg"]["otherPath"] = run("hook-registered", H, HOOKP)["code"]
node(C + "/settings.json").data = bytearray(b"{nope")
R["hookReg"]["badJson"] = run("hook-registered", H, HOOKP)["code"]
settings_with(1)
R["hookReg"].update(clean())
def permit(obj):
    node(H + "/.ai-driverpack/local-decision.json").data = bytearray(json.dumps(obj).encode())
permit({"ready": True, "onnxReady": True, "hookRegistered": True, "mock": True})
R["permit"] = {"mockOk": run("permit-ready", H, "1")["code"], "mockOutside": run("permit-ready", H, "")["code"]}
permit({"ready": True, "onnxReady": True, "hookRegistered": True, "mock": False})
R["permit"]["real"] = run("permit-ready", H, "")["code"]
permit({"ready": False, "onnxReady": True, "hookRegistered": True, "mock": False})
R["permit"]["notReady"] = run("permit-ready", H, "")["code"]
permit({"ready": True, "onnxReady": True, "hookRegistered": True, "mock": True})
mark()
R["privacy"] = {"ready": run("privacy-ready", H, "1")["code"]}
R["privacy"].update(clean())
cf = node(G + "/cache/notes_vectors_0123456789abcdef.json")
cf.acl = [ace("group:staff", "allow", "readattr")]
R["privacy"]["cacheAcl"] = run("privacy-ready", H, "1")["code"]
cf.acl = []
pmn = node(H + "/.ai-driverpack/local-decision.json")
node(G + "/ipc").entries["peer"] = pmn
pmn.nlink += 1
R["privacy"]["permitLinked"] = run("privacy-ready", H, "1")["code"]
del node(G + "/ipc").entries["peer"]
pmn.nlink -= 1
mk(G + "/skills_router_server.json", "f", 0o600, b"{}")
R["privacy"]["legacy"] = run("privacy-ready", H, "1")["code"]
del node(G).entries["skills_router_server.json"]
R["privacy"]["noPyTxt"] = run("privacy-ready", H, "")["code"]
R["privacy"]["again"] = run("privacy-ready", H, "1")["code"]
print(json.dumps(R))
`;
// A stand-in POSIX_PY for the shell run made to believe it is on macOS: answers the dir_fd probe, records each LD_DIRFD_PY
// operation and writes only what that very operation would write (write: stdin to <home>/<rel>/<name>).
const FAKE_POSIX_PY = [
  '#!/bin/sh',
  'case "$*" in *supports_dir_fd*) exit 0 ;; esac',
  'echo "$4" >> "$HM_T_OPS"',
  'case "$4" in',
  '  check-dirs) exit 0 ;;',
  '  bootstrap-dirs) mkdir -p "$5/.claude/hooks" "$5/.claude/scripts" "$5/.claude/memory-graph/onnx" "$5/.claude/memory-graph/cache" "$5/.ai-driverpack/owned"; exit 0 ;;',
  '  models-ok) cat > /dev/null; exit 1 ;;',
  '  install-models) cat > /dev/null; echo "  модель: (stand-in) all five placed"; exit 0 ;;',
  '  write) cat > "$5/$6/$7"; exit 0 ;;',
  '  memvec) echo "исправлен (stand-in)"; exit 0 ;;',
  '  settings) echo "stand-in: hook written"; exit 0 ;;',
  'esac',
  'exit 0', ''].join('\n');
// The router on «macOS»: os.name posix, sys.platform darwin, descriptor-bound _darwin_acl_get_fd / _darwin_acl_clear_fd
// fakes keyed by the open fd's inode (so an ACL follows the inode, never a pathname); `inherit` gives every newly created
// temp file an inherited foreign allow entry at birth that must be cleared on the 0-byte fd BEFORE any payload write.
const ROUTER_DARWIN_HARNESS = [
  'import types',
  'REAL = os',
  'ACL, STRIPPED, EXPOSED = {}, set(), []',
  'DIR_FDS, NEXT_DFD = {}, [90000]',
  'FLAGS = {"inherit": False, "sticky": False, "lsfail": False}',
  'CLEARS = []',
  'def _fd_ino(fd):',
  '    return DIR_FDS[fd].st_ino if fd in DIR_FDS else REAL.fstat(fd).st_ino',
  'def _to_acl_line(s):',
  '    if s == "nonsense": return "nonsense"',
  '    parts = s.split()',
  '    who, rest = parts[0], parts[1:]',
  '    inh = "inherited" in rest',
  '    rest = [x for x in rest if x != "inherited"]',
  '    act, perms = rest[0], rest[1]',
  '    kind, name = who.split(":", 1)',
  '    uid = "0" if name == "alice" else ("20" if kind == "group" else "502")',
  '    act_tok = act + (",inherited" if inh else "")',
  '    return "%s:UUUU-%s:%s:%s:%s:%s" % (kind, name, name, uid, act_tok, perms)',
  'def fake_get_fd(fd):',
  '    if FLAGS["lsfail"]: return None',
  '    ino = _fd_ino(fd)',
  '    lines = ACL.get(ino, [])',
  '    if not lines: return ""',
  '    return "!#acl 1\\n" + "\\n".join(_to_acl_line(x) for x in lines) + "\\n"',
  'def fake_clear_fd(fd):',
  '    ino = _fd_ino(fd); CLEARS.append(ino)',
  '    if FLAGS["sticky"]: return False',
  '    ACL.pop(ino, None); STRIPPED.add(ino); return True',
  'sys.modules["pwd"] = types.SimpleNamespace(getpwuid=lambda uid: types.SimpleNamespace(pw_name="alice"))',
  'class P:',
  '    name = "posix"',
  '    def __getattr__(self, k): return getattr(REAL, k)',
  '    def getuid(self): return 0',
  '    def geteuid(self): return 0',
  '    def fchmod(self, fd, mode): pass',
  '    def open(self, p, flags, *a, **kw):',
  '        if REAL.path.isdir(p):',
  '            NEXT_DFD[0] += 1; fd = NEXT_DFD[0]; DIR_FDS[fd] = REAL.lstat(p); return fd',
  '        fd = REAL.open(p, flags, *a, **kw)',
  '        if (flags & REAL.O_CREAT) and FLAGS["inherit"]:',
  '            ino = REAL.fstat(fd).st_ino',
  '            if ino not in STRIPPED: ACL[ino] = ["user:bob inherited allow read"]',
  '        return fd',
  '    def close(self, fd):',
  '        if fd in DIR_FDS: DIR_FDS.pop(fd, None); return',
  '        return REAL.close(fd)',
  '    def write(self, fd, data):',
  '        ino = _fd_ino(fd)',
  '        if ACL.get(ino): EXPOSED.append(ino)',
  '        return REAL.write(fd, data)',
  '    def mkdir(self, p, mode=0o777, *a, **kw):',
  '        REAL.mkdir(p, mode, *a, **kw)',
  '        if FLAGS["inherit"]: ACL[REAL.lstat(p).st_ino] = ["user:bob inherited allow read"]',
  '    def lstat(self, p):',
  '        st = REAL.lstat(p)',
  '        mode = (stat.S_IFDIR | 0o700) if stat.S_ISDIR(st.st_mode) else (stat.S_IFREG | 0o600)',
  '        return types.SimpleNamespace(st_mode=mode, st_ino=st.st_ino, st_dev=st.st_dev, st_nlink=st.st_nlink, st_uid=0, st_size=st.st_size,',
  '                                     st_mtime=st.st_mtime, st_mtime_ns=st.st_mtime_ns, st_reparse_tag=0)',
  'r.os = P()',
  'r.sys = types.SimpleNamespace(platform="darwin")',
  'r._darwin_acl_get_fd = fake_get_fd',
  'r._darwin_acl_clear_fd = fake_clear_fd',
  'ino = lambda p: REAL.lstat(p).st_ino',
  ''].join('\n');
const serveAsync = (sandbox, routerPath, extra = {}) => runAsync(needPython(), ['-I', '-c',
  'import importlib.util, sys\nspec = importlib.util.spec_from_file_location("router", sys.argv[1]); r = importlib.util.module_from_spec(spec); spec.loader.exec_module(r)\n' + SERVE_HARNESS,
  routerPath], { cwd: sandbox.paths.root, env: { ...routerEnv(sandbox, extra), SKILL_ROUTER_NO_DAEMON: undefined }, killMs: 90000 });

// ---- T5.security.readiness / unstop helpers: verify scripts and two blocks of src/main.js ------------------------------
const VERIFY_PS1 = path.join(ROOT, 'scripts', 'windows', 'verify.ps1');
const VERIFY_SH = path.join(ROOT, 'scripts', 'macos', 'verify.sh');
const MAIN_JS = path.join(ROOT, 'src', 'main.js');
const MODEL_BYTES = { 'model_quantized.onnx': 118308126, 'tokenizer.json': 17082913, 'config.json': 673, 'tokenizer_config.json': 496, 'special_tokens_map.json': 280 };
// main.js needs Electron and cannot be required: the block between «// >>> <tag>» and «// <<< <tag>» is evaluated in a
// VM with the real fs/path (and whatever else the block names) — the same text the app runs.
function mainBlock(tag, globals, tail) {
  const src = fs.readFileSync(MAIN_JS, 'utf8');
  const a = src.indexOf('// >>> ' + tag);
  const b = src.indexOf('// <<< ' + tag);
  assert.ok(a >= 0 && b > a, 'main.js block «' + tag + '» not found');
  const ctx = require('vm').createContext({ fs, path, require, console, setTimeout, clearTimeout, Buffer, ...globals });
  return require('vm').runInContext(src.slice(a, b) + '\n' + tail, ctx);
}
const mainReadiness = (home, env) => mainBlock('local-decision readiness', { process: { env, platform: process.platform } },
  `localDecisionReadiness(${JSON.stringify(home)}, ${process.platform === 'win32'}, process.env)`);
// A local-decision install laid out by hand: router, hook, five model files, settings.json with the hook, permit.
function seedLdInstall(sandbox, { ready = true, onnxReady = true, hookRegistered = true, mock = true, hook = true, timeout = 1, realSizes = false } = {}) {
  const home = sandbox.paths.userProfile;
  const ch = path.join(home, '.claude');
  const pack = path.join(home, '.ai-driverpack');
  write(path.join(ch, 'scripts', 'skill_decision_router.py'), fs.readFileSync(ROUTER));
  write(path.join(ch, 'hooks', 'skill-decision-hook.mjs'), fs.readFileSync(HOOK));
  const onnx = path.join(ch, 'memory-graph', 'onnx');
  fakeModel(onnx);
  if (realSizes) for (const [f, n] of Object.entries(MODEL_BYTES)) fs.truncateSync(path.join(onnx, f), n);
  const fwd = path.join(ch, 'hooks', 'skill-decision-hook.mjs').replace(/\\/g, '/');
  const settings = { model: 'x', hooks: { UserPromptSubmit: [{ hooks: [{ type: 'command', command: 'echo "[x]" {y}' }] }] } };
  if (hook) settings.hooks.UserPromptSubmit.push({ hooks: [{ type: 'command', command: `node "${fwd}"`, timeout }] });
  write(path.join(ch, 'settings.json'), JSON.stringify(settings, null, 2) + '\n');
  write(path.join(pack, 'local-decision.json'), JSON.stringify({ component: 'local-decision', version: '1.0.0', model: 'm@r', python: '',
    ready, onnxReady, hookRegistered, mock, installedAt: '2026-11-15T00:00:00Z' }, null, 2) + '\n');
  return { home, ch, pack, onnx };
}
// The venv and cache of a real (non-mock) install, for both layouts (Windows Scripts\ + Lib\, macOS bin/ + lib/python3.x/).
function seedLdRuntime({ ch, pack }, sid, { packages = ['onnxruntime', 'tokenizers', 'numpy'], cache = true } = {}) {
  const venv = path.join(pack, 'decision-venv');
  write(path.join(venv, 'Scripts', 'python.exe'), 'MZ');
  write(path.join(venv, 'bin', 'python'), '#!python');
  write(path.join(venv, '.hm-ready'), 'onnxruntime tokenizers numpy\n');
  for (const p of packages) {
    write(path.join(venv, 'Lib', 'site-packages', p, '__init__.py'), '');
    write(path.join(venv, 'lib', 'python3.12', 'site-packages', p, '__init__.py'), '');
  }
  if (cache) write(path.join(ch, 'memory-graph', 'cache', 'skills_router_meta_' + sid + '.json'), '{}');
}
const ldVerdict = out => (String(out || '').match(/^CHECK (ok|fail|skip) Decision-модель ONNX/m) || [])[1] || 'none';
function runVerifyPs1(sandbox, extra = {}) {
  const ps = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  const env = { ...sandbox.env, HM_TEST_SANDBOX: '1', HM_SELECTED: 'local-decision', HM_DRY_RUN: '1', ...extra };
  const r = spawnSync(ps, ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command',
    "[Console]::OutputEncoding=[System.Text.Encoding]::UTF8; & '" + VERIFY_PS1.replace(/'/g, "''") + "'"],
  { cwd: sandbox.paths.root, env, encoding: 'utf8', timeout: SLOW, windowsHide: true });
  assert.ifError(r.error);
  return r;
}
function runVerifySh(sandbox, bash, extra = {}) {
  const env = { ...sandbox.env, HOME: sandbox.paths.userProfile, HM_TEST_SANDBOX: '1', HM_SELECTED: 'local-decision', HM_DRY_RUN: '1', ...extra };
  const r = spawnSync(bash, [VERIFY_SH.replace(/\\/g, '/')], { cwd: sandbox.paths.root, env, encoding: 'utf8', timeout: SLOW, windowsHide: true });
  assert.ifError(r.error);
  return r;
}

function getLocalDecisionTests() {
  const tests = [];
  const add = (id, name, fn) => tests.push({ id, tier: 5, featureId: 'F13,F16', name, fn: () => withSandbox(id, fn) });
  const winOnly = fn => sandbox => process.platform === 'win32' ? fn(sandbox) : { skipped: 'windows only' };

  add('T5.router.gate', 'Router stage 0: acknowledgements and bare slash commands give no_skill at once', sandbox => {
    for (const q of ['ок, продолжай', 'thanks', 'نعم', '/compact']) {
      const r = runRouter(sandbox, ['route', '--query', q]);
      assert.equal(r.status, 0, r.stderr);
      assert.equal(r.json.ok, true);
      assert.equal(r.json.no_skill, true, q);
      assert.deepEqual([r.json.skills, r.json.memory], [[], []]);
    }
  });
  add('T5.router.route', 'Router stage 1: SKILL.md triggers route, «НЕ X→Y» redirects, a negated mention is not a request', sandbox => {
    seedSkills(claudeOf(sandbox));
    const route = q => { const r = runRouter(sandbox, ['route', '--lexical', '--query', q]); assert.equal(r.status, 0, r.stderr); return r.json; };
    assert.equal(route('вырежи паузы из видео').skills[0], 'video-editor');
    assert.equal(route('нужна AI-генерация видео, вырежи паузы потом').skills[0], 'video-generation');
    assert.equal(route('нужна AI-генерация видео, а не монтаж').skills[0], 'video-generation');
    const pdf = route('вытащи текст из pdf');
    assert.equal(pdf.skills[0], 'pdf-tools');
    assert.equal(pdf.mode, 'bm25-fallback');
    assert.ok(pdf.top_skills[0].prob > 0 && pdf.top_skills[0].prob <= 1);
    assert.ok(isInside(claudeOf(sandbox), pdf.top_skills[0].path));
    // Pass-2 P1-01/P1-05: the lexical cache lives in the private memory-graph/cache directory, one file per store.
    const meta = path.join(claudeOf(sandbox), 'memory-graph', 'cache', 'skills_router_meta_' + storeOf(sandbox).sid + '.json');
    assert.ok(fs.existsSync(meta), 'lexical cache written (private, store-namespaced): ' + meta);
    assert.ok(!fs.existsSync(path.join(claudeOf(sandbox), 'memory-graph', 'skills_router_meta.json')), 'no shared legacy cache next to the memory graph');
  });
  add('T5.router.memory', 'Router memory gate returns the current note and never the superseded one', sandbox => {
    seedSkills(claudeOf(sandbox));
    seedNotes(claudeOf(sandbox));
    write(path.join(sandbox.env.AI_MEMORY_HOME, 'notes', 'vpn.md'), '---\ntitle: OAuth login fails behind VPN TUN mode\n---\nUse system proxy.\n');
    const r = runRouter(sandbox, ['route', '--lexical', '--query', 'remind me the deploy checklist for the staging server']);
    assert.equal(r.json.need_memory, true, JSON.stringify(r.json));
    assert.equal(r.json.memory[0], 'deploy-new.md');
    assert.ok(!r.json.memory.includes('deploy-old.md'));
    const vpn = runRouter(sandbox, ['route', '--lexical', '--query', 'remember why OAuth login fails behind the VPN']);
    assert.ok(vpn.json.memory_hits.some(h => isInside(sandbox.env.AI_MEMORY_HOME, h.path)), JSON.stringify(vpn.json));
  });
  add('T5.router.decide', 'Router decide: calibrated probabilities over options, stdin JSON contract', sandbox => {
    const r = runRouter(sandbox, ['decide', '--lexical'], JSON.stringify({ text: 'the app crashes with an exception on start', labels: ['bug', 'feature', 'docs'] }));
    assert.equal(r.json.ok, true);
    assert.equal(r.json.best_guess, 'bug');
    const sum = Object.values(r.json.probabilities).reduce((a, b) => a + b, 0);
    assert.ok(Math.abs(sum - 1) < 0.01, 'probabilities sum to 1: ' + sum);
    const opts = runRouter(sandbox, ['decide', '--lexical'], JSON.stringify({ query: 'нужна презентация',
      options: [{ id: 'slides', label: 'Слайды', description: 'презентация, слайды, дек' }, { id: 'pdf', label: 'PDF', description: 'текст из pdf' }] }));
    assert.equal(opts.json.best_guess, 'slides');
  });
  add('T5.router.degrade', 'Broken ONNX model: router degrades to bm25 without a traceback; selftest passes', sandbox => {
    seedSkills(claudeOf(sandbox));
    fakeModel(path.join(claudeOf(sandbox), 'memory-graph', 'onnx'));
    const r = runRouter(sandbox, ['route', '--query', 'вырежи паузы из видео']);
    assert.equal(r.status, 0, r.stderr);
    assert.equal(r.json.ok, true);
    assert.equal(r.json.mode, 'bm25-fallback');
    assert.ok(r.json.degraded, 'reason of the degradation is reported');
    assert.equal(r.json.skills[0], 'video-editor');
    const self = runRouter(sandbox, ['selftest']);
    assert.equal(self.status, 0, self.stdout + self.stderr);
    assert.equal(self.json.ok, true);
    return { degraded: r.json.degraded, selftest: self.json.checks };
  });
  add('T5.hook.silent', 'Hook stays silent (exit 0, no output) without permit, without router and for a personal router', sandbox => {
    deployHook(sandbox, { permit: false });
    seedSkills(claudeOf(sandbox));
    let r = runHook(sandbox, 'вырежи паузы из видео');
    assert.equal(r.status, 0);
    assert.equal(r.stdout, '');
    deployHook(sandbox, { router: true });
    write(path.join(claudeOf(sandbox), 'hooks', 'skill-router-hook.py'), '# personal router\n');
    r = runHook(sandbox, 'вырежи паузы из видео');
    assert.equal([r.status, r.stdout].join('|'), '0|');
    fs.rmSync(path.join(claudeOf(sandbox), 'hooks', 'skill-router-hook.py'));
    fs.rmSync(path.join(claudeOf(sandbox), 'scripts'), { recursive: true });
    r = runHook(sandbox, 'вырежи паузы из видео', { SKILL_HOOK_HARD_STOP_MS: '', SKILL_HOOK_ROUTER_TIMEOUT_MS: '' });
    assert.equal([r.status, r.stdout].join('|'), '0|');
    r = runHook(sandbox, '/compact');
    assert.equal([r.status, r.stdout].join('|'), '0|');
  });
  add('T5.hook.context', 'Hook hands Claude Code a compact additionalContext with the recommended skill', sandbox => {
    seedSkills(claudeOf(sandbox));
    deployHook(sandbox);
    const r = runHook(sandbox, 'вырежи паузы из видео');
    assert.equal(r.status, 0, r.stderr);
    const out = JSON.parse(r.stdout);
    assert.equal(out.hookSpecificOutput.hookEventName, 'UserPromptSubmit');
    assert.match(out.hookSpecificOutput.additionalContext, /^\[Local Decision Router\] Recommended skills: video-editor/);
    assert.match(out.hookSpecificOutput.additionalContext, /read SKILL\.md first/);
    assert.ok(out.hookSpecificOutput.additionalContext.length <= 1600);
    return { ms: Math.round(r.ms) };
  });
  add('T5.runtime.router', 'ai-decide: isolated store never reaches ~/.claude; with CLAUDE_HOME route and classify use the router', sandbox => {
    seedSkills(claudeOf(sandbox));
    write(path.join(claudeOf(sandbox), 'scripts', 'skill_decision_router.py'), fs.readFileSync(ROUTER));
    fakeModel(path.join(claudeOf(sandbox), 'memory-graph', 'onnx'));
    const node = (args, extra = {}) => {
      const r = spawnSync(process.execPath, [RUNTIME, ...args], { cwd: sandbox.paths.root, encoding: 'utf8', timeout: SLOW, windowsHide: true,
        env: { ...sandbox.env, SKILL_ROUTER_NO_DAEMON: '1', ...extra } });
      assert.ifError(r.error);
      return { ...r, json: JSON.parse(r.stdout) };
    };
    const isolated = node(['route', 'вырежи паузы из видео']);
    assert.equal(isolated.status, 1);
    assert.equal(isolated.json.available, false, 'AI_MEMORY_HOME without CLAUDE_HOME must not look at any ~/.claude');
    assert.equal(node(['stats']).json.decisionRouter.installed, false);
    const env = { CLAUDE_HOME: claudeOf(sandbox) };
    // The router is used only while the component is enabled: permit next to the sandbox CLAUDE_HOME (audit P2-04).
    write(path.join(sandbox.paths.userProfile, '.ai-driverpack', 'local-decision.json'), '{"component": "local-decision"}\n');
    const routed = node(['route', 'вырежи паузы из видео'], env);
    assert.equal(routed.status, 0, routed.stderr);
    assert.equal(routed.json.skills[0], 'video-editor');
    assert.equal(routed.json.mode, 'bm25-fallback');
    const lexical = node(['classify', 'crash error exception', '--labels', 'bug,feature,docs'], env);
    assert.equal(lexical.json.engine, 'local-system-one-v1', 'a lexical signal never goes to the router');
    const viaRouter = node(['classify', 'erreur au démarrage', '--labels', 'bug,feature,docs'], env);
    assert.equal(viaRouter.json.choice, 'bug', JSON.stringify(viaRouter.json));
    assert.notEqual(viaRouter.json.engine, 'local-system-one-v1');
    const yesno = node(['yesno', 'erreur au démarrage'], env);
    assert.equal(yesno.json.engine, 'local-system-one-v1', 'yes/no never goes to embeddings');
  });
  add('T5.ps1.dryrun', 'local-decision.ps1: HM_DRY_RUN prints the plan and writes nothing', winOnly(sandbox => {
    const r = runPs1(sandbox, {}, { dry: true });
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.match(r.stdout, /\[dry-run\] WOULD/);
    assert.deepEqual(scriptTree(sandbox.paths.userProfile), []);
  }));
  add('T5.ps1.guard', 'local-decision.ps1: a personal skill-router-hook.py means exit 120 before any write; test mode refuses a profile outside the sandbox', winOnly(sandbox => {
    const ch = claudeOf(sandbox);
    write(path.join(ch, 'hooks', 'skill-router-hook.py'), '# personal router\n');
    write(path.join(ch, 'settings.json'), '{\n  "model": "x"\n}\n');
    const before = scriptTree(sandbox.paths.userProfile);
    const mock = path.join(sandbox.paths.root, 'mock');
    fakeModel(mock);
    const r = runPs1(sandbox, { HM_DECISION_MOCK_ONNX_DIR: mock });
    assert.equal(r.status, 120, r.stdout + r.stderr);
    assert.deepEqual(scriptTree(sandbox.paths.userProfile), before);
    assert.equal(fs.readFileSync(path.join(ch, 'settings.json'), 'utf8'), '{\n  "model": "x"\n}\n');
    fs.rmSync(path.join(ch, 'hooks', 'skill-router-hook.py'));
    const narrow = path.join(sandbox.paths.root, 'narrow');
    fs.mkdirSync(narrow);
    const refused = runPs1(sandbox, { HM_DECISION_MOCK_ONNX_DIR: mock, HM_SANDBOX_DIR: narrow });
    assert.equal(refused.status, 1, refused.stdout);
    assert.ok(!fs.existsSync(path.join(ch, 'scripts')) && !fs.existsSync(path.join(sandbox.paths.userProfile, '.ai-driverpack')));
  }));
  add('T5.ps1.mock', 'local-decision.ps1 mock-ONNX install: files, settings.json hook once, foreign keys kept, rerun 120, repair idempotent', winOnly(sandbox => {
    const ch = claudeOf(sandbox);
    const original = JSON.stringify({ model: 'opus', env: { A: '1' }, permissions: { allow: ['Read'] }, hooks: {
      PreToolUse: [{ matcher: '*', hooks: [{ type: 'command', command: 'node guard.js' }] }],
      UserPromptSubmit: [{ hooks: [{ type: 'command', command: 'other-tool' }] }] } }, null, 2) + '\n';
    write(path.join(ch, 'settings.json'), original);
    write(path.join(ch, 'scripts', 'memory_vec.py'), 'from pathlib import Path\nMEM = Path.home() / ".claude" / "projects" / "C--Users-someone" / "memory"\n');
    const mock = path.join(sandbox.paths.root, 'mock');
    fakeModel(mock);
    const env = { HM_DECISION_MOCK_ONNX_DIR: mock };
    const first = runPs1(sandbox, env);
    assert.equal(first.status, 0, first.stdout + first.stderr);
    assert.deepEqual(fs.readFileSync(path.join(ch, 'scripts', 'skill_decision_router.py')), fs.readFileSync(ROUTER));
    assert.deepEqual(fs.readFileSync(path.join(ch, 'hooks', 'skill-decision-hook.mjs')), fs.readFileSync(HOOK));
    for (const f of MODEL_FILES) assert.deepEqual(fs.readFileSync(path.join(ch, 'memory-graph', 'onnx', f)), fs.readFileSync(path.join(mock, f)));
    const pack = path.join(sandbox.paths.userProfile, '.ai-driverpack');
    assert.equal(JSON.parse(fs.readFileSync(path.join(pack, 'local-decision.json'), 'utf8')).component, 'local-decision');
    assert.ok(fs.existsSync(path.join(pack, 'owned', 'local-decision')), 'model placed by the installer is marked as owned');
    assert.equal(fs.readFileSync(path.join(ch, 'settings.json.bak'), 'utf8'), original);
    const settings = JSON.parse(fs.readFileSync(path.join(ch, 'settings.json'), 'utf8'));
    assert.deepEqual(Object.keys(settings), ['model', 'env', 'permissions', 'hooks']);
    assert.deepEqual(settings.hooks.PreToolUse, JSON.parse(original).hooks.PreToolUse);
    assert.equal(settings.hooks.UserPromptSubmit[0].hooks[0].command, 'other-tool');
    const ours = ourHookGroups(settings);
    assert.equal(ours.length, 1);
    const fwd = path.join(ch, 'hooks', 'skill-decision-hook.mjs').replace(/\\/g, '/');
    // timeout 1 s: Claude Code's outer wall-clock bound over the hook's own 900 ms fuse (audit P2-02).
    assert.deepEqual(ours[0].hooks, [{ type: 'command', command: `node "${fwd}"`, timeout: 1 }]);
    const mv = fs.readFileSync(path.join(ch, 'scripts', 'memory_vec.py'), 'utf8');
    assert.ok(!mv.includes('C--Users-someone') && /CLAUDE_MEMORY_DIR/.test(mv), 'memory_vec.py patched');
    assert.match(fs.readFileSync(path.join(ch, 'scripts', 'memory_vec.py.bak'), 'utf8'), /C--Users-someone/);
    assert.match(first.stdout, /HM-RECEIPT path .*skill_decision_router\.py/);
    // Pass-2 P2-05: the permit records VERIFIED readiness — written after the hook registration (and the index build).
    const permitPath = path.join(pack, 'local-decision.json');
    const permit = JSON.parse(fs.readFileSync(permitPath, 'utf8'));
    assert.deepEqual([permit.ready, permit.onnxReady, permit.hookRegistered, permit.mock], [true, true, true, true], JSON.stringify(permit));
    // Pass-2 P1-01: ~/.ai-driverpack (permit, pinned python, owned marker) and the router cache carry a protected owner-only DACL.
    const sidsOf = acl => [...new Set(acl.rules.map(x => x.sid))].sort();
    const packAcl = winAcl(pack);
    assert.equal(packAcl.protected, true, 'inherited profile ACEs are cut off at ~/.ai-driverpack');
    assert.deepEqual(sidsOf(packAcl), [packAcl.me, 'S-1-5-18', 'S-1-5-32-544'].sort(), JSON.stringify(packAcl.rules));
    for (const p of [permitPath, path.join(pack, 'owned'), path.join(pack, 'owned', 'local-decision')]) {
      const a = winAcl(p);
      assert.deepEqual(sidsOf(a), sidsOf(packAcl), p + ': ' + JSON.stringify(a.rules));
      assert.ok(a.rules.every(x => x.allow), p + ': ' + JSON.stringify(a.rules));
    }
    const cacheAcl = winAcl(path.join(ch, 'memory-graph', 'cache'));
    assert.equal(cacheAcl.protected, true, 'router cache directory is private before the first build');
    assert.deepEqual(sidsOf(cacheAcl), sidsOf(packAcl));
    const again = runPs1(sandbox, env);
    assert.equal(again.status, 120, again.stdout + again.stderr);
    // Pass-2 P2-02: an older install registered the hook with timeout 2 — a plain re-run (no HM_REPAIR) normalizes it in place.
    const sp = path.join(ch, 'settings.json');
    const old = JSON.parse(fs.readFileSync(sp, 'utf8'));
    ourHookGroups(old)[0].hooks[0].timeout = 2;
    fs.writeFileSync(sp, JSON.stringify(old, null, 2) + '\n');
    const upgrade = runPs1(sandbox, env);
    assert.equal(upgrade.status, 0, 'timeout 2 is not «already installed»: ' + upgrade.stdout + upgrade.stderr);
    const upgraded = JSON.parse(fs.readFileSync(sp, 'utf8'));
    assert.equal(ourHookGroups(upgraded).length, 1, 'normalized in place, no second group');
    assert.deepEqual(ourHookGroups(upgraded)[0].hooks, [{ type: 'command', command: `node "${fwd}"`, timeout: 1 }]);
    assert.deepEqual(Object.keys(upgraded), Object.keys(old));
    assert.equal(upgraded.hooks.UserPromptSubmit.length, old.hooks.UserPromptSubmit.length);
    assert.equal(fs.readFileSync(path.join(ch, 'settings.json.bak'), 'utf8'), original, 'the backup of the original survives the normalization');
    assert.equal(runPs1(sandbox, env).status, 120, 'normalized install is complete again');
    // A partial install (the permit says «not ready») is never skipped on a re-run.
    fs.writeFileSync(permitPath, fs.readFileSync(permitPath, 'utf8').replace('"ready": true', '"ready": false'));
    const healed = runPs1(sandbox, env);
    assert.equal(healed.status, 0, 'partial install re-runs: ' + healed.stdout + healed.stderr);
    assert.equal(JSON.parse(fs.readFileSync(permitPath, 'utf8')).ready, true);
    const repair = runPs1(sandbox, { ...env, HM_REPAIR: 'config,local-decision' });
    assert.equal(repair.status, 0, repair.stdout + repair.stderr);
    assert.equal(ourHookGroups(JSON.parse(fs.readFileSync(path.join(ch, 'settings.json'), 'utf8'))).length, 1, 'repair does not duplicate the hook');
  }));
  add('T5.uninstall.plan', 'uninstall-targets: local-decision removes only managed artifacts, keeps memory and settings, sits in «Удалить всё»', sandbox => {
    const ut = require('../../src/uninstall-targets');
    const ux = require('../../src/uninstall-exec');
    const home = sandbox.paths.userProfile;
    for (const platform of ['win32', 'darwin']) {
      const plan = ut.uninstallTargets('local-decision', { platform, home });
      const P = platform === 'win32' ? path.win32 : path.posix;
      const byPath = p => plan.targets.find(t => t.path === p);
      assert.equal(byPath(P.join(home, '.ai-driverpack', 'local-decision.json')).bestEffort, undefined);
      assert.equal(byPath(P.join(home, '.claude', 'scripts', 'skill_decision_router.py')).bestEffort, true);
      assert.equal(byPath(P.join(home, '.claude', 'hooks', 'skill-decision-hook.mjs')).bestEffort, true);
      assert.equal(byPath(P.join(home, '.ai-driverpack', 'decision-venv')).type, 'dirtree');
      assert.ok(!plan.targets.some(t => /[\\/]onnx[\\/]/.test(String(t.path))), 'no owned marker: the model is not ours');
      for (const keep of [P.join(home, '.claude', 'projects'), P.join(home, '.ai-memory'), P.join(home, '.claude', 'settings.json')]) {
        assert.ok(plan.preserve.includes(keep), keep);
      }
      assert.ok(plan.targets.every(t => t.type !== 'dirtree' || !/\.claude/.test(t.path)), 'never a tree inside ~/.claude');
      // Private IPC of the warm server: only bestEffort files (never a tree or emptydir inside the protected ~/.claude).
      const ipc = plan.targets.filter(t => /[\\/]memory-graph[\\/]ipc[\\/]/.test(String(t.path)));
      assert.equal(ipc.length, 2, JSON.stringify(ipc));
      assert.ok(ipc.every(t => t.type === 'file' && t.bestEffort === true), JSON.stringify(ipc));
      // Pass-2 P1-01/P1-05: the four router caches of the default store live in the private memory-graph/cache directory.
      const cache = plan.targets.filter(t => /[\\/]memory-graph[\\/]cache[\\/]/.test(String(t.path)));
      assert.equal(cache.length, 4, JSON.stringify(cache));
      assert.ok(cache.every(t => t.type === 'file' && t.bestEffort === true), JSON.stringify(cache));
      assert.deepEqual(cache.map(t => P.basename(t.path).replace(/_[0-9a-f]{16}\./, '_<sid>.')).sort(),
        ['notes_vectors_<sid>.json', 'notes_vectors_<sid>.npz', 'skills_router_meta_<sid>.json', 'skills_router_vectors_<sid>.npz']);
      // Legacy shared caches of the first release are still cleaned up.
      for (const f of ['skills_router_vectors.npz', 'skills_router_meta.json', 'skills_router_server.json']) {
        assert.equal(byPath(P.join(home, '.claude', 'memory-graph', f)).bestEffort, true, f);
      }
    }
    // The listed state file and caches are exactly the ones the router uses for the default store (same store id recipe).
    const defaultStore = runRouter(sandbox, ['stats'], '', { CLAUDE_HOME: '', AI_MEMORY_HOME: '' }).json;
    const nativePlan = ut.uninstallTargets('local-decision', { platform: process.platform, home });
    assert.ok(nativePlan.targets.some(t => t.path === defaultStore.server_state), defaultStore.server_state + ' listed');
    const defaultMeta = path.join(home, '.claude', 'memory-graph', 'cache', 'skills_router_meta_' + defaultStore.store_id + '.json');
    assert.ok(nativePlan.targets.some(t => t.path === defaultMeta), defaultMeta + ' listed');
    const ids = ut.uninstallAllPlan({ platform: 'win32', home }).componentIds;
    assert.equal(ids[ids.indexOf('ai-memory') + 1], 'local-decision');
    // Executed with the real guard: our files outside ~/.claude go, ~/.claude stays (protected), nothing fails.
    const ch = path.join(home, '.claude');
    const pack = path.join(home, '.ai-driverpack');
    for (const f of [path.join(pack, 'local-decision.json'), path.join(pack, 'decision-python.txt'), path.join(pack, 'owned', 'local-decision'),
      path.join(pack, 'decision-venv', 'Scripts', 'python.exe'), path.join(ch, 'scripts', 'skill_decision_router.py'),
      path.join(ch, 'hooks', 'skill-decision-hook.mjs'), path.join(ch, 'settings.json'), path.join(ch, 'projects', 'p', 'memory', 'n.md'),
      path.join(home, '.ai-memory', 'notes', 'n.md')]) write(f, 'x');
    fakeModel(path.join(ch, 'memory-graph', 'onnx'));
    const plan = ut.uninstallTargets('local-decision', { platform: process.platform, home });
    assert.equal(plan.targets.filter(t => /[\\/]onnx[\\/]/.test(String(t.path))).length, MODEL_FILES.length, 'owned marker: model files listed');
    const opts = { home, platform: process.platform, extraProtected: plan.preserve };
    const results = plan.targets.map(t => {
      if (t.type === 'file') return t.onlyIfOwnerMarker ? ux.removeFileGated(t.path, opts, t.onlyIfOwnerMarker)
        : t.bestEffort ? ux.removeFileBestEffort(t.path, opts) : ux.removeFile(t.path, opts);
      if (t.type === 'emptydir') return ux.removeEmptyDir(t.path, opts);
      if (t.type === 'dirtree') return ux.removeDirTree(t.path, opts);
      return { status: 'skipped' };
    });
    assert.deepEqual(results.filter(r => r.status === 'failed'), []);
    for (const gone of ['local-decision.json', 'decision-python.txt', 'decision-venv', 'owned']) assert.ok(!fs.existsSync(path.join(pack, gone)), gone);
    for (const kept of [path.join(ch, 'settings.json'), path.join(ch, 'projects', 'p', 'memory', 'n.md'), path.join(home, '.ai-memory', 'notes', 'n.md')]) {
      assert.ok(fs.existsSync(kept), kept);
    }
    assert.equal(ux.verifyPostconditions(plan, opts, {}).ok, true);
    return { kept: results.filter(r => r.status === 'kept').length };
  });

  // ---- T5.security: regression tests for the Astra Track A audit (P1-01 … P2-06) ---------------------------------
  add('T5.security.ipc', 'P1-01/P1-05: IPC and cache directories owner-only (0700 / protected DACL, really inspected), files 0600 via exclusive temp with an explicit owner-only DACL, caches namespaced per store, a permissive directory refused by router and hook', async sandbox => {
    const rep = routerPy(sandbox, [
      'out = {}',
      'd = r._ensure_private_dir(r.ipc_dir()); out["ipc"] = d',
      'st_path = r.p_server_state(); r.atomic_write(st_path, json.dumps({"x": 1})); out["state"] = st_path',
      'out["dir_mode"] = stat.S_IMODE(os.stat(d).st_mode); out["file_mode"] = stat.S_IMODE(os.stat(st_path).st_mode)',
      'out["leftovers"] = [n for n in os.listdir(d) if ".tmp-" in n]',
      'out["private_ok"] = r.private_dir_ok(d); out["read_back"] = r.read_json(st_path)',
      'out["read_dir"] = r.read_json(d)',
      'big = os.path.join(d, "big.json"); open(big, "wb").write(b"7" * 70000); out["read_big"] = r.read_json(big, 65536)',
      // The lexical cache is written by Index.save() itself: private cache directory first, then an owner-only file.
      'i = r.Index().load(); i.dirty = True; i.save(); out["meta_path"] = r.p_meta(); out["meta_written"] = os.path.isfile(r.p_meta())',
      'out["meta_mode"] = stat.S_IMODE(os.stat(r.p_meta()).st_mode) if out["meta_written"] else None',
      'out["cache"] = r.cache_dir(); out["cache_mode"] = stat.S_IMODE(os.stat(r.cache_dir()).st_mode)',
      'out["cache_ok"] = r.private_dir_ok(r.cache_dir()); out["sid"] = r.store_id()',
      'out["caches"] = [r.p_meta(), r.p_skill_vecs(), r.p_note_vecs(), r.p_note_meta()]',
      'print(json.dumps(out))'].join('\n'));
    assert.deepEqual(rep.leftovers, [], 'no temp file left behind');
    assert.equal(rep.private_ok, true);
    assert.deepEqual(rep.read_back, { x: 1 });
    assert.equal(rep.read_dir, null, 'a directory is not read as JSON');
    assert.equal(rep.read_big, null, 'an oversized file is refused');
    assert.ok(path.basename(rep.state).startsWith('server_') && isInside(path.join(claudeOf(sandbox), 'memory-graph', 'ipc'), rep.state));
    // Every router cache sits in memory-graph/cache and carries the store id in its name (P1-05: no cache is shared).
    const cacheDir = path.join(claudeOf(sandbox), 'memory-graph', 'cache');
    assert.equal(path.resolve(rep.cache), path.resolve(cacheDir));
    assert.deepEqual(rep.caches.map(p => path.relative(cacheDir, p)), [`skills_router_meta_${rep.sid}.json`,
      `skills_router_vectors_${rep.sid}.npz`, `notes_vectors_${rep.sid}.npz`, `notes_vectors_${rep.sid}.json`]);
    assert.equal(rep.meta_written, true, 'Index.save() wrote the lexical cache');
    assert.equal(rep.cache_ok, true, 'cache directory is private');
    if (process.platform === 'win32') {
      const acl = winAcl(rep.ipc);
      assert.equal(acl.protected, true, 'inherited profile ACEs are cut off');
      const sids = [...new Set(acl.rules.map(x => x.sid))].sort();
      assert.deepEqual(sids, [acl.me, 'S-1-5-18', 'S-1-5-32-544'].sort(), 'only SYSTEM, Administrators and the current user: ' + sids.join(' '));
      assert.ok(acl.rules.every(x => x.allow && !x.inherited), JSON.stringify(acl.rules));
      // Files written by atomic_write carry their OWN protected owner-only DACL, wherever they are written.
      for (const p of [rep.state, rep.cache, rep.meta_path]) {
        const a = winAcl(p);
        assert.equal(a.protected, true, p + ': protected DACL');
        assert.deepEqual([...new Set(a.rules.map(x => x.sid))].sort(), sids, p + ': ' + JSON.stringify(a.rules));
        assert.ok(a.rules.every(x => x.allow && !x.inherited), p + ': ' + JSON.stringify(a.rules));
      }
    } else {
      assert.equal(rep.dir_mode, 0o700);
      assert.equal(rep.file_mode, 0o600);
      assert.equal(rep.cache_mode, 0o700, 'cache directory 0700');
      assert.equal(rep.meta_mode, 0o600, 'the lexical cache (note text, paths) is owner-only too');
    }
    // A permissive directory (plain mkdir, no _ensure_private_dir) is refused on BOTH platforms: on Windows the DACL is
    // really inspected (protected, only SYSTEM / Administrators / the current user), not assumed.
    const permDir = path.join(claudeOf(sandbox), 'memory-graph', 'permissive');
    fs.mkdirSync(permDir);
    if (process.platform !== 'win32') fs.chmodSync(permDir, 0o755);
    assert.deepEqual(routerPy(sandbox, `print(json.dumps({"ok": r.private_dir_ok(${JSON.stringify(permDir)})}))`), { ok: false }, 'permissive directory refused');
    assert.deepEqual(routerPy(sandbox, `print(json.dumps({"ok": r.private_dir_ok(${JSON.stringify(path.join(sandbox.paths.root, 'missing'))})}))`), { ok: false });
    // A link in place of the parent directory: nothing is written through it, the private directory is refused.
    const target = path.join(sandbox.paths.root, 'elsewhere');
    fs.mkdirSync(target);
    const linkDir = path.join(claudeOf(sandbox), 'memory-graph', 'linked');
    let linked = true;
    try { fs.symlinkSync(target, linkDir, process.platform === 'win32' ? 'junction' : 'dir'); } catch { linked = false; }
    if (linked) {
      const refused = routerPy(sandbox, [
        `d = ${JSON.stringify(linkDir)}`,
        'res = {}',
        'try:\n    r.atomic_write(os.path.join(d, "x.json"), "{}"); res["write"] = "written"\nexcept OSError:\n    res["write"] = "refused"',
        'try:\n    r._ensure_private_dir(d); res["dir"] = "accepted"\nexcept OSError:\n    res["dir"] = "refused"',
        'res["is_link"] = r._is_link(d)',
        'print(json.dumps(res))'].join('\n'));
      assert.deepEqual(refused, { write: 'refused', dir: 'refused', is_link: true });
      assert.deepEqual(fs.readdirSync(target), [], 'nothing reached the link target');
    }
    if (process.platform !== 'win32') {
      const fifo = routerPy(sandbox, 'p = os.path.join(r.ipc_dir(), "fifo.json"); os.mkfifo(p, 0o600); t = time.monotonic(); v = r.read_json(p)\n' +
        'print(json.dumps({"value": v, "ms": int((time.monotonic() - t) * 1000)}))');
      assert.equal(fifo.value, null, 'a FIFO is never opened for reading');
      assert.ok(fifo.ms < 1000, 'read_json returned at once: ' + fifo.ms);
    }
    // Hook and router client: a valid-looking state file in a PERMISSIVE ipc directory is never trusted — no connection.
    deployHook(sandbox, { router: false });
    const store = storeOf(sandbox);
    const srv = await fakeServer(() => ({ ok: true, no_skill: false, mode: 'onnx+bm25', store_id: store.sid,
      top_skills: [{ name: 'from-the-fake-server', prob: 0.9, description: 'x' }], memory_hits: [] }));
    // Functional check, not a timing one: generous limits so a busy machine cannot turn «refused» into «timed out».
    const roomy = { SKILL_HOOK_HARD_STOP_MS: '30000', SKILL_HOOK_SERVER_TIMEOUT_MS: '20000', SKILL_HOOK_DACL_TIMEOUT_MS: '20000' };
    try {
      const ipcDir = path.dirname(store.state);
      fs.rmSync(ipcDir, { recursive: true, force: true });
      fs.mkdirSync(ipcDir);
      if (process.platform !== 'win32') fs.chmodSync(ipcDir, 0o755);
      writeState(store.state, store, srv.port);
      const refused = await hookAsync(sandbox, 'вырежи паузы из видео', roomy);
      assert.equal([refused.status, refused.stdout].join('|'), '0|', refused.stderr);
      assert.equal(srv.requests.length, 0, 'permissive ipc directory: the hook does not connect');
      assert.deepEqual(routerPy(sandbox, 'print(json.dumps({"state": r.server_state()}))'), { state: null }, 'router client refuses the same state');
      // Control: the very same state file in a private directory is used — the refusal above came from the directory check.
      routerPy(sandbox, 'r._ensure_private_dir(r.ipc_dir()); print(json.dumps({"ok": r.private_dir_ok(r.ipc_dir())}))');
      const accepted = await hookAsync(sandbox, 'вырежи паузы из видео', roomy);
      assert.match(accepted.stdout, /from-the-fake-server/, 'control: private directory, state trusted: ' + accepted.stdout + accepted.stderr);
      assert.equal(srv.requests.length, 1);
    } finally { await srv.close(); }
    return { linkChecked: linked };
  });

  add('T5.security.daemon', 'P2-03/P1-05/P2-06 + pass-2: warm server — 0.45 s request deadline, 64 KB frame cap, foreign store and token refused, non-ASCII/odd tokens and deep JSON never kill it, gate on the warm path, exits on permit removal; stop waits for exit', async sandbox => {
    seedSkills(claudeOf(sandbox));
    seedNotes(claudeOf(sandbox));
    deployHook(sandbox);
    const routerCopy = path.join(claudeOf(sandbox), 'scripts', 'skill_decision_router.py');
    const permit = path.join(sandbox.paths.userProfile, '.ai-driverpack', 'local-decision.json');
    const store = storeOf(sandbox);
    const procs = [];
    const start = async () => {
      const proc = serveAsync(sandbox, routerCopy);
      procs.push(proc);
      assert.ok(await waitFor(() => fs.existsSync(store.state), 60000), 'server state written');
      return { proc, state: JSON.parse(fs.readFileSync(store.state, 'utf8')) };
    };
    try {
    const { proc, state } = await start();
    assert.equal(state.store_id, store.sid);
    const req = (o) => JSON.stringify({ token: state.token, store_id: store.sid, ...o }) + '\n';
    const ping = await tcpRequest(state.port, req({ op: 'ping' }));
    assert.equal(ping.reply && ping.reply.store_id, store.sid, JSON.stringify(ping));
    // Wrong store id or wrong token: dropped without an answer.
    const foreign = await tcpRequest(state.port, JSON.stringify({ token: state.token, store_id: '0000000000000000', op: 'ping' }) + '\n');
    assert.equal(foreign.reply, null, 'a client of another store gets nothing');
    const badToken = await tcpRequest(state.port, req({ op: 'ping', token: 'nope' }));
    assert.equal(badToken.reply, null);
    // Pass-2 (new P2): unauthenticated garbage never takes the server down. A non-ASCII token made hmac.compare_digest()
    // raise TypeError and JSON nested past the recursion limit raised RecursionError — both escaped the request handler.
    for (const token of ['токен-не-ascii-💥', 'ф'.repeat(32), 123, { a: 1 }, null, ['x']]) {
      const odd = await tcpRequest(state.port, JSON.stringify({ token, store_id: store.sid, op: 'ping' }) + '\n');
      assert.equal(odd.reply, null, 'odd token dropped: ' + JSON.stringify(token));
    }
    for (const deep of ['['.repeat(2500) + ']'.repeat(2500), '{"a":'.repeat(2500) + '1' + '}'.repeat(2500)]) {
      assert.ok(deep.length < 65536, 'below the frame cap: the parser itself must cope');
      const nested = await tcpRequest(state.port, deep + '\n');
      assert.equal(nested.reply, null, 'deeply nested JSON dropped');
    }
    const survived = await tcpRequest(state.port, req({ op: 'ping' }));
    assert.equal(survived.reply && survived.reply.ok, true, 'server alive after hostile tokens and deep JSON: ' + JSON.stringify(survived));
    assert.equal(routerPy(sandbox, 'print(json.dumps(r.REQUEST_DEADLINE_SEC))'), 0.45, 'absolute request deadline is 450 ms');
    // P2-06: «ok» goes through the conversational gate on the warm path too; the stub encoder would otherwise
    // return a memory hit for ANY prompt (control below).
    const ack = await tcpRequest(state.port, req({ op: 'route', prompt: 'ok', top: 3 }));
    assert.equal(ack.reply.mode, 'gate', JSON.stringify(ack.reply));
    assert.deepEqual(ack.reply.memory_hits, []);
    const control = await tcpRequest(state.port, req({ op: 'route', prompt: 'remind me the deploy checklist for the staging server', top: 3 }));
    assert.ok(control.reply.memory_hits.length > 0, 'control: the stub surfaces notes for a real request ' + JSON.stringify(control.reply));
    // Slow client: one byte every 150 ms, never a newline — dropped by the absolute deadline, the server keeps serving.
    const slow = tcpRequest(state.port, req({ op: 'ping' }).replace('\n', ''), { trickleMs: 150, timeoutMs: 8000 });
    await sleep(100);
    const behind = await tcpRequest(state.port, req({ op: 'ping' }), { timeoutMs: 8000 });
    const slowDone = await slow;
    assert.ok(!slowDone.timedOut && slowDone.ms < 2000, 'slow client cut off by the 450 ms deadline: ' + JSON.stringify(slowDone));
    assert.equal(behind.reply && behind.reply.ok, true, 'request queued behind the slow client is answered');
    assert.ok(behind.ms < 4500, 'and in bounded time: ' + Math.round(behind.ms));
    // Oversized frame (70 KB, no newline): dropped, server still alive.
    const big = await tcpRequest(state.port, 'x'.repeat(70000), { timeoutMs: 8000 });
    assert.equal(big.reply, null);
    assert.equal((await tcpRequest(state.port, req({ op: 'ping' }))).reply.ok, true, 'alive after an oversized frame');
    // stop: shutdown + wait until the state is gone and the process has exited.
    const stop = await routerAsync(sandbox, ['stop']);
    assert.equal(stop.json.stopped, true, stop.stdout + stop.stderr);
    assert.equal(stop.json.exited, true);
    const first = await proc;
    assert.equal(first.status, 0, first.stdout + first.stderr);
    assert.ok(!fs.existsSync(store.state), 'state removed on exit');
    // Uninstall: the permit goes, the server leaves on its own within a few accept ticks.
    const again = await start();
    fs.rmSync(permit);
    const t0 = performance.now();
    const second = await again.proc;
    const exitMs = performance.now() - t0;
    assert.ok(exitMs < 3000, 'server exited after the permit was removed: ' + Math.round(exitMs) + ' ms');
    assert.ok(!fs.existsSync(store.state));
    return { slowCutMs: Math.round(slowDone.ms), behindMs: Math.round(behind.ms), exitAfterPermitMs: Math.round(exitMs), secondExit: second.status };
    } finally { for (const p of procs) await reap(p); }
  });

  add('T5.security.store', 'P1-05: a client of store B never talks to the server of store A (hook and router client); tampered state or a foreign reply is ignored', async sandbox => {
    deployHook(sandbox, { router: false });
    const storeB = storeOf(sandbox);
    const memA = path.join(sandbox.paths.root, 'store-a');
    const storeA = storeOf(sandbox, { AI_MEMORY_HOME: memA });
    assert.notEqual(storeA.sid, storeB.sid, 'same CLAUDE_HOME, other AI_MEMORY_HOME — other store');
    assert.notEqual(storeA.state, storeB.state);
    let replyStore = storeA.sid;
    const roomy = { SKILL_HOOK_HARD_STOP_MS: '30000', SKILL_HOOK_SERVER_TIMEOUT_MS: '20000', SKILL_HOOK_DACL_TIMEOUT_MS: '20000' };
    const srv = await fakeServer(() => ({ ok: true, no_skill: false, mode: 'onnx+bm25', store_id: replyStore,
      top_skills: [{ name: 'store-a-secret', prob: 0.9, description: 'SECRET-OF-STORE-A' }], memory_hits: [] }));
    try {
      // 1. Only store A has a server: the hook of store B does not connect at all.
      writeState(storeA.state, storeA, srv.port);
      let r = await hookAsync(sandbox, 'вырежи паузы из видео', roomy);
      assert.equal([r.status, r.stdout].join('|'), '0|', r.stderr);
      assert.equal(srv.requests.length, 0, 'no connection to the server of another store');
      // 2. Positive control: store B's own server answers (the warm path works and would be visible).
      replyStore = storeB.sid;
      writeState(storeB.state, storeB, srv.port);
      r = await hookAsync(sandbox, 'вырежи паузы из видео', roomy);
      assert.match(r.stdout, /store-a-secret/, 'control: own store answer is used');
      assert.equal(srv.requests.at(-1).store_id, storeB.sid);
      assert.equal(srv.requests.at(-1).token, 'tok-' + storeB.sid);
      // 3. Tampered: B's file names store A — ignored before any connection.
      const before = srv.requests.length;
      writeState(storeB.state, storeB, srv.port, { store_id: storeA.sid });
      r = await hookAsync(sandbox, 'вырежи паузы из видео', roomy);
      assert.equal([r.status, r.stdout].join('|'), '0|');
      assert.equal(srv.requests.length, before, 'tampered state: no connection');
      // 4. A reply for another store is no reply.
      writeState(storeB.state, storeB, srv.port);
      replyStore = storeA.sid;
      r = await hookAsync(sandbox, 'вырежи паузы из видео', roomy);
      assert.equal([r.status, r.stdout].join('|'), '0|', 'foreign reply ignored');
      // Router client (python): the same rules.
      const rt = await routerAsync(sandbox, ['route', '--query', 'вырежи паузы из видео']);
      assert.ok(!/SECRET-OF-STORE-A/.test(rt.stdout) && rt.json && rt.json.ok === true && !rt.json.warm, rt.stdout);
      replyStore = storeB.sid;
      const own = await routerAsync(sandbox, ['route', '--query', 'вырежи паузы из видео']);
      assert.match(own.stdout, /SECRET-OF-STORE-A/, 'control: router client uses its own store server');
      // Lexical cache of store A is not reused by store B (and is by store A itself — control).
      seedSkills(claudeOf(sandbox));
      const meta = routerPy(sandbox, 'i = r.Index(); i.refresh_skills(); i.dirty = True; i.save(); print(json.dumps({"store": r.store_id(), "skills": len(i.skills)}))', { AI_MEMORY_HOME: memA });
      const loadCode = 'i = r.Index().load(); print(json.dumps({"skills": len(i.skills), "notes": len(i.notes)}))';
      assert.deepEqual(meta, { store: storeA.sid, skills: Object.keys(SKILLS).length });
      assert.deepEqual(routerPy(sandbox, loadCode, { AI_MEMORY_HOME: memA }), { skills: Object.keys(SKILLS).length, notes: 0 }, 'control: store A reads its cache');
      assert.deepEqual(routerPy(sandbox, loadCode), { skills: 0, notes: 0 }, 'cache written for store A is ignored by store B');
    } finally { await srv.close(); }
    return { storeA: storeA.sid, storeB: storeB.sid };
  });

  add('T5.security.hookio', 'P2-02: hook never blocks — stalled server, directory or FIFO at the state path: exit 0 within 900 ms end to end (Node start-up included)', async sandbox => {
    deployHook(sandbox, { router: false });
    const store = storeOf(sandbox);
    const srv = await fakeServer(() => null);   // accepts, never answers
    try {
      writeState(store.state, store, srv.port);
      const stalled = await hookAsync(sandbox, 'вырежи паузы из видео');
      assert.equal([stalled.status, stalled.stdout].join('|'), '0|', stalled.stderr);
      assert.equal(srv.requests.length, 1, 'the hook did reach the stalled server');
      // Pass-2: the guarantee is END-TO-END — measured from spawn() to exit, Node start-up included — not «< 2.5 s».
      assert.ok(stalled.ms <= 900, 'production limits: whole process done in ' + Math.round(stalled.ms) + ' ms');
      // Even with a 30 s server timeout the hard stop (800 ms budget counted from process start) ends the process.
      const fused = await hookAsync(sandbox, 'вырежи паузы из видео', { SKILL_HOOK_SERVER_TIMEOUT_MS: '30000' });
      assert.equal([fused.status, fused.stdout].join('|'), '0|');
      assert.ok(fused.ms <= 900, 'hard stop, end to end: ' + Math.round(fused.ms) + ' ms');
      fs.rmSync(store.state);
      fs.mkdirSync(store.state);
      const dir = await hookAsync(sandbox, 'вырежи паузы из видео');
      assert.equal([dir.status, dir.stdout].join('|'), '0|');
      assert.ok(dir.ms <= 900, 'directory in place of the state: ' + Math.round(dir.ms) + ' ms');
      fs.rmdirSync(store.state);
      let fifoMs = null;
      if (process.platform !== 'win32') {
        routerPy(sandbox, `os.mkfifo(${JSON.stringify(store.state)}, 0o600); print(json.dumps({"ok": True}))`);
        const fifo = await hookAsync(sandbox, 'вырежи паузы из видео');
        assert.equal([fifo.status, fifo.stdout].join('|'), '0|', 'a FIFO in place of the state file does not hang the hook');
        assert.ok(fifo.ms <= 900, 'fifo: ' + Math.round(fifo.ms) + ' ms');
        fifoMs = Math.round(fifo.ms);
      }
      return { stalledMs: Math.round(stalled.ms), fusedMs: Math.round(fused.ms), dirMs: Math.round(dir.ms), fifoMs };
    } finally { await srv.close(); }
  });

  add('T5.security.permit', 'P2-04: ai-decide uses the router only with the local-decision permit (or explicit AI_DECISION_ALLOW_UNMANAGED=1); AI_DRIVERPACK_HOME is honoured', sandbox => {
    seedSkills(claudeOf(sandbox));
    write(path.join(claudeOf(sandbox), 'scripts', 'skill_decision_router.py'), fs.readFileSync(ROUTER));
    fakeModel(path.join(claudeOf(sandbox), 'memory-graph', 'onnx'));
    const node = (args, extra = {}) => {
      const r = spawnSync(process.execPath, [RUNTIME, ...args], { cwd: sandbox.paths.root, encoding: 'utf8', timeout: SLOW, windowsHide: true,
        env: { ...sandbox.env, SKILL_ROUTER_NO_DAEMON: '1', CLAUDE_HOME: claudeOf(sandbox), ...extra } });
      assert.ifError(r.error);
      return { ...r, json: JSON.parse(r.stdout) };
    };
    const noPermit = node(['route', 'вырежи паузы из видео']);
    assert.equal(noPermit.status, 1);
    assert.equal(noPermit.json.available, false, 'leftover router + model after «Удалить» do not switch the router on');
    assert.equal(node(['stats']).json.decisionRouter.installed, false);
    const unmanaged = node(['route', 'вырежи паузы из видео'], { AI_DECISION_ALLOW_UNMANAGED: '1' });
    assert.equal(unmanaged.json.skills[0], 'video-editor', 'explicit opt-in for a hand-installed router');
    write(path.join(sandbox.paths.userProfile, '.ai-driverpack', 'local-decision.json'), '{"component": "local-decision"}\n');
    const managed = node(['route', 'вырежи паузы из видео']);
    assert.equal(managed.status, 0, managed.stderr);
    assert.equal(managed.json.skills[0], 'video-editor');
    const st = node(['stats']).json.decisionRouter;
    assert.equal(st.installed, true);
    assert.equal(st.storeId, storeOf(sandbox).sid, 'runtime and router agree on the store id');
    const elsewhere = path.join(sandbox.paths.root, 'empty-pack');
    fs.mkdirSync(elsewhere);
    assert.equal(node(['route', 'вырежи паузы из видео'], { AI_DRIVERPACK_HOME: elsewhere }).json.available, false, 'AI_DRIVERPACK_HOME without a permit');
  });

  add('T5.security.sh', 'P1-02/P1-03: local-decision.sh (bash, mock ONNX) — HOME «<sandbox>/../outside» refused before any write; install writes via temp+rename, hook timeout 1; root guard before PATH and umask 077 (static)', sandbox => {
    const src = fs.readFileSync(SH, 'utf8');
    const at = (re) => { const m = re.exec(src); assert.ok(m, 'not found: ' + re); return m.index; };
    const guard = at(/if \[ "\$\{EUID:-\$\(\/usr\/bin\/id -u\)\}" = "0" \]; then/);
    assert.ok(guard > at(/if \[ -n "\$DRY" \]; then/) && guard > at(/if \[ -e "\$PERSONAL" \]/), 'root guard after the read-only skips');
    assert.ok(guard < at(/^export PATH=/m) && guard < at(/^umask 077$/m), 'root guard before PATH gets ~/.local/bin and before umask');
    assert.ok(guard < src.search(/^\s*"\$uv" venv/m) && guard < src.search(/^\s*mkdir -p /m) && guard < src.search(/^\s*node -e/m), 'before any uv / mkdir / node');
    assert.ok(!/"\$dst\.tmp"|tmp="\$dst\.tmp"|> "\$PERMIT"|> "\$PY_TXT"|> "\$OWNED"|> "\$VENV_READY"/.test(src), 'no predictable temp names, no truncation in place');
    assert.match(src, /mktemp -d "\$ONNX_DIR\/\.hm-stage\.XXXXXX"/);
    assert.match(src, /canon_dir\(\) \{ \( CDPATH='' cd -P -- "\$1" 2>\/dev\/null && pwd -P \) \|\| return 1; \}/);
    assert.match(src, /build --require-onnx/);
    // Pass-2 P1-03: the root guard precedes path discovery, helper loading and EVERY external command.
    assert.ok(guard < at(/BASH_SOURCE/) && guard < at(/source "\$DIR\/_lib\.sh"/), 'root guard before BASH_SOURCE and _lib.sh');
    assert.ok(!/\bdirname\b/.test(src), 'no dirname anywhere: the script directory is resolved by bash itself');
    const preGuard = src.slice(at(/^set -euo pipefail$/m), guard);
    assert.ok(!/\$\(|`/.test(preGuard), 'no command substitution before the root guard');
    // Pass-2 P1-02: no predictable settings temp, model placement and settings write are identity-checked in node.
    assert.ok(!src.includes('settings.json.tmp') && !/mv -f "\$SETTINGS/.test(src), 'no predictable settings.json.tmp and no shell mv of settings');
    assert.ok(!/mv -f -- "\$staged"|mv -f -- "\$dst"/.test(src), 'model placement is not a shell mv of mutable paths');
    assert.match(src, /lstatSync\(p, \{ bigint: true \}\)/, 'directory identity (dev:ino) pinned with bigint lstat');
    const bash = bashPath();
    if (!bash) return { skipped: 'bash not available' };
    const inner = path.join(sandbox.paths.root, 'inner');
    const outside = path.join(sandbox.paths.root, 'outside');
    const mock = path.join(sandbox.paths.root, 'mock');
    fs.mkdirSync(outside, { recursive: true });
    fakeModel(mock);
    const home = path.join(inner, 'home');
    write(path.join(home, '.claude', 'settings.json'), '{\n  "model": "x"\n}\n');
    write(path.join(home, '.claude', 'scripts', 'memory_vec.py'), 'from pathlib import Path\nMEM = Path.home() / ".claude" / "projects" / "C--Users-someone" / "memory"\n');
    // Poisoned PATH: stubs that leave a marker when executed (and fail).
    const stubs = path.join(sandbox.paths.root, 'stubs');
    const marks = path.join(sandbox.paths.root, 'marks');
    fs.mkdirSync(stubs);
    fs.mkdirSync(marks);
    const stub = name => fs.writeFileSync(path.join(stubs, name), '#!/bin/sh\necho "$0 $*" >> "$HM_T_MARKS/' + name + '"\nexit 97\n', { mode: 0o755 });
    const sh = (h, extra = {}, { poison = false } = {}) => {
      const env = { ...sandbox.env, HOME: h, HM_TEST_SANDBOX: '1', HM_SANDBOX_DIR: inner, HM_DECISION_MOCK_ONNX_DIR: mock, HM_T_MARKS: marks };
      delete env.HM_DRY_RUN;
      Object.assign(env, extra);
      if (poison) {
        const key = Object.keys(env).find(k => k.toUpperCase() === 'PATH') || 'PATH';
        env[key] = stubs + path.delimiter + env[key];
      }
      const r = spawnSync(bash, [SH.replace(/\\/g, '/')], { cwd: sandbox.paths.root, env, encoding: 'utf8', timeout: SLOW, windowsHide: true });
      assert.ifError(r.error);
      return r;
    };
    // Dry run with every common tool poisoned: the skip guards (personal router, dry run, root) run ZERO external commands.
    for (const n of ['dirname', 'basename', 'cat', 'id', 'uname', 'mktemp', 'node', 'python3', 'sed', 'awk', 'grep', 'tr', 'wc', 'head',
      'tail', 'cygpath', 'readlink', 'realpath', 'env', 'ls', 'mkdir', 'chmod', 'mv', 'rm', 'cp', 'curl', 'stat']) stub(n);
    const dry = sh(home, { HM_DRY_RUN: '1' }, { poison: true });
    assert.equal(dry.status, 0, dry.stdout + dry.stderr);
    assert.match(dry.stdout, /\[dry-run\] WOULD/);
    assert.deepEqual(fs.readdirSync(marks), [], 'dry run executed no external command: ' + fs.readdirSync(marks).join(' '));
    for (const n of fs.readdirSync(stubs)) if (n !== 'dirname') fs.rmSync(path.join(stubs, n));
    const escape = sh(inner + '/../outside');
    assert.equal(escape.status, 1, escape.stdout + escape.stderr);
    assert.deepEqual(fs.readdirSync(outside), [], 'nothing written outside the sandbox');
    // Full install with a poisoned dirname first on PATH: it is never executed.
    const first = sh(home, {}, { poison: true });
    assert.equal(first.status, 0, first.stdout + first.stderr);
    assert.deepEqual(fs.readdirSync(marks), [], 'poisoned dirname never ran');
    assert.deepEqual(fs.readFileSync(path.join(home, '.claude', 'scripts', 'skill_decision_router.py')), fs.readFileSync(ROUTER));
    assert.deepEqual(fs.readFileSync(path.join(home, '.claude', 'hooks', 'skill-decision-hook.mjs')), fs.readFileSync(HOOK));
    const settingsPath = path.join(home, '.claude', 'settings.json');
    const settings = JSON.parse(fs.readFileSync(settingsPath, 'utf8'));
    assert.equal(ourHookGroups(settings)[0].hooks[0].timeout, 1);
    assert.equal(fs.readFileSync(settingsPath + '.bak', 'utf8'), '{\n  "model": "x"\n}\n', 'backup of the original');
    assert.match(fs.readFileSync(path.join(home, '.claude', 'scripts', 'memory_vec.py'), 'utf8'), /CLAUDE_MEMORY_DIR/);
    assert.match(fs.readFileSync(path.join(home, '.claude', 'scripts', 'memory_vec.py.bak'), 'utf8'), /C--Users-someone/);
    const permitPath = path.join(home, '.ai-driverpack', 'local-decision.json');
    const permit = JSON.parse(fs.readFileSync(permitPath, 'utf8'));
    assert.deepEqual([permit.component, permit.ready, permit.onnxReady, permit.hookRegistered, permit.mock],
      ['local-decision', true, true, true, true], JSON.stringify(permit));
    assert.ok(fs.statSync(path.join(home, '.claude', 'memory-graph', 'cache')).isDirectory(), 'private cache directory prepared');
    assert.deepEqual(tree(home).filter(n => /(^|\/)\.hm[.-]|\.tmp$/.test(n)), [], 'no temp or staging leftovers');
    const again = sh(home);
    assert.equal(again.status, 120, again.stdout + again.stderr);
    // Pass-2 P2-02: an older install registered the hook with timeout 2 — a plain re-run normalizes it in place.
    const old = JSON.parse(fs.readFileSync(settingsPath, 'utf8'));
    ourHookGroups(old)[0].hooks[0].timeout = 2;
    fs.writeFileSync(settingsPath, JSON.stringify(old, null, 2) + '\n');
    const upgrade = sh(home);
    assert.equal(upgrade.status, 0, 'timeout 2 is not «already installed»: ' + upgrade.stdout + upgrade.stderr);
    const upgraded = JSON.parse(fs.readFileSync(settingsPath, 'utf8'));
    assert.equal(ourHookGroups(upgraded).length, 1, 'normalized in place, no second group');
    assert.equal(ourHookGroups(upgraded)[0].hooks.length, 1);
    assert.equal(ourHookGroups(upgraded)[0].hooks[0].timeout, 1);
    assert.equal(fs.readFileSync(settingsPath + '.bak', 'utf8'), '{\n  "model": "x"\n}\n', 'the backup of the original survives the normalization');
    assert.deepEqual(tree(home).filter(n => /(^|\/)\.hm[.-]|\.tmp$/.test(n)), [], 'no temp leftovers after the normalization');
    assert.equal(sh(home).status, 120, 'normalized install is complete again');
    // A partial install (the permit says «not ready») is never skipped on a re-run.
    fs.writeFileSync(permitPath, fs.readFileSync(permitPath, 'utf8').replace('"ready": true', '"ready": false'));
    const healed = sh(home);
    assert.equal(healed.status, 0, 'partial install re-runs: ' + healed.stdout + healed.stderr);
    assert.equal(JSON.parse(fs.readFileSync(permitPath, 'utf8')).ready, true);
    assert.deepEqual(fs.readdirSync(marks), []);
  });

  add('T5.security.static', 'P2-01/P1-04/P2-02 (static): ps1 sweeps the scheduler only after the skip guards and backs the model up under one pinned directory; hook arms its fuse first and has no sync fs', () => {
    const ps = fs.readFileSync(PS1, 'utf8').replace(/^﻿/, '');
    const at = (s, needle) => { const i = s.indexOf(needle); assert.ok(i >= 0, 'not found: ' + needle); return i; };
    const flag = at(ps, '$script:HmSkipOrphanSweep = $true');
    assert.ok(flag < at(ps, ". (Join-Path $PSScriptRoot '_deelev.ps1')"), 'sweep switched off before _deelev.ps1 is loaded');
    assert.ok(!/if \(\$TEST\) \{ \$script:HmSkipOrphanSweep/.test(ps), 'unconditionally, not only in tests');
    const sweep = at(ps, '$hmOrphanTags = @(Remove-HmOrphanTasks)');
    assert.ok(sweep > at(ps, 'exit 120\r\n}\r\n\r\nif ($DRY)') && sweep > at(ps, '[dry-run] WOULD: собрать индекс') &&
      sweep > at(ps, 'Локальная Decision-модель уже установлена'), 'after the personal-router, dry-run and already-installed exits');
    assert.ok(sweep < at(ps, 'Install-HmLdVenv)) { exit 1 }'), 'before the first real work');
    const fn = ps.slice(at(ps, 'function Install-HmLdModel'), at(ps, 'function Install-HmLdVenv'));
    const pin = at(fn, '$pin = Open-HmPinnedDir -Dir $onnxDir');
    const move = at(fn, '[IO.File]::Move($dst, $bak)');
    const writeAt = at(fn, 'Write-HmFileSafe -Path $dst -Bytes $bytes');
    const dispose = at(fn, '$pin.Stream.Dispose()');
    assert.ok(pin < move && move < writeAt && writeAt < dispose, 'backup rename and final write inside one pin');
    assert.ok(!/ClearReadOnly|Test-HmLdMayClearReadOnly|SetAttributes/.test(ps), 'Pass-5 P2-01: local-decision.ps1 never clears ReadOnly on any file');
    assert.ok(!/\[IO\.File\]::Move\(\$dst, \$dst \+ '\.bak'\)/.test(ps), 'the unpinned move is gone');
    assert.match(ps, /command: cmd, timeout: 1 \}/);
    assert.match(ps, /'build', '--require-onnx'/);
    // Pass-2 P2-05: the permit is written only after the hook registration and the index build, with readiness flags.
    // Pass-3: as a NEW private file (one link, its own DACL) — never Write-HmUserFile (File.Replace keeps old ACEs) and
    // never an in-place SetAccessControl on an existing file (a hard-link peer shares that security descriptor).
    const permitAt = at(ps, 'Write-HmLdPrivateFile -Path $permit');
    assert.ok(!/Write-HmUserFile -Path \$(permit|pyTxt|owned)\b/.test(ps) && !/Protect-HmLdFile/.test(ps), 'private files only via Write-HmLdPrivateFile');
    assert.ok(!/\$fs\.SetAccessControl\(/.test(ps), 'no in-place ACL change through a file handle');
    assert.match(ps, /\[System\.Runtime\.InteropServices\.Marshal\]::ReadInt32\(\$buf, 40\)/, 'nNumberOfLinks read from BY_HANDLE_FILE_INFORMATION');
    assert.match(ps, /\[System\.IO\.FileMode\]::CreateNew,[\s\S]{0,200}\$sec\)/, 'temp file born with the private DACL');
    assert.ok(at(ps, '-not (Test-HmLdPrivacyReady)') < at(ps, 'Локальная Decision-модель уже установлена'), 'privacy gates the early exit 120');
    // Pass-3 hard-link confinement: a directory gets its DACL on ITSELF (SetFileSecurityW), never via Directory.SetAccessControl
    // or SetNamedSecurityInfoW — both re-stamp the inherited ACEs of every existing child, and through a planted hard link
    // that rewrites the security descriptor of its peer outside the managed trees.
    assert.ok(!/\[System\.IO\.Directory\]::SetAccessControl\(/.test(ps), 'ps1: no propagating Directory.SetAccessControl');
    assert.match(ps, /\$N::SetFileSecurityW\(/, 'ps1: the directory DACL is set without propagation');
    const routerSrc = fs.readFileSync(ROUTER, 'utf8');
    assert.ok(!/advapi\.SetNamedSecurityInfoW\b/.test(routerSrc), 'router: no propagating SetNamedSecurityInfoW call');
    assert.match(routerSrc, /advapi\.SetFileSecurityW\(path, /, 'router: the DACL is set on the object itself');
    assert.ok(permitAt > at(ps, '$reg = Register-HmLdHook') && permitAt > at(ps, "'build', '--require-onnx'"), 'permit after hook and build');
    assert.match(ps, /"hookRegistered": '/);
    assert.match(ps, /Protect-HmLdDir \$packDir/);
    const hook = fs.readFileSync(HOOK, 'utf8');
    const fuse = at(hook, 'setTimeout(() => process.exit(0), HARD_STOP_MS).unref();');
    assert.ok(fuse < at(hook, 'async function lstatOrNull'), 'fuse armed before any helper runs');
    assert.ok(!/\b(?:readFileSync|existsSync|statSync|lstatSync|openSync|readSync)\b/.test(hook), 'no synchronous fs call in the hook');
    // Pass-2 P2-02: the budget counts Node start-up (process.uptime) — 800 ms from process start, so <= 900 ms end to end.
    assert.ok(at(hook, "const TOTAL_BUDGET_MS = limit('SKILL_HOOK_HARD_STOP_MS', 800);") < fuse);
    assert.ok(at(hook, 'process.uptime() * 1000') < fuse, 'boot time measured before the fuse is armed');
    assert.match(hook, /const ROUTER_TIMEOUT_MS = limit\('SKILL_HOOK_ROUTER_TIMEOUT_MS', 620\);/);
    assert.match(hook, /const SERVER_TIMEOUT_MS = limit\('SKILL_HOOK_SERVER_TIMEOUT_MS', 360\);/);
    // Pass-2 P1-01: on Windows the hook really inspects the ipc DACL instead of trusting any directory.
    assert.ok(!/IS_WIN \|\| typeof process\.getuid !== 'function'\) return true/.test(hook), 'no blind «Windows = private»');
    assert.match(hook, /GetNamedSecurityInfoW/);
  });

  add('T5.security.readiness', 'P2-05: verify.ps1, verify.sh and the main.js detection say «ok» only for a really ready install — permit flags, hook under UserPromptSubmit, files and, outside a mock sandbox, model sizes / SHA-256, venv packages and the router cache', sandbox => {
    const bash = bashPath();
    const win = process.platform === 'win32';
    const seen = {};
    // scripts: false — main.js only (the variant is about a check the scripts already proved on a sibling variant).
    const verdicts = (label, extraEnv = {}, { scripts = true } = {}) => {
      const v = { main: mainReadiness(sandbox.paths.userProfile, { HM_TEST_SANDBOX: '1', ...extraEnv }) };
      if (scripts && win) v.ps1 = ldVerdict(runVerifyPs1(sandbox, extraEnv).stdout);
      if (scripts && bash) v.sh = ldVerdict(runVerifySh(sandbox, bash, extraEnv).stdout);
      seen[label] = [v.main.installed, v.main.state, v.ps1, v.sh].filter(x => x !== undefined).join(' ');
      return v;
    };
    const scriptsSay = (v, verdict, label) => {
      if (v.ps1 !== undefined) assert.equal(v.ps1, verdict, label + ': verify.ps1');
      if (v.sh !== undefined) assert.equal(v.sh, verdict, label + ': verify.sh');
    };
    const mainSays = (v, installed, state, label) => assert.deepEqual([v.main.installed, v.main.state], [installed, state], label + ': ' + JSON.stringify(v.main));
    // 1. Healthy mock install inside the test sandbox (HM_TEST_SANDBOX=1 + "mock": true + "ready": true).
    const lay = seedLdInstall(sandbox);
    let v = verdicts('healthy-mock');
    mainSays(v, true, 'managed', 'healthy mock');
    scriptsSay(v, 'ok', 'healthy mock');
    // 2. Partial: the installer recorded that the ONNX engine did not come up (exit 121).
    seedLdInstall(sandbox, { ready: false, onnxReady: false });
    v = verdicts('not-ready');
    mainSays(v, false, 'partial', 'ready:false');
    scriptsSay(v, 'fail', 'ready:false');
    // 3. The hook was removed from settings.json after the install.
    seedLdInstall(sandbox, { hook: false });
    v = verdicts('hook-removed');
    mainSays(v, false, 'partial', 'hook removed');
    scriptsSay(v, 'fail', 'hook removed');
    // 4. settings.json no longer parses / hookRegistered false / router file gone.
    seedLdInstall(sandbox);
    fs.writeFileSync(path.join(lay.ch, 'settings.json'), '{ "hooks": { "UserPromptSubmit": [ { "hooks": [ { "command": "node \\"skill-decision-hook.mjs\\"" } ] } ]');
    mainSays(verdicts('settings-truncated', {}, { scripts: false }), false, 'partial', 'truncated settings.json');
    seedLdInstall(sandbox, { hookRegistered: false });
    mainSays(verdicts('hookRegistered-false', {}, { scripts: false }), false, 'partial', 'hookRegistered:false');
    seedLdInstall(sandbox);
    fs.rmSync(path.join(lay.ch, 'scripts', 'skill_decision_router.py'));
    mainSays(verdicts('router-missing', {}, { scripts: false }), false, 'partial', 'router missing');
    // 5. "mock": true outside the test sandbox does not switch the model checks off.
    seedLdInstall(sandbox);
    v = verdicts('mock-outside-sandbox', { HM_TEST_SANDBOX: '' });
    mainSays(v, false, 'partial', 'mock outside the sandbox');
    scriptsSay(v, 'fail', 'mock outside the sandbox');
    // 6. Real (non-mock) layout: exact model sizes, venv with the three packages, router cache. The GUI checks sizes; verify
    //    also hashes the four small files — zero-filled files of the right size must fail there.
    seedLdInstall(sandbox, { mock: false, realSizes: true });
    seedLdRuntime(lay, '0123456789abcdef');
    v = verdicts('real-sizes');
    mainSays(v, true, 'managed', 'real layout, exact sizes');
    scriptsSay(v, 'fail', 'right sizes, wrong SHA-256');
    // 7. Real layout without onnxruntime, without the cache, without .hm-ready: partial.
    fs.rmSync(path.join(lay.pack, 'decision-venv'), { recursive: true });
    seedLdRuntime(lay, '0123456789abcdef', { packages: ['tokenizers', 'numpy'] });
    mainSays(verdicts('no-onnxruntime', {}, { scripts: false }), false, 'partial', 'no onnxruntime');
    fs.rmSync(path.join(lay.pack, 'decision-venv'), { recursive: true });
    fs.rmSync(path.join(lay.ch, 'memory-graph', 'cache'), { recursive: true });
    seedLdRuntime(lay, '0123456789abcdef', { cache: false });
    mainSays(verdicts('no-cache', {}, { scripts: false }), false, 'partial', 'no router cache');
    seedLdRuntime(lay, '0123456789abcdef');
    fs.rmSync(path.join(lay.pack, 'decision-venv', '.hm-ready'));
    mainSays(verdicts('no-ready-marker', {}, { scripts: false }), false, 'partial', 'no .hm-ready');
    fs.truncateSync(path.join(lay.onnx, 'config.json'), 672);
    seedLdRuntime(lay, '0123456789abcdef');
    mainSays(verdicts('wrong-size', {}, { scripts: false }), false, 'partial', 'config.json one byte short');
    // 8. After «Удалить» the permit is gone; router, hook and model stay in the protected ~/.claude: absent, not partial.
    seedLdInstall(sandbox);
    fs.rmSync(path.join(lay.pack, 'local-decision.json'));
    v = verdicts('uninstalled');
    mainSays(v, false, 'absent', 'permit removed');
    scriptsSay(v, 'fail', 'selected but uninstalled');
    // 9. The owner's personal router: skipped on purpose, shown as present.
    write(path.join(lay.ch, 'hooks', 'skill-router-hook.py'), '# personal router\n');
    v = verdicts('personal-router');
    mainSays(v, true, 'personal-router', 'personal router');
    scriptsSay(v, 'ok', 'personal router');
    return seen;
  });

  add('T5.security.unstop', 'P2-03: «Удалить» stops every warm server of ~/.claude and waits for its exit before decision-venv goes (main.js block against the real serve() loop); no interpreter from the profile is executed', async sandbox => {
    seedSkills(claudeOf(sandbox));
    deployHook(sandbox);
    const home = sandbox.paths.userProfile;
    const routerCopy = path.join(claudeOf(sandbox), 'scripts', 'skill_decision_router.py');
    const permit = path.join(home, '.ai-driverpack', 'local-decision.json');
    const store = storeOf(sandbox);
    const ux = require('../../src/uninstall-exec');
    const lines = [];
    const guard = { home, platform: process.platform, extraProtected: [] };
    const stop = () => mainBlock('local-decision stop', { IS_WIN: process.platform === 'win32', uninstallExec: ux, process, lines },
      `stopLocalDecisionBeforeUninstall(${JSON.stringify(home)}, (l) => lines.push(l), ${JSON.stringify(guard)})`);
    const proc = serveAsync(sandbox, routerCopy);
    let ms;
    try {
      assert.ok(await waitFor(() => fs.existsSync(store.state), 60000), 'server state written');
      const state = JSON.parse(fs.readFileSync(store.state, 'utf8'));
      const t0 = performance.now();
      const res = await stop();
      ms = performance.now() - t0;
      assert.equal(fs.existsSync(permit), false, 'permit removed first');
      assert.deepEqual([res.servers, res.stopped], [1, 1], JSON.stringify(res) + '\n' + lines.join('\n'));
      assert.equal(fs.existsSync(store.state), false, 'state gone when the helper returns');
      let alive = true;
      try { process.kill(state.pid, 0); } catch { alive = false; }
      assert.equal(alive, false, 'server process has exited when the helper returns');
      const exited = await proc;
      assert.equal(exited.status, 0, exited.stdout + exited.stderr);
      assert.ok(lines.some(l => /тёплый сервер/.test(l)), lines.join('\n'));
    } finally { await reap(proc); }
    // Nothing to stop: returns at once; a tampered state (foreign home, bad port) is never connected to.
    const srv = await fakeServer(() => ({ ok: true, stopping: true }));
    try {
      writeState(store.state, store, srv.port, { home: 'C:\\elsewhere\\.claude' });
      const idle = await stop();
      assert.deepEqual([idle.servers, idle.stopped], [0, 0], JSON.stringify(idle));
      assert.equal(srv.requests.length, 0, 'foreign-home state ignored');
    } finally { await srv.close(); }
    // The plan executed after the stop: the permit is already gone — reported absent, nothing fails, postconditions hold.
    write(path.join(home, '.ai-driverpack', 'decision-venv', 'Scripts', 'python.exe'), 'x');
    const ut = require('../../src/uninstall-targets');
    const plan = ut.uninstallTargets('local-decision', { platform: process.platform, home });
    const opts = { home, platform: process.platform, extraProtected: plan.preserve };
    const results = plan.targets.map(t => t.type === 'file' ? (t.bestEffort ? ux.removeFileBestEffort(t.path, opts) : ux.removeFile(t.path, opts))
      : t.type === 'emptydir' ? ux.removeEmptyDir(t.path, opts) : t.type === 'dirtree' ? ux.removeDirTree(t.path, opts) : { status: 'skipped' });
    assert.deepEqual(results.filter(r => r.status === 'failed'), []);
    assert.equal(results[plan.targets.findIndex(t => t.path === permit)].status, 'absent');
    assert.equal(ux.verifyPostconditions(plan, opts, {}).ok, true);
    // Static: the block never starts a process (main.js runs elevated on Windows: a profile interpreter there is admin RCE).
    const src = fs.readFileSync(MAIN_JS, 'utf8');
    const block = src.slice(src.indexOf('// >>> local-decision stop'), src.indexOf('// <<< local-decision stop'));
    // (a method call such as /re/.exec(name) is not a process: only bare child_process calls count)
    assert.ok(!/child_process|(?<![\w.])(?:spawn|spawnSync|execFile|execFileSync|exec|fork)\s*\(/.test(block), 'no child process in the stop helper');
    assert.ok(/(?<![\w.])exec\s*\(/.test('exec(x)') && !/(?<![\w.])exec\s*\(/.test('re.exec(x)'), 'control: the check sees a bare call');
    const handlers = src.slice(src.indexOf("ipcMain.handle('uninstall-component'"), src.indexOf('// A27:'));
    assert.ok(handlers.indexOf("if (id === 'local-decision') await stopLocalDecisionBeforeUninstall(home, say, guardOpts);") >
      handlers.indexOf('const deact = receipts.deactivateReceipt(home, id);') &&
      handlers.indexOf("if (id === 'local-decision') await stopLocalDecisionBeforeUninstall") < handlers.indexOf('for (const t of plan.targets) {'),
    'uninstall-component: after the receipt is deactivated, before the targets');
    const all = src.slice(src.indexOf("ipcMain.handle('uninstall-all'"));
    assert.ok(all.indexOf("if (cid === 'local-decision') await stopLocalDecisionBeforeUninstall(home, say, guardOpts);") > 0 &&
      all.indexOf("if (cid === 'local-decision') await stopLocalDecisionBeforeUninstall") < all.indexOf('for (const t of cp.targets) {'),
    'uninstall-all: before the targets of local-decision');
    return { stopMs: Math.round(ms), lines };
  });

  // ---- Pass-3 closure: conditional P1-01 / P1-02 and the Windows hard-link confinement ----------------------------------
  add('T5.security.legacy', 'Pass-3: first-release caches in memory-graph — skills_router_* retired (the entry itself: a link goes as a link, its target stays), notes_vectors.* kept byte for byte but re-made private (one link, protected DACL / 0600) by router build and by local-decision.ps1; a link in place of notes_vectors.* fails the strict build; a reappearing legacy cache is never «already installed»', sandbox => {
    const win = process.platform === 'win32';
    const graph = path.join(claudeOf(sandbox), 'memory-graph');
    const outside = path.join(sandbox.paths.root, 'outside');
    const keep = path.join(outside, 'keep.txt');
    write(keep, 'not ours\n');
    const RETIRED = ['skills_router_vectors.npz', 'skills_router_meta.json', 'skills_router_server.json'];
    const notesJson = path.join(graph, 'notes_vectors.json');
    const notesNpz = path.join(graph, 'notes_vectors.npz');
    const jsonBytes = Buffer.from(JSON.stringify({ meta: [{ file: 'n.md', desc: 'note', path: 'p' }], dim: 384 }) + '\n');
    const npzBytes = Buffer.from([0x50, 0x4b, 0x03, 0x04, 0, 1, 2, 3, 0xff, 0xfe, 0x0a, 0x0d]);
    let linked = 0;
    // A junction (Windows: no privilege needed) or a symlink (POSIX) in place of a cache file.
    const plantLink = p => {
      try { fs.symlinkSync(win ? outside : keep, p, win ? 'junction' : 'file'); linked++; return true; } catch { return false; }
    };
    const seed = () => {
      write(path.join(graph, 'skills_router_vectors.npz'), 'old vectors');
      write(path.join(graph, 'skills_router_meta.json'), '{"version": "0.9"}');
      if (!plantLink(path.join(graph, 'skills_router_server.json'))) write(path.join(graph, 'skills_router_server.json'), '{"port": 1}');
      write(notesJson, jsonBytes);
      write(notesNpz, npzBytes);
      loosen(notesJson);
      loosen(notesNpz);
    };
    const check = label => {
      for (const n of RETIRED) assert.ok(!lexists(path.join(graph, n)), label + ': ' + n + ' retired');
      assert.deepEqual(fs.readFileSync(notesJson), jsonBytes, label + ': notes_vectors.json byte for byte');
      assert.deepEqual(fs.readFileSync(notesNpz), npzBytes, label + ': notes_vectors.npz byte for byte');
      assertPrivateFile(notesJson, label + ': notes_vectors.json');
      assertPrivateFile(notesNpz, label + ': notes_vectors.npz');
      assert.equal(fs.readFileSync(keep, 'utf8'), 'not ours\n', label + ': the link target is untouched');
      assert.deepEqual(fs.readdirSync(outside), ['keep.txt'], label + ': nothing written through the link');
    };
    // 1. The router build — both platforms.
    seed();
    assert.deepEqual(routerPy(sandbox, `print(json.dumps([r.private_file_ok(p) for p in ${JSON.stringify([notesJson, notesNpz])}]))`), [false, false],
      'control: the seeded notes_vectors.* are not private');
    const built = runRouter(sandbox, ['build', '--lexical']);
    assert.equal(built.status, 0, built.stdout + built.stderr);
    assert.deepEqual([...built.json.legacy_retired].sort(), [...RETIRED].sort(), JSON.stringify(built.json));
    assert.deepEqual([...built.json.legacy_restricted].sort(), ['notes_vectors.json', 'notes_vectors.npz'], JSON.stringify(built.json));
    check('router build');
    // A link in place of notes_vectors.*: the strict build fails closed and follows nothing.
    fs.unlinkSync(notesJson);
    if (plantLink(notesJson)) {
      const refused = runRouter(sandbox, ['build', '--lexical']);
      assert.notEqual(refused.status, 0, refused.stdout);
      assert.equal(refused.json && refused.json.ok, false, refused.stdout);
      assert.match(refused.json.error, /unsafe legacy note vector entry/);
      assert.deepEqual(fs.readdirSync(outside), ['keep.txt']);
      fs.unlinkSync(notesJson);
    }
    if (!win) return { linked };
    // 2. local-decision.ps1 (mock ONNX): the same before its first write into memory-graph, then «already installed».
    seed();
    const mock = path.join(sandbox.paths.root, 'mock');
    fakeModel(mock);
    const env = { HM_DECISION_MOCK_ONNX_DIR: mock };
    const first = runPs1(sandbox, env);
    assert.equal(first.status, 0, first.stdout + first.stderr);
    check('local-decision.ps1');
    assert.equal(runPs1(sandbox, env).status, 120, 'clean store: already installed');
    // A first-release cache that reappears is «not ready»: the re-run retires it instead of exiting 120.
    write(path.join(graph, 'skills_router_meta.json'), '{}');
    const again = runPs1(sandbox, env);
    assert.equal(again.status, 0, 'a legacy cache is not «already installed»: ' + again.stdout + again.stderr);
    assert.ok(!lexists(path.join(graph, 'skills_router_meta.json')));
    assert.equal(runPs1(sandbox, env).status, 120, 'retired again: already installed');
    return { linked };
  });

  add('T5.security.hardlink', 'Pass-3 hard-link confinement (Windows): a permit, owned marker, notes_vectors.*, cache or ipc file that is a second hard link of an outside file — or carries an explicit Everyone ACE — is never «already installed» (no exit 120); local-decision.ps1 replaces each with a fresh one-link private file while the outside file keeps its bytes and its WHOLE security descriptor (no in-place ACL change, no inheritance propagation through a protected directory); Pass-4: a ReadOnly peer keeps its attribute (POSIX delete of our name or a refusal) and a failed MoveFileExW keeps the target whole', winOnly(async sandbox => {
    const graph = path.join(claudeOf(sandbox), 'memory-graph');
    const pack = path.join(sandbox.paths.userProfile, '.ai-driverpack');
    const permit = path.join(pack, 'local-decision.json');
    const owned = path.join(pack, 'owned', 'local-decision');
    const mock = path.join(sandbox.paths.root, 'mock');
    fakeModel(mock);
    const env = { HM_DECISION_MOCK_ONNX_DIR: mock };
    const first = runPs1(sandbox, env);
    assert.equal(first.status, 0, first.stdout + first.stderr);
    assert.equal(runPs1(sandbox, env).status, 120, 'baseline: a complete private install is «already installed»');
    const sid = storeOf(sandbox).sid;          // the private ipc directory, as the warm server makes it
    const vdir = victimDir(sandbox.paths.root);
    const notReady = label => {
      const r = runPs1(sandbox, env);
      assert.equal(r.status, 0, label + ' is not «already installed» (exit 0, not 120): ' + r.stdout + r.stderr);
    };
    // (a1) Only the link count: the permit keeps valid «ready» bytes and even a private DACL, but has a second name outside.
    const v1 = path.join(vdir, 'outside-victim.txt');
    fs.writeFileSync(v1, fs.readFileSync(permit));
    privatize(v1);
    hardlinkInto(v1, permit);
    const v1Before = victimState([v1]);
    notReady('a hard-linked permit');
    assertPrivateFile(permit, 'permit');
    const pj = JSON.parse(fs.readFileSync(permit, 'utf8'));
    assert.deepEqual([pj.ready, pj.onnxReady, pj.hookRegistered], [true, true, true], JSON.stringify(pj));
    assert.equal(fs.lstatSync(v1).nlink, 1, 'outside-victim.txt: only our name was removed');
    assert.deepEqual(victimState([v1]), v1Before, 'outside-victim.txt: bytes and security descriptor untouched');
    assert.equal(runPs1(sandbox, env).status, 120, 'one link again: already installed');
    // (a2) Only an explicit Everyone ACE (one link): a cache file of this store.
    const c1 = path.join(graph, 'cache', 'notes_vectors_' + sid + '.json');
    const c1Bytes = Buffer.from('{"meta": [], "dim": 384, "router": "1.0.0"}\n');
    write(c1, c1Bytes);
    privatize(c1);
    grantEveryone(c1);
    notReady('a cache file with an Everyone ACE');
    assertPrivateFile(c1, 'cache file');
    assert.deepEqual(fs.readFileSync(c1), c1Bytes, 'cache file re-made byte for byte');
    assert.equal(runPs1(sandbox, env).status, 120, 'private again: already installed');
    // (a3) Only the link count of a cache file (its outside peer even carries the private DACL).
    const c2 = path.join(graph, 'cache', 'skills_router_vectors_' + sid + '.npz');
    const v3 = path.join(vdir, 'peer.npz');
    fs.writeFileSync(v3, Buffer.from([0x50, 0x4b, 0x05, 0x06, 1, 2, 3]));
    privatize(v3);
    hardlinkInto(v3, c2);
    const v3Before = victimState([v3]);
    notReady('a hard-linked cache file');
    assertPrivateFile(c2, 'hard-linked cache file');
    assert.deepEqual(fs.readFileSync(c2), fs.readFileSync(v3));
    assert.equal(fs.lstatSync(v3).nlink, 1);
    assert.deepEqual(victimState([v3]), v3Before);
    // (b) Every managed name at once is a second link of an outside file with an INHERITED and an EXPLICIT marker ACE. The
    // installer closes .ai-driverpack, owned, memory-graph, cache and ipc BEFORE it re-makes these files: a directory DACL
    // that propagated to existing children would re-stamp the outside files' inherited ACEs through our names.
    const managed = {
      permit, owned,
      notes: path.join(graph, 'notes_vectors.json'),
      meta: path.join(graph, 'cache', 'skills_router_meta_' + sid + '.json'),
      state: path.join(graph, 'ipc', 'server_' + sid + '.json')
    };
    const victims = {};
    for (const [k, p] of Object.entries(managed)) {
      const bytes = (k === 'permit' || k === 'owned') ? fs.readFileSync(p) : Buffer.from(k + ' bytes\n');
      victims[k] = markedVictim(vdir, k + '.victim', bytes);
      hardlinkInto(victims[k], p);
    }
    const before = victimState(Object.values(victims));
    for (const v of Object.values(victims)) {
      assert.match(before[v].sddl, /\(A;ID;FR;;;BU\)/, 'control: inherited marker on ' + v + ': ' + before[v].sddl);
      assert.match(before[v].sddl, /\(A;;FR;;;BG\)/, 'control: explicit marker on ' + v + ': ' + before[v].sddl);
    }
    notReady('hard-linked permit, owned marker, notes_vectors.json, cache and ipc files');
    for (const [k, p] of Object.entries(managed)) {
      assertPrivateFile(p, k);
      if (k !== 'permit') assert.equal(fs.readFileSync(p).toString('base64'), before[victims[k]].bytes, k + ': the same bytes in a fresh file');
      assert.equal(fs.lstatSync(victims[k]).nlink, 1, k + ': only our name left the outside file');
    }
    assert.deepEqual(victimState(Object.values(victims)), before, 'outside files: bytes and whole security descriptors untouched');
    assert.equal(runPs1(sandbox, env).status, 120, 'everything private again: already installed');
    // (c) Pass-4 P2-01: ReadOnly belongs to the FILE — cleared through our name it would be cleared for the outside peer.
    const isRO = p => (fs.statSync(p).mode & 0o200) === 0;
    const roVictims = [];
    const roVictim = (name, bytes) => { const p = path.join(vdir, name); fs.writeFileSync(p, bytes); roVictims.push(p); return p; };
    try {
      // (c1) a first-release skills_router_vectors.npz that is an outside ReadOnly file: _linksafe Remove-HmEntryOnce drops
      // OUR name by POSIX delete ignoring ReadOnly — the peer keeps ReadOnly, its bytes and its descriptor.
      const legacyName = path.join(graph, 'skills_router_vectors.npz');
      const vr = roVictim('legacy-ro.victim', 'legacy vectors');
      hardlinkInto(vr, legacyName);
      fs.chmodSync(vr, 0o444);
      const vrBefore = victimState([vr]);
      const c1 = runPs1(sandbox, env);
      assert.equal(c1.status, 0, 'a ReadOnly hard-linked legacy cache is retired: ' + c1.stdout + c1.stderr);
      assert.ok(!lexists(legacyName), 'our name is gone');
      assert.ok(isRO(vr) && fs.lstatSync(vr).nlink === 1, 'outside peer: still ReadOnly, only our name left it');
      assert.deepEqual(victimState([vr]), vrBefore, 'outside peer: bytes and security descriptor untouched');
      assert.equal(runPs1(sandbox, env).status, 120);
      // (c2) the permit as a second name of an outside ReadOnly file: Write-HmLdPrivateFile refuses (MoveFileExW cannot
      // replace a ReadOnly target and clearing it would clear the peer's) — the peer stays ReadOnly, the permit stays whole.
      const vp = roVictim('permit-ro.victim', fs.readFileSync(permit));
      hardlinkInto(vp, permit);
      fs.chmodSync(vp, 0o444);
      const vpBefore = victimState([vp]);
      const c2 = runPs1(sandbox, env, { utf8: true });             // the refusal TEXT is checked: UTF-8 console output
      assert.equal(c2.status, 1, 'refused: ' + c2.stdout + c2.stderr);
      assert.match(c2.stdout, /отказ: на целевом файле стоит атрибут «только чтение» — чужие метаданные не меняю/);
      assert.ok(isRO(vp) && fs.lstatSync(vp).nlink === 2, 'outside peer keeps ReadOnly; our name was not removed either');
      assert.deepEqual(victimState([vp]), vpBefore, 'outside peer: bytes and security descriptor untouched');
      assert.deepEqual(fs.readFileSync(permit), fs.readFileSync(vp), 'the permit is still there, byte for byte (no missing-destination gap)');
      fs.chmodSync(vp, 0o666);                                // the owner clears the attribute: the next run re-makes the permit
      assert.equal(runPs1(sandbox, env).status, 0);
      assertPrivateFile(permit, 'permit re-made after the owner cleared ReadOnly');
      assert.equal(fs.lstatSync(vp).nlink, 1);
      // (c3) notes_vectors.json likewise: refused, bytes and peer untouched.
      const notesPath = path.join(graph, 'notes_vectors.json');
      const vn = roVictim('notes-ro.victim', '{"meta": ["ro"]}\n');
      hardlinkInto(vn, notesPath);
      fs.chmodSync(vn, 0o444);
      const vnBefore = victimState([vn]);
      const c3 = runPs1(sandbox, env);
      assert.equal(c3.status, 1, 'refused: ' + c3.stdout + c3.stderr);
      assert.ok(isRO(vn), 'outside notes peer keeps ReadOnly');
      assert.deepEqual(victimState([vn]), vnBefore);
      assert.equal(fs.readFileSync(notesPath, 'utf8'), '{"meta": ["ro"]}\n', 'notes_vectors.json still in place');
      fs.chmodSync(vn, 0o666);
      assert.equal(runPs1(sandbox, env).status, 0);
      assertPrivateFile(notesPath, 'notes_vectors.json re-made');
      assert.equal(fs.readFileSync(notesPath, 'utf8'), '{"meta": ["ro"]}\n');
      // (d) Pass-4 P2-02: the replacement is ONE MoveFileExW — when it fails (the target is held open without
      // FILE_SHARE_DELETE) notes_vectors.json stays whole under its name and no temp file is left behind.
      grantEveryone(notesPath);
      const holder = runAsync(needPython(), ['-I', '-c', [
        'import ctypes, sys', 'from ctypes import wintypes',
        'k = ctypes.WinDLL("kernel32", use_last_error=True); k.CreateFileW.restype = wintypes.HANDLE',
        'k.CreateFileW.argtypes = [wintypes.LPCWSTR, wintypes.DWORD, wintypes.DWORD, ctypes.c_void_p, wintypes.DWORD, wintypes.DWORD, wintypes.HANDLE]',
        'h = k.CreateFileW(sys.argv[1], 0x80000000, 1, None, 3, 0, None)',
        'print("held" if h not in (None, -1, 0xFFFFFFFFFFFFFFFF) else "failed", flush=True)', 'sys.stdin.read()'].join('\n'), notesPath],
      { cwd: sandbox.paths.root, env: sandbox.env, killMs: 120000, keepStdin: true });   // holds until stdin ends (finally)
      let holderOut = '';
      holder.child.stdout.on('data', d => { holderOut += d; });
      const holding = () => holder.child.exitCode === null && holder.child.signalCode === null;
      try {
        assert.ok(await waitFor(() => /held|failed/.test(holderOut), 60000), 'the holder process started');
        assert.match(holderOut, /held/, 'notes_vectors.json held open without FILE_SHARE_DELETE');
        assert.ok(holding(), 'the holder still holds the handle before the run');
        const held = runPs1(sandbox, env, { utf8: true });
        assert.ok(holding(), 'the holder held the handle through the whole run');
        assert.equal(held.status, 1, 'MoveFileExW failed while the target is held: ' + held.stdout + held.stderr);
        assert.match(held.stdout, /не удалось закрыть служебные каталоги и кэши для чужих/, 'the replacement of notes_vectors.json is what failed');
        assert.equal(fs.readFileSync(notesPath, 'utf8'), '{"meta": ["ro"]}\n', 'notes_vectors.json intact after the failed replacement');
        assert.ok(everyoneIn(winAcl(notesPath)), 'the old file was never re-permissioned');
        assert.deepEqual(fs.readdirSync(graph).filter(n => /^\.hm-ld-/.test(n)), [], 'no temp file left in memory-graph');
      } finally {
        holder.child.stdin.end();
        await reap(holder);
      }
      assert.equal(runPs1(sandbox, env).status, 0, 'released: replaced atomically');
      assertPrivateFile(notesPath, 'notes_vectors.json after the release');
      assert.equal(fs.readFileSync(notesPath, 'utf8'), '{"meta": ["ro"]}\n');
      assert.equal(runPs1(sandbox, env).status, 120, 'private again: already installed');
    } finally {
      for (const p of roVictims) { try { fs.chmodSync(p, 0o666); } catch { /* gone */ } }
    }
    return { victims: Object.keys(victims).length + 2, readOnlyVictims: roVictims.length };
  }));

  add('T5.security.cachefile', 'Pass-3 P1-01: the router never reuses a cache file that is not private ITSELF — explicit Everyone ACE / 0644 or a second hard link: private_file_ok() is False, Index.load(), load_rows() and Semantic.sync() distrust it (planted content never surfaces, vectors are encoded anew) and write a fresh one-link private file; the peer keeps its bytes and (Windows) its whole security descriptor; a private cache is reused as is', sandbox => {
    seedSkills(claudeOf(sandbox));
    seedNotes(claudeOf(sandbox));
    // A stub encoder (no onnxruntime in tests): one-hot vectors from SHA-1, numpy for the matrices when it is installed.
    const HARNESS = [
      'import hashlib',
      'try:',
      '    import numpy',
      'except ImportError:',
      '    numpy = None',
      'class Enc:',
      '    np = numpy',
      '    def __init__(self, model_dir=""):',
      '        pass',
      '    def encode(self, texts, batch=16, cancel=None):',
      '        out = numpy.zeros((len(texts), r.DIM), dtype="float32")',
      '        for i, t in enumerate(texts):',
      '            out[i, int(hashlib.sha1(t.encode("utf-8")).hexdigest(), 16) % r.DIM] = 1.0',
      '        return out',
      'r.Encoder = Enc',
      'P = {"meta": r.p_meta(), "svec": r.p_skill_vecs(), "nvec": r.p_note_vecs(), "nmeta": r.p_note_meta()}',
      'def ok():',
      '    return {k: r.private_file_ok(v) for k, v in P.items() if os.path.lexists(v)}',
      'def cycle():',
      '    idx = r.Index().load()',
      '    seen = {"planted": "planted-skill" in idx.skills, "dirty": idx.dirty}',
      '    idx.refresh_skills(); idx.refresh_notes()',
      '    enc = {"skills": 0, "notes": 0}',
      '    if numpy is not None:',
      '        sem = r.Semantic(); sem.sync(idx); enc = dict(sem.encoded)',
      '    idx.dirty = True; idx.save()',
      '    return dict(seen, reparsed=idx.rebuilt_skills, encoded=enc)',
      ''].join('\n');
    const run = tail => routerPy(sandbox, HARNESS + tail);
    // 1. A fresh private cache, then the control: reused as is (nothing parsed or encoded again).
    const built = run('print(json.dumps({"paths": P, "cycle": cycle(), "post": ok(), "numpy": numpy is not None}))');
    const P = built.paths;
    const names = built.numpy ? ['meta', 'svec', 'nvec', 'nmeta'] : ['meta'];
    assert.deepEqual(Object.keys(built.post).sort(), [...names].sort(), JSON.stringify(built));
    assert.ok(Object.values(built.post).every(Boolean), 'fresh caches are private: ' + JSON.stringify(built.post));
    if (built.numpy) assert.ok(built.cycle.encoded.skills > 0 && built.cycle.encoded.notes > 0, JSON.stringify(built.cycle));
    const reuse = run('print(json.dumps(cycle()))');
    assert.deepEqual([reuse.planted, reuse.dirty, reuse.reparsed, reuse.encoded], [false, false, 0, { skills: 0, notes: 0 }],
      'control: a private cache is trusted and reused: ' + JSON.stringify(reuse));
    // 2. Not private: planted content made permissive (one link), valid vectors behind a second link.
    const vdir = victimDir(sandbox.paths.root);
    const meta = JSON.parse(fs.readFileSync(P.meta, 'utf8'));
    meta.skills['planted-skill'] = { ...meta.skills['pdf-tools'], name: 'planted-skill', dir: 'planted-skill' };
    const planted = JSON.stringify(meta);
    fs.writeFileSync(P.meta, planted);
    loosen(P.meta);
    const peers = {};
    if (built.numpy) {
      fs.writeFileSync(P.nmeta, JSON.stringify({ meta: [{ file: 'planted.md', desc: 'planted', path: 'planted', src: '', superseded: false }],
        dim: 384, model: 'onnx/model_quantized.onnx', router: '1.0.0' }));
      loosen(P.nmeta);
      // Skill vectors: their valid bytes now live in an outside file with marker ACEs; our name is its second link.
      peers.svec = markedVictim(vdir, 'svec.victim', fs.readFileSync(P.svec));
      hardlinkInto(peers.svec, P.svec);
      // Note vectors: only a second link (the peer shares our private DACL / 0600).
      peers.nvec = path.join(vdir, 'nvec.peer');
      fs.linkSync(P.nvec, peers.nvec);
    }
    const before = victimState(Object.values(peers));
    const res = run('print(json.dumps({"pre": ok(), "cycle": cycle(), "post": ok(), "nmeta": open(P["nmeta"], encoding="utf-8").read() if os.path.lexists(P["nmeta"]) else ""}))');
    assert.deepEqual(res.pre, Object.fromEntries(names.map(n => [n, false])), 'private_file_ok() refuses every one: ' + JSON.stringify(res.pre));
    assert.deepEqual([res.cycle.planted, res.cycle.dirty], [false, true], 'Index.load() did not trust the permissive meta: ' + JSON.stringify(res.cycle));
    assert.equal(res.cycle.reparsed, Object.keys(SKILLS).length, 'every skill parsed anew');
    if (built.numpy) {
      assert.deepEqual(res.cycle.encoded, built.cycle.encoded, 'load_rows() refused both .npz: every vector encoded anew');
      assert.ok(!res.nmeta.includes('planted.md'), 'Semantic.sync() rewrote the permissive note list');
    }
    assert.ok(Object.values(res.post).every(Boolean), 'rewritten private: ' + JSON.stringify(res.post));
    for (const n of names) assertPrivateFile(P[n], n);
    assert.ok(!fs.readFileSync(P.meta, 'utf8').includes('planted-skill'), 'the planted skill never surfaced');
    for (const [k, v] of Object.entries(peers)) assert.equal(fs.lstatSync(v).nlink, 1, k + ': only our name left the peer');
    assert.deepEqual(victimState(Object.values(peers)), before, 'peers keep their bytes and whole security descriptors');
    // 3. Control: the very same planted meta as a PRIVATE file is trusted — the refusal above came from the file check.
    fs.unlinkSync(P.meta);
    fs.writeFileSync(P.meta, planted, { mode: 0o600 });
    privatize(P.meta);
    assert.deepEqual(run('print(json.dumps({"ok": r.private_file_ok(P["meta"]), "planted": "planted-skill" in r.Index().load().skills}))'),
      { ok: true, planted: true });
    // 4. Pass-5 P1-01/P1-02 (router on «macOS», descriptor-bound acl_get_fd_np / acl_set_fd_np): a 0600 one-link file
    // whose ACL grants «user:other allow read» is NOT private and is re-made without the entry; own allow and deny entries
    // pass, an unparsable entry or a failing acl_get_fd_np fails closed; a fresh temp file loses an inherited entry on its
    // 0-byte fd BEFORE any payload byte is written (EXPOSED == []), and _ensure_private_dir protects graph_dir() too.
    const DAR = ROUTER_DARWIN_HARNESS + [
      'def _fstat(self, fd):',
      '    st = DIR_FDS[fd] if fd in DIR_FDS else REAL.fstat(fd)',
      '    mode = (stat.S_IFDIR | 0o700) if stat.S_ISDIR(st.st_mode) else (stat.S_IFREG | 0o600)',
      '    return types.SimpleNamespace(st_mode=mode, st_ino=st.st_ino, st_dev=0, st_nlink=st.st_nlink, st_uid=0,',
      '                                 st_size=st.st_size, st_mtime=st.st_mtime, st_mtime_ns=st.st_mtime_ns)',
      'P.fstat = _fstat',
      '_lst = P.lstat',
      'P.lstat = lambda self, p: types.SimpleNamespace(**dict(vars(_lst(self, p)), st_dev=0))',
      'base = REAL.path.join(REAL.environ["TEMP"], "darwin-acl"); REAL.makedirs(base, exist_ok=True)',
      'f = REAL.path.join(base, "notes_vectors.json"); open(f, "wb").write(b"{\\"meta\\": []}\\n")',
      'res = {}',
      'def pf(lines):',
      '    ACL[ino(f)] = lines',
      '    return r.private_file_ok(f)',
      'res["foreign"] = pf(["user:other allow read"]); res["clean"] = pf([]); res["own"] = pf(["user:alice allow read,write"])',
      'res["deny"] = pf(["group:everyone deny delete"]); res["inherited"] = pf(["user:bob inherited allow read"]); res["garbage"] = pf(["nonsense"])',
      'ACL[ino(f)] = []; FLAGS["lsfail"] = True; res["lsfail"] = r.private_file_ok(f); FLAGS["lsfail"] = False',
      'ACL[ino(base)] = ["group:staff allow read"]; res["dirForeign"] = r.private_dir_ok(base)',
      'ACL[ino(base)] = []; res["dirClean"] = r.private_dir_ok(base)',
      'EXPOSED.clear(); CLEARS.clear()',
      'ACL[ino(f)] = ["user:other allow read"]; old = ino(f)',
      'res["remat"] = r._rematerialize_private(f); res["rematNew"] = ino(f) != old; res["rematOk"] = r.private_file_ok(f)',
      'res["rematBytes"] = open(f, "rb").read().decode()',
      'FLAGS["inherit"] = True; CLEARS.clear(); g = REAL.path.join(base, "skills_router_meta_x.json")',
      'r.atomic_write(g, "{}"); res["inheritStripped"] = r.private_file_ok(g); res["clears"] = len(CLEARS); res["exposed"] = list(EXPOSED)',
      'FLAGS["sticky"] = True; before = ino(g)',
      'try:',
      '    r.atomic_write(g, "{\\"new\\": 1}"); res["sticky"] = "written"',
      'except OSError:',
      '    res["sticky"] = "refused"',
      'res["stickySame"] = ino(g) == before and open(g).read() == "{}"; res["leftovers"] = [n for n in REAL.listdir(base) if ".tmp-" in n]',
      'FLAGS["inherit"] = False',
      'd2 = REAL.path.join(base, "ipc"); REAL.makedirs(d2, exist_ok=True); ACL[ino(d2)] = ["user:bob allow list,search,file_inherit"]',
      'try:',
      '    r._ensure_private_dir(d2); res["dirSticky"] = "ok"',
      'except OSError:',
      '    res["dirSticky"] = "refused"',
      'FLAGS["sticky"] = False; r._ensure_private_dir(d2); res["dirStripped"] = r.private_dir_ok(d2)',
      'ACL[ino(r.graph_dir())] = ["user:bob allow read"]; r._ensure_private_dir(r.cache_dir()); res["graphRootStripped"] = r.private_dir_ok(r.graph_dir())',
      'print(json.dumps(res))'].join('\n');
    const dar = run(DAR);
    assert.deepEqual([dar.foreign, dar.clean, dar.own, dar.deny, dar.inherited, dar.garbage, dar.lsfail],
      [false, true, true, true, false, false, false], 'private_file_ok() on darwin: ' + JSON.stringify(dar));
    assert.deepEqual([dar.dirForeign, dar.dirClean], [false, true], 'private_dir_ok() on darwin');
    assert.deepEqual([dar.remat, dar.rematNew, dar.rematOk, dar.rematBytes], ['rewritten', true, true, '{"meta": []}\n'],
      '_rematerialize_private() re-makes the ACL-shared 0600 file: ' + JSON.stringify(dar));
    assert.ok(dar.inheritStripped && dar.clears >= 1 && dar.exposed.length === 0, 'inherited entry stripped on 0-byte fd BEFORE payload write: ' + JSON.stringify(dar));
    assert.deepEqual([dar.sticky, dar.stickySame, dar.leftovers], ['refused', true, []], 'a surviving entry stops the write before payload');
    assert.deepEqual([dar.dirSticky, dar.dirStripped, dar.graphRootStripped], ['refused', true, true], '_ensure_private_dir strips dir & graph_dir ACLs by fd');
    const rsrc = fs.readFileSync(ROUTER, 'utf8');
    assert.ok(!/\["\/bin\/(chmod|ls)"/.test(rsrc), 'router: no pathname /bin/ls or /bin/chmod subprocesses');
    assert.match(rsrc, /_darwin_make_private_fd\(fd,/, '_ensure_private_dir & atomic_write strip ACLs on the open descriptor');
    assert.match(rsrc, /_ensure_graph_root\(\)/, 'router protects graph_dir() root before child directories');
    // 5. Pass-5 P2-01/P2-02 (Windows, real files): os.replace() is the whole replacement — nothing is unlinked first, and
    // os.chmod() is NEVER called on an existing target (every ReadOnly replacement target, 1-link or multi-link, is refused
    // without touching attributes; a failed replacement keeps the old target whole).
    const awBody = rsrc.slice(rsrc.indexOf('def atomic_write('), rsrc.indexOf('def _win_prepare_target('));
    assert.ok(!/_win_drop_foreign_target|os\.unlink\(path\)/.test(awBody) && !/^\s*os\.chmod\(/m.test(rsrc),
      'router: no pre-replace unlink of target in atomic_write and no os.chmod anywhere');
    if (process.platform !== 'win32') return { numpy: built.numpy, encoded: built.cycle.encoded, darwin: dar };
    const win = run([
      'import ctypes',
      'from ctypes import wintypes',
      'base = os.path.join(os.environ["TEMP"], "ro-cases"); os.makedirs(base, exist_ok=True)',
      'out = os.path.join(os.environ["TEMP"], "ro-outside"); os.makedirs(out, exist_ok=True)',
      'ro = lambda p: bool(os.lstat(p).st_file_attributes & stat.FILE_ATTRIBUTE_READONLY)',
      'res = {}',
      'v = os.path.join(out, "outside-victim.txt"); open(v, "wb").write(b"victim bytes")',
      'm = os.path.join(base, "notes_vectors_x.json"); os.link(v, m); os.chmod(v, stat.S_IREAD)',
      'try:',
      '    res["roLink"] = r._rematerialize_private(m)',
      'except OSError as exc:',
      '    res["roLink"] = "refused " + type(exc).__name__',
      'res.update(victimRO=ro(v), victimBytes=open(v, "rb").read().decode(), managedLinks=os.lstat(m).st_nlink, managedBytes=open(m, "rb").read().decode())',
      's = os.path.join(base, "skills_router_meta_x.json"); open(s, "wb").write(b"{}"); os.chmod(s, stat.S_IREAD)',
      'try:',
      '    res["roSingle"] = r._rematerialize_private(s)',
      'except OSError as exc:',
      '    res["roSingle"] = "refused " + type(exc).__name__',
      'res.update(roSinglePrivate=r.private_file_ok(s), roSingleRO=ro(s), roSingleBytes=open(s, "rb").read().decode())',
      't = os.path.join(base, "notes_vectors_y.json"); open(t, "wb").write(b"old bytes")',
      'k = ctypes.WinDLL("kernel32", use_last_error=True); k.CreateFileW.restype = wintypes.HANDLE',
      'k.CreateFileW.argtypes = [wintypes.LPCWSTR, wintypes.DWORD, wintypes.DWORD, ctypes.c_void_p, wintypes.DWORD, wintypes.DWORD, wintypes.HANDLE]',
      'k.CloseHandle.argtypes = [wintypes.HANDLE]',
      'h = k.CreateFileW(t, 0x80000000, 1, None, 3, 0, None)',
      'try:',
      '    r.atomic_write(t, b"new bytes", binary=True); res["held"] = "written"',
      'except OSError:',
      '    res["held"] = "refused"',
      'k.CloseHandle(h)',
      'res.update(heldBytes=open(t, "rb").read().decode(), leftovers=[n for n in os.listdir(base) if ".tmp-" in n])',
      'r.atomic_write(t, b"new bytes", binary=True); res.update(after=open(t, "rb").decode() if False else open(t, "rb").read().decode(), afterPrivate=r.private_file_ok(t))',
      'os.chmod(v, stat.S_IWRITE | stat.S_IREAD); os.chmod(s, stat.S_IWRITE | stat.S_IREAD)',
      'print(json.dumps(res))'].join('\n'));
    assert.deepEqual([win.roLink, win.victimRO, win.victimBytes, win.managedLinks, win.managedBytes],
      ['refused PermissionError', true, 'victim bytes', 2, 'victim bytes'], 'ReadOnly hard-link peer untouched: ' + JSON.stringify(win));
    assert.deepEqual([win.roSingle, win.roSingleRO, win.roSingleBytes], ['refused PermissionError', true, '{}'], 'single-link ReadOnly target also refused without clearing ReadOnly');
    assert.deepEqual([win.held, win.heldBytes, win.leftovers], ['refused', 'old bytes', []], 'a failed os.replace keeps the old target whole');
    assert.deepEqual([win.after, win.afterPrivate], ['new bytes', true], 'released: replaced atomically, private');
    return { numpy: built.numpy, encoded: built.cycle.encoded, darwin: dar, windows: win };
  });

  add('T5.security.shpriv', 'Pass-3 P1-02: local-decision.sh — every ancestor ($HOME, .claude, hooks, scripts, memory-graph) refused when group/other-writable (0o022), private dirs when open at all (0o077), macOS ACL allow entries granting others write (or read on a private dir) refused — VM against mocked darwin / linux / win32 metadata; POSIX writes go through Python dir_fd (static); a bash mock install retires skills_router_*, re-makes hard-linked notes_vectors.*, cache file and permit as one-link files (peers untouched) and is idempotent (exit 120)', async sandbox => {
    const src = fs.readFileSync(SH, 'utf8');
    // Static: validator, privacy gate and the POSIX dir_fd writer are wired where the closure spec puts them.
    assert.match(src, /for p in "\$HOME" "\$CLAUDE_HOME_DIR" "\$HOOKS_DIR" "\$SCRIPTS_DIR"; do \[ -e "\$p" \] && args\+=\(A "\$p"\); done/);
    assert.match(src, /for p in "\$CACHE_DIR" "\$ONNX_DIR" "\$PACK_DIR" "\$PACK_DIR\/owned" "\$GRAPH_DIR\/ipc"; do \[ -e "\$p" \] && args\+=\(O "\$p"\); done/);
    // Pass-4 P1-01: memory-graph is a PRIVATE directory (0o077 + no foreign ACL entry) once repaired; before the repair
    // (chmod 700, macOS chmod -N) the pre-check only demands it be safe to repair.
    assert.match(src, /\[ -n "\$LD_REPAIRED" \] && graph=O\r?\n\s+for p in "\$HOME"[^\n]*\r?\n\s+\[ -e "\$GRAPH_DIR" \] && args\+=\("\$graph" "\$GRAPH_DIR"\)/);
    const fullCheck = /node -e "\$LD_DIR_CHECK_JS" A "\$HOME" A "\$CLAUDE_HOME_DIR" A "\$HOOKS_DIR" A "\$SCRIPTS_DIR" \\\r?\n\s+P "\$GRAPH_DIR" P "\$CACHE_DIR" P "\$ONNX_DIR" P "\$PACK_DIR" P "\$PACK_DIR\/owned" O "\$GRAPH_DIR\/ipc"/g;
    assert.equal((src.match(fullCheck) || []).length, 2, 'post-mkdir check and privacy_ready: four ancestors, memory-graph and every private dir as private');
    assert.ok(!/A "\$GRAPH_DIR"/.test(src), 'memory-graph is never checked as a mere ancestor after the repair');
    assert.match(src, /LD_PRIVATE_DIRS=\("\$GRAPH_DIR" "\$CACHE_DIR" "\$ONNX_DIR" "\$PACK_DIR" "\$PACK_DIR\/owned"\)/);
    assert.match(src, /chmod 700 "\$\{LD_PRIVATE_DIRS\[@\]\}"/);
    assert.match(src, /"\$POSIX_PY" -I -c "\$LD_DIRFD_PY" bootstrap-dirs "\$LD_HOME"/, 'POSIX: private dirs created and stripped by descriptor in LD_DIRFD_PY');
    assert.ok(!/\/bin\/chmod\s+-h\s+-N/.test(src), 'no pathname /bin/chmod -h -N left in local-decision.sh');
    assert.match(src, /if privacy_ready; then\r?\n\s+echo "[^"\n]*"\r?\n\s+exit 120/, 'privacy_ready gates exit 120');
    const block = (tag) => src.slice(src.indexOf('// >>> ' + tag), src.indexOf('// <<< ' + tag));
    assert.match(block('ld-dir-check'), /const mask = kind === "A" \? 0o022 : 0o077;/);
    assert.match(block('ld-dir-check'), /execFileSync\("\/bin\/ls", \["-lde", "--", p\]/);
    const py = src.slice(src.indexOf("LD_DIRFD_PY='"), src.indexOf('hook_registered() {'));
    assert.ok(!/\/bin\/ls|\/bin\/chmod/.test(py), 'LD_DIRFD_PY has zero /bin/ls or /bin/chmod pathname subprocesses');
    for (const needle of ['os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW | os.O_CLOEXEC', 'os.open(s, DIRF, dir_fd=fd)', 'os.O_EXCL | os.O_NOFOLLOW',
      'os.replace(tmp, name, src_dir_fd=tdfd, dst_dir_fd=dfd)', 'os.replace(name, name, src_dir_fd=sfd, dst_dir_fd=onnx)',
      'os.link(name, name + ".bak", src_dir_fd=onnx, dst_dir_fd=onnx, follow_symlinks=False)', 'follow_symlinks=False)',
      'os.unlink(n, dir_fd=graph)', 'fst.st_nlink != 1', 'h.update(chunk)', 'os.fchmod(f, 0o600)',
      // Pass-5: memory-graph private, descriptor-bound acl_get_fd_np / acl_set_fd_np, bootstrap-dirs, model staging & .bak under dir_fd.
      'PRIVATE = (".claude/memory-graph", ".claude/memory-graph/cache"', 'acl_get_fd_np', 'acl_set_fd_np', 'acl_make_private_fd',
      'bootstrap-dirs', 'os.mkdir(stage, 0o700, dir_fd=onnx)', 'os.rmdir(stage, dir_fd=onnx)', 'os.unlink(n, dir_fd=sfd)', '"--output", "-"',
      'os.link(tmp, bak, src_dir_fd=tdfd, dst_dir_fd=dfd, follow_symlinks=False)', 'os.replace(tmp, bak, src_dir_fd=tdfd, dst_dir_fd=dfd)']) {
      assert.ok(py.includes(needle), 'LD_DIRFD_PY: ' + needle);
    }
    assert.match(src, /find_posix_py\(\) \{\r?\n\s+case "\$\{OSTYPE:-\}" in darwin\*\|linux\*\)/);
    assert.match(src, /darwin\*\|linux\*\)\r?\n\s+if \[ -z "\$POSIX_PY" \]; then/, 'fail closed on macOS / Linux without a dir_fd Python');
    assert.match(src, /"\$POSIX_PY" -I -c "\$LD_DIRFD_PY" write "\$LD_HOME"/);
    assert.match(src, /"\$POSIX_PY" -I -c "\$LD_DIRFD_PY" legacy "\$LD_HOME"/);
    // Pass-4 P1-02: on POSIX the shell hands the model, memory_vec.py and settings.json (with their .bak) to LD_DIRFD_PY
    // BEFORE any of its own file work; node never touches these files there and nothing is emitted for a later write.
    for (const op of ['models-ok', 'install-models', 'memvec', 'settings']) {
      assert.match(src, new RegExp('"\\$POSIX_PY" -I -c "\\$LD_DIRFD_PY" ' + op + ' "\\$LD_HOME"'), 'LD_DIRFD_PY ' + op);
    }
    assert.ok(!/HM_LD_EMIT|HMPLAN|writeplan|LD_DIRFD_PY" place /.test(src), 'no node-side write plan and no stage-by-path placement left');
    const fnBody = (name) => { const i = src.indexOf(name + '() {'); assert.ok(i >= 0, name); return src.slice(i, src.indexOf('\n}\n', i)); };
    const im = fnBody('install_model');
    const posixBranch = im.slice(im.indexOf('if [ -n "$POSIX_PY" ]; then'), im.indexOf('return 0'));
    assert.ok(posixBranch.includes('install-models') && !/mktemp|chmod|cp --|\bdl\b|rm -rf|node -e/.test(posixBranch), 'POSIX model branch: only LD_DIRFD_PY');
    assert.ok(im.indexOf('install-models') < im.indexOf('mktemp -d'), 'mktemp staging only on the Git Bash fallback, after the POSIX return');
    const mal = fnBody('model_all_ok');
    assert.ok(mal.indexOf('models-ok') < mal.indexOf('model_file_ok'), 'model_all_ok: POSIX via models-ok, pathname hashing only as fallback');
    const mvAt = src.indexOf('MV_MSG="нет файла"');
    const mvPosix = src.indexOf('if [ -n "$POSIX_PY" ]; then', mvAt);
    assert.ok(mvPosix > mvAt && mvPosix < src.indexOf('node -e', mvAt) && src.slice(mvPosix, src.indexOf('node -e', mvAt)).includes('memvec'),
      'memory_vec.py: the POSIX branch comes first and runs no node');
    const hkAt = src.indexOf('HK_RC=0\n');
    assert.ok(src.slice(hkAt, src.indexOf('node -e', hkAt)).includes('LD_DIRFD_PY" settings'), 'settings.json: POSIX branch before the node fallback');
    assert.match(src, /darwin\*\|linux\*\) echo "ОШИБКА: \$dst — без Python с dir_fd писать по путям не буду\."/, 'write_atomic_file: no pathname fallback on POSIX');
    // VM: the ancestor / private-dir validator (LD_DIR_CHECK_JS) against mocked metadata — deterministic on every host.
    const H = '/Users/alice';
    const C = H + '/.claude';
    const G = C + '/memory-graph';
    const A4 = [H, C, C + '/hooks', C + '/scripts'];
    const P4 = [G + '/cache', G + '/onnx', H + '/.ai-driverpack', H + '/.ai-driverpack/owned'];
    const IPC = G + '/ipc';
    const dirArgs = [...A4.flatMap(p => ['A', p]), 'P', G, ...P4.flatMap(p => ['P', p]), 'O', IPC];
    const sane = () => Object.fromEntries([...A4.map(p => [p, { mode: 0o40755 }]), ...[G, ...P4].map(p => [p, { mode: 0o40700 }])]);
    const dirCheck = (platform, patch = {}, acl = {}) => runShBlock('ld-dir-check', { platform, stats: { ...sane(), ...patch }, acl, args: dirArgs });
    for (const platform of ['darwin', 'linux']) assert.deepEqual(dirCheck(platform), { code: 0, stderr: '' }, platform + ': a sane layout passes');
    for (const platform of ['darwin', 'linux']) {
      for (const p of [...A4, G]) {                           // 0775 on $HOME, .claude, hooks, scripts, memory-graph
        const r = dirCheck(platform, { [p]: { mode: 0o40775 } });
        assert.equal(r.code, 1, platform + ': 0775 ' + p);
        assert.ok(r.stderr.includes(p + ' — ') && r.stderr.includes('775'), r.stderr);
      }
      // Pass-4 P1-01: memory-graph is private — 0755 (group/other read) is refused, not just group/other write.
      const open = dirCheck(platform, { [G]: { mode: 0o40755 } });
      assert.equal(open.code, 1, platform + ': 0755 memory-graph refused');
      assert.ok(open.stderr.includes(G + ' — ') && open.stderr.includes('755'), open.stderr);
    }
    assert.equal(dirCheck('linux', { [C]: { mode: 0o40757 } }).code, 1, 'other-writable .claude');
    for (const p of [...P4, IPC]) {
      for (const mode of [0o40750, 0o40705, 0o40755]) assert.equal(dirCheck('linux', { [p]: { mode } }).code, 1, p + ' ' + mode.toString(8));
    }
    assert.equal(dirCheck('linux', { [IPC]: { mode: 0o40700 } }).code, 0, 'ipc is optional; present, it is private');
    assert.equal(dirCheck('linux', { [C + '/hooks']: { mode: 0o40755, uid: 0 } }).code, 1, 'another owner');
    assert.equal(dirCheck('darwin', { [C]: { mode: 0o120755, link: true } }).code, 1, 'a symlink in the chain');
    assert.equal(dirCheck('linux', { [P4[0]]: { mode: 0o100600, file: true } }).code, 1, 'a file in place of the cache directory');
    const acl = (p, ...lines) => dirCheck('darwin', {}, { [p]: lines });
    const staff = acl(C, 'group:staff allow write,add_file');
    assert.equal(staff.code, 1, 'untrusted group:staff allow write,add_file on .claude');
    assert.match(staff.stderr, /group:staff: write,add_file/);
    for (const p of [...A4, G]) assert.equal(acl(p, 'group:staff allow add_subdirectory').code, 1, 'ACL write right on ' + p);
    // Pass-4 P1-01: memory-graph is a private dir — a read-granting (or any) foreign allow entry is refused there, as on
    // every private dir; the owner's own entry and deny entries pass; an ancestor keeps the write-only rule.
    assert.equal(acl(G, 'group:staff allow read').code, 1, 'read ACL on memory-graph refused');
    assert.equal(acl(G, 'user:bob allow list,search,file_inherit,directory_inherit').code, 1, 'inheritable read ACL on memory-graph refused');
    assert.equal(acl(G, 'user:alice allow read,write,list,search').code, 0, 'own entry on memory-graph passes');
    assert.equal(acl(G, 'group:everyone deny delete').code, 0, 'deny on memory-graph passes');
    assert.equal(acl(P4[0], 'group:everyone allow readsecurity').code, 1, 'any foreign allow entry on a private dir is refused');
    assert.equal(acl(C, 'group:everyone allow readsecurity').code, 0, 'the same entry on an ancestor passes');
    assert.equal(acl(C + '/hooks', 'group:everyone inherited allow delete_child').code, 1, 'inherited allow entry');
    assert.equal(acl(C, 'user:alice allow list,add_file,search,delete,add_subdirectory,delete_child,writeattr,chown').code, 0, 'own entry passes');
    assert.equal(acl(C, 'group:everyone deny delete').code, 0, 'a deny entry only takes rights away');
    assert.equal(acl(C, 'group:staff allow list,search,readattr,readextattr,readsecurity').code, 0, 'read rights on an ancestor pass');
    assert.equal(acl(P4[0], 'group:staff allow list,search').code, 1, 'read rights on a private dir are refused');
    assert.equal(dirCheck('darwin', { [IPC]: { mode: 0o40700 } }, { [IPC]: ['group:staff allow read'] }).code, 1, 'read on ipc refused');
    assert.equal(acl(C, 'something nobody can parse').code, 1, 'an unparsable ACL entry fails closed');
    assert.equal(dirCheck('win32', { [C]: { mode: 0o40777, uid: 7 } }).code, 0, 'Git Bash on Windows: only the type is checked');
    assert.equal(dirCheck('win32', { [C]: { mode: 0o120777, link: true } }).code, 1, 'Git Bash on Windows: a link is still refused');
    // VM: the privacy gate behind «already installed» (LD_PRIVACY_JS) — one link and, on POSIX, yours and 0600.
    const F = { permit: H + '/.ai-driverpack/local-decision.json', pyTxt: H + '/.ai-driverpack/decision-python.txt', owned: H + '/.ai-driverpack/owned/local-decision' };
    const privArgs = [G, G + '/cache', IPC, F.permit, F.pyTxt, F.owned];
    const priv = (platform, patch = {}, dirs = { [G + '/cache']: ['skills_router_meta_x.json'] }) => runShBlock('ld-privacy', { platform, args: privArgs, dirs,
      stats: { [G + '/cache']: { mode: 0o40700 }, [F.permit]: { mode: 0o100600, file: true }, [F.pyTxt]: { mode: 0o100600, file: true },
        [G + '/cache/skills_router_meta_x.json']: { mode: 0o100600, file: true }, ...patch } }).code;
    assert.equal(priv('darwin'), 0, 'a private install is ready');
    assert.equal(priv('linux', { [F.permit]: { mode: 0o100600, file: true, nlink: 2 } }), 1, 'hard-linked permit');
    assert.equal(priv('linux', { [F.permit]: { mode: 0o100644, file: true } }), 1, '0644 permit');
    assert.equal(priv('linux', { [F.pyTxt]: { mode: 0o100600, file: true, uid: 0 } }), 1, 'decision-python.txt of another user');
    assert.equal(priv('linux', { [F.owned]: { mode: 0o100640, file: true } }), 1, 'owned marker 0640');
    assert.equal(priv('linux', { [G + '/skills_router_meta.json']: { mode: 0o100600, file: true } }), 1, 'a first-release cache present');
    assert.equal(priv('linux', { [G + '/notes_vectors.npz']: { mode: 0o100600, file: true, nlink: 2 } }), 1, 'hard-linked notes_vectors.npz');
    assert.equal(priv('linux', { [G + '/notes_vectors.json']: { mode: 0o100600, file: true } }), 0, 'a private notes_vectors.json is fine');
    assert.equal(priv('linux', { [G + '/cache/skills_router_meta_x.json']: { mode: 0o100604, file: true } }), 1, 'cache file readable by others');
    assert.equal(priv('linux', { [IPC]: { mode: 0o40700 }, [IPC + '/server_x.json']: { mode: 0o100600, file: true, nlink: 3 } },
      { [G + '/cache']: ['skills_router_meta_x.json'], [IPC]: ['server_x.json'] }), 1, 'hard-linked ipc state');
    assert.equal(priv('linux', { [G + '/cache/l']: { mode: 0o120777, link: true } }, { [G + '/cache']: ['l'] }), 1, 'a symlink in the cache');
    assert.equal(priv('win32', { [F.permit]: { mode: 0o100666, file: true } }), 0, 'Windows: mode bits mean nothing');
    assert.equal(priv('win32', { [F.permit]: { mode: 0o100666, file: true, nlink: 2 } }), 1, 'Windows: the link count still counts');
    // Pass-4 P1-01: on macOS a 0600 one-link file with a foreign ACL allow entry is NOT private — every file of the gate
    // is listed in ONE /bin/ls -lde call; the owner's entry and deny entries pass, an unparsable entry fails closed.
    const NOTES = G + '/notes_vectors.json';
    const privAcl = (platform, aclMap) => {
      const calls = [];
      const r = runShBlock('ld-privacy', { platform, args: privArgs, dirs: { [G + '/cache']: ['skills_router_meta_x.json'] }, acl: aclMap, calls,
        stats: { [G + '/cache']: { mode: 0o40700 }, [F.permit]: { mode: 0o100600, file: true }, [F.pyTxt]: { mode: 0o100600, file: true },
          [NOTES]: { mode: 0o100600, file: true }, [G + '/cache/skills_router_meta_x.json']: { mode: 0o100600, file: true } } });
      return { code: r.code, calls };
    };
    const clean = privAcl('darwin', {});
    assert.equal(clean.code, 0, 'darwin: clean private files are ready');
    assert.equal(clean.calls.length, 1, 'one ls call for every private file');
    assert.deepEqual([...clean.calls[0]].sort(), [F.permit, F.pyTxt, NOTES, G + '/cache/skills_router_meta_x.json'].sort());
    assert.equal(privAcl('darwin', { [NOTES]: ['user:other allow read'] }).code, 1, '0600 notes_vectors.json with «user:other allow read» refused');
    assert.equal(privAcl('darwin', { [F.permit]: ['user:bob inherited allow read'] }).code, 1, 'inherited foreign read on the permit refused');
    assert.equal(privAcl('darwin', { [G + '/cache/skills_router_meta_x.json']: ['group:staff allow readattr'] }).code, 1, 'any foreign allow on a cache file');
    assert.equal(privAcl('darwin', { [NOTES]: ['user:alice allow read,write'] }).code, 0, 'own allow entry passes');
    assert.equal(privAcl('darwin', { [F.permit]: ['group:everyone deny delete'] }).code, 0, 'a deny entry passes');
    assert.equal(privAcl('darwin', { [F.permit]: ['nonsense'] }).code, 1, 'an unparsable entry fails closed');
    const lin = privAcl('linux', { [NOTES]: ['user:other allow read'] });
    assert.deepEqual([lin.code, lin.calls.length], [0, 0], 'Linux: no ls (POSIX ACL entries show up in the group bits)');
    // Pass-4: the real LD_DIRFD_PY text against an in-memory POSIX file system with macOS ACL entries (DIRFD_HARNESS).
    const harnessFile = path.join(sandbox.paths.root, 'dirfd-harness.py');
    fs.writeFileSync(harnessFile, DIRFD_HARNESS);
    const hr = spawnSync(needPython(), ['-I', harnessFile, SH], { encoding: 'utf8', timeout: SLOW, windowsHide: true });
    assert.ifError(hr.error);
    assert.equal(hr.status, 0, hr.stdout + hr.stderr);
    const D = lastJson(hr.stdout);
    assert.deepEqual(D.acl, {
      foreign: false, clean: true, own: true, ownOtherUid: false, deny: true, inherited: false, garbage: false,
      ancRead: true, ancWrite: false, ancOnlyInherit: false, getfail: false, make: 0, stripped: [],
      makeOps: ['acl_get', 'acl_clear', 'acl_get'], sticky: 1
    }, 'acl_private_fd / acl_ancestor_fd: ' + JSON.stringify(D.acl));
    const L = D.legacy;
    assert.equal(L.code, 0, JSON.stringify(L));
    assert.deepEqual([L.notesNew, L.notesAcl, L.notesBytes, L.notesMode], [true, [], '{"meta": []}\n', 0o600], 'ACL-shared 0600 notes_vectors.json re-made: ' + JSON.stringify(L));
    assert.deepEqual([L.npzSame, L.retired, L.cacheNew, L.cacheAcl, L.ipcSame], [true, true, true, [], true], JSON.stringify(L));
    assert.deepEqual([L.exposed, L.pathMutations, L.subprocess], [[], [], 0], 'legacy: zero exposed bytes, zero path mutations, zero subprocesses');
    for (const k of ['graph755', 'graphAcl']) {
      assert.equal(D[k].code, 1, k + ': ' + JSON.stringify(D[k]));
      assert.match(D[k].err, /memory-graph/, k);
    }
    const S1 = D.settings1;
    assert.equal(S1.code, 0, JSON.stringify(S1));
    const ourHook = ourHookGroups(S1.data);
    assert.deepEqual([S1.data.model, ourHook.length, ourHook[0].hooks[0].timeout, ourHook[0].hooks[0].command],
      ['x', 1, 1, 'node "/Users/alice/.claude/hooks/skill-decision-hook.mjs"'], JSON.stringify(S1.data));
    assert.deepEqual([S1.bak, S1.bakLinks, S1.links, S1.mode], ['{\n  "model": "x"\n}\n', 1, 1, 0o600], 'settings.json.bak: an exclusive copy of the original');
    assert.deepEqual([S1.acl, S1.bakAcl, S1.exposed, S1.leftovers, S1.pathMutations, S1.subprocess], [[], [], [], [], [], 0],
      'Pass-5 P1-01/P1-02: stripped before first payload byte in private stage, zero path mutations, zero subprocesses');
    assert.ok(S1.stageFirst.length >= 1 && S1.stageFirst.every(Boolean), 'stage stripped before any file created inside: ' + JSON.stringify(S1.stageFirst));
    assert.equal(D.settings2.code, 10, 'already written: ' + JSON.stringify(D.settings2));
    assert.deepEqual([D.settings3.code, D.settings3.timeouts, D.settings3.bak], [0, [1], '{\n  "model": "x"\n}\n'], 'timeout 2 normalised, the original .bak kept');
    assert.deepEqual([D.settingsBad, D.settingsNaN], [12, 12], 'not JSON / NaN: never touched');
    assert.deepEqual([D.settingsForced.code, D.settingsForced.acl, D.settingsForced.exposed, D.settingsForced.pathMutations], [0, [], [], []],
      'forced birth ACL cleared on 0-byte fd before payload write: ' + JSON.stringify(D.settingsForced));
    assert.deepEqual([D.settingsSticky.code, D.settingsSticky.same, D.settingsSticky.writes, D.settingsSticky.leftovers], [1, true, [], []],
      'surviving ACL: zero payload writes, nothing published ' + JSON.stringify(D.settingsSticky));
    assert.deepEqual([D.swap.code, D.swap.swapped, D.swap.published, D.swap.leftovers, D.swap.exposed, D.swap.pathMutations],
      [0, true, [[], true], [], [], []], 'Pass-5 P1-02 mid-flight ancestor swap: descriptors unaffected, decoy untouched ' + JSON.stringify(D.swap));
    assert.equal(D.swap.decoy['settings.json'][1], 'decoy settings', 'decoy settings.json untouched');
    const M1 = D.memvec1;
    assert.deepEqual([M1.code, M1.patched, M1.mode, M1.links, M1.bakLinks], [0, true, 0o644, 1, 1], JSON.stringify(M1));
    assert.match(M1.bak, /C--Users-someone/, 'memory_vec.py.bak keeps the original');
    assert.deepEqual(M1.pathMutations, [], 'memvec: no mutation by path');
    assert.match(D.memvec2.out, /правка не нужна/);
    const I = D.install;
    assert.equal(I.code, 0, JSON.stringify(I));
    for (const n of MODEL_FILES) assert.deepEqual(I.placed[n], ['mock ' + n, 0o600, 1, []], n + ': placed through the stage descriptor');
    assert.deepEqual([I.bak, I.stages, I.exposed, I.pathMutations], ['foreign model config', [], [], []], 'foreign model kept as .bak, stage removed, zero exposed bytes, nothing by path');
    assert.deepEqual([D.modelsOk, D.modelsOkAcl, D.modelsOk644], [0, 1, 1], 'models-ok: ready; a foreign ACL entry or 0644 is not');
    const DL = D.download;
    assert.deepEqual([DL.code, DL.bytes, DL.replaced, DL.mode, DL.stages, DL.pathMutations], [0, 'real special tokens', true, 0o600, [], []], JSON.stringify(DL));
    assert.equal(DL.curl.length, 1);
    assert.deepEqual(DL.curl[0].slice(-4), ['--output', '-', '--', 'https://hf.invalid/x/special_tokens_map.json'], 'curl writes to its stdout only');
    assert.ok(!DL.curl[0].includes('-o') && DL.curl[0].includes('--proto') && DL.curl[0].includes('=https'), JSON.stringify(DL.curl[0]));
    assert.equal(D.downloadOk, 0, 'the downloaded file passes models-ok (SHA-256 from the descriptor)');
    assert.deepEqual([D.tampered.code, D.tampered.same, D.tampered.stages], [3, true, []], 'SHA-256 mismatch: nothing placed ' + JSON.stringify(D.tampered));
    assert.match(D.tampered.err, /НЕ СОВПАЛ SHA-256/);
    assert.deepEqual([D.write.code, D.write.bytes, D.write.mode], [0, '{"ready": true}\n', 0o600], JSON.stringify(D.write));
    assert.deepEqual([D.boot.code, D.boot.pathMutations, D.boot.subprocess, D.checkOk, D.bootRepair.code, D.bootRepair.mode, D.bootRepair.acl,
      D.boot775.code, D.bootCache755.code, D.bootAncestorWrite], [0, [], 0, 0, 0, 0o700, [], 1, 1, 1], 'bootstrap-dirs & check-dirs by descriptor');
    assert.deepEqual([D.hookReg.ok, D.hookReg.timeout2, D.hookReg.otherPath, D.hookReg.badJson, D.hookReg.pathMutations], [0, 1, 1, 1, []]);
    assert.deepEqual([D.permit.mockOk, D.permit.mockOutside, D.permit.real, D.permit.notReady], [0, 1, 0, 1]);
    assert.deepEqual([D.privacy.ready, D.privacy.cacheAcl, D.privacy.permitLinked, D.privacy.legacy, D.privacy.noPyTxt, D.privacy.again, D.privacy.pathMutations],
      [0, 1, 1, 1, 1, 0, []], 'privacy-ready by descriptor');
    // Pass-4: the hook's privateIpcState() on «macOS» (block «ipc-privacy» in a VM, fake asynchronous /bin/ls).
    const hookText = fs.readFileSync(HOOK, 'utf8');
    const hookBlock = hookText.slice(hookText.indexOf('// >>> ipc-privacy'), hookText.indexOf('// <<< ipc-privacy'));
    assert.ok(hookBlock.length > 200, 'hook block «ipc-privacy» found');
    const { EventEmitter } = require('events');
    const ipcCheck = async ({ fileAcl = [], dirAcl = [], code = 0, silent = false, platform = 'darwin' } = {}) => {
      const spawned = [];
      const ls = (cmd, argv) => {
        spawned.push([cmd, ...argv]);
        const child = new EventEmitter();
        child.stdout = new EventEmitter();
        child.stdout.setEncoding = () => {};
        child.kill = () => {};
        if (!silent) setImmediate(() => {
          child.stdout.emit('data', 'drwx------+ 3 alice staff 96 Nov 16 10:00 /u/ipc\n' + dirAcl.map((l, i) => ' ' + i + ': ' + l + '\n').join('') +
            '-rw-------+ 1 alice staff 64 Nov 16 10:00 /u/ipc/server_x.json\n' + fileAcl.map((l, i) => ' ' + i + ': ' + l + '\n').join(''));
          child.emit('close', code);
        });
        return child;
      };
      const stats = { '/u/ipc': { dir: true, mode: 0o40700 }, '/u/ipc/server_x.json': { dir: false, mode: 0o100600 } };
      const ctx = require('vm').createContext({ spawn: ls, IS_WIN: false, DACL_TIMEOUT_MS: 220, left: () => 1000, WIN_DACL_PY: '',
        pythonCandidates: async () => [], setTimeout, clearTimeout, setImmediate, os: { userInfo: () => ({ username: 'alice' }) },
        process: { platform, getuid: () => 501 },
        lstatOrNull: async p => { const s = stats[p]; return s ? { isDirectory: () => s.dir, isFile: () => !s.dir, isSymbolicLink: () => false, uid: 501, mode: s.mode, nlink: 1 } : null; } });
      require('vm').runInContext(hookBlock, ctx);
      const ok = await require('vm').runInContext('privateIpcState("/u/ipc", "/u/ipc/server_x.json")', ctx);
      return { ok, spawned };
    };
    const hClean = await ipcCheck();
    assert.equal(hClean.ok, true, 'hook: clean ipc dir and state file are private');
    assert.deepEqual(hClean.spawned, [['/bin/ls', '-lde', '--', '/u/ipc', '/u/ipc/server_x.json']], 'one asynchronous ls for both');
    assert.equal((await ipcCheck({ fileAcl: ['user:other allow read'] })).ok, false, 'hook: 0600 state with «user:other allow read» refused');
    assert.equal((await ipcCheck({ dirAcl: ['group:staff allow list,search'] })).ok, false, 'hook: foreign entry on the ipc dir refused');
    assert.equal((await ipcCheck({ fileAcl: ['user:alice allow read,write'] })).ok, true, 'hook: own entry passes');
    assert.equal((await ipcCheck({ fileAcl: ['group:everyone deny delete'] })).ok, true, 'hook: deny passes');
    assert.equal((await ipcCheck({ fileAcl: ['nonsense'] })).ok, false, 'hook: unparsable entry fails closed');
    assert.equal((await ipcCheck({ code: 1 })).ok, false, 'hook: failing ls fails closed');
    const t0 = performance.now();
    assert.equal((await ipcCheck({ silent: true })).ok, false, 'hook: ls that never answers fails closed');
    assert.ok(performance.now() - t0 < 2000, 'bounded by DACL_TIMEOUT_MS');
    const hLinux = await ipcCheck({ platform: 'linux', fileAcl: ['user:other allow read'] });
    assert.deepEqual([hLinux.ok, hLinux.spawned.length], [true, 0], 'hook on Linux: mode bits only, no ls');
    // Real bash, mock ONNX, HOME inside the sandbox: retirement, re-materialisation of hard links, idempotency.
    const bash = bashPath();
    if (!bash) return { bashRun: false };
    const inner = path.join(sandbox.paths.root, 'inner');
    const home = path.join(inner, 'home');
    const mock = path.join(sandbox.paths.root, 'mock');
    fakeModel(mock);
    const g = path.join(home, '.claude', 'memory-graph');
    write(path.join(home, '.claude', 'settings.json'), '{\n  "model": "x"\n}\n');
    const RETIRED = ['skills_router_vectors.npz', 'skills_router_meta.json', 'skills_router_server.json'];
    for (const n of RETIRED) write(path.join(g, n), 'legacy ' + n);
    const notesJson = path.join(g, 'notes_vectors.json');
    const jsonBytes = Buffer.from('{"meta": [], "dim": 384}\n');
    write(notesJson, jsonBytes);
    const vdir = victimDir(sandbox.paths.root);
    const notesNpz = path.join(g, 'notes_vectors.npz');
    const vNpz = markedVictim(vdir, 'notes-npz.victim', Buffer.from('npz bytes of the first release'));
    hardlinkInto(vNpz, notesNpz);
    const cacheF = path.join(g, 'cache', 'notes_vectors_0123456789abcdef.json');
    const vCache = markedVictim(vdir, 'cache.victim', Buffer.from('{"cache": true}'));
    hardlinkInto(vCache, cacheF);
    if (process.platform !== 'win32') {                       // a sane prior layout: ancestors 0755, the private cache 0700
      for (const d of [home, path.join(home, '.claude'), g]) fs.chmodSync(d, 0o755);
      fs.chmodSync(path.join(g, 'cache'), 0o700);
    }
    const before = victimState([vNpz, vCache]);
    const sh = () => {
      const env = { ...sandbox.env, HOME: home, HM_TEST_SANDBOX: '1', HM_SANDBOX_DIR: inner, HM_DECISION_MOCK_ONNX_DIR: mock };
      delete env.HM_DRY_RUN;
      const r = spawnSync(bash, [SH.replace(/\\/g, '/')], { cwd: sandbox.paths.root, env, encoding: 'utf8', timeout: SLOW, windowsHide: true });
      assert.ifError(r.error);
      return r;
    };
    const first = sh();
    assert.equal(first.status, 0, first.stdout + first.stderr);
    for (const n of RETIRED) assert.ok(!lexists(path.join(g, n)), n + ' retired');
    assert.deepEqual(fs.readFileSync(notesJson), jsonBytes, 'notes_vectors.json byte for byte');
    for (const [f, v] of [[notesNpz, vNpz], [cacheF, vCache]]) {
      assert.equal(fs.lstatSync(f).nlink, 1, f + ': one link');
      assert.deepEqual(fs.readFileSync(f), fs.readFileSync(v), f + ': the same bytes');
      if (process.platform !== 'win32') assert.equal(fs.lstatSync(f).mode & 0o077, 0, f + ': 0600');
      assert.equal(fs.lstatSync(v).nlink, 1, v + ': only our name left it');
    }
    assert.deepEqual(victimState([vNpz, vCache]), before, 'peers keep bytes, mode and (Windows) security descriptor');
    const again = sh();
    assert.equal(again.status, 120, 'idempotent: ' + again.stdout + again.stderr);
    // A reappearing first-release cache, then a hard-linked permit: «not ready» each time, fixed, then 120 again.
    write(path.join(g, 'skills_router_server.json'), '{"port": 1}');
    const legacy = sh();
    assert.equal(legacy.status, 0, 'a legacy cache is not «already installed»: ' + legacy.stdout + legacy.stderr);
    assert.ok(!lexists(path.join(g, 'skills_router_server.json')));
    assert.equal(sh().status, 120);
    const permit = path.join(home, '.ai-driverpack', 'local-decision.json');
    const vPermit = markedVictim(vdir, 'permit.victim', fs.readFileSync(permit));
    hardlinkInto(vPermit, permit);
    const vpBefore = victimState([vPermit]);
    const relinked = sh();
    assert.equal(relinked.status, 0, 'a hard-linked permit is not «already installed»: ' + relinked.stdout + relinked.stderr);
    assert.equal(fs.lstatSync(permit).nlink, 1);
    assert.equal(JSON.parse(fs.readFileSync(permit, 'utf8')).ready, true);
    assert.equal(fs.lstatSync(vPermit).nlink, 1);
    assert.deepEqual(victimState([vPermit]), vpBefore, 'outside permit peer untouched');
    assert.equal(sh().status, 120, 'one link again: already installed');
    // Pass-4 P1-02 (mocked macOS): the same script under bash with OSTYPE=darwin and a stand-in POSIX_PY
    // ($HOME/.local/bin/python3: answers the dir_fd probe, records every LD_DIRFD_PY operation, writes only what `write`
    // would). The shell must hand the legacy caches, the model, memory_vec.py and settings.json to LD_DIRFD_PY and write
    // none of them by path itself: the seeded settings.json and memory_vec.py stay byte for byte, no .bak copy appears and
    // no stage or model file shows up in onnx. Git Bash only — on a real Mac a real python3 would answer instead.
    let darwinRun = false;
    if (process.platform === 'win32') {
      const inner2 = path.join(sandbox.paths.root, 'inner-darwin');
      const home2 = path.join(inner2, 'home');
      write(path.join(home2, '.local', 'bin', 'python3'), FAKE_POSIX_PY);
      const settings2 = path.join(home2, '.claude', 'settings.json');
      const settingsBytes = Buffer.from('{\n  "model": "x"\n}\n');
      write(settings2, settingsBytes);
      const memVec2 = path.join(home2, '.claude', 'scripts', 'memory_vec.py');
      const memVecBytes = Buffer.from('from pathlib import Path\nMEM = Path.home() / ".claude" / "projects" / "C--Users-someone" / "memory"\n');
      write(memVec2, memVecBytes);
      const ops = path.join(sandbox.paths.root, 'darwin-ops.txt');
      const env2 = { ...sandbox.env, HOME: home2, HM_TEST_SANDBOX: '1', HM_SANDBOX_DIR: inner2, HM_DECISION_MOCK_ONNX_DIR: mock,
        OSTYPE: 'darwin23', HM_T_OPS: ops.replace(/\\/g, '/') };
      delete env2.HM_DRY_RUN;
      const dr = spawnSync(bash, [SH.replace(/\\/g, '/')], { cwd: sandbox.paths.root, env: env2, encoding: 'utf8', timeout: SLOW, windowsHide: true });
      assert.ifError(dr.error);
      assert.equal(dr.status, 0, dr.stdout + dr.stderr);
      const seenOps = fs.readFileSync(ops, 'utf8').split(/\r?\n/).filter(Boolean);
      assert.deepEqual(seenOps, ['check-dirs', 'bootstrap-dirs', 'legacy', 'install-models', 'check-dirs', 'write', 'write', 'write', 'memvec', 'settings', 'write'],
        'every directory and file operation went to LD_DIRFD_PY, in order: ' + seenOps.join(',') + '\n' + dr.stdout);
      assert.deepEqual(fs.readFileSync(settings2), settingsBytes, 'settings.json: nothing but LD_DIRFD_PY touched it');
      assert.deepEqual(fs.readFileSync(memVec2), memVecBytes, 'memory_vec.py: nothing but LD_DIRFD_PY touched it');
      for (const p of [settings2 + '.bak', memVec2 + '.bak']) assert.ok(!lexists(p), 'no .bak written by path: ' + p);
      assert.deepEqual(fs.readdirSync(path.join(home2, '.claude', 'memory-graph', 'onnx')), [], 'onnx: no stage and no model file written by the shell');
      assert.match(dr.stdout, /модель: \(stand-in\) all five placed/);
      darwinRun = true;
    }
    return { bashRun: true, darwinRun };
  });
  return tests;
}


function tier6Process(s, cmd, args, env = s.env, status = 0) {
  const r = spawnSync(cmd, args, { cwd: s.paths.root, env: { ...env, HM_TEST_SANDBOX: '1' },
    encoding: 'utf8', windowsHide: true, timeout: 90000 });
  assert.ifError(r.error);
  const output = r.stdout + r.stderr;
  assert.equal(r.status, status, output);
  return output;
}

const shPath = p => p.replace(/\\/g, '/').replace(/^([a-z]):/i, (_, drive) => '/' + drive.toLowerCase());
function tier6Bash() {
  if (process.platform !== 'win32') return '/bin/bash';
  const exe = [process.env.ProgramFiles, process.env['ProgramFiles(x86)']].filter(Boolean)
    .map(p => path.join(p, 'Git', 'bin', 'bash.exe')).find(p => fs.existsSync(p));
  assert.ok(exe, 'Git Bash is required to exercise macOS scripts on Windows');
  return exe;
}
function tier6Installer(s, platform, id, extra = {}, status = 0) {
  const win = platform === 'win32';
  const env = { ...s.env, NOMAD_HOME: '', HM_REMOTE_CACHE: '', HM_VENDOR_BUNDLED: '',
    LOCALAPPDATA: path.join(s.paths.userProfile, 'AppData', 'Local'),
    APPDATA: path.join(s.paths.userProfile, 'AppData', 'Roaming'),
    HM_VENDOR: path.join(s.paths.root, 'vendor'), ...extra };
  if (win) {
    const ps = path.join(process.env.SystemRoot, 'System32/WindowsPowerShell/v1.0/powershell.exe');
    env.PSModulePath = path.join(path.dirname(ps), 'Modules');
    return tier6Process(s, ps, ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass',
      '-File', path.join(ROOT, 'scripts/windows', id + '.ps1')], env, status);
  }
  for (const k of ['HOME','TMPDIR','HM_SANDBOX_DIR','HM_NOMAD_SRC','HM_VENDOR','HM_TEST_UV','HERMES_HOME']) {
    if (env[k]) env[k] = shPath(env[k]);
  }
  // Establish the private tool path inside Bash, after MSYS path conversion.
  env.T6_TOOLS = shPath(path.join(s.paths.root, 'tools'));
  const prelude = ['export PATH="$T6_TOOLS:/usr/bin:/bin"'];
  if (env.HM_TEST_UV) {
    // Both installers prepend common package-manager directories to PATH. Keep the
    // test dependencies ahead of those directories even on a Mac with Homebrew.
    prelude.push('uv() { "$HM_TEST_UV" "$@"; }; curl() { "$T6_TOOLS/curl" "$@"; }; pgrep() { "$T6_TOOLS/pgrep" "$@"; }; export -f uv curl pgrep');
  }
  prelude.push('exec /bin/bash "$1"');
  return tier6Process(s, tier6Bash(), ['--noprofile', '--norc', '-c',
    prelude.join('; '), 'installer',
    shPath(path.join(ROOT, 'scripts/macos', id + '.sh'))], env, status);
}

function getTier6Tests() {
  const tests = [];
  const add = (id, name, fn) => tests.push({ id: 'T6.' + id, tier: 6, featureId: 'integration',
    name, fn: () => withSandbox(id, fn) });
  const platforms = process.platform === 'win32' ? ['win32', 'darwin'] : ['darwin'];
  const dry = (s, platform, id, version) => {
    const files = () => tree(s.paths.userProfile).filter(f => !f.endsWith('/'));
    const before = files();
    const log = tier6Installer(s, platform, id);
    assert.match(log, /\[dry-run\] WOULD/);
    assert.ok(log.includes(version), log);
    assert.deepEqual(files(), before);
  };

  add('openclaw.skills_adapter', 'Convert a skill, preserve a bundled collision and preview OpenClaw', s => {
    const src = path.join(s.paths.root, 'skills'), dst = path.join(s.paths.root, 'converted');
    for (const name of ['t6-summary', 'obsidian']) {
      write(path.join(src, 'research', name, 'SKILL.md'),
        '---\nname: ' + name + '\ndescription: Summarize notes\n---\nRead references/notes.md.\n');
      write(path.join(src, 'research', name, 'references', 'notes.md'), 'fixture\n');
    }
    const converter = path.join(ROOT, 'tools', 'convert-hermes-to-openclaw-skills.py');
    tier6Process(s, needPython(), ['-I', '-B', converter, '--src', src, '--dst', dst]);
    const converted = path.join(dst, 'research', 't6-summary', 'SKILL.md');
    const parser = 'import runpy,sys,pathlib\nm=runpy.run_path(sys.argv[1])\n' +
      'text=pathlib.Path(sys.argv[2]).read_text(encoding="utf-8")\n' +
      'import json\nprint(json.dumps(m["parse_frontmatter"](text)[0]))';
    const meta = lastJson(tier6Process(s, needPython(), ['-I', '-B', '-c', parser, converter, converted]));
    assert.equal(meta.name, 't6-summary');
    assert.equal(meta.description, 'Summarize notes');
    assert.match(fs.readFileSync(converted, 'utf8'), /\{baseDir\}\/references\/notes\.md/);
    assert.ok(!fs.existsSync(path.join(dst, 'research', 'obsidian')));
    for (const p of platforms) dry(s, p, 'openclaw', '2026.11.12');
  });

  add('opencode.harness', 'Preview OpenCode, reject a corrupt archive and check ownership-gated removal', s => {
    const { uninstallTargets } = require('../../src/uninstall-targets');
    for (const p of platforms) {
      dry(s, p, 'opencode', '2.4.3');
      for (const asset of ['windows-x64', 'darwin-x64', 'darwin-arm64']) {
        write(path.join(s.paths.root, 'vendor', 'opencode-bundle', 'opencode-' + asset + '.zip'), 'invalid archive');
      }
      const log = tier6Installer(s, p, 'opencode', { HM_DRY_RUN: '' }, 1);
      assert.match(log, /SHA-256/i);
      assert.ok(log.includes(require('crypto').createHash('sha256').update('invalid archive').digest('hex')), log);
      assert.ok(!fs.existsSync(path.join(s.paths.userProfile, '.local', 'bin', p === 'win32' ? 'opencode.exe' : 'opencode')));
      const P = p === 'win32' ? path.win32 : path.posix;
      const home = p === 'win32' ? s.paths.userProfile : shPath(s.paths.userProfile);
      const plan = uninstallTargets('opencode', { platform: p, home });
      const file = P.join(home, '.local', 'bin', p === 'win32' ? 'opencode.exe' : 'opencode');
      assert.deepEqual(plan.targets.find(t => t.path === file).onlyIfOwnerMarker,
        [P.join(home, '.ai-driverpack', 'owned', 'opencode')]);
      assert.ok(plan.preserve.includes(P.join(home, '.config', 'opencode')));
    }
  });

  add('s3.zip_perms_and_symlinks', 'Round-trip a release ZIP and inspect its Unix metadata and members', s => {
    const probe = [
      'import runpy, sys, zipfile, stat, os',
      'from pathlib import Path',
      'm = runpy.run_path(sys.argv[1])',
      'src = Path("payload"); src.mkdir()',
      'exe = src / "tool.exe"; exe.write_bytes(b"fixture"); exe.chmod(0o755)',
      'link = src / "alias"; link.symlink_to(exe.name)',
      'assert link.is_symlink()',
      'with zipfile.ZipFile(m["make_zip"](src)) as z:',
      '    assert z.namelist() == ["tool.exe"], z.namelist()',
      '    member = z.getinfo("tool.exe")',
      '    assert (member.create_system, member.external_attr >> 16) == (3, stat.S_IFREG | 0o755)',
      '    assert z.read(member) == b"fixture"'
    ].join('\n');
    tier6Process(s, needPython(), ['-I','-B','-c',probe,path.join(ROOT,'tools','push-component.py')]);
  });

  add('nomad_hermes.isolation', 'Install Nomad and Hermes into one temporary profile with isolated dependencies', tier6Coexistence);
  return tests;
}


function tier6WindowsCoexistence(s, src, bundle, skillSha) {
  const scripts = path.join(ROOT, 'scripts/windows'), home = path.join(s.paths.root, 'windows-home');
  const local = path.join(home, 'AppData', 'Local'), roaming = path.join(home, 'AppData', 'Roaming');
  const hh = path.join(local, 'hermes'), legacy = path.join(home, '.hermes');
  for (const h of [hh, legacy]) write(path.join(h, 'user-note'), 'keep');
  const ps = path.join(process.env.SystemRoot, 'System32/WindowsPowerShell/v1.0/powershell.exe');
  const env = { ...s.env, HM_TEST_SANDBOX: '1', HM_DRY_RUN: '', HM_VENDOR: path.dirname(src),
    HOME: home, USERPROFILE: home, APPDATA: roaming, LOCALAPPDATA: local, NOMAD_HOME: '', HERMES_HOME: hh,
    HM_NOMAD_SRC: src, T6_WIN_SCRIPTS: scripts, PSModulePath: path.join(path.dirname(ps), 'Modules') };
  // Exercise the native post-uv install stage without invoking machine-wide staging,
  // the task scheduler or a network probe. The shell test runs the entire Nomad installer.
  const source = fs.readFileSync(path.join(scripts, 'nomad.ps1'), 'utf8');
  const start = source.indexOf('$nomadHome = if ($env:NOMAD_HOME)');
  const end = source.indexOf('if ($DRY) { Write-Host "[dry-run] Nomad preview', start);
  assert.ok(start >= 0 && end > start);
  const stage = path.join(s.paths.root, 'nomad-profile-stage.ps1');
  write(stage, '\uFEFF' + [". (Join-Path $env:T6_WIN_SCRIPTS '_userpath.ps1')",
    ". (Join-Path $env:T6_WIN_SCRIPTS '_linksafe.ps1')", 'function Get-HmProfileRoot { $env:USERPROFILE }',
    '$DRY = $false', '$src = $env:HM_NOMAD_SRC', source.slice(start, end)].join('\r\n'));
  const psArgs = ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File'];
  tier6Process(s, ps, [...psArgs, stage], env);
  const nh = path.join(local, 'nomad'), config = fs.readFileSync(path.join(nh, 'config.yaml'), 'utf8');
  assert.match(config, /^\s*port: 8652\s*$/m);
  assert.equal(fs.readFileSync(path.join(nh, 'SOUL.md'), 'utf8'), 'Nomad fixture\n');
  for (const h of [hh, legacy]) assert.deepEqual(tree(h), ['user-note']);
  assert.deepEqual(tree(path.join(home, '.local', 'bin')), []);
  // Windows PowerShell may write this runtime cache even with -NoProfile.
  const psCache = 'AppData/Local/Microsoft/Windows/PowerShell/StartupProfileData-NonInteractive';
  assert.deepEqual(tree(home).filter(f => !f.endsWith('/') && !f.startsWith('AppData/Local/nomad/') && f !== psCache),
    ['.hermes/user-note', 'AppData/Local/hermes/user-note']);

  const manifestFile = path.join(bundle, 'bundle-manifest.json');
  const manifest = JSON.parse(fs.readFileSync(manifestFile, 'utf8'));
  const skill = 'skills/test/demo/SKILL.md';
  manifest.files[skill] = { sha256: require('crypto').createHash('sha256').update(fs.readFileSync(path.join(bundle, skill))).digest('hex') };
  Object.assign(manifest, { kind: 'hermes-bundle', schema: 1,
    hermes: { version: '0.23.5', commit: 'a428f5344f777ccafe389c79d5b09384abef1437' },
    source: { archive: 'src.tgz' }, platforms: { win32: { complete: true, requirements: 'requirements.txt', wheels: [] } },
    skills: { items: [{ tier: 'A', path: 'test/demo', files: 1, sha256: skillSha }] } });
  write(manifestFile, JSON.stringify(manifest));
  const uv = path.join(s.paths.root, 'uv.cmd');
  const driver = path.join(s.paths.root,'fixture-uv.py');
  write(driver, [
    'import sys, pathlib, shutil, venv',
    'if sys.argv[1] == "venv":',
    '    d = pathlib.Path(sys.argv[-1]); venv.EnvBuilder(with_pip=False).create(d)',
    '    for name in ("openai","hermes_cli","anthropic","mcp","edge_tts"):',
    '        (d / "Lib/site-packages" / (name + ".py")).touch()',
    '    shutil.copyfile(d / "Scripts/python.exe", d / "Scripts/hermes.exe")',
    'elif sys.argv[1] != "pip": raise ValueError(sys.argv)'
  ].join('\n'));
  write(uv, '@echo off\r\n"%T6_PY%" -I -B "%T6_UV_DRIVER%" %*\r\nexit /b %errorlevel%\r\n');
  tier6Process(s, ps, [...psArgs, path.join(scripts,'hermes.ps1')], { ...env,
    HM_TEST_UV: uv, T6_PY: needPython(), T6_UV_DRIVER: driver });
  assert.match(fs.readFileSync(path.join(home,'.local/bin/hermes.cmd'),'utf8'), /hm-managed: hermes/);
  assert.match(fs.readFileSync(path.join(hh,'config.yaml'),'utf8'), /^\s*port: 8642\s*$/m);
  assert.ok(fs.existsSync(path.join(hh, skill)));
  assert.ok(!fs.existsSync(path.join(hh,'SOUL.md')));
  assert.equal(fs.readFileSync(path.join(hh,'user-note'),'utf8'), 'keep');
  assert.deepEqual(tree(legacy), ['user-note']);
  assert.equal(fs.readFileSync(path.join(nh,'config.yaml'),'utf8'), config);
}

function tier6Coexistence(s) {
  const home = s.paths.userProfile, root = s.paths.root;
  const vendor = path.join(root, 'vendor'), src = path.join(vendor, 'nomad-src');
  const bin = path.join(home, '.local', 'bin');
  const sha = data => require('crypto').createHash('sha256').update(data).digest('hex');
  const fixture = {
    'branding/SOUL.md': 'Nomad fixture\n', 'branding/config.yaml.template': 'model: {}\n',
    'branding/skins/nomad.yaml': 'name: nomad\n', 'pyproject.toml': '[project]\nname="nomad-agent"\n'
  };
  for (const [name, data] of Object.entries(fixture)) write(path.join(src, name), data);
  const digest = sha(Object.keys(fixture).sort().map(name => sha(fixture[name]) + '  ./' + name + '\n').join('')) + '\n';
  write(path.join(vendor, 'nomad-src.sha256'), digest);
  write(path.join(vendor, 'checksums.json'), '{\n"nomad-src.sha256": {"sha256":"' + sha(digest) +
    '"},\n"pyproject.toml": {"sha256":"' + sha(fixture['pyproject.toml']) + '"}\n}\n');

  const tool = (p, script) => { write(p, '#!/bin/bash\nset -eu\n' + script + '\n'); fs.chmodSync(p, 0o755); };
  const uv = path.join(bin, 'uv');
  tool(uv, [
    'case "$1" in',
    'python|pip) exit 0 ;;',
    'build) while [[ "$1" != --out-dir ]]; do shift; done; touch "$2/nomad_agent.whl" ;;',
    'tool) printf "#!/bin/sh\\necho nmd-fixture\\n" > "$HOME/.local/bin/nmd"; chmod +x "$HOME/.local/bin/nmd" ;;',
    'venv) dir="${!#}/bin"; mkdir -p "$dir"; for name in python hermes; do printf "#!/bin/sh\\nexit 0\\n" > "$dir/$name"; chmod +x "$dir/$name"; done ;;',
    '*) exit 2 ;;', 'esac'
  ].join('\n'));
  // These programs model the network probe and an empty process table. Dependencies
  // are fixtures; profile selection, both installers and their configuration writes are real.
  tool(path.join(root, 'tools', 'curl'), '[[ "$1" == -sI ]]');
  tool(path.join(root, 'tools', 'pgrep'), 'exit 1');
  if (process.platform === 'win32') tool(path.join(root, 'tools', 'shasum'), 'set -o pipefail; shift 2; sha256sum -b "$@" | sed "s/ \\*/  /"');
  const env = { HM_DRY_RUN: '', HM_NOMAD_SRC: src, HM_TEST_UV: uv, HM_TEST_ARCH: 'arm64',
    HERMES_HOME: path.join(home, '.hermes') };
  const hh = path.join(home, '.hermes');
  write(path.join(hh, 'user-note'), 'keep');
  const main = fs.readFileSync(path.join(ROOT, 'src/main.js'), 'utf8');
  const from = main.indexOf('function hasHermesInstallation('), to = main.indexOf('function detectComponents(', from);
  assert.ok(from >= 0 && to > from);
  const detectsHermes = require('vm').runInNewContext(main.slice(from, to) + '\nhasHermesInstallation', { fs, path });
  const detect = file => detectsHermes(home, s.paths.localAppData, false, file, path.join(root, 'Applications'));
  assert.equal(detect(''), false, 'empty Hermes home');
  const aliases = path.join(root, 'legacy', 'nomad-agent');
  const target = path.join(aliases, 'bin', 'nmd'), alias = path.join(root, 'legacy', 'hermes');
  tool(target, 'exit 0');
  fs.symlinkSync(target, alias, 'file');
  assert.equal(detect(alias), false, 'legacy Hermes name points to Nomad');
  tier6Installer(s, 'darwin', 'nomad', env);
  assert.deepEqual(tree(hh), ['user-note']);
  assert.equal(fs.readFileSync(path.join(hh, 'user-note'), 'utf8'), 'keep');
  assert.deepEqual(tree(s.paths.hermesDir), []);
  assert.deepEqual(tree(bin), ['nmd', 'uv']);
  assert.deepEqual(tree(home).filter(f => !f.endsWith('/') && !f.startsWith('.nomad/')),
    ['.hermes/user-note', '.local/bin/nmd', '.local/bin/uv']);
  assert.equal(detect(''), false);
  const nh = path.join(home, '.nomad');
  const config = fs.readFileSync(path.join(nh, 'config.yaml'), 'utf8');
  assert.match(config, /^\s*port: 8652$/m);
  assert.match(config, /nmd dashboard --port 9120/);
  assert.equal(fs.readFileSync(path.join(nh, 'SOUL.md'), 'utf8'), fixture['branding/SOUL.md']);

  const bundle = path.join(vendor, 'hermes-bundle');
  const seed = path.join(root, 'source', 'hermes-agent');
  write(path.join(seed, 'pyproject.toml'), '[project]\nname="hermes-agent"\n');
  write(path.join(seed, 'hermes_cli', 'main.py'), '');
  fs.mkdirSync(path.join(seed, 'skills'));
  fs.mkdirSync(bundle);
  tier6Process(s, needPython(), ['-I','-B','-c',
    'import sys,tarfile\nwith tarfile.open(sys.argv[1],"w:gz") as t: t.add(sys.argv[2],arcname="hermes-agent")',
    path.join(bundle, 'src.tgz'), seed]);
  const skill = '# Sandbox skill\n';
  write(path.join(bundle,'skills','test','demo','SKILL.md'), skill);
  for (const dir of ['any','arm64']) fs.mkdirSync(path.join(bundle,dir));
  write(path.join(bundle, 'requirements.txt'), '');
  const index = [
    'hermes.version\t0.23.5','hermes.commit\ta428f5344f777ccafe389c79d5b09384abef1437',
    'source.archive\tsrc.tgz','platform.darwin-arm64.complete\t1','platform.darwin-arm64.requirements\trequirements.txt',
    'platform.darwin-arm64.wheelDirs\tany:arm64','skill\tA\ttest/demo\t' + sha('SKILL.md:' + sha(skill) + '\n')
  ].join('\n') + '\n';
  write(path.join(bundle,'bundle.index'), index);
  const records = ['bundle.index','src.tgz','requirements.txt'].map(f => JSON.stringify(f) +
    ': { "sha256": "' + sha(fs.readFileSync(path.join(bundle,f))) + '" }');
  write(path.join(bundle,'bundle-manifest.json'), '{\n"files": {\n' + records.join(',\n') + '\n}}\n');
  tier6Installer(s, 'darwin', 'hermes', env);
  assert.equal(detect(path.join(bin, 'hermes')), true);
  assert.match(fs.readFileSync(path.join(bin,'hermes'),'utf8'), /hm-managed: hermes/);
  assert.equal(fs.readFileSync(path.join(hh,'skills/test/demo/SKILL.md'),'utf8'), skill);
  assert.match(fs.readFileSync(path.join(hh,'config.yaml'),'utf8'), /^\s*port: 8642$/m);
  assert.ok(!fs.existsSync(path.join(hh, 'SOUL.md')));
  assert.equal(fs.readFileSync(path.join(hh, 'user-note'), 'utf8'), 'keep');
  assert.equal(fs.readFileSync(path.join(nh, 'config.yaml'), 'utf8'), config);
  if (process.platform === 'win32') tier6WindowsCoexistence(s, src, bundle, sha('SKILL.md:' + sha(skill) + '\n'));
}

async function main(args) {
  const json = args.includes('--json');
  const tierArg = args.find(a => a.startsWith('--tier='));
  const tier = tierArg ? tierArg.slice(7) : 'all';
  const featureArg = args.find(a => a.startsWith('--feature='));
  const feature = featureArg ? featureArg.slice(10).toUpperCase() : null;
  const onlyArg = args.find(a => a.startsWith('--only='));   // --only=<regex over test ids>, e.g. --only=T5\.security\.sh
  const only = onlyArg ? new RegExp(onlyArg.slice(7)) : null;
  const result = { timestamp: new Date().toISOString(), total: 0, passed: 0, failed: 0,
    skipped: 0, durationMs: 0, hostSentinelPassed: false, cleanupPassed: false, testResults: [] };
  const start = performance.now();
  let sandbox;
  try {
    sandbox = beginIsolation('suite');
    if (!['all', '1', '2', '3', '4', '5', '6'].includes(tier)) throw new Error(`Unknown tier: ${tier}`);
    const allTests = [
      ...require('./tier1-features.test').getTier1Tests(),
      ...require('./tier2-boundary.test').getTier2Tests(),
      ...require('./tier3-interactions.test').getTier3Tests(),
      ...require('./tier4-scenarios.test').getTier4Tests(),
      ...getLocalDecisionTests(),
      ...getTier6Tests()
    ];
    const tests = allTests.filter(t => (tier === 'all' || String(t.tier) === tier) &&
      (!feature || t.featureId.split(',').includes(feature)) && (!only || only.test(t.id)));
    if (!tests.length) throw new Error('No tests matched the requested filters');
    result.total = tests.length;
    if (!json) console.log(`Real product behavioral tests: ${tests.length}; sandbox=${sandbox.paths.root}`);
    for (const test of tests) {
      const t0 = performance.now();
      let error = null, details;
      try { details = await test.fn(); } catch (err) { error = err.stack || String(err); }
      const skipped = !error && details && typeof details === 'object' && details.skipped;
      result[error ? 'failed' : skipped ? 'skipped' : 'passed']++;
      const entry = { id: test.id, tier: test.tier, featureId: test.featureId, name: test.name,
        status: error ? 'failed' : skipped ? 'skipped' : 'passed', durationMs: +(performance.now() - t0).toFixed(2), error, details };
      result.testResults.push(entry);
      if (!json) {
        console.log(`${error ? 'FAIL' : skipped ? 'SKIP' : 'PASS'} ${test.id} ${test.name} (${entry.durationMs} ms)`);
        if (details !== undefined) console.log('  ' + JSON.stringify(details));
        if (error) console.error(error);
      }
    }
  } catch (error) {
    result.setupError = error.stack || String(error);
  } finally {
    try {
      if (sandbox) sandbox.cleanup();
      cleanupAll();
      result.cleanupPassed = true;
    } catch (error) { result.cleanupError = error.stack || String(error); }
    try { sentinel.verifyZeroMutation(); result.hostSentinelPassed = true; }
    catch (error) { result.hostSentinelError = error.stack || String(error); }
  }
  result.durationMs = +(performance.now() - start).toFixed(2);
  const ok = !result.setupError && result.total > 0 && result.failed === 0 && result.cleanupPassed && result.hostSentinelPassed;
  if (json) console.log(JSON.stringify(result, null, 2));
  else {
    console.log(`RESULT: ${result.passed}/${result.total} passed, ${result.failed} failed, ${result.skipped} skipped`);
    console.log(`Cleanup: ${result.cleanupPassed ? 'PASS' : 'FAIL'}; host sentinel: ${result.hostSentinelPassed ? 'PASS' : 'FAIL'}`);
    for (const key of ['setupError', 'cleanupError', 'hostSentinelError']) if (result[key]) console.error(result[key]);
  }
  return ok ? 0 : 1;
}

if (require.main === module) main(process.argv.slice(2)).then(code => { process.exitCode = code; }).catch(error => {
  console.error(error); process.exitCode = 1;
});
module.exports = { main, getLocalDecisionTests };
