'use strict';

/**
 * src/memory/layer4-reasoning-bank.js — Layer 4: Reasoning Bank & Ruled-Out Hypotheses
 *
 * Answers come from the stored trajectories only: no hard-coded replies (W3-12). A trajectory recorded by the user
 * ('learned') replaces the factory seed with the same symptom and always ranks ABOVE seeds: learned items are searched
 * first, newest first, so queryMemory('python_lock', 4) returns what was learned, not the factory text. A query must
 * equal the symptom or one of the keywords (no substring guessing; an empty query matches nothing).
 * Records are sanitized and serialized BEFORE the in-memory array changes, so a BigInt or a cyclic payload can never
 * poison the layer for the rest of the session (W3-06). Factory seeds hold no host-specific claims (W3-14).
 */

const path = require('path');
const { StorageAdapter, cleanText, safeToString, safeStringify, MAX_INPUT_CHARS } = require('./storage-adapter');

const MAX_TRAJECTORIES = 500;

// A fresh array on every call: the defaults are never shared between instances by reference.
function defaultBank() {
  return [
    {
      symptom: 'python_lock',
      keywords: ['python_lock', 'lock', 'locked', 'ebusy', 'file_lock', 'venv', 'python.exe', 'dll'],
      ruledOut: [
        { hypothesis: 'Reinstalling Python', reason: 'Fails to release locked DLL handles held by background worker' },
        { hypothesis: 'Force killing all system python.exe processes', reason: 'Destroys user work outside installer' }
      ],
      rootCause: 'Background process or AV holds read/write handle on venv\\Scripts\\python.exe',
      verifiedFix: 'Decouple Python launcher from active venv\\Scripts to isolated runner directory',
      summary: 'Layer 4 Reasoning Bank: Ruled out reinstalling python; confirmed decoupling launcher from venv\\Scripts',
      quickActionId: 'decouple_venv',
      origin: 'seed'
    },
    {
      symptom: 'wsl2',
      keywords: ['wsl2', 'wsl', 'docker', 'hyper-v', 'virtualization'],
      ruledOut: [
        { hypothesis: 'Enabling WSL2, Hyper-V or Docker from the installer', reason: 'Virtualization is a host-level change (Windows features, reboot) outside the installer scope' },
        { hypothesis: 'Enabling Hyper-V platform features', reason: 'Can conflict with existing VirtualBox or VMware setups' }
      ],
      rootCause: 'Virtualization features are host-level settings owned by the user or the administrator',
      verifiedFix: 'The installer uses native Windows tools; enable WSL2 or Docker yourself only if your workflow needs them',
      summary: 'Layer 4 Reasoning Bank: Ruled out enabling WSL2/Docker from the installer (host-level virtualization change); native Windows tools are used instead',
      quickActionId: 'use_native_windows',
      origin: 'seed'
    },
    {
      symptom: 'cyrillic_path',
      keywords: ['cyrillic', 'cyrillic_path', 'path_encoding', 'unicode', 'utf8', 'cp1251', 'non-ascii'],
      ruledOut: [
        { hypothesis: 'Renaming Windows user account directory', reason: 'Corrupts Windows registry user profile security SIDs' },
        { hypothesis: 'Setting system code page to UTF-8 globally', reason: 'Breaks older Russian software and batch scripts' }
      ],
      rootCause: 'Node-gyp, uv, and Python C-extensions fail when path has non-ASCII characters',
      verifiedFix: 'Create NTFS junction C:\\Users\\Public\\hamidun-home -> %USERPROFILE%',
      summary: 'Layer 4 Reasoning Bank: Ruled out renaming user folder; confirmed NTFS junction alias',
      quickActionId: 'retry_with_linksafe',
      origin: 'seed'
    },
    {
      symptom: 'gatekeeper',
      keywords: ['gatekeeper', 'gatekeeper_quarantine', 'quarantine', 'damaged', 'translocation', 'com.apple.quarantine'],
      ruledOut: [
        { hypothesis: 'Redownloading DMG repeatedly', reason: 'macOS Gatekeeper tags all incoming browser downloads with quarantine' },
        { hypothesis: 'Moving to /Applications before quarantine removal', reason: 'Translocation lock remains active' }
      ],
      rootCause: 'com.apple.quarantine extended attribute on unsigned or ad-hoc DMG images',
      verifiedFix: 'xattr -dr com.apple.quarantine on DMG, detach translocated mounts, reopen',
      summary: 'Layer 4 Reasoning Bank: Ruled out redownload loop; confirmed xattr detachment and remount',
      quickActionId: 'mac_selfheal',
      origin: 'seed'
    }
  ];
}

function normalizeQuery(keyword) {
  let s = typeof keyword === 'string' ? keyword : safeToString(keyword);
  if (s.length > MAX_INPUT_CHARS) s = s.slice(0, MAX_INPUT_CHARS);
  return s.trim().toLowerCase();
}

function result(content, confidence) {
  return { content, source: 'Memory Layer 4', confidence, layer: 4 };
}

function toRuledOut(r) {
  if (typeof r === 'string') {
    const h = cleanText(r, 512);
    return h ? { hypothesis: h, reason: '' } : null;
  }
  if (!r || typeof r !== 'object' || Array.isArray(r)) return null;
  const hypothesis = cleanText(r.hypothesis, 512);
  return hypothesis ? { hypothesis, reason: cleanText(r.reason, 512) } : null;
}

function ruledOutSummary(ruledOut) {
  return `Layer 4 Reasoning Bank: Ruled out [${ruledOut.map((r) => r.hypothesis).join(', ')}]`;
}

