'use strict';

/**
 * src/memory/layer2-vector-store.js — Layer 2: 384d Morphological Vector Store
 *
 * Documents are stored as { id, text }; vectors are derived from the text on load and never trusted from disk, so a
 * malformed or stale vector cannot poison similarity and a normalisation change never leaves outdated vectors. A single
 * malformed entry is skipped instead of resetting the store (W3-11). The order of `documents` is the LRU order: an
 * exact or best match and every update move the document to the end; eviction drops from the front. Text is NFKC
 * normalised and Arabic harakat are removed (not replaced by a space), so a vowelled word stays one token.
 */

const path = require('path');
const {
  StorageAdapter, safeStringify, cleanText, safeToString, MAX_VECTOR_ENTRIES, MAX_INPUT_CHARS
} = require('./storage-adapter');

const VECTOR_DIM = 384;
const STORE_VERSION = '2.0.0';
const MAX_ID_CHARS = 256;
const MIN_SIMILARITY_THRESHOLD = 0.35;
// Arabic harakat (U+064B..U+065F) and the superscript alef (U+0670): diacritics, not letters.
const HARAKAT_RE = /[\u{64B}-\u{65F}\u{670}]/gu;

// Collision-free ids: two records in the same millisecond used to share `feedback-${Date.now()}` and overwrite each other.
let idSeq = 0;
function nextDocumentId(prefix) {
  idSeq = idSeq >= Number.MAX_SAFE_INTEGER ? 1 : idSeq + 1;
  const p = (typeof prefix === 'string' && /^[A-Za-z0-9_-]{1,32}$/.test(prefix)) ? prefix : 'doc';
  return `${p}-${Date.now()}-${idSeq}`;
}

function fnv1a(str) {
  let hash = 0x811c9dc5;
  for (let i = 0; i < str.length; i++) {
    hash ^= str.charCodeAt(i);
    hash += (hash << 1) + (hash << 4) + (hash << 7) + (hash << 8) + (hash << 24);
  }
  return hash >>> 0;
}

function normalizeText(text) {
  return String(text || '').normalize('NFKC').replace(HARAKAT_RE, '');
}

function extractFeatures(text) {
  const sanitized = normalizeText(text)
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s_-]/gu, ' ')
    .trim();

  const words = sanitized.split(/\s+/).filter(Boolean);
  const features = [];

  for (const w of words) {
    features.push(w);
    if (w.length >= 3) {
      for (let i = 0; i <= w.length - 3; i++) features.push(w.slice(i, i + 3));
    }
    if (w.length >= 4) {
      for (let i = 0; i <= w.length - 4; i++) features.push(w.slice(i, i + 4));
    }
  }

  return features;
}

function embedText(text, idfLookup) {
  const vec = new Float32Array(VECTOR_DIM);
  const features = extractFeatures(text);
  if (features.length === 0) return vec;

  const counts = new Map();
  for (const f of features) counts.set(f, (counts.get(f) || 0) + 1);

  for (const [feat, cnt] of counts.entries()) {
    const h1 = fnv1a(feat);
    const h2 = fnv1a(feat + ':sign');
    const idx = h1 % VECTOR_DIM;
    const sign = (h2 & 1) ? 1 : -1;
    const idf = typeof idfLookup === 'function'
      ? idfLookup(feat)
      : (idfLookup && idfLookup[feat] !== undefined ? idfLookup[feat] : 1.0);
    vec[idx] += sign * (1.0 + Math.log(cnt)) * idf;
  }

  let norm = 0;
  for (let i = 0; i < VECTOR_DIM; i++) norm += vec[i] * vec[i];
  norm = Math.sqrt(norm);
  if (norm > 0) {
    for (let i = 0; i < VECTOR_DIM; i++) vec[i] /= norm;
  }
  return vec;
}

function cosineSimilarity(vecA, vecB) {
  let dot = 0;
  for (let i = 0; i < VECTOR_DIM; i++) dot += vecA[i] * vecB[i];
  return dot;
}

function makeDocument(id, text, idfLookup) {
  const docId = cleanText(id, MAX_ID_CHARS);
  if (!docId) return null;
  const docText = cleanText(text, MAX_INPUT_CHARS);
  return { id: docId, key: docId.toLowerCase(), text: docText, vector: embedText(`${docId} ${docId} ${docText}`, idfLookup) };
}

