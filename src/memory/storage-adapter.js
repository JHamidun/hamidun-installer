'use strict';

/**
 * src/memory/storage-adapter.js — link-safe storage for the 5-layer memory.
 *
 * WHY. On Windows the installer runs with an administrator token while the memory directory lives in the user's
 * profile, where any process of the same user may plant a junction (mklink /J needs no rights). A write that follows
 * such a link lands in a directory the user could not write to (THREAT-MODEL.md:104, src/link-guard.js). Audit W3-03
 * found three bypasses of the previous guard; all three are closed here:
 *   1. the chain check was skipped for everything under os.tmpdir(), and TEMP comes from the user-writable
 *      environment: TEMP=%USERPROFILE% switched the check off for the whole profile. Now EVERY disk operation runs
 *      linkGuard.checkChain, anchored at the profile taken from the process TOKEN (os.userInfo) or, outside it, at the
 *      volume root. os.tmpdir() is never a reason to trust a path;
 *   2. an unsafe chain used to redirect writes to %TEMP%\hamidun-installer-safe-memory, a directory just as writable
 *      for the attacker. Now the adapter switches to MEMORY-ONLY mode instead (like blockLog for install.log in
 *      main.js): reads and writes go to an in-memory Map for the rest of the session, nothing touches the disk, every
 *      write reports { ok: false, memoryOnly: true } and one warning goes to the console;
 *   3. session-log rotation called mkdirSync/renameSync directly. Rotation now goes through rename() below, which
 *      checks the archive directory, the source and the destination first.
 *
 * Every write follows the project pattern (src/install-receipts.js): check the chain -> mkdir -> check again ->
 * exclusive temp file with an unpredictable name ('wx', regular file, one link) -> check again -> write + fsync ->
 * rename over the target (the chain is re-checked before every attempt). Appends re-check the chain and the opened
 * descriptor; reads re-check after open. Nothing falls back to writing the target in place.
 *
 * Reads tell "no file yet" (ENOENT) apart from "the file exists but cannot be read now" (EBUSY/EPERM/EACCES/...): the
 * layers start from defaults only in the first case and never overwrite a file they could not read (W3-05). Nothing is
 * created on disk until the first real record (W4-13): the layers keep their defaults in memory until then.
 */

const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const linkGuard = require('../link-guard');

// One redaction for the whole product where possible: the support report already knows the provider key formats.
let sharedRedact = null;
try {
  const report = require('../support-report');
  if (report && typeof report.redactSecrets === 'function') sharedRedact = report.redactSecrets;
} catch (_) {
  sharedRedact = null;
}

const MAX_VECTOR_ENTRIES = 1000;
const MAX_SESSION_LOG_BYTES = 5 * 1024 * 1024;
const MAX_INPUT_CHARS = 4096;                // longest query / recorded string the memory accepts (W3-06)
const MAX_READ_BYTES = 32 * 1024 * 1024;     // larger files are not read into memory at all
const MAX_CORRUPT_BACKUPS = 3;               // <file>.corrupt.<ts> copies kept per file
const MEMORY_ONLY_FILE_CHARS = 1024 * 1024;  // bound of an appended file in memory-only mode
const SAFE_FALLBACK_NAME = 'hamidun-installer-safe-memory';
const SANDBOX_DIR_NAME = 'hamidun-memory-sandbox';
const RETRY_DELAYS_MS = [15, 45];
const TRANSIENT_CODES = new Set(['EBUSY', 'EPERM', 'EACCES', 'EAGAIN', 'EMFILE', 'ENFILE']);

// Host locations a custom memory directory may never point at (developer tools and the user's own agents).
const FORBIDDEN_HOST_PATTERNS = [
  /^[A-Za-z]:[\\\/]Users$/i,
  /LOCALAPPDATA[\\\/]hermes/i,
  /[\\\/]AppData[\\\/]Local[\\\/]hermes/i,
  /^[A-Za-z]:[\\\/]Nomad(?:$|[\\\/])/i,
  /[\\\/]\.hermes(?:$|[\\\/])/i,
  /[\\\/]\.claude(?:$|[\\\/])/i,
  /[\\\/]\.codex(?:$|[\\\/])/i,
  /[\\\/]\.brain(?:$|[\\\/])/i
];

// ---------------------------------------------------------------------------------------------------------------
// Text and payload hygiene
// ---------------------------------------------------------------------------------------------------------------

// C0/C1 controls, DEL and the Unicode line/paragraph separators: a recorded string always stays one line.
const CONTROL_RUN_RE = /[\x00-\x1f\x7f-\x9f\p{Zl}\p{Zp}]+/gu;
// Key formats that must never reach a memory file, applied after the shared support-report patterns.
const MEMORY_SECRET_RES = [
  [/(?<![A-Za-z0-9])sk-[A-Za-z0-9_-]{12,}/g, '[REDACTED]'],
  [/(?<![A-Za-z0-9])ghp_[A-Za-z0-9]{20,}/g, '[REDACTED]'],
  [/\bBearer\s+\S+/gi, 'Bearer [REDACTED]'],
  [/(?<![A-Za-z0-9])AIza[0-9A-Za-z_-]{20,}/g, '[REDACTED]']
];

