'use strict';

/**
 * src/memory/layer3-knowledge-graph.js — Layer 3: Component & Defect Knowledge Graph
 *
 * Answers come from the stored graph: no hard-coded replies, counts are computed (W3-12, W3-14). A file whose schema is
 * broken (unparseable JSON, null or non-array `nodes` / `edges`) is copied to <file>.corrupt.<ts> before the defaults
 * replace it; single malformed nodes or edges are skipped instead of resetting the graph. A record is serialized BEFORE
 * the in-memory graph changes, so an unserializable payload (BigInt, cycles) can never poison the layer (W3-06).
 */

const path = require('path');
const {
  StorageAdapter, cleanText, safeToString, safeStringify, toPlainData, seedVersions, MAX_INPUT_CHARS
} = require('./storage-adapter');

const RELATIONS = new Set(['DEPENDS_ON', 'TRIGGERS_CODE', 'RESOLVED_BY', 'HOST_PRESERVED']);
const MAX_NODES = 2000;
const MAX_EDGES = 5000;
const MIN_SUBSTRING_QUERY = 3;

// A fresh object on every call: the defaults are never shared between instances by reference.
function defaultGraph() {
  const v = seedVersions();
  return {
    nodes: [
      { id: 'nodejs', label: v.node ? `Node.js ${v.node}` : 'Node.js', type: 'component' },
      { id: 'npm', label: 'npm package manager', type: 'component' },
      { id: 'claude-code', label: 'Claude Code CLI', type: 'component' },
      { id: 'config-pack', label: 'Config Pack', type: 'component' },
      { id: 'nomad', label: v.nomad ? `Nomad ${v.nomad}` : 'Nomad', type: 'component' },
      { id: 'hermes', label: 'Host Hermes (left untouched by the installer)', type: 'component', properties: { hostPath: '%LOCALAPPDATA%\\hermes' } },
      { id: 'hermes-harness', label: `Hermes${v.hermes ? ` ${v.hermes}` : ''} harness in ~/.ai-driverpack/hermes`, type: 'harness' },
      { id: 'deepseek', label: 'DeepSeek Harness', type: 'harness' },
      { id: 'kimi', label: 'Kimi Coding Harness', type: 'harness' },
      { id: 'cyrillic_username', label: 'Cyrillic User Path', type: 'symptom' },
      { id: 'error_101', label: 'Error 101: Path Non-ASCII', type: 'error_code' },
      { id: 'linksafe_junction', label: '_linksafe.ps1 Junction', type: 'resolution' },
      { id: 'python_lock', label: 'Python venv Locked', type: 'symptom' },
      { id: 'error_102', label: 'Error 102: EBUSY File Locked', type: 'error_code' },
      { id: 'decoupled_launcher', label: 'Decoupled Python Worker', type: 'resolution' },
      { id: 'gatekeeper_quarantine', label: 'macOS Gatekeeper Quarantine', type: 'symptom' },
      { id: 'error_120', label: 'Error 120: Quarantine / Translocation', type: 'error_code' },
      { id: 'xattr_detach', label: 'xattr Quarantine Detach', type: 'resolution' }
    ],
    edges: [
      { from: 'nodejs', to: 'npm', relation: 'DEPENDS_ON' },
      { from: 'npm', to: 'claude-code', relation: 'DEPENDS_ON' },
      { from: 'claude-code', to: 'config-pack', relation: 'DEPENDS_ON' },
      { from: 'cyrillic_username', to: 'error_101', relation: 'TRIGGERS_CODE' },
      { from: 'error_101', to: 'linksafe_junction', relation: 'RESOLVED_BY' },
      { from: 'python_lock', to: 'error_102', relation: 'TRIGGERS_CODE' },
      { from: 'error_102', to: 'decoupled_launcher', relation: 'RESOLVED_BY' },
      { from: 'gatekeeper_quarantine', to: 'error_120', relation: 'TRIGGERS_CODE' },
      { from: 'error_120', to: 'xattr_detach', relation: 'RESOLVED_BY' },
      { from: 'hermes-harness', to: 'hermes', relation: 'HOST_PRESERVED' }
    ]
  };
}

