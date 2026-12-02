#!/usr/bin/env node
/**
 * UserPromptSubmit hook for Claude Code (component "local-decision").
 * Installed as ~/.claude/hooks/skill-decision-hook.mjs. Plain Node.js, no npm dependencies.
 *
 * Asks the local decision router which skills and memory notes fit the prompt and passes a short
 * hint to Claude Code as additionalContext. Fast path: the router's warm server on 127.0.0.1 (port
 * and token in ~/.claude/memory-graph/ipc/server_<store>.json; the store is the pair CLAUDE_HOME +
 * AI_MEMORY_HOME). The state is trusted only from a private directory, and the hook checks that
 * itself: owner and 0700 on POSIX, the protected owner-only DACL on Windows. Without a server the
 * router script answers itself (`skill_decision_router.py route --warm`) and starts one for next time.
 *
 * It never blocks the prompt: the whole process — Node start-up included — ends within 900 ms with
 * exit 0 whatever happens. A hard stop, armed before anything else runs, fires 800 ms after the
 * PROCESS started (process.uptime()), the warm server gets at most 360 ms and the router script at
 * most 620 ms; every failure (no Python, no router, bad JSON) stays silent. All file access is
 * asynchronous and refuses links, FIFOs, sockets and oversized files, so nothing can freeze the event
 * loop the hard stop runs on. Claude Code's own hook timeout (1 s, set by the installer) is only the
 * outer bound — its settings take whole seconds — and it fails open as well.
 */
import fs from 'node:fs';
import os from 'node:os';
import net from 'node:net';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

// Limits are fixed in production. An isolated test run (HM_TEST_SANDBOX=1) may stretch them:
// on a busy machine starting Python alone takes longer than the whole production budget.
const TEST = process.env.HM_TEST_SANDBOX === '1';
const limit = (name, fallback) => {
  const value = Number(process.env[name]);
  return TEST && Number.isFinite(value) && value > 0 ? value : fallback;
};
// The budget counts from the start of the PROCESS, not of this module: Node start-up and ESM loading (BOOT_MS) are
// already spent when this line runs, so BOOT_MS + HARD_STOP_MS <= 800 ms keeps the whole hook — start-up and exit
// included — within 900 ms. Claude Code's settings.json `timeout` takes positive whole seconds: the installer's
// `timeout: 1` is the smallest outer safety bound, and this budget is what enforces <= 900 ms end to end.
const TOTAL_BUDGET_MS = limit('SKILL_HOOK_HARD_STOP_MS', 800);
const BOOT_MS = Math.max(0, Math.round(process.uptime() * 1000));
const HARD_STOP_MS = (TEST && process.env.SKILL_HOOK_HARD_STOP_MS)
  ? TOTAL_BUDGET_MS
  : Math.max(80, TOTAL_BUDGET_MS - BOOT_MS - (process.platform === 'win32' ? 85 : 0));
const STARTED = Date.now();
setTimeout(() => process.exit(0), HARD_STOP_MS).unref();
const ROUTER_TIMEOUT_MS = limit('SKILL_HOOK_ROUTER_TIMEOUT_MS', 620);
const SERVER_TIMEOUT_MS = limit('SKILL_HOOK_SERVER_TIMEOUT_MS', 360);
const DACL_TIMEOUT_MS = limit('SKILL_HOOK_DACL_TIMEOUT_MS', 660);
const STATE_MAX_BYTES = 65536;
const STORE_KEY = 'local-decision-store/v1';   // same as the router and the memory runtime

const fsp = fs.promises;
const OPEN_FLAGS = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0) | (fs.constants.O_NONBLOCK || 0);
const left = () => HARD_STOP_MS - (Date.now() - STARTED) - 25;
const quiet = () => process.exit(0);
const IS_WIN = process.platform === 'win32';
const SEPARATORS = new RegExp('[' + String.fromCharCode(0x2028, 0x2029) + ']', 'g');
const clean = (value, max) => String(value == null ? '' : value)
  .replace(/[\x00-\x1f\x7f]+/g, ' ').replace(SEPARATORS, ' ').replace(/\s+/g, ' ').trim().slice(0, max);