function redactSecrets(value) {
  let t = typeof value === 'string' ? value : '';
  if (!t) return t;
  if (sharedRedact) {
    try {
      const r = sharedRedact(t);
      if (typeof r === 'string') t = r;
    } catch (_) { /* the local patterns below still apply */ }
  }
  for (const pair of MEMORY_SECRET_RES) t = t.replace(pair[0], pair[1]);
  return t;
}

// Redact on a window slightly longer than the cap, so a key straddling the cut is still recognised, then cut.
function clipAndRedact(s, max) {
  const head = s.length > max + 256 ? s.slice(0, max + 256) : s;
  const r = redactSecrets(head);
  return r.length > max ? r.slice(0, max) : r;
}

// JSON.stringify that never throws: BigInt becomes its decimal string, cycles and throwing getters give { ok: false }.
function safeStringify(value, space) {
  try {
    const json = JSON.stringify(value, (k, v) => (typeof v === 'bigint' ? v.toString() : v), space);
    return typeof json === 'string' ? { ok: true, json } : { ok: false, error: 'not serializable' };
  } catch (e) {
    return { ok: false, error: String((e && e.message) || e) };
  }
}

// Untrusted payload (IPC, callers) -> plain JSON data. Strings are capped and redacted, BigInt becomes a string,
// functions/symbols/undefined are dropped, prototype keys skipped. Cycles, excessive depth or size THROW: the caller
// refuses the record instead of storing a half-copied value.
function toPlainData(value, options) {
  const o = options || {};
  const maxChars = Number.isInteger(o.maxChars) && o.maxChars > 0 ? o.maxChars : MAX_INPUT_CHARS;
  const maxDepth = Number.isInteger(o.maxDepth) && o.maxDepth > 0 ? o.maxDepth : 8;
  let budget = Number.isInteger(o.maxNodes) && o.maxNodes > 0 ? o.maxNodes : 2000;
  const onStack = new Set();
  const walk = (v, depth) => {
    budget -= 1;
    if (budget < 0) throw new RangeError('payload has too many values');
    switch (typeof v) {
      case 'string': return clipAndRedact(v, maxChars);
      case 'number': return Number.isFinite(v) ? v : null;
      case 'boolean': return v;
      case 'bigint': return v.toString();
      case 'undefined':
      case 'function':
      case 'symbol': return undefined;
      default: break;
    }
    if (v === null) return null;
    if (depth >= maxDepth) throw new RangeError('payload is nested too deeply');
    if (onStack.has(v)) throw new TypeError('payload is circular');
    if (v instanceof Date) {
      const t = v.getTime();
      return Number.isFinite(t) ? v.toISOString() : null;
    }
    onStack.add(v);
    try {
      if (Array.isArray(v)) {
        const out = [];
        const n = Math.min(v.length, 1000);
        for (let i = 0; i < n; i++) {
          const x = walk(v[i], depth + 1);
          out.push(x === undefined ? null : x);
        }
        return out;
      }
      const out = {};
      for (const k in v) {
        if (!Object.prototype.hasOwnProperty.call(v, k)) continue;
        if (k === '__proto__' || k === 'constructor' || k === 'prototype') continue;
        const x = walk(v[k], depth + 1);
        if (x !== undefined) out[k.length > 128 ? k.slice(0, 128) : k] = x;
      }
      return out;
    } finally {
      onStack.delete(v);
    }
  };
  return walk(value, 0);
}

// Any value -> string without ever throwing (objects through the bounded plain-data copy).
function safeToString(value) {
  switch (typeof value) {
    case 'string': return value;
    case 'number':
    case 'boolean':
    case 'bigint': return String(value);
    case 'undefined':
    case 'function':
    case 'symbol': return '';
    default: break;
  }
  if (value === null) return '';
  try {
    const s = safeStringify(toPlainData(value, { maxNodes: 500 }));
    return s.ok ? s.json : '';
  } catch (_) {
    return '';
  }
}

// One clean line: controls and line separators collapsed to spaces, secrets redacted, length capped.
function cleanText(value, max) {
  const limit = Number.isInteger(max) && max > 0 ? max : MAX_INPUT_CHARS;
  let s = safeToString(value);
  if (s.length > limit + 256) s = s.slice(0, limit + 256);
  s = redactSecrets(s.replace(CONTROL_RUN_RE, ' ')).replace(/ {2,}/g, ' ').trim();
  return s.length > limit ? s.slice(0, limit).trim() : s;
}

