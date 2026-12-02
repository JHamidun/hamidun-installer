'use strict';

/**
 * stream-parser.js — OpenAI-compatible chat-completions stream parsing (DeepSeek, Kimi, proxies).
 *
 * Two entry points:
 *   parseStreamChunk(chunk)  — STATELESS: one SSE frame / one JSON delta / one raw text chunk
 *                              (string, object or Buffer). Kept for the M2 contract and sandbox tests.
 *   createStreamParser(opts) — STATEFUL: feed raw HTTP body chunks (Buffer or string) as they
 *                              arrive. UTF-8 is decoded with StringDecoder (a multi-byte char split
 *                              across TCP chunks is not mangled), an incomplete line is buffered
 *                              until the next chunk, SSE comments (`: keep-alive`) and the
 *                              `event:` / `id:` / `retry:` fields are skipped, `data: [DONE]` ends
 *                              the stream, `<think>…</think>` inside content is split out even when
 *                              a tag is cut between chunks, and a plain (non-SSE) JSON body — an
 *                              error answer or a non-streaming proxy — is parsed on end().
 *
 * The CLI runtimes (src/ai-driverpack/runtimes/*.mjs) are copied to the user's machine alone and
 * carry their own copy of this logic; this module is the in-app reference used by the registry
 * and the tests.
 */

const { StringDecoder } = require('string_decoder');

const THINK_OPEN = '<think>';
const THINK_CLOSE = '</think>';
// Non-SSE fallback buffer cap: a full JSON answer is small; anything bigger is not a JSON answer.
const MAX_RAW_FALLBACK_CHARS = 8 * 1024 * 1024;

function toText(chunk) {
  if (Buffer.isBuffer(chunk)) {
    const d = new StringDecoder('utf8');
    return d.write(chunk) + d.end();
  }
  if (chunk instanceof Uint8Array) {
    const d = new StringDecoder('utf8');
    return d.write(Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength)) + d.end();
  }
  return chunk;
}

// SSE line that carries no payload: comment (`: keep-alive`) or a non-data field.
function isSseNoiseLine(line) {
  const l = String(line).trim();
  if (!l) return true;
  if (l.startsWith(':')) return true;
  return /^(event|id|retry)\s*:/.test(l);
}

function splitThinkTags(text, initialReasoning) {
  let reasoningContent = initialReasoning || '';
  let content = text;
  if (content.includes(THINK_OPEN)) {
    const parts = content.split(THINK_OPEN);
    const beforeThink = parts[0];
    const rest = parts.slice(1).join(THINK_OPEN);
    if (rest.includes(THINK_CLOSE)) {
      const thinkParts = rest.split(THINK_CLOSE);
      reasoningContent += thinkParts[0];
      content = beforeThink + thinkParts.slice(1).join(THINK_CLOSE);
    } else {
      reasoningContent += rest;
      content = beforeThink;
    }
  }
  return { reasoningContent, content };
}

// Delta (stream) or message (non-stream answer) of choices[0].
function extractChoice(parsedJson) {
  if (!parsedJson || typeof parsedJson !== 'object' || !Array.isArray(parsedJson.choices) || !parsedJson.choices[0]) {
    return null;
  }
  const choice = parsedJson.choices[0] || {};
  const delta = (choice.delta && typeof choice.delta === 'object') ? choice.delta
    : ((choice.message && typeof choice.message === 'object') ? choice.message : {});
  let reasoningContent = '';
  if (delta.reasoning_content !== undefined) reasoningContent = String(delta.reasoning_content || '');
  else if (delta.reasoningContent !== undefined) reasoningContent = String(delta.reasoningContent || '');
  else if (delta.reasoning !== undefined) reasoningContent = String(delta.reasoning || '');
  else if (delta.thinking !== undefined) reasoningContent = String(delta.thinking || '');
  const content = delta.content !== undefined && delta.content !== null ? String(delta.content) : '';
  return { reasoningContent, content, delta };
}