// An entry read from disk: needs a string id and a string text; anything else is skipped, not fatal.
function documentFromDisk(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  if (typeof raw.id !== 'string' || typeof raw.text !== 'string') return null;
  const id = raw.id.trim();
  if (!id || id.length > MAX_ID_CHARS) return null;
  return makeDocument(id, raw.text);
}

function noMatch() {
  return { content: 'Layer 2: No vector match found', source: 'Memory Layer 2', confidence: 0, layer: 2 };
}

function seedPairs() {
  return [
    ['cyrillic', 'Layer 2 Vector/Morphology: _linksafe.ps1 junction normalizer for non-ASCII usernames'],
    ['deepseek', 'Layer 2 Vector/Morphology: DeepSeek reasoning_content thinking toggle'],
    ['kimi', 'Layer 2 Vector/Morphology: Kimi coding harness with a long context window'],
    ['hermes', 'Layer 2 Vector/Morphology: Hermes safe harness host guard %LOCALAPPDATA%\\hermes'],
    ['python_lock', 'Layer 2 Vector/Morphology: Decoupled Python launcher to prevent DLL lock']
  ];
}

class Layer2VectorStore {
  constructor(memoryDir, store) {
    this.memoryDir = memoryDir;
    this.filePath = path.join(memoryDir, 'vector-store.json');
    this.tfidfPath = path.join(memoryDir, 'tfidf-index.json');
    this.store = store || new StorageAdapter(memoryDir);
    this.documents = [];
    this.df = Object.create(null);
    this.idf = Object.create(null);
    this.defaultIdf = 1.0;
    this.idfLookup = (feat) => (this.idf[feat] !== undefined ? this.idf[feat] : this.defaultIdf);
    this.loadStatus = 'missing';
    this.loadError = null;
    this.skippedOnLoad = 0;
    this.load();
  }

  static nextId(prefix) {
    return nextDocumentId(prefix);
  }

  recomputeTfidf(docs) {
    const df = Object.create(null);
    const idf = Object.create(null);
    const N = docs.length;
    for (const d of docs) {
      const uniq = new Set(extractFeatures(`${d.id} ${d.id} ${d.text}`));
      for (const feat of uniq) df[feat] = (df[feat] || 0) + 1;
    }
    for (const [feat, count] of Object.entries(df)) {
      idf[feat] = 1.0 + Math.log((N + 1) / (count + 1));
    }
    this.df = df;
    this.idf = idf;
    this.defaultIdf = 1.0 + Math.log((N + 1) / 1);
    for (const d of docs) {
      d.vector = embedText(`${d.id} ${d.id} ${d.text}`, this.idfLookup);
    }
    return { df, idf, totalDocs: N };
  }

  load() {
    const r = this.store.readJson(this.filePath);
    this.loadError = null;
    this.skippedOnLoad = 0;
    let docs = null;
    if (r.status === 'ok') {
      const list = (r.data && typeof r.data === 'object' && Array.isArray(r.data.documents)) ? r.data.documents : null;
      if (list) {
        docs = [];
        const at = new Map();
        for (const raw of list) {
          const doc = documentFromDisk(raw);
          if (!doc) { this.skippedOnLoad++; continue; }
          if (at.has(doc.key)) docs[at.get(doc.key)] = null;   // a later duplicate wins
          at.set(doc.key, docs.length);
          docs.push(doc);
        }
        docs = docs.filter(Boolean);
        this.loadStatus = 'ok';
        // Malformed entries are dropped at the next write: keep a copy of the file so nothing disappears silently.
        if (this.skippedOnLoad > 0) this.store.backupCorrupt(this.filePath);
      } else {
        this.loadStatus = 'corrupt';
      }
    } else if (r.status === 'corrupt') {
      this.loadStatus = 'corrupt';
    } else if (r.status === 'error') {
      this.loadStatus = 'error';
      this.loadError = r.code || 'EIO';
    } else {
      this.loadStatus = 'missing';   // no file yet, or an empty one
    }

    if (this.loadStatus === 'corrupt') {
      // Unparseable store: copy it aside BEFORE re-initialising; without a copy the file is left alone.
      const backup = this.store.backupCorrupt(this.filePath);
      this.documents = this.seedDocuments();
      this.recomputeTfidf(this.documents);
      if (backup) {
        this.loadStatus = 'ok';
        this.persist(this.documents);
      } else {
        this.loadStatus = 'error';
        this.loadError = 'EBACKUP';
      }
      return;
    }
    if (docs && docs.length > MAX_VECTOR_ENTRIES) docs = docs.slice(docs.length - MAX_VECTOR_ENTRIES);
    this.documents = (docs && docs.length) ? docs : this.seedDocuments();
    this.recomputeTfidf(this.documents);
  }