// Shipped versions for the factory seeds (W3-14: numbers come from src/versions.json, not from literals).
function seedVersions() {
  let v = null;
  try { v = require('../versions.json'); } catch (_) { v = null; }
  const pick = (obj, key) => ((obj && typeof obj[key] === 'string' && /^[\w.+-]{1,40}$/.test(obj[key])) ? obj[key] : '');
  const runtimes = (v && v.runtimes) || {};
  const pack = (v && v.aiDriverPack) || {};
  return {
    node: pick(runtimes, 'node'),
    python: pick(runtimes, 'python'),
    uv: pick(runtimes, 'uv'),
    git: pick(runtimes, 'git'),
    claudeCode: pick(runtimes, 'claudeCode'),
    nomad: pick(v && v.nomad, 'version'),
    hermes: pick(v && v.hermes, 'version'),
    deepseekModel: pick(pack, 'deepseekModel'),
    kimiModel: pick(pack, 'kimiModel')
  };
}

// ---------------------------------------------------------------------------------------------------------------
// Paths
// ---------------------------------------------------------------------------------------------------------------

function stripWinDevicePrefix(p) {
  return String(p || '').replace(/^(?:\\\\\?\\|\\\\\.\\|\/\/\?\/|\/\/\.\/)+/, '');
}

function toFsPath(p) {
  const clean = stripWinDevicePrefix(p);
  if (process.platform === 'win32' && clean.length >= 248) return path.toNamespacedPath(clean);
  return clean;
}

function normalizeCase(p) {
  return process.platform === 'win32' ? p.toLowerCase() : p;
}

function isSubPath(child, parent) {
  if (!child || !parent) return false;
  const c = normalizeCase(path.resolve(stripWinDevicePrefix(child)));
  const p = normalizeCase(path.resolve(stripWinDevicePrefix(parent)));
  if (c === p) return true;
  const prefix = p.endsWith(path.sep) ? p : p + path.sep;
  return c.startsWith(prefix);
}

function samePath(a, b) {
  if (!a || !b) return false;
  return normalizeCase(path.resolve(stripWinDevicePrefix(a))) === normalizeCase(path.resolve(stripWinDevicePrefix(b)));
}

function isVolumeRoot(p) {
  const r = path.resolve(stripWinDevicePrefix(p));
  return samePath(r, path.parse(r).root);
}

// Profile of the process TOKEN (GetUserProfileDirectoryW on Windows), never USERPROFILE from the environment.
function getTrustedHomeRoot() {
  try {
    const info = os.userInfo();
    if (info && typeof info.homedir === 'string' && info.homedir) return path.resolve(stripWinDevicePrefix(info.homedir));
  } catch (_) { /* token profile unavailable */ }
  // Windows: the environment is user-writable, so no trusted home at all rather than a forged one.
  if (process.platform === 'win32') return '';
  try {
    const h = os.homedir();
    return h ? path.resolve(h) : '';
  } catch (_) {
    return '';
  }
}

function isPackagedBuild() {
  try {
    return Boolean(process.resourcesPath && fs.existsSync(path.join(process.resourcesPath, 'app.asar')));
  } catch (_) {
    return false;
  }
}

function sleepSync(ms) {
  try {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
  } catch (_) {
    const end = Date.now() + ms;
    while (Date.now() < end) { /* Atomics.wait unavailable: short spin */ }
  }
}

// ---------------------------------------------------------------------------------------------------------------
// Chain check (W3-03)
// ---------------------------------------------------------------------------------------------------------------

// Trusted anchor of a path: the token profile when the path lies strictly inside it, otherwise the volume root (every
// component below is then checked). Never os.tmpdir(): TEMP is environment, and TEMP=%USERPROFILE% is one write away.
function chainAnchorFor(target) {
  const home = getTrustedHomeRoot();
  if (home && isSubPath(target, home) && !samePath(target, home)) return home;
  return path.parse(target).root;
}

// linkGuard.checkChain for any memory path. ALWAYS called (on Windows it is enforced; elsewhere link-guard skips it,
// because there is no privilege boundary). Returns the link-guard verdict.
function checkTargetChain(targetPath) {
  if (!targetPath || typeof targetPath !== 'string') return { ok: false, reason: 'outside-anchor', at: '' };
  const clean = path.resolve(stripWinDevicePrefix(targetPath));
  const anchor = chainAnchorFor(clean);
  if (!anchor || samePath(clean, anchor)) return { ok: false, reason: 'outside-anchor', at: clean };
  try {
    const g = linkGuard.checkChain(clean, anchor);
    if (g && g.ok) return g;
    return g || { ok: false, reason: 'lstat-failed', at: clean };
  } catch (e) {
    return { ok: false, reason: 'lstat-failed', at: clean, error: String((e && e.code) || e) };
  }
}

