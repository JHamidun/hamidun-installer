'use strict';

/**
 * src/memory/index.js — 5-Layer Persistent Memory Master Facade
 *
 * Implements M3 (Decision & Memory) <-> M4 (Nika Copilot) interface contract.
 * Pure Node.js CommonJS, zero external native C++ dependencies, zero cloud API calls.
 *
 * Boundaries (W3-06, W3-05, W4-13):
 *  - inputs are untrusted: queries and recorded strings are capped at MAX_INPUT_CHARS (a 4 MB string costs a slice, not
 *    seconds of the main thread); payloads are copied into plain JSON data (BigInt -> string, cycles and oversized values
 *    refused) before any layer sees them; nothing here throws to the caller;
 *  - recordMemory returns true only when the record reached the disk (false in memory-only mode or on a failed write);
 *  - reading never creates the memory directory or files: they appear with the first real record;
 *  - all layers share one StorageAdapter, so a link found by any of them stops disk I/O for all (memory-only mode).
 */

const {
  StorageAdapter, resolveMemoryTarget, toPlainData, cleanText, safeToString, MAX_INPUT_CHARS
} = require('./storage-adapter');
const Layer1HotIndex = require('./layer1-hot-index');
const Layer2VectorStore = require('./layer2-vector-store');
const Layer3KnowledgeGraph = require('./layer3-knowledge-graph');
const Layer4ReasoningBank = require('./layer4-reasoning-bank');
const Layer5SessionLedger = require('./layer5-session-log');

const RECORD_TYPES = new Set(['feedback', 'project', 'trajectory', 'session']);
const MAX_KEY_CHARS = 256;

let store = null;
let l1Instance = null;
let l2Instance = null;
let l3Instance = null;
let l4Instance = null;
let l5Instance = null;
let activeMemoryDir = '';

/**
 * Initializes all 5 memory layers under the isolated memory directory (nothing is written on disk here).
 */
function initMemory(options = {}) {
  const opts = (options && typeof options === 'object') ? options : {};
  const target = resolveMemoryTarget(opts.memoryDir);
  activeMemoryDir = target.dir;
  store = new StorageAdapter(activeMemoryDir, { memoryOnly: target.memoryOnly, reason: target.reason });
  l1Instance = new Layer1HotIndex(activeMemoryDir, store);
  l2Instance = new Layer2VectorStore(activeMemoryDir, store);
  l3Instance = new Layer3KnowledgeGraph(activeMemoryDir, store);
  l4Instance = new Layer4ReasoningBank(activeMemoryDir, store);
  l5Instance = new Layer5SessionLedger(activeMemoryDir, store);

  return {
    initialized: true,
    memoryDir: activeMemoryDir,
    memoryOnly: store.memoryOnly
  };
}

function ensureInitialized() {
  if (!l1Instance) initMemory();
}

function normalizeQuery(query) {
  if (typeof query === 'string') return query.length > MAX_INPUT_CHARS ? query.slice(0, MAX_INPUT_CHARS) : query;
  if (typeof query === 'number' || typeof query === 'boolean' || typeof query === 'bigint') return String(query).slice(0, MAX_INPUT_CHARS);
  return '';
}

function normalizeLayer(layer) {
  if (typeof layer === 'number' && Number.isInteger(layer)) return layer;
  if (typeof layer === 'string' && /^\s*\d{1,2}\s*$/.test(layer)) return Number(layer);
  return undefined;
}

/**
 * queryMemory(query: string, layer?: 1 | 2 | 3 | 4 | 5): object | Array
 *
 * - When layer is specified (1 <= layerNum <= 5): returns primary result object directly
 *   { content, source, confidence, layer } which survives IPC structured clone and JSON serialization.
 * - When layer is omitted: returns composite results array with top-level enumerable properties
 *   content, source, confidence, layer, and results array.
 */
function queryMemory(query = '', layer = undefined) {
  try { ensureInitialized(); } catch (_) { /* layers fall back to the placeholder below */ }
  const q = normalizeQuery(query);

  const runLayer = (lNum) => {
    const instance = [null, l1Instance, l2Instance, l3Instance, l4Instance, l5Instance][lNum];
    if (!instance) return { content: 'Memory query out of range', source: 'Memory Layer 0', confidence: 0, layer: 0 };
    try {
      return instance.query(q);
    } catch (_) {
      return { content: `Layer ${lNum}: query failed`, source: `Memory Layer ${lNum}`, confidence: 0, layer: lNum };
    }
  };

  const layerNum = normalizeLayer(layer);
  if (layerNum !== undefined && layerNum >= 1 && layerNum <= 5) {
    return runLayer(layerNum);
  }

  // Multi-layer search across all 5 layers
  const results = [];
  for (let l = 1; l <= 5; l++) results.push(runLayer(l));

  // Primary result for property accessors (highest confidence, first on ties)
  let primary = results[0];
  for (const r of results) {
    if (r && r.confidence > (primary ? primary.confidence : 0)) primary = r;
  }
  if (!primary) {
    primary = { content: 'Memory query out of range', source: 'Memory Layer 1', confidence: 0, layer: 1 };
  }

  // Enumerable properties that survive V8 structured clone & JSON serialization
  results.content = primary.content;
  results.source = primary.source;
  results.confidence = primary.confidence;
  results.layer = primary.layer;
  results.results = Array.from(results);
  return results;
}