function normalizeQuery(keyword) {
  let s = typeof keyword === 'string' ? keyword : safeToString(keyword);
  if (s.length > MAX_INPUT_CHARS) s = s.slice(0, MAX_INPUT_CHARS);
  return s.trim().toLowerCase();
}

function result(content, confidence) {
  return { content, source: 'Memory Layer 3', confidence, layer: 3 };
}

function nodeId(value) {
  if (typeof value !== 'string' && !(typeof value === 'number' && Number.isFinite(value))) return '';
  return cleanText(String(value), 128).toLowerCase();
}

function toNode(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const id = nodeId(raw.id);
  if (!id) return null;
  let properties = {};
  if (raw.properties && typeof raw.properties === 'object' && !Array.isArray(raw.properties)) {
    try { properties = toPlainData(raw.properties, { maxNodes: 200 }); } catch (_) { properties = {}; }
  }
  return {
    id,
    label: (typeof raw.label === 'string' && cleanText(raw.label, 512)) || id,
    type: (typeof raw.type === 'string' && cleanText(raw.type, 64)) || 'component',
    properties
  };
}

function toEdge(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  if (typeof raw.from !== 'string' || typeof raw.to !== 'string' || typeof raw.relation !== 'string') return null;
  const from = nodeId(raw.from);
  const to = nodeId(raw.to);
  const relation = cleanText(raw.relation, 64).toUpperCase();
  if (!from || !to || !relation) return null;
  return { from, to, relation };
}

class Layer3KnowledgeGraph {
  constructor(memoryDir, store) {
    this.memoryDir = memoryDir;
    this.filePath = path.join(memoryDir, 'knowledge-graph.json');
    this.store = store || new StorageAdapter(memoryDir);
    this.nodes = new Map();
    this.edges = [];
    this.loadStatus = 'missing';
    this.loadError = null;
    this.load();
  }

  // Replace the in-memory graph with sanitized data; returns how many malformed nodes/edges were skipped.
  apply(data) {
    let skipped = 0;
    const nodes = new Map();
    for (const raw of (data && Array.isArray(data.nodes)) ? data.nodes : []) {
      const node = toNode(raw);
      if (!node) { skipped++; continue; }
      nodes.delete(node.id);
      nodes.set(node.id, node);
    }
    const edges = [];
    for (const raw of (data && Array.isArray(data.edges)) ? data.edges : []) {
      const edge = toEdge(raw);
      if (!edge) { skipped++; continue; }
      edges.push(edge);
    }
    while (nodes.size > MAX_NODES) nodes.delete(nodes.keys().next().value);
    this.nodes = nodes;
    this.edges = edges.length > MAX_EDGES ? edges.slice(edges.length - MAX_EDGES) : edges;
    return skipped;
  }

  snapshot(nodes, edges) {
    return { nodes: Array.from((nodes || this.nodes).values()), edges: edges || this.edges };
  }

  load() {
    const r = this.store.readJson(this.filePath);
    this.loadError = null;
    let data = null;
    if (r.status === 'ok') {
      const d = r.data;
      if (d && typeof d === 'object' && !Array.isArray(d) && Array.isArray(d.nodes) && Array.isArray(d.edges)) {
        data = d;
        this.loadStatus = 'ok';
      } else {
        this.loadStatus = 'corrupt';   // null or non-array nodes/edges: the schema is broken
      }
    } else if (r.status === 'corrupt') {
      this.loadStatus = 'corrupt';
    } else if (r.status === 'error') {
      this.loadStatus = 'error';
      this.loadError = r.code || 'EIO';
    } else {
      this.loadStatus = 'missing';
    }

    if (this.loadStatus === 'corrupt') {
      const backup = this.store.backupCorrupt(this.filePath);
      this.apply(defaultGraph());
      if (backup) {
        this.loadStatus = 'ok';
        const ser = safeStringify(this.snapshot(), 2);
        if (ser.ok) this.store.write(this.filePath, ser.json);
      } else {
        this.loadStatus = 'error';
        this.loadError = 'EBACKUP';
      }
      return;
    }
    if (this.loadStatus === 'ok') {
      if (this.apply(data) > 0) this.store.backupCorrupt(this.filePath);   // dropped entries stay recoverable
      return;
    }
    this.apply(defaultGraph());   // missing or unreadable: defaults in memory, nothing written
  }