function isSafeTargetChain(targetPath) {
  return checkTargetChain(targetPath).ok === true;
}

// ---------------------------------------------------------------------------------------------------------------
// Where the memory lives
// ---------------------------------------------------------------------------------------------------------------

// A temp root is trusted only if it cannot stand for the whole profile: not a volume root, not the profile itself or
// one of its parents (TEMP=%USERPROFILE%), and, in an elevated packaged build on Windows, inside the token profile.
function isTrustedTempRoot(tmp, home, packaged) {
  if (!tmp || !path.isAbsolute(tmp) || isVolumeRoot(tmp)) return false;
  if (home && isSubPath(home, tmp)) return false;
  if (packaged && process.platform === 'win32' && !(home && isSubPath(tmp, home))) return false;
  return true;
}

/**
 * Memory directory and mode: { dir, memoryOnly, reason }.
 *  - packaged build (not a dry run): <token profile>\.hamidun-setup\memory; the environment is ignored;
 *  - development or HM_DRY_RUN=1: the explicit directory (argument, then HM_MEMORY_DIR), else a sandbox under
 *    HM_SANDBOX_DIR or os.tmpdir() — never the real ~/.hamidun-setup. Protected host directories, other users'
 *    profiles, relative paths and profile paths outside the temp directory are redirected to the safe fallback.
 *    Every directory is still checked by the link guard when it is used.
 *  - nothing trustworthy to write to (no token profile, untrusted temp root) -> memoryOnly.
 */
function resolveMemoryTarget(customDir) {
  const packaged = isPackagedBuild();
  const dryRun = process.env.HM_DRY_RUN === '1';
  const homeRoot = getTrustedHomeRoot();
  let tmpRoot = '';
  try { tmpRoot = path.resolve(stripWinDevicePrefix(os.tmpdir())); } catch (_) { tmpRoot = ''; }
  const tmpTrusted = isTrustedTempRoot(tmpRoot, homeRoot, packaged);
  const safeFallback = path.join(tmpRoot || path.parse(process.cwd()).root, SAFE_FALLBACK_NAME);
  const redirect = (reason) => (tmpTrusted
    ? { dir: safeFallback, memoryOnly: false, reason }
    : { dir: safeFallback, memoryOnly: true, reason: reason + '; the temp directory is not trusted' });

  if (packaged && !dryRun) {
    if (!homeRoot) return { dir: safeFallback, memoryOnly: true, reason: 'the token profile is unknown' };
    return { dir: path.join(homeRoot, '.hamidun-setup', 'memory'), memoryOnly: false, reason: 'profile' };
  }

  const arg = typeof customDir === 'string' ? customDir.trim() : '';
  const envDir = typeof process.env.HM_MEMORY_DIR === 'string' ? process.env.HM_MEMORY_DIR.trim() : '';
  const sandboxEnv = typeof process.env.HM_SANDBOX_DIR === 'string' ? process.env.HM_SANDBOX_DIR.trim() : '';
  let raw;
  if (arg || envDir) raw = stripWinDevicePrefix(arg || envDir);
  else if (sandboxEnv) raw = path.join(stripWinDevicePrefix(sandboxEnv), SANDBOX_DIR_NAME);
  else raw = path.join(tmpRoot, SANDBOX_DIR_NAME);

  if (!path.isAbsolute(raw)) return redirect('relative path');
  const candidate = path.resolve(raw);
  const spellings = [raw, path.normalize(raw), candidate];
  for (const pat of FORBIDDEN_HOST_PATTERNS) {
    if (spellings.some((s) => pat.test(s))) return redirect('protected host directory');
  }
  if (isVolumeRoot(candidate)) return redirect('volume root');
  if (homeRoot) {
    const profilesRoot = path.dirname(homeRoot);
    if (!samePath(profilesRoot, homeRoot) && isSubPath(candidate, profilesRoot) && !isSubPath(candidate, homeRoot)) {
      return redirect('another user profile');
    }
    const inTmp = tmpTrusted && isSubPath(candidate, tmpRoot);
    if (isSubPath(candidate, homeRoot) && !inTmp) return redirect('user profile outside the temp directory');
  }
  if (packaged && !dryRun && !(tmpTrusted && isSubPath(candidate, tmpRoot))) return redirect('outside the temp directory');
  if (!tmpTrusted && tmpRoot && isSubPath(candidate, tmpRoot)) {
    return { dir: candidate, memoryOnly: true, reason: 'the temp directory is not trusted' };
  }
  return { dir: candidate, memoryOnly: false, reason: 'custom' };
}

function resolveMemoryDir(customDir) {
  return resolveMemoryTarget(customDir).dir;
}

// ---------------------------------------------------------------------------------------------------------------
// Low-level helpers
// ---------------------------------------------------------------------------------------------------------------