// Any trajectory-like value -> a clean trajectory, or null. Never throws (BigInt, cycles, getters included).
function toTrajectory(raw, origin) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const symptom = cleanText(raw.symptom, 128);
  if (!symptom) return null;
  const keywords = [];
  for (const k of (Array.isArray(raw.keywords) ? raw.keywords : [symptom]).slice(0, 32)) {
    const s = cleanText(k, 64).toLowerCase();
    if (s && !keywords.includes(s)) keywords.push(s);
  }
  const ruledOut = (Array.isArray(raw.ruledOut) ? raw.ruledOut : []).slice(0, 32).map(toRuledOut).filter(Boolean);
  const item = {
    symptom,
    keywords,
    ruledOut,
    rootCause: cleanText(raw.rootCause, 1024) || 'Unverified',
    verifiedFix: cleanText(raw.verifiedFix, 1024) || 'None',
    summary: cleanText(raw.summary, 1024) || ruledOutSummary(ruledOut),
    origin: origin || (raw.origin === 'learned' ? 'learned' : 'seed')
  };
  if (typeof raw.quickActionId === 'string' && /^[A-Za-z0-9_]{1,64}$/.test(raw.quickActionId)) item.quickActionId = raw.quickActionId;
  return item;
}

class Layer4ReasoningBank {
  constructor(memoryDir, store) {
    this.memoryDir = memoryDir;
    this.filePath = path.join(memoryDir, 'reasoning-bank.json');
    this.store = store || new StorageAdapter(memoryDir);
    this.trajectories = [];
    this.loadStatus = 'missing';
    this.loadError = null;
    this.load();
  }

  load() {
    const r = this.store.readJson(this.filePath);
    this.loadError = null;
    if (r.status === 'ok' && Array.isArray(r.data)) {
      const list = [];
      let skipped = 0;
      for (const raw of r.data) {
        const t = toTrajectory(raw);
        if (t) list.push(t); else skipped++;
      }
      this.trajectories = list.length > MAX_TRAJECTORIES ? list.slice(list.length - MAX_TRAJECTORIES) : list;
      this.loadStatus = 'ok';
      if (skipped > 0) this.store.backupCorrupt(this.filePath);   // dropped entries stay recoverable
      return;
    }
    if (r.status === 'ok' || r.status === 'corrupt') {
      // Unparseable or not an array: copy it aside BEFORE the defaults replace it; without a copy, leave it alone.
      const backup = this.store.backupCorrupt(this.filePath);
      this.trajectories = defaultBank();
      if (backup) {
        this.loadStatus = 'ok';
        const ser = safeStringify(this.trajectories, 2);
        if (ser.ok) this.store.write(this.filePath, ser.json);
      } else {
        this.loadStatus = 'error';
        this.loadError = 'EBACKUP';
      }
      return;
    }
    this.trajectories = defaultBank();   // missing or unreadable: defaults in memory, nothing written
    if (r.status === 'error') {
      this.loadStatus = 'error';
      this.loadError = r.code || 'EIO';
    } else {
      this.loadStatus = 'missing';
    }
  }

  query(keyword) {
    const q = normalizeQuery(keyword);
    if (!q) return result('Layer 4: Ruled-out hypothesis in Reasoning Bank', 0);
    const list = Array.isArray(this.trajectories) ? this.trajectories : [];
    const matches = (t) => t && typeof t.symptom === 'string' &&
      (t.symptom.toLowerCase() === q || (Array.isArray(t.keywords) && t.keywords.includes(q)));
    const answer = (t) => t.summary || `${ruledOutSummary(t.ruledOut || [])}; root cause: ${t.rootCause}`;
    // Learned trajectories first (newest first), factory seeds only after them.
    for (let i = list.length - 1; i >= 0; i--) {
      if (list[i] && list[i].origin === 'learned' && matches(list[i])) return result(answer(list[i]), 0.97);
    }
    for (let i = list.length - 1; i >= 0; i--) {
      if (list[i] && list[i].origin !== 'learned' && matches(list[i])) return result(answer(list[i]), 0.95);
    }
    return result('Layer 4: no ruled-out hypotheses recorded for this symptom', 0);
  }

  // true only when the trajectory reached the disk.
  recordTrajectory(entry) {
    const item = toTrajectory(entry, 'learned');
    if (!item) return false;
    if (this.loadStatus === 'error') {
      this.load();
      if (this.loadStatus === 'error') return false;   // the file exists but is unreadable: do not overwrite it
    }
    const key = item.symptom.toLowerCase();
    const same = (t) => t && typeof t.symptom === 'string' && t.symptom.toLowerCase() === key;
    // The learned item replaces the one with the same symptom; without its own keywords / action it inherits them,
    // so lookups by keyword (ebusy, lock, ...) keep working and now return the learned text.
    for (const old of this.trajectories.filter(same)) {
      if (!Array.isArray(entry.keywords) && Array.isArray(old.keywords)) {
        for (const k of old.keywords) if (typeof k === 'string' && !item.keywords.includes(k)) item.keywords.push(k);
      }
      if (!item.quickActionId && typeof old.quickActionId === 'string') item.quickActionId = old.quickActionId;
    }
    const next = this.trajectories.filter((t) => !same(t));
    next.push(item);
    if (next.length > MAX_TRAJECTORIES) next.splice(0, next.length - MAX_TRAJECTORIES);
    // Serialize first: a record that cannot be stored never reaches the in-memory bank.
    const ser = safeStringify(next, 2);
    if (!ser.ok) return false;
    const res = this.store.write(this.filePath, ser.json);
    if (!res.ok && !res.memoryOnly) return false;
    this.trajectories = next;
    return res.ok === true;
  }
}

module.exports = Layer4ReasoningBank;
