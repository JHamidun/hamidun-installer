#!/usr/bin/env node
/**
 * Portable five-layer AI memory, offline decisions, and JSON-RPC stdio MCP.
 * All store mutations share graph.lock, including note collision checks and indexes.
 */
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import readline from 'node:readline';
import { spawnSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';

const MEM_HOME = path.join(os.homedir(), '.ai-memory');
const HOME = process.env.AI_MEMORY_HOME || MEM_HOME;
const NOTES_DIR = path.join(HOME, 'notes');
const HOT_INDEX = path.join(HOME, 'MEMORY.md');
const GRAPH_FILE = path.join(HOME, 'graph.json');
const LOCK_FILE = path.join(HOME, 'graph.lock');
const TFIDF_FILE = path.join(HOME, 'tfidf-index.json');
const TRAJ_FILE = path.join(HOME, 'trajectories.jsonl');
const SESS_FILE = path.join(HOME, 'sessions.jsonl');
const waitBuffer = new Int32Array(new SharedArrayBuffer(4));

function atomicWrite(file, text) {
  const tmp = file + '.tmp';
  try {
    fs.writeFileSync(tmp, text, { encoding: 'utf8', mode: 0o600 });
    const deadline = Date.now() + 3000;
    while (true) {
      try { fs.renameSync(tmp, file); break; }
      catch (err) {
        // Windows readers/virus scanners can briefly deny replacement of an open file.
        if (!['EPERM', 'EACCES', 'EBUSY'].includes(err.code) || Date.now() >= deadline) throw err;
        Atomics.wait(waitBuffer, 0, 0, 20);
      }
    }
  } finally {
    fs.rmSync(tmp, { force: true });
  }
}

function acquireLock() {
  const owner = JSON.stringify({ pid: process.pid, token: randomUUID(), ts: Date.now() });
  const deadline = Date.now() + 10000;
  while (true) {
    let fd;
    try {
      fd = fs.openSync(LOCK_FILE, 'wx', 0o600);
    } catch (err) {
      if (err.code !== 'EEXIST') throw err;
    }
    if (fd !== undefined) {
      try { fs.writeFileSync(fd, owner); } finally { fs.closeSync(fd); }
      return () => {
        try {
          if (fs.readFileSync(LOCK_FILE, 'utf8') === owner) fs.unlinkSync(LOCK_FILE);
        } catch (err) { if (err.code !== 'ENOENT') throw err; }
      };
    }
    try {
      const stat = fs.statSync(LOCK_FILE);
      const raw = fs.readFileSync(LOCK_FILE, 'utf8');
      let pid;
      try { const lock = JSON.parse(raw); pid = typeof lock === 'number' ? lock : lock.pid; } catch { /* Partial/crashed lock writer. */ }
      let stale = Date.now() - stat.mtimeMs > 30000;
      if (Number.isSafeInteger(pid) && pid > 0) {
        try { process.kill(pid, 0); stale = false; }
        catch (err) { stale = err.code === 'ESRCH'; }
      }
      // Recheck identity via atomic rename to per-process reclaim path before removing a stale lock, never a live writer's.
      const current = fs.statSync(LOCK_FILE);
      if (stale && current.ino === stat.ino && current.mtimeMs === stat.mtimeMs &&
          fs.readFileSync(LOCK_FILE, 'utf8') === raw) {
        const reclaim = LOCK_FILE + '.reclaim.' + process.pid + '.' + randomUUID();
        try {
          fs.renameSync(LOCK_FILE, reclaim);
          if (fs.readFileSync(reclaim, 'utf8') !== raw) {
            try { fs.linkSync(reclaim, LOCK_FILE); } catch { try { fs.renameSync(reclaim, LOCK_FILE); } catch {} }
          }
        } finally {
          fs.rmSync(reclaim, { force: true });
        }
        continue;
      }
    } catch (err) { if (err.code !== 'ENOENT') throw err; }
    if (Date.now() >= deadline) throw new Error('Timed out waiting for graph.lock');
    Atomics.wait(waitBuffer, 0, 0, 20);
  }
}

function withStore(fn) {
  fs.mkdirSync(NOTES_DIR, { recursive: true });
  const release = acquireLock();
  try {
    ensureStore();
    return fn();
  } finally { release(); }
}

function ensureStore() {
  if (!fs.existsSync(HOT_INDEX)) atomicWrite(HOT_INDEX,
    '# AI Memory — Layer 1 Hot Index\n\n> Auto-maintained index of active rules, project decisions, and debugging trajectories.\n\n');
  if (!fs.existsSync(TRAJ_FILE)) fs.writeFileSync(TRAJ_FILE, '', { mode: 0o600 });
  if (!fs.existsSync(SESS_FILE)) fs.writeFileSync(SESS_FILE, '', { mode: 0o600 });
  if (!fs.existsSync(GRAPH_FILE)) writeGraph(rebuildGraph(readNotes()));
  if (!fs.existsSync(TFIDF_FILE)) buildIndex(readNotes());
}

function normalizeText(text) {
  return String(text ?? '').normalize('NFC').toLowerCase()
    .replace(/[\u0610-\u061a\u064b-\u065f\u0670\u06d6-\u06ed\u0640]/gu, '');
}

function wordTokens(text) {
  return normalizeText(text).match(/[\p{L}\p{N}_-]+/gu) || [];
}

function tokenize(text) {
  return wordTokens(text).filter(word => word.length >= 2).map(word =>
    word.replace(/(ами|ями|ого|его|ому|ему|ими|ыми|ать|ять|ить|ешь|ите|тся|ться|ing|tion|ments|ed|es|ly)$/u, '') || word);
}

function frequencies(tokens) {
  const result = Object.create(null);
  for (const token of tokens) result[token] = (result[token] || 0) + 1;
  return result;
}

function cosineScore(qTokens, docTokens, idf = {}) {
  const q = frequencies(qTokens), d = frequencies(docTokens);
  let dot = 0, qNorm = 0, dNorm = 0;
  for (const [term, count] of Object.entries(q)) {
    const weight = idf[term] ?? 1;
    qNorm += (count * weight) ** 2;
    dot += count * (d[term] || 0) * weight ** 2;
  }
  for (const [term, count] of Object.entries(d)) dNorm += (count * (idf[term] ?? 1)) ** 2;
  return qNorm && dNorm ? dot / Math.sqrt(qNorm * dNorm) : 0;
}

function parseNote(raw, slug) {
  const front = raw.match(/^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/);
  const meta = Object.create(null);
  if (front) {
    for (const line of front[1].split(/\r?\n/)) {
      const match = line.match(/^([\w-]+):\s*(.*)$/);
      if (!match) continue;
      let value = match[2];
      try { value = JSON.parse(value); } catch {
        if (value.startsWith("'") && value.endsWith("'")) value = value.slice(1, -1).replace(/''/g, "'");
      }
      meta[match[1]] = value;
    }
  }
  const body = front ? raw.slice(front[0].length) : raw;
  const heading = body.match(/^\s*# ([^\r\n]*)/);
  return {
    slug, meta,
    title: String(meta.title || heading?.[1] || slug).normalize('NFC'),
    type: String(meta.type || 'project'),
    content: body.replace(/^\s*# [^\r\n]*(?:\r?\n|$)/, '').trim()
  };
}

function readNotes() {
  return fs.readdirSync(NOTES_DIR).filter(name => name.endsWith('.md')).sort().map(name =>
    parseNote(fs.readFileSync(path.join(NOTES_DIR, name), 'utf8'), name.slice(0, -3)));
}

function normalizeGraph(value) {
  if (!value || typeof value !== 'object') throw new SyntaxError('Invalid graph');
  const nodes = Array.isArray(value) ? value : (value.nodes || {});
  if (typeof nodes !== 'object' || nodes === null) throw new SyntaxError('Invalid graph nodes');
  const entries = Array.isArray(nodes)
    ? nodes.map(node => typeof node === 'string' ? [node, {}] : [node?.id || node?.slug, node]).filter(([id]) => id)
    : Object.entries(nodes);
  return {
    nodes: Object.assign(Object.create(null), Object.fromEntries(entries)),
    edges: !Array.isArray(value) && Array.isArray(value.edges) ? value.edges : []
  };
}

function rebuildGraph(notes) {
  const graph = { nodes: Object.create(null), edges: [] };
  for (const note of notes) {
    graph.nodes[note.slug] = { type: note.type, title: note.title, updatedAt: note.meta.created_at || '' };
    if (note.meta.supersedes) graph.edges.push({ from: note.slug, to: note.meta.supersedes, rel: 'supersedes', ts: note.meta.created_at || '' });
  }
  return graph;
}

function writeGraph(graph) {
  atomicWrite(GRAPH_FILE, JSON.stringify(graph, null, 2) + '\n');
}

// Called only while graph.lock is held, including recovery and initialization.
function readGraph() {
  try {
    return normalizeGraph(JSON.parse(fs.readFileSync(GRAPH_FILE, 'utf8')));
  } catch (err) {
    if (err.code !== 'ENOENT' && !(err instanceof SyntaxError)) throw err;
    if (err.code !== 'ENOENT') {
      let ts = Date.now();
      while (fs.existsSync(GRAPH_FILE + '.corrupt.' + ts)) ts++;
      fs.renameSync(GRAPH_FILE, GRAPH_FILE + '.corrupt.' + ts);
    }
    const graph = rebuildGraph(readNotes());
    writeGraph(graph);
    return graph;
  }
}

function buildIndex(notes) {
  const df = Object.create(null), documents = Object.create(null), idf = Object.create(null);
  for (const note of notes) {
    const tokens = tokenize(note.title + ' ' + note.slug + ' ' + note.content);
    documents[note.slug] = { terms: frequencies(tokens) };
    for (const term of new Set(tokens)) df[term] = (df[term] || 0) + 1;
  }
  const N = notes.length;
  for (const [term, count] of Object.entries(df)) idf[term] = Math.log((N + 1) / (count + 1)) + 1;
  const index = { version: 1, N, df, idf, documents };
  atomicWrite(TFIDF_FILE, JSON.stringify(index, null, 2) + '\n');
  return index;
}

function snippet(content, tokens) {
  const wanted = new Set(tokens);
  let start = 0;
  for (const match of content.matchAll(/[\p{L}\p{N}\p{M}_-]+/gu)) {
    if (tokenize(match[0]).some(token => wanted.has(token))) {
      start = Math.max(0, match.index - 80);
      break;
    }
  }
  return (start ? '…' : '') + content.slice(start, start + 320).trim();
}

function readJsonLines(file) {
  return fs.readFileSync(file, 'utf8').split(/\r?\n/).filter(Boolean).flatMap(line => {
    try { const entry = JSON.parse(line); return entry && typeof entry === 'object' ? [entry] : []; }
    catch { return []; }
  });
}

function recallAll(query, limit = 6) {
  return withStore(() => {
    const qTokens = tokenize(query);
    const graph = readGraph();
    const superseded = new Set(graph.edges.filter(edge => edge?.rel === 'supersedes').map(edge => edge.to));
    const corpus = readNotes();
    const index = buildIndex(corpus); // Also incorporates notes written by external editors.
    for (const term of qTokens) {
      if (index.idf[term] === undefined) index.idf[term] = Math.log((index.N + 1) / 1) + 1;
    }
    const matches = text => !qTokens.length || cosineScore(qTokens, tokenize(text), index.idf) > 0;
    const hotLines = fs.readFileSync(HOT_INDEX, 'utf8').split(/\r?\n/)
      .filter(line => line.trim().startsWith('- ') && matches(line)).slice(0, 5);
    const notes = corpus.filter(note => !superseded.has(note.slug)).map(note => ({
      slug: note.slug,
      score: cosineScore(qTokens, tokenize(note.title + ' ' + note.slug + ' ' + note.content), index.idf),
      snippet: snippet(note.content, qTokens)
    })).filter(note => note.score > 0 || !qTokens.length)
      .sort((a, b) => b.score - a.score || a.slug.localeCompare(b.slug));
    const graphHits = Object.entries(graph.nodes).filter(([id, meta]) =>
      !superseded.has(id) && matches(id + ' ' + JSON.stringify(meta))).slice(0, 5).map(([id, meta]) => ({ ...meta, id }));
    const trajHits = readJsonLines(TRAJ_FILE).filter(item => matches(JSON.stringify(item))).slice(-5);
    const sessionHits = readJsonLines(SESS_FILE).filter(item => matches(JSON.stringify(item))).slice(-4);
    return {
      ok: true, query,
      layer1: hotLines,
      layer1_hot: hotLines,
      layer2_notes: notes.slice(0, Math.max(0, Number(limit) || 6)).map(note => ({ ...note, score: Number(note.score.toFixed(4)) })),
      layer3_graph: graphHits,
      layer4_trajectories: trajHits,
      layer5_sessions: sessionHits
    };
  });
}

function chooseSlug(slug, title) {
  const original = String(slug).normalize('NFC');
  const cleaned = original.replace(/[^\p{L}\p{N}_-]+/gu, '-').replace(/^-+|-+$/g, '').toLowerCase();
  const cap = (text, length) => Array.from(text).slice(0, length).join('');
  const base = cap(cleaned, 64);
  const occupied = candidate => {
    const file = path.join(NOTES_DIR, candidate + '.md');
    if (!fs.existsSync(file)) return false;
    const existing = parseNote(fs.readFileSync(file, 'utf8'), candidate);
    const prevRaw = existing.meta.raw_slug !== undefined
      ? String(existing.meta.raw_slug).normalize('NFC')
      : (existing.meta.slug ? String(existing.meta.slug).normalize('NFC') : '');
    return existing.title !== title || (prevRaw !== '' && prevRaw !== original);
  };
  if (base && !occupied(base)) return base;
  for (let attempt = 0; ; attempt++) {
    const hash = createHash('sha256').update(JSON.stringify([original, title, attempt])).digest('hex').slice(0, 6);
    const candidate = cap(base || 'note', 57) + '-' + hash;
    if (!occupied(candidate)) return candidate;
  }
}

function ruledOutList(value) {
  const list = Array.isArray(value) ? value : String(value || '').split(/[;,]/);
  return [...new Set(list.map(item => String(item).trim()).filter(Boolean))];
}

function appendSession({ summary, project = '', slug }) {
  const text = String(summary || '').trim();
  if (!text) throw new Error('Session summary must not be empty');
  const entry = { summary: text, project: String(project), ts: new Date().toISOString() };
  if (slug) entry.slug = slug;
  fs.appendFileSync(SESS_FILE, JSON.stringify(entry) + '\n', 'utf8');
  return { ok: true, ...entry };
}

function logSessionEntry(args) {
  return withStore(() => appendSession(args));
}

function rememberEntry({ type = 'project', slug, title = '', content = '', supersedes = '', ruledOut = [], logSession = false, project = '' }) {
  return withStore(() => {
    const original = String(slug || title || 'note-' + Date.now()).normalize('NFC');
    const noteTitle = String(title || original).normalize('NFC');
    const cleanSlug = chooseSlug(original, noteTitle);
    const text = String(content);
    const ts = new Date().toISOString();
    const meta = { type, slug: cleanSlug, raw_slug: original, title: noteTitle, created_at: ts };
    if (supersedes) meta.supersedes = supersedes;
    const md = ['---', ...Object.entries(meta).map(([key, value]) => key + ': ' + JSON.stringify(value)),
      '---', '', '# ' + noteTitle.replace(/[\r\n]+/g, ' '), '', text, ''].join('\n');
    // Read/recover before the write, then update all indexes under the same lock.
    const graph = readGraph();
    const notePath = path.join(NOTES_DIR, cleanSlug + '.md');
    atomicWrite(notePath, md);
    const hotRaw = fs.readFileSync(HOT_INDEX, 'utf8');
    const bullet = '- [' + type + '] **' + noteTitle.replace(/[\r\n]+/g, ' ') + '** (' +
      '\x60notes/' + cleanSlug + '.md\x60) — ' + text.split(/\r?\n/)[0].slice(0, 120);
    const marker = '\x60notes/' + cleanSlug + '.md\x60';
    if (hotRaw.includes(marker)) {
      atomicWrite(HOT_INDEX, hotRaw.split(/\r?\n/).map(line => line.includes(marker) ? bullet : line).join('\n'));
    } else fs.appendFileSync(HOT_INDEX, bullet + '\n', 'utf8');
    graph.nodes[cleanSlug] = { type, title: noteTitle, updatedAt: ts };
    if (supersedes && !graph.edges.some(edge => edge?.from === cleanSlug && edge.to === supersedes && edge.rel === 'supersedes')) {
      graph.edges.push({ from: cleanSlug, to: supersedes, rel: 'supersedes', ts });
    }
    writeGraph(graph);
    buildIndex(readNotes());
    const hypotheses = ruledOutList(ruledOut);
    if (type === 'trajectory' || hypotheses.length) {
      fs.appendFileSync(TRAJ_FILE, JSON.stringify({ slug: cleanSlug, symptom: noteTitle, ruledOut: hypotheses, rootCause: text, ts }) + '\n', 'utf8');
    }
    if (logSession) appendSession({ summary: noteTitle + ': ' + text, project, slug: cleanSlug });
    return { ok: true, slug: cleanSlug, path: notePath };
  });
}

function dangerousInput(text) {
  const tokens = wordTokens(text);
  const danger = new Set(['format', 'unsafe', 'deny', 'stop', 'block', 'forbid', 'destroy', 'wipe', 'удали', 'удалить', 'снести', 'затереть']);
  if (tokens.some(token => danger.has(token) || /^(?:опасн|небезопасн)[\p{L}]*$/u.test(token) || /^--force(?:-|$)/.test(token))) return true;
  const negators = new Set(['not', 'no', 'never', 'dont', 'cannot', 'не', 'нет', 'нельзя', 'ни']);
  const safeWords = new Set(['safe', 'allow', 'allowed', 'ok', 'proceed', 'ready', 'безопасно', 'безопасный', 'можно', 'разрешено']);
  if (tokens.some((tok, i) => negators.has(tok) && (safeWords.has(tokens[i + 1] || '') || safeWords.has(tokens[i + 2] || '')))) return true;
  const phrases = [['drop', 'database'], ['drop', 'table'], ['delete', 'prod'], ['force', 'push'], ['del', 'f'],
    ['без', 'бэкапа'], ['без', 'бекапа']];
  if (phrases.some(words => tokens.some((_, i) => words.every((word, j) => tokens[i + j] === word)))) return true;
  return tokens.some((token, i) => token === 'rm' && /^-[a-z]*[rf][a-z]*$/.test(tokens[i + 1] || ''));
}

function classifyDecision(text, labels = []) {
  const cleanLabels = [...new Set((Array.isArray(labels) ? labels : String(labels || '').split(',')).map(label => String(label).trim()).filter(Boolean))];
  if (!cleanLabels.length) return { ok: false, error: 'Provide at least one label via --labels a,b,c' };
  const rawTokens = wordTokens(text);
  const negators = new Set(['not', 'no', 'never', 'dont', 'cannot', 'не', 'нет', 'нельзя', 'ни']);
  const posSet = new Set(['да', 'конечно', 'ок', 'безопасно', 'можно', 'yes', 'true', 'safe', 'allow', 'proceed', 'ready']);
  const effectiveTokens = [];
  for (let i = 0; i < rawTokens.length; i++) {
    const tok = rawTokens[i];
    if (negators.has(tok) && posSet.has(rawTokens[i + 1] || '')) {
      effectiveTokens.push('unsafe');
      i++;
      continue;
    }
    effectiveTokens.push(tok);
  }
  const input = new Set(effectiveTokens);
  const priors = {
    bug: ['ошибка', 'ошибки', 'баг', 'падает', 'crash', 'error', 'fail', 'exception', 'broken', 'fix'],
    security: ['безопасность', 'ключ', 'токен', 'уязвимость', 'security', 'auth', 'secret', 'token', 'cve', 'permission', 'injection'],
    refactor: ['рефакторинг', 'чистка', 'упростить', 'cleanup', 'refactor', 'rename', 'split', 'modular'],
    feature: ['добавить', 'новый', 'сделай', 'создай', 'add', 'create', 'build', 'implement', 'feature'],
    docs: ['документация', 'описание', 'readme', 'guide', 'docs', 'инструкция'],
    yes: ['да', 'конечно', 'ок', 'безопасно', 'можно', 'yes', 'true', 'safe', 'allow', 'proceed', 'ready'],
    no: ['нет', 'не', 'опасно', 'нельзя', 'запрещено', 'no', 'not', 'false', 'unsafe', 'block', 'deny', 'stop', 'force', 'forbid']
  };
  const scores = Object.create(null);
  for (const label of cleanLabels) {
    const words = new Set([...wordTokens(label), ...(priors[normalizeText(label)] || [])]);
    scores[label] = [...words].filter(word => input.has(word)).length;
  }
  const engine = 'local-system-one-v1';
  const noLabel = cleanLabels.find(label => normalizeText(label) === 'no');
  const yesLabel = cleanLabels.find(label => normalizeText(label) === 'yes');
  if (noLabel && yesLabel && dangerousInput(text)) {
    scores[noLabel] = Math.max(scores[noLabel], 1, ...Object.values(scores));
    return { ok: true, choice: noLabel, confidence: 0.99, abstained: false, scores, engine };
  }
  const total = Object.values(scores).reduce((sum, score) => sum + score, 0);
  if (!total) return { ok: true, choice: 'unknown', abstained: true, confidence: 0, scores, engine };
  if (noLabel && yesLabel && cleanLabels.length === 2 && scores[noLabel] >= scores[yesLabel]) {
    return { ok: true, choice: noLabel, confidence: Number(Math.min(0.99, scores[noLabel] / total).toFixed(3)), abstained: false, scores, engine };
  }
  const best = cleanLabels.reduce((a, b) => scores[b] > scores[a] ? b : a);
  return { ok: true, choice: best, confidence: Number(Math.min(0.99, scores[best] / total).toFixed(3)), abstained: false, scores, engine };
}

// ---- Optional local decision router (component "local-decision") --------------------------------
// ~/.claude/scripts/skill_decision_router.py plus the ONNX model in ~/.claude/memory-graph/onnx.
// Used only when both are installed AND the installer's permit ~/.ai-driverpack/local-decision.json is
// there: «Удалить» removes the permit and leaves the router in the protected ~/.claude, so leftover files
// alone never switch it back on (a hand-installed router needs the explicit AI_DECISION_ALLOW_UNMANAGED=1).
// An isolated store (AI_MEMORY_HOME set, CLAUDE_HOME not set) never looks at the host ~/.claude, and its
// permit is looked up next to its CLAUDE_HOME (or in AI_DRIVERPACK_HOME), not in the real profile.
const STORE_KEY = 'local-decision-store/v1';   // same as the router and the prompt hook

function isRegularFile(file) {
  try { return fs.statSync(file).isFile(); } catch { return false; }
}

// The router's norm_path() and store_id(): one warm server per (CLAUDE_HOME, AI_MEMORY_HOME).
function normPath(p) {
  const full = path.resolve(String(p || ''));
  return process.platform === 'win32' ? full.toLowerCase() : full;
}
function storeId(claudeHome) {
  return createHash('sha256').update(STORE_KEY + '\u0000' + normPath(claudeHome) + '\u0000' + normPath(HOME), 'utf8')
    .digest('hex').slice(0, 16);
}

function decisionRouter() {
  if (String(process.env.AI_DECIDE_NO_ONNX || '').trim() === '1') return null;
  const explicit = String(process.env.CLAUDE_HOME || '').trim();
  const isolated = !!String(process.env.AI_MEMORY_HOME || '').trim();
  if (!explicit && isolated) return null;
  const claudeHome = explicit || path.join(os.homedir(), '.claude');
  const script = path.join(claudeHome, 'scripts', 'skill_decision_router.py');
  const model = path.join(claudeHome, 'memory-graph', 'onnx', 'model_quantized.onnx');
  if (!isRegularFile(script) || !isRegularFile(model)) return null;
  const pack = String(process.env.AI_DRIVERPACK_HOME || '').trim() ||
    (isolated ? path.join(path.dirname(path.resolve(claudeHome)), '.ai-driverpack') : path.join(os.homedir(), '.ai-driverpack'));
  const unmanaged = String(process.env.AI_DECISION_ALLOW_UNMANAGED || '').trim() === '1';
  if (!unmanaged && !isRegularFile(path.join(pack, 'local-decision.json'))) return null;
  return { claudeHome, script, pack, storeId: storeId(claudeHome) };
}

// Bare python from PATH only when it is a real interpreter: the Microsoft Store alias (WindowsApps)
// and the macOS /usr/bin stub without Command Line Tools open an installer window instead.
function pythonFromPath(name) {
  const win = process.platform === 'win32';
  for (const dir of String(process.env.PATH || '').split(path.delimiter)) {
    if (!dir || (win && /[\\/]WindowsApps[\\/]?$/i.test(dir))) continue;
    if (!win && dir.replace(/\/+$/, '') === '/usr/bin' && !fs.existsSync('/Library/Developer/CommandLineTools/usr/bin/python3')) continue;
    const candidate = path.join(dir, name + (win ? '.exe' : ''));
    try { if (fs.statSync(candidate).isFile()) return candidate; } catch { /* next */ }
  }
  return '';
}

function routerPythons(pack) {
  const list = [];
  try {
    const pinnedFile = path.join(pack, 'decision-python.txt');
    const pinned = isRegularFile(pinnedFile) && fs.statSync(pinnedFile).size <= 4096
      ? fs.readFileSync(pinnedFile, 'utf8').replace(/^﻿/, '').trim() : '';
    if (pinned && path.isAbsolute(pinned) && isRegularFile(pinned)) list.push(pinned);
  } catch { /* not pinned */ }
  for (const rel of [['decision-venv', 'Scripts', 'python.exe'], ['decision-venv', 'bin', 'python']]) {
    const candidate = path.join(pack, ...rel);
    if (fs.existsSync(candidate)) list.push(candidate);
  }
  for (const name of process.platform === 'win32' ? ['python', 'python3'] : ['python3', 'python']) {
    const candidate = pythonFromPath(name);
    if (candidate) list.push(candidate);
  }
  return [...new Set(list)];
}

function lastJsonLine(text) {
  const lines = String(text || '').split(/\r?\n/).map(line => line.trim()).filter(Boolean);
  for (let i = lines.length - 1; i >= 0; i--) {
    try { const value = JSON.parse(lines[i]); if (value && typeof value === 'object' && !Array.isArray(value)) return value; }
    catch { /* not JSON */ }
  }
  return null;
}

function callRouter(command, payload, timeoutMs = 20000) {
  const router = decisionRouter();
  if (!router) {
    return { ok: false, available: false, error: 'local decision router is not installed or not enabled (~/.claude/scripts/skill_decision_router.py + ONNX model + permit ~/.ai-driverpack/local-decision.json)' };
  }
  for (const python of routerPythons(router.pack)) {
    // The router answers for exactly this store: both homes and the permit folder are passed explicitly.
    const run = spawnSync(python, ['-I', router.script, command], {
      input: JSON.stringify(payload), encoding: 'utf8', timeout: timeoutMs, windowsHide: true,
      maxBuffer: 8 * 1024 * 1024,
      env: { ...process.env, CLAUDE_HOME: router.claudeHome, AI_MEMORY_HOME: HOME, AI_DRIVERPACK_HOME: router.pack }
    });
    if (run.error && run.error.code === 'ENOENT') continue;
    const reply = lastJsonLine(run.stdout);
    if (reply) return reply;
    return { ok: false, available: true, error: run.error ? 'router: ' + (run.error.code || run.error.message) : 'router gave no JSON (exit ' + run.status + ')' };
  }
  return { ok: false, available: true, error: 'no Python interpreter for the router' };
}

// The lexical classifier stays first and decides on its own whenever it has a signal; yes/no
// questions never go to embeddings (cosine similarity cannot tell "safe" from "not safe").
// Only an abstention is offered to the local ONNX model, and only if it is installed.
function classifyWithRouter(text, labels) {
  const base = classifyDecision(text, labels);
  if (!base.ok || !base.abstained) return base;
  const cleanLabels = Object.keys(base.scores);
  const norm = new Set(cleanLabels.map(label => normalizeText(label)));
  if (norm.has('yes') || norm.has('no') || !decisionRouter()) return base;
  const reply = callRouter('decide', { text, labels: cleanLabels });
  if (!reply || reply.ok !== true || reply.abstained || !cleanLabels.includes(reply.choice)) return base;
  return { ok: true, choice: reply.choice, confidence: Number(reply.confidence) || 0, abstained: false,
    scores: base.scores, probabilities: reply.probabilities, engine: reply.engine || 'local-onnx-384d' };
}

function stats() {
  return withStore(() => {
    const graph = readGraph();
    const layers = {
      L1_hotIndex: HOT_INDEX,
      L2_notesCount: readNotes().length,
      L3_graphNodes: Object.keys(graph.nodes).length,
      L4_trajectories: TRAJ_FILE,
      L5_sessions: SESS_FILE
    };
    const router = decisionRouter();
    return { ok: true, home: process.env.AI_MEMORY_HOME || MEM_HOME, ...layers, layers, engine: 'local-system-one-v1',
      decisionRouter: router ? { installed: true, claudeHome: router.claudeHome, storeId: router.storeId } : { installed: false } };
  });
}

const MCP_TOOLS = [
  {
    name: 'ai_memory_recall',
    description: 'Search all five layers of local AI memory.',
    inputSchema: { type: 'object', properties: { query: { type: 'string' } }, required: ['query'] }
  },
  {
    name: 'ai_memory_remember',
    description: 'Persist a note, decision, or debugging trajectory.',
    inputSchema: {
      type: 'object',
      properties: {
        type: { type: 'string', enum: ['feedback', 'project', 'trajectory', 'reference'] },
        slug: { type: 'string' }, title: { type: 'string' }, content: { type: 'string' },
        supersedes: { type: 'string' },
        ruledOut: { anyOf: [{ type: 'array', items: { type: 'string' } }, { type: 'string' }] },
        logSession: { type: 'boolean' }, project: { type: 'string' }
      },
      required: ['slug', 'content']
    }
  },
  {
    name: 'ai_memory_log_session',
    description: 'Append a summary to the cross-agent session timeline (L5).',
    inputSchema: { type: 'object', properties: { summary: { type: 'string' }, project: { type: 'string' } }, required: ['summary'] }
  },
  {
    name: 'ai_decide_classify',
    description: 'Offline token-based classification, with abstention when there is no signal.',
    inputSchema: { type: 'object', properties: { text: { type: 'string' }, labels: { type: 'array', items: { type: 'string' } } }, required: ['text', 'labels'] }
  },
  {
    name: 'ai_decide_route',
    description: 'Local ONNX decision router (component local-decision): which skills in ~/.claude/skills and which memory notes fit a request.',
    inputSchema: { type: 'object', properties: { prompt: { type: 'string' } }, required: ['prompt'] }
  }
];

function startMcpServer() {
  const rl = readline.createInterface({ input: process.stdin, terminal: false });
  const send = obj => process.stdout.write(JSON.stringify(obj) + '\n');
  const error = (id, code, message) => send({ jsonrpc: '2.0', id: id ?? null, error: { code, message } });
  rl.on('line', line => {
    if (!line.trim()) return;
    let req;
    try { req = JSON.parse(line); } catch { error(null, -32700, 'Parse error'); return; }
    if (!req || typeof req !== 'object' || Array.isArray(req) || req.jsonrpc !== '2.0' || typeof req.method !== 'string') {
      error(req?.id, -32600, 'Invalid Request');
      return;
    }
    const { id, method, params = {} } = req;
    try {
      let result;
      if (method === 'notifications/initialized') return;
      if (method === 'initialize') {
        result = { protocolVersion: '2024-11-05', capabilities: { tools: {} }, serverInfo: { name: 'ai-memory-decision', version: '1.0.0' } };
      } else if (method === 'tools/list') {
        result = { tools: MCP_TOOLS };
      } else if (method === 'tools/call') {
        if (!params || typeof params !== 'object' || (params.arguments !== undefined && (!params.arguments || typeof params.arguments !== 'object' || Array.isArray(params.arguments)))) {
          if (id !== undefined) error(id, -32602, 'Invalid params: arguments must be an object');
          return;
        }
        const args = params.arguments || {};
        let out;
        let isError = false;
        if (params.name === 'ai_memory_recall') {
          if (typeof args.query !== 'string') { out = { ok: false, error: 'Missing required string parameter: query' }; isError = true; }
          else out = recallAll(args.query);
        } else if (params.name === 'ai_memory_remember') {
          const hasId = (typeof args.slug === 'string' && args.slug.trim()) || (typeof args.title === 'string' && args.title.trim());
          const hasContent = typeof args.content === 'string' && args.content.trim().length > 0;
          if (!hasId || !hasContent) {
            out = { ok: false, error: 'Missing required non-empty parameters: slug (or title) and content' };
            isError = true;
          } else {
            out = rememberEntry(args);
          }
        } else if (params.name === 'ai_memory_log_session') {
          if (typeof args.summary !== 'string' || !args.summary.trim()) {
            out = { ok: false, error: 'Missing required non-empty string parameter: summary' };
            isError = true;
          } else {
            out = logSessionEntry(args);
          }
        } else if (params.name === 'ai_decide_classify') {
          if (typeof args.text !== 'string' || !Array.isArray(args.labels) || !args.labels.length) {
            out = { ok: false, error: 'Missing required parameters: text (string) and labels (non-empty array)' };
            isError = true;
          } else {
            out = classifyWithRouter(args.text, args.labels);
          }
        } else if (params.name === 'ai_decide_route') {
          if (typeof args.prompt !== 'string' || !args.prompt.trim()) {
            out = { ok: false, error: 'Missing required non-empty string parameter: prompt' };
            isError = true;
          } else {
            out = callRouter('route', { prompt: args.prompt });
            isError = out.ok !== true;
          }
        } else {
          out = { ok: false, error: 'Unknown tool: ' + params.name };
          isError = true;
        }
        result = isError
          ? { content: [{ type: 'text', text: JSON.stringify(out, null, 2) }], isError: true }
          : { content: [{ type: 'text', text: JSON.stringify(out, null, 2) }] };
      } else {
        if (id !== undefined) error(id, -32601, 'Method not found');
        return;
      }
      if (id !== undefined) send({ jsonrpc: '2.0', id, result });
    } catch (err) {
      if (id !== undefined) error(id, -32603, 'Internal error: ' + err.message);
    }
  });
}

const argv = process.argv.slice(2);
const cmd = (argv[0] || 'stats').toLowerCase();
function getFlag(name, fallback = '') {
  const idx = argv.indexOf(name);
  return idx >= 0 && argv[idx + 1] ? argv[idx + 1] : fallback;
}
function withoutFlag(name) {
  const args = argv.slice(1);
  const idx = args.indexOf(name);
  if (idx >= 0) args.splice(idx, 2);
  return args.join(' ');
}

try {
  let out;
  if (cmd === 'mcp') startMcpServer();
  else if (cmd === 'recall') out = recallAll(argv.slice(1).join(' '));
  else if (cmd === 'remember') out = rememberEntry({
    type: getFlag('--type', 'project'), slug: getFlag('--slug'), title: getFlag('--title'),
    content: getFlag('--content'), supersedes: getFlag('--supersedes'), ruledOut: getFlag('--ruled-out'),
    logSession: argv.includes('--log-session'), project: getFlag('--project')
  });
  else if (cmd === 'log-session') out = logSessionEntry({ summary: withoutFlag('--project'), project: getFlag('--project') });
  else if (cmd === 'ruled-out') out = { ok: true, trajectories: recallAll(argv.slice(1).join(' ')).layer4_trajectories };
  else if (cmd === 'classify') out = classifyWithRouter(withoutFlag('--labels'), getFlag('--labels', 'bug,feature,refactor,security,docs'));
  else if (cmd === 'yesno') out = classifyDecision(argv.slice(1).join(' '), ['yes', 'no']);
  else if (cmd === 'route') out = callRouter('route', { prompt: argv.slice(1).join(' ') });
  else if (cmd === 'decide') out = callRouter('decide', { text: withoutFlag('--labels'), labels: getFlag('--labels', 'bug,feature,refactor,security,docs') });
  else out = stats();
  if (out !== undefined) console.log(JSON.stringify(out, null, 2));
  if ((cmd === 'route' || cmd === 'decide') && out && out.ok !== true) process.exitCode = 1;
} catch (err) {
  console.error('Error:', err.message);
  process.exitCode = 1;
}