// Lexical canonical form, the router's norm_path(): os.path.abspath() there, path.resolve() here, case-folded on Windows.
const norm = (p) => { const r = path.resolve(String(p || '')); return IS_WIN ? r.toLowerCase() : r; };
const samePath = (a, b) => norm(a) === norm(b);

// --- files: asynchronous, regular files only ----------------------------------------------------------

async function lstatOrNull(p) { try { return await fsp.lstat(p); } catch { return null; } }
async function statOrNull(p) { try { return await fsp.stat(p); } catch { return null; } }
async function isFile(p) { const st = await statOrNull(p); return !!st && st.isFile(); }
async function present(p) { return !!(await lstatOrNull(p)); }

// Content of a regular file of at most maxBytes, or null. Links, FIFOs, sockets and devices are refused
// before the open and again on the descriptor; O_NONBLOCK means even a FIFO swapped in between cannot block.
async function readSafeFile(p, maxBytes) {
  const st = await lstatOrNull(p);
  if (!st || !st.isFile() || st.size > maxBytes) return null;
  let fh = null;
  try {
    fh = await fsp.open(p, OPEN_FLAGS);
    const real = await fh.stat();
    if (!real.isFile() || real.size > maxBytes) return null;
    const buf = Buffer.alloc(Math.min(real.size, maxBytes));
    const { bytesRead } = await fh.read(buf, 0, buf.length, 0);
    return buf.subarray(0, bytesRead).toString('utf8');
  } catch {
    return null;
  } finally {
    if (fh) await fh.close().catch(() => { /* closed */ });
  }
}