// Temp file next to the target: unpredictable name + 'wx' (O_CREAT|O_EXCL: a planted link or hard link on the name gives
// EEXIST instead of being written through) + fstat of the opened descriptor (regular file, one link).
function openExclusiveTemp(dir, base) {
  for (let i = 0; i < 3; i++) {
    const cand = path.join(dir, base + '.tmp-' + crypto.randomBytes(8).toString('hex'));
    let fd;
    try {
      fd = fs.openSync(toFsPath(cand), 'wx', 0o600);
    } catch (e) {
      if (e && e.code === 'EEXIST') continue;
      throw e;
    }
    let st = null;
    try { st = fs.fstatSync(fd); } catch (_) { st = null; }
    if (!st || !st.isFile() || (typeof st.nlink === 'number' && st.nlink !== 1)) {
      try { fs.closeSync(fd); } catch (_) { /* ignore */ }
      try { fs.unlinkSync(toFsPath(cand)); } catch (_) { /* ignore */ }
      const err = new Error('temporary file is not a regular single-link file');
      err.code = 'EHMLINK';
      throw err;
    }
    return { fd, tmp: cand };
  }
  const err = new Error('temporary file name is already taken');
  err.code = 'EEXIST';
  throw err;
}

function backupStamp(name, prefix) {
  const n = parseInt(name.slice(prefix.length), 10);
  return Number.isFinite(n) ? n : 0;
}

const warnedOnce = new Set();
function defaultWarn(message) {
  try { console.warn(message); } catch (_) { /* no console */ }
}

// ---------------------------------------------------------------------------------------------------------------
// StorageAdapter
// ---------------------------------------------------------------------------------------------------------------

/**
 * Disk access for one memory directory. Results:
 *   read(p)        -> { status: 'ok', content, truncated } | { status: 'missing' } | { status: 'error', code }
 *   readJson(p)    -> same, plus { status: 'ok', data } | { status: 'corrupt' } | { status: 'empty' }
 *   write/append/rename/remove -> { ok: true } | { ok: false, code } | { ok: false, memoryOnly: true }
 * After the first unsafe chain (link, junction, reparse point, unreadable component) the adapter is memory-only for
 * good: tamper evidence is not retried, exactly like the install log.
 */
class StorageAdapter {
  constructor(baseDir, options) {
    const o = (options && typeof options === 'object') ? options : {};
    this.baseDir = (typeof baseDir === 'string' && baseDir) ? path.resolve(stripWinDevicePrefix(baseDir)) : '';
    this.memoryOnly = false;
    this.memoryOnlyReason = '';
    this.files = new Map();
    this.lastError = null;
    this.warn = typeof o.warn === 'function' ? o.warn : defaultWarn;
    if (o.memoryOnly) this.enterMemoryOnly(o.reason || 'requested');
    else if (!this.baseDir) this.enterMemoryOnly('no memory directory');
    else this.guard(this.baseDir);
  }

  key(p) {
    return normalizeCase(path.resolve(stripWinDevicePrefix(String(p))));
  }

  contains(p) {
    return Boolean(this.baseDir) && typeof p === 'string' && isSubPath(p, this.baseDir);
  }

  enterMemoryOnly(reason) {
    if (this.memoryOnly) return;
    this.memoryOnly = true;
    this.memoryOnlyReason = String(reason || 'unsafe path').replace(CONTROL_RUN_RE, ' ').slice(0, 300);
    const k = this.key(this.baseDir || '.') + '|' + this.memoryOnlyReason;
    if (warnedOnce.has(k)) return;
    warnedOnce.add(k);
    try {
      this.warn('[memory] Память Ники работает только в оперативной памяти до конца сессии, на диск ничего не пишется: ' +
        this.memoryOnlyReason);
    } catch (_) { /* warning is best effort */ }
  }

  // true when the chain of `target` is clean; otherwise the adapter turns memory-only and the caller gets false.
  guard(target) {
    if (this.memoryOnly) return false;
    const g = checkTargetChain(target);
    if (g.ok) return true;
    let why = '';
    try { why = linkGuard.describe(g, 'памяти Ники'); } catch (_) { why = ''; }
    this.enterMemoryOnly(why || ('небезопасный путь (' + String(g.reason || 'unknown') + '): ' + String(g.at || target)));
    return false;
  }

  fail(op, code, at) {
    const c = String(code || 'EIO');
    this.lastError = { op, code: c, at: String(at || '') };
    return { ok: false, code: c };
  }