function textOf(value) {
  return cleanText(value, MAX_INPUT_CHARS);
}

function recordLayerValue(lNum, key, value) {
  switch (lNum) {
    case 1:
      return l1Instance.recordFeedback(`${key}: ${textOf(value)}`);
    case 2:
      return l2Instance.upsert(key, textOf(value));
    case 3:
      return l3Instance.recordProjectNode({ id: key, label: textOf(value) || key });
    case 4:
      return l4Instance.recordTrajectory({ symptom: key, summary: textOf(value) });
    case 5: {
      let v;
      try { v = toPlainData(value, { maxNodes: 500 }); } catch (_) { return false; }
      return l5Instance.append(v === undefined ? { key } : { key, value: v });
    }
    default:
      return false;
  }
}

function recordEntry(type, payload) {
  switch (type) {
    case 'feedback': {
      const text = (payload && typeof payload === 'object' && typeof payload.text === 'string')
        ? payload.text
        : (typeof payload === 'string' ? payload : safeToString(payload));
      if (!textOf(text)) return false;   // {type:'feedback'} without text used to store the string "undefined"
      const ok1 = l1Instance.recordFeedback(text);
      const ok2 = l2Instance.upsert(Layer2VectorStore.nextId('feedback'), text);
      return ok1 === true && ok2 === true;
    }
    case 'project':
      return l3Instance.recordProjectNode(payload);
    case 'trajectory': {
      // The learned trajectory replaces the factory seed of the same symptom and ranks above all seeds in L4.
      const ok4 = l4Instance.recordTrajectory(payload);
      if (!ok4) return false;
      const symptom = cleanText(payload && payload.symptom, 128);
      if (!symptom) return ok4;
      const summary = textOf(payload.summary) || textOf(payload);
      return l2Instance.upsert(`traj-${symptom}`, summary) === true;
    }
    case 'session':
      return l5Instance.append(payload);
    default:
      return false;
  }
}

/**
 * recordMemory(entry): boolean — true only when the record reached the disk.
 * Supports:
 * - recordMemory({ type: 'feedback' | 'project' | 'trajectory' | 'session', payload: any })
 * - recordMemory(layerNum, key, value)
 */
function recordMemory(arg1, arg2, arg3) {
  try {
    ensureInitialized();

    // Three-argument form: recordMemory(layer, key, value)
    const numeric = typeof arg1 === 'number' || (typeof arg1 === 'string' && /^\s*\d{1,2}\s*$/.test(arg1));
    if (numeric) {
      const lNum = Number(arg1);
      if (!Number.isInteger(lNum) || lNum < 1 || lNum > 5) return false;
      const key = cleanText(typeof arg2 === 'string' ? arg2 : safeToString(arg2), MAX_KEY_CHARS);
      if (!key) return false;   // recordMemory(5) used to log {"key":"undefined"}
      return recordLayerValue(lNum, key, arg3) === true;
    }

    // Single-argument object form: recordMemory(entry)
    const entry = arg1;
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return false;
    const type = typeof entry.type === 'string' ? entry.type : '';
    if (!RECORD_TYPES.has(type)) return false;
    if (entry.payload === undefined || entry.payload === null || entry.payload === '') return false;
    const payload = toPlainData(entry.payload);   // throws on cycles / oversized payloads -> false below
    if (payload === undefined) return false;
    return recordEntry(type, payload) === true;
  } catch (_) {
    return false;
  }
}

function getMemoryStats() {
  try { ensureInitialized(); } catch (_) { /* reported as empty below */ }
  return {
    memoryDir: activeMemoryDir,
    memoryOnly: Boolean(store && store.memoryOnly),
    memoryOnlyReason: (store && store.memoryOnlyReason) || '',
    layer1Entries: l1Instance ? l1Instance.entries.size : 0,
    layer2Vectors: l2Instance ? l2Instance.documents.length : 0,
    layer3Nodes: l3Instance ? l3Instance.nodes.size : 0,
    layer3Edges: l3Instance ? l3Instance.edges.length : 0,
    layer4Trajectories: l4Instance ? l4Instance.trajectories.length : 0,
    layer5Sessions: l5Instance ? l5Instance.totalEntries : 0
  };
}

module.exports = {
  initMemory,
  queryMemory,
  recordMemory,
  getMemoryStats,
  Layer1HotIndex,
  Layer2VectorStore,
  Layer3KnowledgeGraph,
  Layer4ReasoningBank,
  Layer5SessionLedger
};
