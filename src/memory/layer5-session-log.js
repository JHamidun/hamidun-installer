'use strict';

/**
 * src/memory/layer5-session-log.js — Layer 5: Session Audit Telemetry & Crash Ledger
 *
 * Every disk operation goes through the StorageAdapter (W3-03): appends, recovery rewrites and archive rotation check
 * the memory directory, session-log.jsonl AND archive/ for links before mkdir/append/rename, and do nothing on disk in
 * memory-only mode. Records are sanitized and redacted (sk-…, ghp_…, Bearer …, AIza… and the support-report formats)
 * before they are logged; the layer's own ISO timestamp is never overwritten by the payload. The in-memory window is
 * bounded; the file rotates at MAX_SESSION_LOG_BYTES into archive/ (last few archives kept). Nothing is written until
 * the first append (W4-13).
 */

const path = require('path');
const {
  StorageAdapter, cleanText, safeToString, safeStringify, toPlainData, MAX_SESSION_LOG_BYTES, MAX_INPUT_CHARS
} = require('./storage-adapter');

const MAX_WINDOW = 500;                 // entries kept in memory for queries
const TAIL_BYTES = 2 * 1024 * 1024;     // how much of an existing log is read at start
const MAX_ARCHIVES = 5;
const ARCHIVE_RE = /^session-log-archive-\d+(?:-\d+)?\.jsonl$/;
const OVERVIEW_QUERIES = new Set(['session', 'sessions', 'telemetry', 'log', 'ledger']);

function normalizeQuery(keyword) {
  let s = typeof keyword === 'string' ? keyword : safeToString(keyword);
  if (s.length > MAX_INPUT_CHARS) s = s.slice(0, MAX_INPUT_CHARS);
  return s.trim().toLowerCase();
}

function result(content, confidence) {
  return { content, source: 'Memory Layer 5', confidence, layer: 5 };
}

function short(v, max) {
  return cleanText(v, max || 80);
}