  ensureDir(dirPath) {
    if (this.memoryOnly) return false;
    if (!this.contains(dirPath)) { this.fail('mkdir', 'EOUTSIDE', dirPath); return false; }
    if (!this.guard(dirPath)) return false;
    try {
      fs.mkdirSync(toFsPath(dirPath), { recursive: true });
    } catch (e) {
      if (!(e && e.code === 'EEXIST')) { this.fail('mkdir', e && e.code, dirPath); return false; }
    }
    // The directory (or a parent) may have been swapped for a link between the check and mkdir.
    if (!this.guard(dirPath)) return false;
    try {
      if (!fs.lstatSync(toFsPath(dirPath)).isDirectory()) { this.fail('mkdir', 'ENOTDIR', dirPath); return false; }
    } catch (e) {
      this.fail('mkdir', e && e.code, dirPath);
      return false;
    }
    return true;
  }

  read(filePath, options) {
    const o = options || {};
    const limit = Number.isInteger(o.maxBytes) && o.maxBytes > 0 ? o.maxBytes : MAX_READ_BYTES;
    if (this.memoryOnly) {
      const k = this.key(filePath);
      return this.files.has(k) ? { status: 'ok', content: this.files.get(k), truncated: false } : { status: 'missing' };
    }
    if (!this.contains(filePath)) return { status: 'error', code: 'EOUTSIDE' };
    if (!this.guard(filePath)) return this.read(filePath, o);
    let fd = null;
    try {
      fd = fs.openSync(toFsPath(filePath), 'r');
      const st = fs.fstatSync(fd);
      // What was opened must be what was checked: the chain is still clean and the object is a regular file.
      if (!this.guard(filePath)) return this.read(filePath, o);
      if (!st.isFile()) return { status: 'error', code: 'ENOTFILE' };
      let start = 0;
      let length = st.size;
      let truncated = false;
      if (st.size > limit) {
        if (!o.tail) return { status: 'error', code: 'EFBIG' };
        start = st.size - limit;
        length = limit;
        truncated = true;
      }
      const buf = Buffer.alloc(length);
      let off = 0;
      while (off < length) {
        const n = fs.readSync(fd, buf, off, length - off, start + off);
        if (n <= 0) break;
        off += n;
      }
      return { status: 'ok', content: buf.subarray(0, off).toString('utf8'), truncated };
    } catch (e) {
      const code = (e && e.code) || 'EIO';
      if (code === 'ENOENT') return { status: 'missing' };
      return { status: 'error', code };
    } finally {
      if (fd !== null) { try { fs.closeSync(fd); } catch (_) { /* ignore */ } }
    }
  }

  readJson(filePath, options) {
    const r = this.read(filePath, options);
    if (r.status !== 'ok') return r;
    const text = r.content.charCodeAt(0) === 0xFEFF ? r.content.slice(1) : r.content;
    if (!text.trim()) return { status: 'empty' };
    try {
      return { status: 'ok', data: JSON.parse(text) };
    } catch (_) {
      return { status: 'corrupt' };
    }
  }

  // Atomic replace through an exclusive temp file. Never falls back to writing the target in place.
  write(filePath, content) {
    const data = typeof content === 'string' ? content : safeToString(content);
    if (this.memoryOnly) {
      this.files.set(this.key(filePath), data);
      return { ok: false, memoryOnly: true };
    }
    if (!this.contains(filePath)) return this.fail('write', 'EOUTSIDE', filePath);
    const dir = path.dirname(filePath);
    if (!this.ensureDir(dir)) {
      return this.memoryOnly ? this.write(filePath, data) : this.fail('write', this.lastError && this.lastError.code, filePath);
    }
    if (!this.guard(filePath)) return this.write(filePath, data);
    let fd = null;
    let tmp = '';
    try {
      const ex = openExclusiveTemp(dir, path.basename(filePath));
      fd = ex.fd;
      tmp = ex.tmp;
      // Right after the temp file exists (src/link-guard.js): a swap now cannot redirect the rename any more.
      if (!this.guard(filePath)) return this.write(filePath, data);
      fs.writeFileSync(fd, data, 'utf8');
      try { fs.fsyncSync(fd); } catch (_) { /* fsync unavailable: not fatal */ }
      fs.closeSync(fd);
      fd = null;
      const moved = this.renameWithRetry(tmp, filePath);
      if (moved === true) {
        tmp = '';
        return { ok: true };
      }
      if (this.memoryOnly) return this.write(filePath, data);
      return this.fail('write', moved, filePath);
    } catch (e) {
      if (e && e.code === 'EHMLINK') {
        this.enterMemoryOnly('временный файл памяти оказался ссылкой: ' + filePath);
        return this.write(filePath, data);
      }
      return this.fail('write', e && e.code, filePath);
    } finally {
      if (fd !== null) { try { fs.closeSync(fd); } catch (_) { /* ignore */ } }
      if (tmp) { try { fs.unlinkSync(toFsPath(tmp)); } catch (_) { /* ignore */ } }
    }
  }