// Windows: the router's _win_private_dacl() — the DACL is protected (nothing inherited from the profile) and every allow
// ACE names SYSTEM, Administrators or the current user. Run by the python the hook would use anyway, with -I -S (no
// site, no user files: ~35 ms). Exit 0 = private; any error = not private.
const WIN_DACL_PY = [
  'import ctypes, os, stat, sys',
  'V = ctypes.c_void_p; P = ctypes.POINTER; DW = ctypes.c_uint32; WD = ctypes.c_uint16; WS = ctypes.c_wchar_p',
  'def main(p, is_dir):',
  '    st = os.lstat(p)',
  '    kind_ok = stat.S_ISDIR(st.st_mode) if is_dir else (stat.S_ISREG(st.st_mode) and st.st_nlink == 1)',
  '    if not kind_ok or stat.S_ISLNK(st.st_mode) or (getattr(st, "st_reparse_tag", 0) or 0) & 0x20000000:',
  '        return False',
  '    a = ctypes.WinDLL("advapi32", use_last_error=True); k = ctypes.WinDLL("kernel32", use_last_error=True)',
  '    k.GetCurrentProcess.restype = V; k.CloseHandle.argtypes = [V]; k.LocalFree.argtypes = [V]; k.LocalFree.restype = V',
  '    a.OpenProcessToken.argtypes = [V, DW, P(V)]',
  '    a.GetTokenInformation.argtypes = [V, ctypes.c_int, V, DW, P(DW)]',
  '    a.ConvertSidToStringSidW.argtypes = [V, P(V)]',
  '    a.GetNamedSecurityInfoW.argtypes = [WS, ctypes.c_int, DW, P(V), P(V), P(V), P(V), P(V)]',
  '    a.GetNamedSecurityInfoW.restype = DW',
  '    a.GetSecurityDescriptorControl.argtypes = [V, P(WD), P(DW)]',
  '    a.GetAclInformation.argtypes = [V, V, DW, ctypes.c_int]',
  '    a.GetAce.argtypes = [V, DW, P(V)]',
  '    def sid_text(psid):',
  '        t = V()',
  '        if not a.ConvertSidToStringSidW(psid, ctypes.byref(t)) or not t.value:',
  '            raise OSError("sid")',
  '        try:',
  '            return ctypes.wstring_at(t.value)',
  '        finally:',
  '            k.LocalFree(t)',
  '    tok = V()',
  '    if not a.OpenProcessToken(k.GetCurrentProcess(), 8, ctypes.byref(tok)):',
  '        return False',
  '    try:',
  '        n = DW(0)',
  '        a.GetTokenInformation(tok, 1, None, 0, ctypes.byref(n))',
  '        buf = ctypes.create_string_buffer(n.value or 1)',
  '        if not a.GetTokenInformation(tok, 1, buf, n, ctypes.byref(n)):',
  '            return False',
  '        me = sid_text(ctypes.cast(buf, P(V))[0])',
  '    finally:',
  '        k.CloseHandle(tok)',
  '    allowed = {"S-1-5-18", "S-1-5-32-544", me}',
  '    dacl, psd = V(), V()',
  '    if a.GetNamedSecurityInfoW(p, 1, 4, None, None, ctypes.byref(dacl), None, ctypes.byref(psd)):',
  '        return False',
  '    try:',
  '        ctrl, rev = WD(), DW()',
  '        if not a.GetSecurityDescriptorControl(psd, ctypes.byref(ctrl), ctypes.byref(rev)):',
  '            return False',
  '        if not (ctrl.value & 0x1000) or not dacl.value:',
  '            return False',
  '        info = (DW * 3)()',
  '        if not a.GetAclInformation(dacl, info, ctypes.sizeof(info), 2) or info[0] <= 0:',
  '            return False',
  '        for i in range(info[0]):',
  '            ace = V()',
  '            if not a.GetAce(dacl, i, ctypes.byref(ace)) or not ace.value:',
  '                return False',
  '            kind = ctypes.cast(ace, P(ctypes.c_ubyte))[0]',
  '            if kind == 1:',
  '                continue',
  '            if kind != 0 or sid_text(V(ace.value + 8)) not in allowed:',
  '                return False',
  '        return True',
  '    finally:',
  '        k.LocalFree(psd)',
  'try:',
  '    ok = len(sys.argv) == 3 and main(sys.argv[1], True) and main(sys.argv[2], False)',
  'except Exception:',
  '    ok = False',
  'sys.exit(0 if ok else 1)'
].join('\n');

// >>> ipc-privacy
// macOS keeps extended ACLs apart from the mode bits: a 0600 state file with the entry «user:bob allow read» is bob's to
// read all the same. Both paths are listed by ONE asynchronous /bin/ls -lde (no shell, bounded like the DACL check):
// private = no «allow» entry for anyone but the current user (user:<name>); a deny entry only takes rights away. A failed
// or late ls, or an entry nobody can parse, means «not private» (fail closed).
const ACL_LINE = /^\s*\d+:\s*(.+)$/;
const ACL_ACE = /^(.*?)\s+(?:inherited\s+)?(allow|deny)\s+([a-z_,]+)\s*$/;
function darwinAclPrivate(paths, ms) {
  return new Promise((resolve) => {
    let settled = false;
    let timer = null;
    let out = '';
    const finish = (ok) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(ok);
    };
    let child;
    try {
      child = spawn('/bin/ls', ['-lde', '--', ...paths], { stdio: ['ignore', 'pipe', 'ignore'], env: { PATH: '/usr/bin:/bin', LC_ALL: 'C' } });
    } catch { resolve(false); return; }
    timer = setTimeout(() => { try { child.kill(); } catch { /* gone */ } finish(false); }, ms);
    child.on('error', () => finish(false));
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk) => {
      out += chunk;
      if (out.length > 262144) { try { child.kill(); } catch { /* gone */ } finish(false); }
    });
    child.on('close', (code) => {
      if (code !== 0) { finish(false); return; }
      let me = null;
      for (const line of out.split('\n')) {
        const m = ACL_LINE.exec(line);
        if (!m) continue;                     // the long-listing line of a path itself
        const ace = ACL_ACE.exec(m[1].trim());
        if (!ace) { finish(false); return; }
        if (ace[2] !== 'allow') continue;
        try { if (me === null) me = 'user:' + os.userInfo().username; } catch { finish(false); return; }
        if (ace[1] !== me) { finish(false); return; }
      }
      finish(true);
    });
  });
}