  seedDocuments() {
    return seedPairs().map(([id, text]) => makeDocument(id, text)).filter(Boolean);
  }

  // Kept for callers that seed explicitly; the defaults are in memory until the first write anyway.
  seedDefaults() {
    this.documents = this.seedDocuments();
    return this.save();
  }

  persist(docs) {
    const stats = this.recomputeTfidf(docs);
    const ser = safeStringify({
      version: STORE_VERSION,
      dim: VECTOR_DIM,
      documents: docs.map((d) => ({ id: d.id, text: d.text }))
    }, 2);
    if (!ser.ok) return { ok: false, code: 'ESERIALIZE' };
    const res = this.store.write(this.filePath, ser.json);
    const tfidfSer = safeStringify({
      version: STORE_VERSION,
      dim: VECTOR_DIM,
      totalDocs: stats.totalDocs,
      df: stats.df,
      idf: stats.idf
    }, 2);
    if (tfidfSer.ok) this.store.write(this.tfidfPath, tfidfSer.json);
    return res;
  }

  trim(docs) {
    if (docs.length > MAX_VECTOR_ENTRIES) docs.splice(0, docs.length - MAX_VECTOR_ENTRIES);
    return docs;
  }

  // Persist the current documents. Refuses while the file on disk could not be read (it would be overwritten).
  save() {
    if (this.loadStatus === 'error') return false;
    this.trim(this.documents);
    return this.persist(this.documents).ok === true;
  }

  // In-memory upsert with LRU promotion (persisted by save()).
  addDocument(id, text) {
    const doc = makeDocument(id, text);
    if (!doc) return false;
    const idx = this.documents.findIndex((d) => d.key === doc.key);
    if (idx >= 0) this.documents.splice(idx, 1);
    this.documents.push(doc);
    this.trim(this.documents);
    this.recomputeTfidf(this.documents);
    return true;
  }

  // Atomic upsert used by the facade: memory and disk change together; true only when the write reached the disk.
  upsert(id, text) {
    const doc = makeDocument(id, text);
    if (!doc) return false;
    if (this.loadStatus === 'error') {
      this.load();
      if (this.loadStatus === 'error') return false;
    }
    const next = this.documents.filter((d) => d.key !== doc.key);
    next.push(doc);
    this.trim(next);
    const res = this.persist(next);
    if (!res.ok && !res.memoryOnly) return false;
    this.documents = next;
    return res.ok === true;
  }

  // Move a document to the most-recently-used end.
  touch(idx) {
    const [doc] = this.documents.splice(idx, 1);
    this.documents.push(doc);
    return doc;
  }

  query(queryText) {
    let raw = typeof queryText === 'string' ? queryText : safeToString(queryText);
    if (raw.length > MAX_INPUT_CHARS) raw = raw.slice(0, MAX_INPUT_CHARS);
    // Quotes, %, ; and backslashes are noise for a vector index; '_' stays so ids like python_lock match exactly.
    const sanitized = raw.replace(/[%'";\\]/g, ' ').replace(/--/g, ' ').trim();
    if (!sanitized || this.documents.length === 0) return noMatch();

    const exactIdx = this.documents.findIndex((d) => d.key === sanitized.toLowerCase());
    if (exactIdx >= 0) {
      const doc = this.touch(exactIdx);
      return { content: doc.text, source: 'Memory Layer 2', confidence: 0.99, layer: 2 };
    }

    const qVec = embedText(sanitized, this.idfLookup);
    let bestIdx = -1;
    let maxSim = -1;
    for (let i = 0; i < this.documents.length; i++) {
      const sim = cosineSimilarity(qVec, this.documents[i].vector);
      if (sim > maxSim) {
        maxSim = sim;
        bestIdx = i;
      }
    }

    if (bestIdx >= 0 && maxSim >= MIN_SIMILARITY_THRESHOLD) {
      const doc = this.touch(bestIdx);
      const confidence = Math.max(0, Math.min(1, (maxSim + 1) / 2));
      return { content: doc.text, source: 'Memory Layer 2', confidence: Number(confidence.toFixed(4)), layer: 2 };
    }
    return noMatch();
  }
}

Layer2VectorStore.normalizeText = normalizeText;
Layer2VectorStore.embedText = embedText;

module.exports = Layer2VectorStore;