  // true, or the error code of the last attempt. Antivirus and indexers hold fresh files for a moment: transient codes
  // are retried briefly; the chain is checked before EVERY attempt (the pause is a window for a swap).
  renameWithRetry(src, dst) {
    for (let attempt = 0; ; attempt++) {
      if (!this.guard(dst) || !this.guard(path.dirname(src))) return 'EHMLINK';
      try {
        fs.renameSync(toFsPath(src), toFsPath(dst));
        return true;
      } catch (e) {
        const code = (e && e.code) || 'EIO';
        if (!TRANSIENT_CODES.has(code) || attempt >= RETRY_DELAYS_MS.length) return code;
        sleepSync(RETRY_DELAYS_MS[attempt]);
      }
    }
  }

  append(filePath, text) {
    const data = typeof text === 'string' ? text : safeToString(text);
    if (this.memoryOnly) {
      const k = this.key(filePath);
      const next = (this.files.get(k) || '') + data;
      this.files.set(k, next.length > MEMORY_ONLY_FILE_CHARS ? next.slice(next.length - MEMORY_ONLY_FILE_CHARS) : next);
      return { ok: false, memoryOnly: true };
    }
    if (!this.contains(filePath)) return this.fail('append', 'EOUTSIDE', filePath);
    if (!this.ensureDir(path.dirname(filePath))) {
      return this.memoryOnly ? this.append(filePath, data) : this.fail('append', this.lastError && this.lastError.code, filePath);
    }
    for (let attempt = 0; ; attempt++) {
      if (!this.guard(filePath)) return this.append(filePath, data);
      let fd = null;
      try {
        fd = fs.openSync(toFsPath(filePath), 'a');
        const st = fs.fstatSync(fd);
        // Same rule as install.log: right after open the chain is clean and the descriptor is a single-link file.
        if (!this.guard(filePath) || !st.isFile() || (typeof st.nlink === 'number' && st.nlink !== 1)) {
          this.enterMemoryOnly('файл памяти — не обычный файл или у него есть жёсткие ссылки: ' + filePath);
          return this.append(filePath, data);
        }
        fs.writeFileSync(fd, data, 'utf8');
        return { ok: true };
      } catch (e) {
        const code = (e && e.code) || 'EIO';
        if (!TRANSIENT_CODES.has(code) || attempt >= RETRY_DELAYS_MS.length) return this.fail('append', code, filePath);
      } finally {
        if (fd !== null) { try { fs.closeSync(fd); } catch (_) { /* ignore */ } }
      }
      sleepSync(RETRY_DELAYS_MS[attempt]);
    }
  }

  // Size of a regular file, -1 when absent, unreadable or not a regular file.
  size(filePath) {
    if (this.memoryOnly) {
      const v = this.files.get(this.key(filePath));
      return typeof v === 'string' ? Buffer.byteLength(v, 'utf8') : -1;
    }
    if (!this.contains(filePath) || !this.guard(filePath)) return -1;
    try {
      const st = fs.lstatSync(toFsPath(filePath));
      return st.isFile() ? st.size : -1;
    } catch (_) {
      return -1;
    }
  }

  // Move a regular file inside the memory directory (session-log rotation): the destination directory is created and
  // checked, source and destination chains are checked before every attempt.
  rename(src, dst) {
    if (this.memoryOnly) {
      this.files.delete(this.key(src));   // archives are not kept in memory-only mode
      return { ok: false, memoryOnly: true };
    }
    if (!this.contains(src) || !this.contains(dst)) return this.fail('rename', 'EOUTSIDE', dst);
    if (!this.ensureDir(path.dirname(dst))) {
      return this.memoryOnly ? this.rename(src, dst) : this.fail('rename', this.lastError && this.lastError.code, dst);
    }
    if (!this.guard(src)) return this.rename(src, dst);
    let st;
    try {
      st = fs.lstatSync(toFsPath(src));
    } catch (e) {
      return this.fail('rename', e && e.code, src);
    }
    if (!st.isFile()) return this.fail('rename', 'ENOTFILE', src);
    const moved = this.renameWithRetry(src, dst);
    if (moved === true) return { ok: true };
    return this.memoryOnly ? this.rename(src, dst) : this.fail('rename', moved, dst);
  }

  // Remove one file inside the memory directory. A link is removed as a link; its target is never touched.
  remove(filePath) {
    if (this.memoryOnly) {
      this.files.delete(this.key(filePath));
      return { ok: false, memoryOnly: true };
    }
    if (!this.contains(filePath) || samePath(filePath, this.baseDir)) return this.fail('unlink', 'EOUTSIDE', filePath);
    if (!this.guard(path.dirname(filePath))) return { ok: false, memoryOnly: true };
    try {
      const st = fs.lstatSync(toFsPath(filePath));
      if (st.isDirectory()) return this.fail('unlink', 'EISDIR', filePath);
      fs.unlinkSync(toFsPath(filePath));
      return { ok: true };
    } catch (e) {
      return this.fail('unlink', e && e.code, filePath);
    }
  }

