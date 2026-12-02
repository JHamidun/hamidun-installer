'use strict';

/**
 * src/memory/layer1-hot-index.js — Layer 1: MEMORY.md Hot Index & Active Platform Facts
 *
 * Every bullet of MEMORY.md is indexed: a tag points to its LATEST bullet and a substring query scans all bullets
 * newest first, so the second feedback of a day is found too and recorded knowledge is never shadowed by built-in
 * text (W3-12). Feedback is one sanitized line (a newline cannot inject fake tags or headings) and the file is capped
 * (W4-13). Defaults live in memory until the first record — reading never creates files — and a file that exists but
 * cannot be read right now is never overwritten with defaults (W3-05).
 */

const path = require('path');
const { StorageAdapter, cleanText, safeToString, seedVersions, MAX_INPUT_CHARS } = require('./storage-adapter');

const MAX_FEEDBACK_CHARS = 1024;
const MAX_MEMORY_MD_CHARS = 256 * 1024;
const MIN_SUBSTRING_QUERY = 3;
const BASELINE_KEYS = ['hot-index', 'hermes', 'deepseek', 'kimi', 'nomad'];

let defaultText = '';
function defaultMemoryMd() {
  if (defaultText) return defaultText;
  const v = seedVersions();
  const core = [
    v.node && `Node.js ${v.node}`,
    v.python && `Python ${v.python}`,
    v.uv && `uv ${v.uv}`,
    v.nomad && `Nomad ${v.nomad}`,
    v.hermes && `Hermes ${v.hermes}`
  ].filter(Boolean).join(', ');
  defaultText = [
    '# Memory',
    '## ⚡ Active Platform Facts',
    '- [hot-index] Layer 1: MEMORY.md hot index with installer platform facts and top instincts',
    '- [F01] [win32] Cyrillic & space path normalizer (_linksafe.ps1) creates junction at C:\\Users\\Public\\hamidun-home.',
    '- [F02] [win32] Python venv decoupled launcher isolates running workers from venv\\Scripts\\python.exe.',
    '- [F03] [darwin] macOS Gatekeeper self-healing detaches com.apple.quarantine from candidate DMGs.',
    '- [F04] [darwin] macOS bash 3.2 empty array expansion uses "${@:-}" to prevent set -u unbound variable traps.',
    `- [F06] Core component manifests: ${core || 'see src/versions.json'}.`,
    `- [deepseek] [F07] DeepSeek harness${v.deepseekModel ? ` (model ${v.deepseekModel})` : ''} with thinking mode toggle and reasoning_content preservation.`,
    `- [kimi] [F08] Moonshot Kimi coding harness${v.kimiModel ? ` (model ${v.kimiModel})` : ''} with a long context window.`,
    `- [hermes] [F09] Hermes${v.hermes ? ` ${v.hermes}` : ''} (hermes-agent) installs into the isolated ~/.ai-driverpack/hermes environment; a Hermes already present in %LOCALAPPDATA%\\hermes is left untouched.`,
    '- [F10] 6-language internationalization: ru, en, ar, fr, pt, es.',
    '- [F11] Arabic RTL layout engine with bi-directional mirroring and LTR code block preservation.',
    `- [nomad] [F14] Nomad client${v.nomad ? ` ${v.nomad}` : ''} with minimalist Zinc design system; closed beta, installed only when selected.`,
    '',
    '## 🧠 Known Gotchas & Top-Instincts',
    '- [zero-host-writes] Never mutate existing user configs in %USERPROFILE% or %LOCALAPPDATA%\\hermes during dry-run installs.',
    '- [no-wsl2] The installer does not enable WSL2, Hyper-V or Docker: virtualization is a host-level setting outside its scope.',
    '- [offline-first] Core components install from the bundled vendor cache; Hermes and Nomad dependencies are downloaded from the internet.',
    ''
  ].join('\n');
  return defaultText;
}

function stripBom(s) {
  return s.charCodeAt(0) === 0xFEFF ? s.slice(1) : s;
}

function normalizeQuery(keyword) {
  let s = typeof keyword === 'string' ? keyword : safeToString(keyword);
  if (s.length > MAX_INPUT_CHARS) s = s.slice(0, MAX_INPUT_CHARS);
  return s.trim().toLowerCase();
}

function result(content, confidence) {
  return { content, source: 'Memory Layer 1', confidence, layer: 1 };
}

// Bullets -> tag index (the latest bullet with a tag wins) and the ordered list of all bullets.
function indexBullets(content, map, lines) {
  for (const line of String(content).split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!/^[-*]\s/.test(trimmed)) continue;
    const text = trimmed.replace(/^[-*]\s+/, '');
    if (!text) continue;
    const formatted = text.startsWith('Layer 1') ? text : `Layer 1: ${text}`;
    lines.push(formatted);
    for (const raw of text.match(/\[([a-zA-Z0-9_-]+)\]/g) || []) map.set(raw.slice(1, -1).toLowerCase(), formatted);
  }
}