function sddlPrivateOk(out, allowed) {
  const m = /"(D:P[A-Z]*((?:\([^()"]+\))+))"\s*$/.exec(String(out || '').trim());
  if (!m || !m[2]) return false;
  const clauses = m[2].match(/\([^()]+\)/g);
  if (!clauses || !clauses.length || clauses.join('') !== m[2]) return false;
  for (const raw of clauses) {
    const parts = raw.slice(1, -1).split(';');
    if (parts.length !== 6) return false;
    if (parts[0] === 'D') continue;
    if (parts[0] !== 'A' || !allowed.has(parts[5])) return false;
  }
  return true;
}

function runCmdOut(exe, args, ms) {
  return new Promise((resolve) => {
    let settled = false;
    let timer = null;
    let out = '';
    const finish = (val) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(val);
    };
    let child;
    try {
      child = spawn(exe, args, { stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true });
    } catch (err) {
      resolve({ enoent: err && err.code === 'ENOENT', ok: false, out: '' });
      return;
    }
    timer = setTimeout(() => { try { child.kill(); } catch { /* gone */ } finish({ ok: false, out: '' }); }, ms);
    child.on('error', (err) => finish({ enoent: err && err.code === 'ENOENT', ok: false, out: '' }));
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk) => {
      out += chunk;
      if (out.length > 131072) { try { child.kill(); } catch { /* gone */ } finish({ ok: false, out: '' }); }
    });
    child.on('close', (code) => finish({ ok: code === 0, out }));
  });
}

let whoamiPromise = null;
function winWhoamiSid(sys32, ms) {
  if (!whoamiPromise) {
    whoamiPromise = runCmdOut(path.join(sys32, 'whoami.exe'), ['/user', '/fo', 'csv', '/nh'], ms);
  }
  return whoamiPromise;
}

// A state file is trusted only when BOTH its directory and the file itself are private (no hardlinks, on POSIX ours and
// 0700/0600 — on macOS also without an ACL entry for anyone else — on Windows a protected DACL of SYSTEM, Administrators
// and the current user — inspected via System32 cacls /S SDDL in ~200 ms, with WIN_DACL_PY fallback).
async function privateIpcState(dir, file) {
  const [st, sf] = await Promise.all([lstatOrNull(dir), lstatOrNull(file)]);
  if (!st || !st.isDirectory() || st.isSymbolicLink()) return false;
  if (!sf || !sf.isFile() || sf.isSymbolicLink() || sf.nlink !== 1) return false;
  if (!IS_WIN) {
    if (!(typeof process.getuid === 'function' &&
      st.uid === process.getuid() && (st.mode & 0o077) === 0 &&
      sf.uid === process.getuid() && (sf.mode & 0o077) === 0)) return false;
    if (process.platform !== 'darwin') return true;
    return darwinAclPrivate([dir, file], Math.max(40, Math.min(DACL_TIMEOUT_MS, left())));
  }
  if (/[*?]/.test(dir) || /[*?]/.test(file)) return false;
  const ms = Math.max(40, Math.min(DACL_TIMEOUT_MS, left()));
  const sys32 = path.join((typeof process.env === 'object' && process.env && process.env.SystemRoot) || 'C:\\Windows', 'System32');
  const cacls = path.join(sys32, 'cacls.exe');
  const [dRes, fRes, wRes] = await Promise.all([
    runCmdOut(cacls, [dir, '/S'], ms),
    runCmdOut(cacls, [file, '/S'], ms),
    winWhoamiSid(sys32, ms)
  ]);
  if (!dRes.enoent && !wRes.enoent) {
    if (!dRes.ok || !fRes.ok || !wRes.ok) return false;
    const sidMatch = /"(S-1-\d+(?:-\d+)+)"\s*$/.exec(wRes.out.trim());
    if (!sidMatch) return false;
    const me = sidMatch[1];
    const allowed = new Set(['SY', 'S-1-5-18', 'BA', 'S-1-5-32-544', me, ...(/-500$/.test(me) ? ['LA'] : [])]);
    return sddlPrivateOk(dRes.out, allowed) && sddlPrivateOk(fRes.out, allowed);
  }
  const python = typeof firstPython === 'function' ? await firstPython() : (await pythonCandidates())[0];
  if (!python) return false;
  return new Promise((resolve) => {
    let settled = false;
    let timer = null;
    const finish = (ok) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(ok);
    };
    let child;
    try {
      child = spawn(python, ['-I', '-S', '-c', WIN_DACL_PY, dir, file], { stdio: ['ignore', 'ignore', 'ignore'], windowsHide: true });
    } catch { resolve(false); return; }
    timer = setTimeout(() => { try { child.kill(); } catch { /* gone */ } finish(false); }, ms);
    child.on('error', () => finish(false));
    child.on('exit', (code) => finish(code === 0));
  });
}
// <<< ipc-privacy