  query(keyword) {
    const q = normalizeQuery(keyword);
    if (!q) return result('Layer 3: Knowledge Graph Node Entity', 0);

    if (q === 'components' || q === 'component' || q === 'deps') {
      const deps = this.edges.filter((e) => e.relation === 'DEPENDS_ON').length;
      return result(`Layer 3 Knowledge Graph: ${this.nodes.size} nodes, ${this.edges.length} edges ` +
        `(${deps} DEPENDS_ON) mapping dependencies (Node -> npm -> Claude)`, 0.98);
    }

    if (this.nodes.has(q)) {
      const node = this.nodes.get(q);
      const relations = this.edges
        .filter((e) => e.from === q || e.to === q)
        .map((e) => `${e.relation}->${e.from === q ? e.to : e.from}`)
        .join(', ');
      return result(`Layer 3 Graph Node [${node.id}: ${node.label}] (${node.type}) Relations: ${relations || 'none'}`, 0.92);
    }

    if (q.length >= MIN_SUBSTRING_QUERY) {
      for (const edge of this.edges) {
        if (edge.from.includes(q) || edge.to.includes(q) || edge.relation.toLowerCase().includes(q)) {
          return result(`Layer 3 Graph Link: ${edge.from} -[${edge.relation}]-> ${edge.to}`, 0.85);
        }
      }
    }

    return result('Layer 3: no matching node or link in the knowledge graph', 0);
  }

  // true only when the node reached the disk.
  recordProjectNode(payload) {
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return false;
    const id = nodeId(typeof payload.id === 'string' || typeof payload.id === 'number' ? payload.id : safeToString(payload.id));
    if (!id) return false;
    let properties = {};
    if (payload.properties && typeof payload.properties === 'object' && !Array.isArray(payload.properties)) {
      try { properties = toPlainData(payload.properties, { maxNodes: 200 }); } catch (_) { return false; }
    }
    const labelSrc = payload.label !== undefined && payload.label !== null ? payload.label
      : (payload.name !== undefined && payload.name !== null ? payload.name : id);
    const node = {
      id,
      label: cleanText(labelSrc, 512) || id,
      type: cleanText(payload.type, 64) || 'component',
      properties
    };

    const additions = [];
    for (const dep of Array.isArray(payload.dependsOn) ? payload.dependsOn.slice(0, 64) : []) {
      const to = nodeId(typeof dep === 'string' || typeof dep === 'number' ? dep : '');
      if (to) additions.push({ from: id, to, relation: 'DEPENDS_ON' });
    }
    for (const rel of Array.isArray(payload.relations) ? payload.relations.slice(0, 64) : []) {
      if (!rel || typeof rel !== 'object') continue;
      const to = nodeId(typeof rel.to === 'string' || typeof rel.to === 'number' ? rel.to : '');
      const relation = cleanText(rel.relation, 32).toUpperCase();
      if (to && RELATIONS.has(relation)) additions.push({ from: id, to, relation });
    }

    if (this.loadStatus === 'error') {
      this.load();
      if (this.loadStatus === 'error') return false;   // the file exists but is unreadable: do not overwrite it
    }

    const nextNodes = new Map(this.nodes);
    nextNodes.delete(id);
    nextNodes.set(id, node);
    while (nextNodes.size > MAX_NODES) nextNodes.delete(nextNodes.keys().next().value);
    const nextEdges = this.edges.slice();
    for (const e of additions) {
      if (!nextEdges.some((x) => x.from === e.from && x.to === e.to && x.relation === e.relation)) nextEdges.push(e);
    }
    if (nextEdges.length > MAX_EDGES) nextEdges.splice(0, nextEdges.length - MAX_EDGES);

    // Serialize first: a payload that cannot be stored never reaches the in-memory graph.
    const ser = safeStringify(this.snapshot(nextNodes, nextEdges), 2);
    if (!ser.ok) return false;
    const res = this.store.write(this.filePath, ser.json);
    if (!res.ok && !res.memoryOnly) return false;
    this.nodes = nextNodes;
    this.edges = nextEdges;
    return res.ok === true;
  }
}

module.exports = Layer3KnowledgeGraph;