function parseSingleFrame(chunk) {
  let parsedJson = null;

  if (chunk === null || chunk === undefined) {
    return { reasoningContent: '', content: '' };
  }

  chunk = toText(chunk);

  if (typeof chunk === 'string') {
    // Pure SSE noise (keep-alive comment, event:/id:/retry: lines) carries no text.
    if (chunk.split(/\r?\n/).every(isSseNoiseLine) && chunk.trim()) {
      return { reasoningContent: '', content: '' };
    }
    let clean = chunk.trim();
    if (clean.startsWith('data:')) {
      clean = clean.slice(5).trim();
    }
    if (clean === '[DONE]') {
      return { reasoningContent: '', content: '', done: true };
    }
    if (clean.startsWith('{') && clean.endsWith('}')) {
      try { parsedJson = JSON.parse(clean); } catch (e) { parsedJson = null; }
    }
    if (!parsedJson) {
      if (chunk.includes(THINK_OPEN)) {
        const parts = chunk.split(THINK_OPEN);
        let content = parts[0] || '';
        let reasoningContent = '';
        const rest = parts.slice(1).join(THINK_OPEN);
        if (rest.includes(THINK_CLOSE)) {
          const thinkParts = rest.split(THINK_CLOSE);
          reasoningContent = thinkParts[0];
          content += thinkParts.slice(1).join(THINK_CLOSE);
        } else {
          reasoningContent = rest;
        }
        return { reasoningContent, content };
      }
      return { reasoningContent: '', content: chunk };
    }
  } else if (typeof chunk === 'object') {
    parsedJson = chunk;
  }

  const choice = extractChoice(parsedJson);
  if (choice) {
    const split = splitThinkTags(choice.content, choice.reasoningContent);
    return { reasoningContent: split.reasoningContent, content: split.content, delta: choice.delta };
  }

  return { reasoningContent: '', content: '' };
}

/**
 * Stateless parse of one chunk. A string with several `data:` lines (one TCP read that carried
 * several frames) is split and accumulated; comment and event/id lines between them are skipped.
 * @param {string|object|Buffer} chunk
 * @returns {{reasoningContent: string, content: string, done?: true, delta?: object}}
 */
function parseStreamChunk(chunk) {
  chunk = toText(chunk);
  if (typeof chunk === 'string' && chunk.includes('data:') && chunk.includes('\n')) {
    const lines = chunk.split(/\r?\n/).filter((l) => l.trim().length > 0);
    const dataLines = lines.filter((l) => !isSseNoiseLine(l));
    if (lines.length > 1 && dataLines.length >= 1 && dataLines.every((l) => l.trim().startsWith('data:'))) {
      let reasoningContent = '';
      let content = '';
      let done = false;
      let lastDelta = null;
      for (const line of dataLines) {
        const r = parseSingleFrame(line);
        reasoningContent += r.reasoningContent || '';
        content += r.content || '';
        if (r.done) done = true;
        if (r.delta) lastDelta = r.delta;
      }
      const out = { reasoningContent, content };
      if (done) out.done = true;
      if (lastDelta) out.delta = lastDelta;
      return out;
    }
  }
  return parseSingleFrame(chunk);
}

// Longest suffix of `text` that is a proper prefix of `tag` (a tag cut by a chunk boundary).
function partialTagSuffix(text, tag) {
  const max = Math.min(text.length, tag.length - 1);
  for (let n = max; n > 0; n--) {
    if (tag.startsWith(text.slice(text.length - n))) return n;
  }
  return 0;
}

/**
 * Stateful parser for a streamed HTTP body.
 * @param {{onReasoning?: Function, onContent?: Function, onDone?: Function, onError?: Function, onWarning?: Function}} [opts]
 * @returns {{push(chunk: Buffer|string): {reasoningContent: string, content: string, done: boolean},
 *            end(): {reasoningContent: string, content: string, done: boolean, error?: string, sse: boolean},
 *            readonly done: boolean, readonly sawSse: boolean}}
 */