// Field VALUES of an entry (not field names): "timestamp" must not match every entry.
function valuesText(entry) {
  const out = [];
  const walk = (v, depth) => {
    if (v === null || v === undefined || depth > 3) return;
    if (typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean') { out.push(String(v)); return; }
    if (Array.isArray(v)) { for (const x of v.slice(0, 50)) walk(x, depth + 1); return; }
    if (typeof v === 'object') { for (const k of Object.keys(v).slice(0, 50)) walk(v[k], depth + 1); }
  };
  walk(entry, 0);
  return out.join(' ').toLowerCase();
}

class Layer5SessionLedger {
  constructor(memoryDir, store) {
    this.memoryDir = memoryDir;
    this.filePath = path.join(memoryDir, 'session-log.jsonl');
    this.archiveDir = path.join(memoryDir, 'archive');
    this.store = store || new StorageAdapter(memoryDir);
    this.entries = [];
    this.totalEntries = 0;
    this.pendingInit = null;
    this.loadStatus = 'missing';
    this.loadError = null;
    this.haystack = new WeakMap();
    this.init();
  }

  init() {
    const r = this.store.read(this.filePath, { maxBytes: TAIL_BYTES, tail: true });
    if (r.status === 'ok') {
      this.loadStatus = 'ok';
      this.verifyAndRecover(r.content, r.truncated);
      return;
    }
    if (r.status === 'error') {
      // Exists but unreadable now: nothing is rewritten; appends are still safe (they never truncate the file).
      this.loadStatus = 'error';
      this.loadError = r.code || 'EIO';
      this.entries = [];
      this.totalEntries = 0;
      return;
    }
    // No log yet: the session marker lives in memory and is written together with the first real record.
    const initial = {
      timestamp: new Date().toISOString(),
      sessionId: `init-${Date.now()}`,
      eventType: 'session_init',
      status: 'ready',
      dryRun: process.env.HM_DRY_RUN === '1'
    };
    this.loadStatus = 'missing';
    this.entries = [initial];
    this.totalEntries = 1;
    this.pendingInit = initial;
  }

  verifyAndRecover(raw, truncated) {
    const lines = String(raw || '').split(/\r?\n/);
    if (truncated) lines.shift();   // the first line of a tail read is cut in the middle
    const valid = [];
    let corrupted = false;
    for (const line of lines) {
      if (!line.trim()) continue;
      try {
        const v = JSON.parse(line);
        if (v && typeof v === 'object' && !Array.isArray(v)) valid.push(v);
        else corrupted = true;
      } catch (_) {
        corrupted = true;
      }
    }
    // Copy the damaged log aside BEFORE rewriting it with the valid lines; without a copy it is left as is.
    if (corrupted && !truncated && this.store.backupCorrupt(this.filePath)) {
      const recovered = valid.map((v) => {
        const s = safeStringify(v);
        return s.ok ? s.json : '';
      }).filter(Boolean);
      this.store.write(this.filePath, recovered.length ? recovered.join('\n') + '\n' : '');
    }
    this.totalEntries = valid.length;
    this.entries = valid.length > MAX_WINDOW ? valid.slice(valid.length - MAX_WINDOW) : valid;
  }

  // true only when the record reached the disk.
  append(event) {
    let payload;
    try {
      payload = (event && typeof event === 'object' && !Array.isArray(event))
        ? toPlainData(event, { maxNodes: 500 })
        : { message: cleanText(safeToString(event), MAX_INPUT_CHARS) };
    } catch (_) {
      return false;   // cyclic, too deep or too large: refused, nothing changes
    }
    const record = Object.assign({}, payload);
    const now = new Date().toISOString();
    if (record.timestamp !== undefined && record.timestamp !== now) record.clientTimestamp = record.timestamp;
    record.timestamp = now;

    const ser = safeStringify(record);
    if (!ser.ok) return false;
    let line = ser.json + '\n';
    if (this.pendingInit) {
      const init = safeStringify(this.pendingInit);
      if (init.ok) line = init.json + '\n' + line;
    }

    if (this.store.size(this.filePath) >= MAX_SESSION_LOG_BYTES) this.rotateArchive();

    const res = this.store.append(this.filePath, line);
    if (!res.ok && !res.memoryOnly) return false;
    if (res.ok) this.pendingInit = null;
    this.entries.push(record);
    if (this.entries.length > MAX_WINDOW) this.entries.splice(0, this.entries.length - MAX_WINDOW);
    this.totalEntries += 1;
    return res.ok === true;
  }

  // Move the active log to archive/ through the adapter: archive/, the log and the destination are all checked for
  // links first; in memory-only mode nothing happens on disk.
  rotateArchive() {
    const archivePath = path.join(this.archiveDir, `session-log-archive-${Date.now()}-${process.pid}.jsonl`);
    const res = this.store.rename(this.filePath, archivePath);
    if (res.ok) {
      this.entries = this.entries.slice(-100);
      this.pruneArchives();
    }
    return res.ok === true;
  }

  pruneArchives() {
    const names = this.store.list(this.archiveDir).filter((n) => ARCHIVE_RE.test(n)).sort((a, b) => {
      const ta = parseInt(a.slice('session-log-archive-'.length), 10) || 0;
      const tb = parseInt(b.slice('session-log-archive-'.length), 10) || 0;
      return (ta - tb) || (a < b ? -1 : (a > b ? 1 : 0));
    });
    while (names.length > MAX_ARCHIVES) this.store.remove(path.join(this.archiveDir, names.shift()));
  }

  hay(entry) {
    let h = this.haystack.get(entry);
    if (h === undefined) {
      h = valuesText(entry);
      this.haystack.set(entry, h);
    }
    return h;
  }

  describeEntry(entry) {
    const label = short(entry.eventType || entry.actionId || entry.key || 'event');
    const status = short(entry.status || 'recorded');
    return `Layer 5 Session Log [${label}]: ${status} at ${short(entry.timestamp, 40)}`;
  }

  query(keyword) {
    const q = normalizeQuery(keyword);
    if (!q) return result('Layer 5: Session Audit Telemetry Log Entry', 0);

    // Overview from the data itself (the old reply claimed "0 host writes" regardless of what was written).
    if (OVERVIEW_QUERIES.has(q)) {
      const last = this.entries[this.entries.length - 1];
      if (!last) return result('Layer 5 Session Logs: no entries recorded yet', 0);
      return result(`Layer 5 Session Logs: ${this.totalEntries} entries; latest ${this.describeEntry(last).replace(/^Layer 5 Session Log /, '')}`, 0.99);
    }

    for (let i = this.entries.length - 1; i >= 0; i--) {
      const entry = this.entries[i];
      if (entry && this.hay(entry).includes(q)) return result(this.describeEntry(entry), 0.90);
    }
    return result('Layer 5: no matching session log entry', 0);
  }
}

module.exports = Layer5SessionLedger;