  list(dirPath) {
    if (this.memoryOnly || !this.contains(dirPath) || !this.guard(dirPath)) return [];
    try {
      return fs.readdirSync(toFsPath(dirPath));
    } catch (_) {
      return [];
    }
  }

  // Copy a file that could not be parsed to <file>.bak-<ts>.corrupt BEFORE it is re-initialised (W3-05). Returns the copy's
  // path, or null when no copy was made — then the caller must not overwrite the original.
  backupCorrupt(filePath) {
    if (this.memoryOnly) {
      const k = this.key(filePath);
      if (!this.files.has(k)) return null;
      const name = filePath + '.bak-' + Date.now() + '.corrupt';
      this.files.set(this.key(name), this.files.get(k));
      return name;
    }
    if (!this.contains(filePath) || !this.guard(filePath)) return null;
    let st;
    try {
      st = fs.lstatSync(toFsPath(filePath));
    } catch (_) {
      return null;
    }
    if (!st.isFile()) return null;
    const dir = path.dirname(filePath);
    const base = path.basename(filePath);
    for (let i = 0; i < 5; i++) {
      const name = path.join(dir, base + '.bak-' + Date.now() + (i ? '-' + i : '') + '.corrupt');
      if (!this.guard(name)) return null;
      try {
        fs.copyFileSync(toFsPath(filePath), toFsPath(name), fs.constants.COPYFILE_EXCL);
      } catch (e) {
        if (e && e.code === 'EEXIST') continue;
        this.fail('backup', e && e.code, name);
        return null;
      }
      // The source might have been swapped for a link during the copy: then the copy holds foreign content.
      if (!this.guard(filePath) || !this.guard(name)) {
        try { fs.unlinkSync(toFsPath(name)); } catch (_) { /* ignore */ }
        return null;
      }
      this.pruneBackups(dir, base);
      return name;
    }
    return null;
  }

  pruneBackups(dir, base) {
    const prefix = base + '.bak-';
    const legacyPrefix = base + '.corrupt.';
    const names = this.list(dir)
      .filter((n) => (n.startsWith(prefix) && n.endsWith('.corrupt')) || n.startsWith(legacyPrefix))
      .sort((a, b) => {
        const sa = a.startsWith(prefix) ? backupStamp(a, prefix) : backupStamp(a, legacyPrefix);
        const sb = b.startsWith(prefix) ? backupStamp(b, prefix) : backupStamp(b, legacyPrefix);
        return (sa - sb) || (a < b ? -1 : (a > b ? 1 : 0));
      });
    while (names.length > MAX_CORRUPT_BACKUPS) this.remove(path.join(dir, names.shift()));
  }
}

// ---------------------------------------------------------------------------------------------------------------
// Function API kept for existing callers: every call goes through a StorageAdapter rooted at the file's directory, so
// an unsafe chain means "nothing written" (false / fallback), never a redirect.
// ---------------------------------------------------------------------------------------------------------------

function adapterFor(filePath) {
  return new StorageAdapter(path.dirname(path.resolve(stripWinDevicePrefix(String(filePath || '')))));
}

function ensureDir(dirPath) {
  if (typeof dirPath === 'string' && dirPath) new StorageAdapter(dirPath).ensureDir(path.resolve(stripWinDevicePrefix(dirPath)));
  return dirPath;
}

function safeReadFile(filePath, fallback = '') {
  const r = adapterFor(filePath).read(path.resolve(stripWinDevicePrefix(String(filePath || ''))));
  return r.status === 'ok' ? r.content : fallback;
}

function safeWriteFile(filePath, content) {
  return adapterFor(filePath).write(path.resolve(stripWinDevicePrefix(String(filePath || ''))), content).ok === true;
}

function safeAppendFile(filePath, line) {
  return adapterFor(filePath).append(path.resolve(stripWinDevicePrefix(String(filePath || ''))), line).ok === true;
}

function backupCorrupted(filePath) {
  return adapterFor(filePath).backupCorrupt(path.resolve(stripWinDevicePrefix(String(filePath || ''))));
}

module.exports = {
  StorageAdapter,
  resolveMemoryTarget,
  resolveMemoryDir,
  checkTargetChain,
  isSafeTargetChain,
  getTrustedHomeRoot,
  ensureDir,
  safeReadFile,
  safeWriteFile,
  safeAppendFile,
  backupCorrupted,
  redactSecrets,
  cleanText,
  safeToString,
  safeStringify,
  toPlainData,
  seedVersions,
  MAX_VECTOR_ENTRIES,
  MAX_SESSION_LOG_BYTES,
  MAX_INPUT_CHARS
};