function createStreamParser(opts = {}) {
  const o = opts || {};
  const decoder = new StringDecoder('utf8');
  let lineBuf = '';
  let dataLines = [];
  let sawSse = false;
  let raw = '';
  let rawOverflow = false;
  let done = false;
  let inThink = false;
  let tagCarry = '';

  function emit(out, kind, text) {
    if (!text) return;
    if (kind === 'reasoning') {
      out.reasoningContent += text;
      if (typeof o.onReasoning === 'function') o.onReasoning(text);
    } else {
      out.content += text;
      if (typeof o.onContent === 'function') o.onContent(text);
    }
  }

  // Content text through the <think> state machine (tags may be cut between chunks).
  function routeContent(text, out, flush) {
    let s = tagCarry + text;
    tagCarry = '';
    while (s) {
      const tag = inThink ? THINK_CLOSE : THINK_OPEN;
      const at = s.indexOf(tag);
      if (at >= 0) {
        emit(out, inThink ? 'reasoning' : 'content', s.slice(0, at));
        s = s.slice(at + tag.length);
        inThink = !inThink;
        continue;
      }
      const keep = flush ? 0 : partialTagSuffix(s, tag);
      emit(out, inThink ? 'reasoning' : 'content', s.slice(0, s.length - keep));
      tagCarry = s.slice(s.length - keep);
      s = '';
    }
  }

  function handlePayload(payload, out) {
    const p = payload.trim();
    if (!p) return true;
    if (p === '[DONE]') {
      done = true;
      return true;
    }
    let obj;
    try { obj = JSON.parse(p); } catch (e) { return false; }
    if (obj && typeof obj === 'object' && obj.error) {
      const msg = (obj.error && (obj.error.message || obj.error.code)) || 'stream error';
      out.error = String(msg);
      if (typeof o.onError === 'function') o.onError(out.error, obj);
      return true;
    }
    const choice = extractChoice(obj);
    if (choice) {
      emit(out, 'reasoning', choice.reasoningContent);
      routeContent(choice.content, out, false);
    }
    return true;
  }

  // force=false: dispatch only if the pending data already forms a complete frame (multi-line
  // `data:` events keep accumulating); force=true (blank line / end of body): dispatch or drop.
  function flushEvent(out, force) {
    if (!dataLines.length) return;
    const payload = dataLines.join('\n');
    if (handlePayload(payload, out)) { dataLines = []; return; }
    if (force) {
      if (typeof o.onWarning === 'function') o.onWarning('malformed SSE data frame skipped');
      dataLines = [];
    }
  }

  function handleLine(line, out) {
    if (line === '') { flushEvent(out, true); return; }
    if (line.startsWith(':')) return;                       // comment / keep-alive
    const idx = line.indexOf(':');
    const field = idx === -1 ? line : line.slice(0, idx);
    let value = idx === -1 ? '' : line.slice(idx + 1);
    if (value.startsWith(' ')) value = value.slice(1);
    if (field === 'data') {
      sawSse = true;
      dataLines.push(value);
      // Lenient servers omit the blank line between events: dispatch as soon as the frame parses.
      flushEvent(out, false);
    }
    // event / id / retry / unknown fields carry no text.
  }

  function newOut() { return { reasoningContent: '', content: '', done: false }; }

  return {
    push(chunk) {
      const out = newOut();
      if (done || chunk === null || chunk === undefined) { out.done = done; return out; }
      const text = Buffer.isBuffer(chunk) ? decoder.write(chunk) : String(chunk);
      if (!sawSse && !rawOverflow) {
        raw += text;
        if (raw.length > MAX_RAW_FALLBACK_CHARS) { rawOverflow = true; raw = ''; }
      }
      lineBuf += text;
      let nl;
      while (!done && (nl = lineBuf.indexOf('\n')) !== -1) {
        let line = lineBuf.slice(0, nl);
        lineBuf = lineBuf.slice(nl + 1);
        if (line.endsWith('\r')) line = line.slice(0, -1);
        handleLine(line, out);
      }
      out.done = done;
      if (done && typeof o.onDone === 'function') o.onDone();
      return out;
    },
    end() {
      const out = newOut();
      const tail = decoder.end();
      if (tail) {
        lineBuf += tail;
        if (!sawSse && !rawOverflow) raw += tail;
      }
      if (!done && lineBuf) {
        const rest = lineBuf.split(/\r?\n/);
        lineBuf = '';
        for (const l of rest) handleLine(l, out);
      }
      if (!done) flushEvent(out, true);
      if (!sawSse && raw.trim()) {
        // Non-SSE body: a full JSON answer (non-streaming proxy) or a JSON error.
        let obj = null;
        try { obj = JSON.parse(raw.trim()); } catch (e) { obj = null; }
        if (obj && obj.error) {
          out.error = String((obj.error && (obj.error.message || obj.error.code)) || 'error');
          if (typeof o.onError === 'function') o.onError(out.error, obj);
        } else if (obj) {
          const choice = extractChoice(obj);
          if (choice) {
            emit(out, 'reasoning', choice.reasoningContent);
            routeContent(choice.content, out, true);
          }
        } else {
          routeContent(raw, out, true);
        }
        done = true;
      }
      if (tagCarry) routeContent('', out, true);
      out.done = done;
      out.sse = sawSse;
      if (typeof o.onDone === 'function') o.onDone();
      return out;
    },
    get done() { return done; },
    get sawSse() { return sawSse; }
  };
}

module.exports = { parseStreamChunk, createStreamParser, isSseNoiseLine };