// --- homes and the store id ---------------------------------------------------------------------------

async function claudeHome() {
  const explicit = (process.env.CLAUDE_HOME || '').trim();
  if (explicit) return explicit;
  try {
    const own = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
    if (await isFile(path.join(own, 'scripts', 'skill_decision_router.py'))) return own;
  } catch { /* fall through */ }
  return path.join(os.homedir(), '.claude');
}

const aiMemoryHome = () => (process.env.AI_MEMORY_HOME || '').trim() || path.join(os.homedir(), '.ai-memory');
const driverpackHome = () => (process.env.AI_DRIVERPACK_HOME || '').trim() || path.join(os.homedir(), '.ai-driverpack');

// The router's store_id(): one warm server per (CLAUDE_HOME, AI_MEMORY_HOME), never shared across stores.
function storeId(home) {
  return createHash('sha256').update(STORE_KEY + '\u0000' + norm(home) + '\u0000' + norm(aiMemoryHome()), 'utf8')
    .digest('hex').slice(0, 16);
}

function lastJson(text) {
  const lines = String(text || '').split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  for (let i = lines.length - 1; i >= 0; i--) {
    try {
      const value = JSON.parse(lines[i]);
      if (value && typeof value === 'object' && !Array.isArray(value)) return value;
    } catch { /* not this line */ }
  }
  return null;
}

// --- warm server ----------------------------------------------------------------------------------

async function askServer(home, prompt) {
  const sid = storeId(home);
  const ipc = path.join(home, 'memory-graph', 'ipc');
  const stDir = await lstatOrNull(ipc);
  if (!stDir || !stDir.isDirectory() || stDir.isSymbolicLink()) return null;
  // The state file first — no file (no server yet) costs no process at all — and the directory's privacy before ANY of
  // its content is trusted or its port is touched.
  const statePath = path.join(ipc, 'server_' + sid + '.json');
  const rawState = await readSafeFile(statePath, STATE_MAX_BYTES);
  if (!rawState) return null;
  if (!(await privateIpcState(ipc, statePath))) return null;
  let state = null;
  try { state = JSON.parse(rawState); } catch { /* none */ }
  const port = state && typeof state === 'object' ? Number(state.port) : 0;
  if (!Number.isInteger(port) || port <= 0 || port >= 65536 || !state.token || state.store_id !== sid ||
      !samePath(state.home, home) || !samePath(state.ai_memory_home, aiMemoryHome())) return null;
  // An answer is accepted only when it names this store too.
  const mine = (reply) => (reply && reply.store_id === sid ? reply : null);
  return new Promise((resolve) => {
    let done = false;
    let buf = '';
    const sock = net.connect({ host: '127.0.0.1', port });
    const finish = (value) => {
      if (done) return;
      done = true;
      try { sock.destroy(); } catch { /* closed */ }
      resolve(value);
    };
    sock.setTimeout(Math.max(50, Math.min(SERVER_TIMEOUT_MS, left())), () => finish(null));
    sock.setEncoding('utf8');
    sock.on('error', () => finish(null));
    sock.on('connect', () => sock.write(JSON.stringify({ op: 'route', prompt, top: 3, token: state.token, store_id: sid }) + '\n'));
    sock.on('data', (chunk) => {
      buf += chunk;
      if (buf.includes('\n')) finish(mine(lastJson(buf)));
      else if (buf.length > 4000000) finish(null);
    });
    sock.on('end', () => finish(mine(lastJson(buf))));
  });
}