// Drop the oldest feedback bullets until the file fits; other lines (facts, headings, user notes) stay.
function pruneFeedback(content, max) {
  const lines = content.split('\n');
  let total = content.length;
  for (let i = 0; i < lines.length && total > max; i++) {
    if (/^\s*[-*]\s+\[feedback-/.test(lines[i])) {
      total -= lines[i].length + 1;
      lines[i] = null;
    }
  }
  return lines.filter((l) => l !== null).join('\n');
}

class Layer1HotIndex {
  constructor(memoryDir, store) {
    this.memoryDir = memoryDir;
    this.filePath = path.join(memoryDir, 'MEMORY.md');
    this.store = store || new StorageAdapter(memoryDir);
    this.entries = new Map();
    this.lines = [];
    this.linesLower = [];
    this.rawContent = '';
    this.loadStatus = 'missing';
    this.loadError = null;
    this.persisted = false;
    this.load();
  }

  load() {
    const r = this.store.read(this.filePath, { maxBytes: MAX_MEMORY_MD_CHARS * 4 });
    this.loadError = null;
    if (r.status === 'ok' && stripBom(r.content).trim()) {
      this.rawContent = stripBom(r.content);
      this.loadStatus = 'ok';
      this.persisted = true;
    } else if (r.status === 'ok' || r.status === 'missing') {
      // No file yet (or an empty one): the defaults stay in memory until the first record writes them.
      this.rawContent = defaultMemoryMd();
      this.loadStatus = 'missing';
      this.persisted = false;
    } else {
      // The file exists but cannot be read now (EBUSY, EPERM, ...): defaults in memory, the file is never overwritten.
      this.rawContent = defaultMemoryMd();
      this.loadStatus = 'error';
      this.loadError = r.code || 'EIO';
      this.persisted = false;
    }
    this.parse(this.rawContent);
  }

  parse(content) {
    this.entries = new Map();
    this.lines = [];
    indexBullets(content, this.entries, this.lines);
    this.linesLower = this.lines.map((l) => l.toLowerCase());
    // Built-in facts fill only what the file does not say: recorded text is never shadowed (W3-12).
    const defaults = new Map();
    indexBullets(defaultMemoryMd(), defaults, []);
    for (const k of BASELINE_KEYS) {
      if (!this.entries.has(k) && defaults.has(k)) this.entries.set(k, defaults.get(k));
    }
  }

  query(keyword) {
    const q = normalizeQuery(keyword);
    if (!q) return result('Layer 1: MEMORY.md Hot Index active', 0);
    if (this.entries.has(q)) return result(this.entries.get(q), 0.98);
    if (q.length >= MIN_SUBSTRING_QUERY) {
      for (let i = this.linesLower.length - 1; i >= 0; i--) {
        if (this.linesLower[i].includes(q)) return result(this.lines[i], 0.85);
      }
      for (const [key, val] of this.entries) {
        if (key.includes(q)) return result(val, 0.85);
      }
    }
    return result('Layer 1: no matching entry in the MEMORY.md hot index', 0);
  }

  // true only when the bullet reached the disk.
  recordFeedback(payload) {
    let text;
    if (typeof payload === 'string') text = payload;
    else if (payload && typeof payload === 'object' && typeof payload.text === 'string') text = payload.text;
    else text = safeToString(payload);
    const clean = cleanText(text, MAX_FEEDBACK_CHARS);
    if (!clean) return false;
    if (this.loadStatus === 'error') {
      this.load();
      if (this.loadStatus === 'error') return false;   // still unreadable: never clobber the user's file
    }
    const date = new Date().toISOString().split('T')[0];
    const bullet = `- [feedback-${date}] ${clean}`;
    const appendText = (this.rawContent && !this.rawContent.endsWith('\n') ? '\n' : '') + bullet + '\n';
    let next = this.rawContent + appendText;
    let whole = !this.persisted;
    if (next.length > MAX_MEMORY_MD_CHARS) {
      next = pruneFeedback(next, MAX_MEMORY_MD_CHARS);
      if (next.length > MAX_MEMORY_MD_CHARS) return false;
      whole = true;
    }
    const res = whole ? this.store.write(this.filePath, next) : this.store.append(this.filePath, appendText);
    if (!res.ok && !res.memoryOnly) return false;
    this.rawContent = next;
    if (res.ok) this.persisted = true;
    this.parse(this.rawContent);
    return res.ok === true;
  }
}

module.exports = Layer1HotIndex;