// --- router script ----------------------------------------------------------------------------------

// Bare python/python3 from PATH only when it is a real interpreter: the Microsoft Store alias in
// WindowsApps and the macOS /usr/bin stub without Command Line Tools open an installer window.
// Relative PATH entries are skipped: they would resolve against the project folder of the prompt.
async function fromPath(name) {
  const exts = IS_WIN ? ['.exe'] : [''];
  let usrBin = null;
  for (const dir of String(process.env.PATH || '').split(path.delimiter)) {
    if (!dir || !path.isAbsolute(dir)) continue;
    if (IS_WIN && /[\\/]WindowsApps[\\/]?$/i.test(dir)) continue;
    if (!IS_WIN && dir.replace(/\/+$/, '') === '/usr/bin') {
      if (usrBin === null) {
        usrBin = !!(await statOrNull('/Library/Developer/CommandLineTools/usr/bin/python3')) ||
          !!(await statOrNull('/Applications/Xcode.app'));
      }
      if (!usrBin) continue;
    }
    for (const ext of exts) {
      const candidate = path.join(dir, name + ext);
      if (await isFile(candidate)) return candidate;
    }
  }
  return '';
}

async function firstPython() {
  const pack = driverpackHome();
  const pinned = String((await readSafeFile(path.join(pack, 'decision-python.txt'), 4096)) || '').replace(/^﻿/, '').trim();
  if (pinned && path.isAbsolute(pinned) && await isFile(pinned)) return pinned;
  for (const rel of [['decision-venv', 'Scripts', 'python.exe'], ['decision-venv', 'bin', 'python']]) {
    const candidate = path.join(pack, ...rel);
    if (await isFile(candidate)) return candidate;
  }
  for (const name of IS_WIN ? ['python', 'python3'] : ['python3', 'python']) {
    const candidate = await fromPath(name);
    if (candidate) return candidate;
  }
  return '';
}

async function pythonCandidates() {
  const pack = driverpackHome();
  const found = [];
  const pinned = String((await readSafeFile(path.join(pack, 'decision-python.txt'), 4096)) || '').replace(/^﻿/, '').trim();
  if (pinned && path.isAbsolute(pinned) && await isFile(pinned)) found.push(pinned);
  for (const rel of [['decision-venv', 'Scripts', 'python.exe'], ['decision-venv', 'bin', 'python']]) {
    const candidate = path.join(pack, ...rel);
    if (await isFile(candidate)) found.push(candidate);
  }
  for (const name of IS_WIN ? ['python', 'python3'] : ['python3', 'python']) {
    const candidate = await fromPath(name);
    if (candidate) found.push(candidate);
  }
  return [...new Set(found)];
}

function runRouter(python, router, home, prompt, ms) {
  return new Promise((resolve) => {
    let out = '';
    let settled = false;
    let timer = null;
    const finish = (value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(value);
    };
    let child;
    try {
      child = spawn(python, ['-I', router, 'route', '--warm'], {
        windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'], env: { ...process.env, CLAUDE_HOME: home }
      });
    } catch { resolve({ failed: true }); return; }
    // On timeout the child is left running: it still starts the warm server for the next prompt.
    timer = setTimeout(() => finish({ timeout: true }), Math.max(10, ms));
    child.on('error', () => finish({ failed: true }));
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk) => { if (out.length < 1000000) out += chunk; });
    child.on('close', () => finish({ reply: lastJson(out) }));
    child.stdin.on('error', () => { /* child gone */ });
    child.stdin.end(JSON.stringify({ prompt }));
  });
}

async function askRouter(home, prompt) {
  const router = path.join(home, 'scripts', 'skill_decision_router.py');
  if (!(await isFile(router))) return null;
  for (const python of await pythonCandidates()) {
    const budget = Math.min(ROUTER_TIMEOUT_MS, left());
    if (budget < 60) return null;
    const run = await runRouter(python, router, home, prompt, budget);
    if (run.reply) return run.reply;
    if (!run.failed) return null;   // the interpreter started but had no answer in time
  }
  return null;
}

// --- hook ---------------------------------------------------------------------------------------

function tilde(file) {
  const home = os.homedir();
  const text = String(file || '');
  const head = text.slice(0, home.length);
  const short = home && (IS_WIN ? head.toLowerCase() === home.toLowerCase() : head === home) ? '~' + text.slice(home.length) : text;
  return short.replace(/\\/g, '/');
}

function render(reply) {
  const skills = Array.isArray(reply.top_skills) ? reply.top_skills.slice(0, 3) : [];
  const notes = Array.isArray(reply.memory_hits) ? reply.memory_hits.slice(0, 3) : [];
  if (!skills.length && !notes.length) return '';
  const parts = [];
  if (skills.length) {
    const list = skills.map((skill) => {
      const share = Number(skill.prob) > 0 ? ` (${Math.round(Number(skill.prob) * 100)}%)` : '';
      const about = clean(skill.description, 110);
      return clean(skill.name, 64) + share + (about ? ' — ' + about : '');
    }).join('; ');
    parts.push(`Recommended skills: ${list} (read SKILL.md first).`);
  }
  if (notes.length) {
    const list = notes.map((note) => {
      const about = clean(note.desc, 110);
      return clean(tilde(note.path || note.file), 200) + (about ? ' — ' + about : '');
    }).join('; ');
    parts.push(`Relevant memory: ${list}`);
  }
  return clean('[Local Decision Router] ' + parts.join(' '), 1600);
}

async function main(raw) {
  let event = null;
  try { event = JSON.parse(raw); } catch { quiet(); }
  const prompt = event && typeof event.prompt === 'string' ? event.prompt.trim() : '';
  if (prompt.length < 2 || /^\/[\w:.-]+$/u.test(prompt)) quiet();

  const home = await claudeHome();
  // A personal router of the machine owner always wins; an uninstalled component stays silent.
  if (await present(path.join(home, 'hooks', 'skill-router-hook.py'))) quiet();
  if (!(await isFile(path.join(driverpackHome(), 'local-decision.json')))) quiet();

  const text = prompt.slice(0, 8000);
  let reply = process.env.SKILL_ROUTER_NO_DAEMON === '1' ? null : await askServer(home, text);
  if (!reply || reply.ok !== true || !Array.isArray(reply.top_skills)) reply = await askRouter(home, text);
  if (!reply || reply.ok !== true || reply.no_skill === true && !(reply.memory_hits || []).length) quiet();
  const context = render(reply);
  if (!context) quiet();
  process.stdout.write(JSON.stringify({
    hookSpecificOutput: { hookEventName: 'UserPromptSubmit', additionalContext: context }
  }) + '\n', () => process.exit(0));
}

let input = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => { if (input.length < 2000000) input += chunk; });
process.stdin.on('end', () => { main(input).catch(quiet); });
process.stdin.on('error', quiet);
