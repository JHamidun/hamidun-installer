#!/usr/bin/env node
/** Standalone kimi-code runtime, installed by AI DriverPack. */

import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import http from 'node:http';
import https from 'node:https';
import readline from 'node:readline';
import { StringDecoder } from 'node:string_decoder';
import { randomUUID } from 'node:crypto';

const PROVIDER = 'kimi';
const COMMAND = 'kimi-code';
const DISPLAY_NAME = 'Kimi';
const MODEL_ENV = 'KIMI_MODEL';
const DEFAULTS = { baseUrl: 'https://api.moonshot.ai/v1', model: 'kimi-k3.1-pro', contextWindow: 1048576 };
// --fast / --highspeed: the same flagship on the high-speed serving tier (2-3x faster inference).
const FAST_MODEL = 'kimi-k3.1-pro-highspeed';
// Retry target when the endpoint or the key does not know the requested model: still active, 1M context.
const FALLBACK_MODEL = 'kimi-k3';
// Retired by Moonshot: a stored config that still names one of these is moved to DEFAULTS.model on load.
const LEGACY_MODELS = ['kimi-k2-0905-preview', 'kimi-k2-thinking'];
const KEY_HINT = 'KIMI_API_KEY / MOONSHOT_API_KEY is not configured. Use kimi-code set-key <key> or set KIMI_API_KEY.';
function getApiKey(cfg) { return process.env.KIMI_API_KEY || process.env.MOONSHOT_API_KEY || cfg.apiKey || ''; }
function shouldFallback(err) {
  const detail = (err.message + ' ' + (err.details || '')).toLowerCase();
  return [400, 403, 404].includes(err.statusCode) && (
    /model[ _-]*(?:not[ _-]*found|not[ _-]*supported|unsupported)/.test(detail) ||
    /\bmodel\b[\s\S]*(?:not found|does not exist|doesn't exist|unsupported|not supported|unavailable|no access|not have access|permission)/.test(detail) ||
    /(?:unknown|unsupported|invalid)[\s\S]*\bmodel\b/.test(detail)
  );
}

const CONFIG_DIR = path.join(os.homedir(), '.ai-driverpack', PROVIDER);
const CONFIG_FILE = path.join(CONFIG_DIR, 'config.json');
const IDLE_TIMEOUT = 120000;

function saveConfig(cfg) {
  fs.mkdirSync(CONFIG_DIR, { recursive: true });
  const tmp = CONFIG_FILE + '.tmp-' + randomUUID();
  try {
    fs.writeFileSync(tmp, JSON.stringify(cfg, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
    fs.renameSync(tmp, CONFIG_FILE);
  } finally {
    fs.rmSync(tmp, { force: true });
  }
}

function loadConfig() {
  let stored = {};
  try {
    stored = JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf8'));
    if (!stored || typeof stored !== 'object' || Array.isArray(stored)) throw new SyntaxError('Expected an object');
  } catch (err) {
    if (err.code !== 'ENOENT' && !(err instanceof SyntaxError)) throw err;
    if (err.code !== 'ENOENT') console.error('Warning: corrupt config.json; using defaults. Run ' + COMMAND + ' set-key to save a new key.');
    stored = {};
  }
  const cfg = { ...DEFAULTS, ...stored, model: stored.model || DEFAULTS.model };
  if (LEGACY_MODELS.includes(cfg.model)) {
    cfg.model = DEFAULTS.model;
    if (PROVIDER === 'kimi') cfg.contextWindow = DEFAULTS.contextWindow;
    saveConfig(cfg);
  }
  return cfg;
}

function endpoint(baseUrl) {
  const u = new URL(baseUrl || DEFAULTS.baseUrl);
  // URL normalizes alternate IPv4 spellings. Accept only the three explicit local endpoints for HTTP.
  if (u.protocol !== 'https:' && !(u.protocol === 'http:' &&
      ['localhost', '127.0.0.1', '[::1]'].includes(u.hostname) &&
      /^http:\/\/(?:localhost|127\.0\.0\.1|\[::1\])(?::\d+)?(?:[/?#]|$)/i.test(baseUrl))) {
    throw new Error('baseUrl requires HTTPS or an HTTP loopback endpoint (localhost, 127.0.0.1 or [::1]).');
  }
  const pathname = u.pathname.replace(/\/+$/, '');
  u.pathname = pathname.endsWith('/chat/completions') ? pathname : pathname + '/chat/completions';
  return u;
}

function outputStream() {
  let thinking = false;
  let wrote = false;
  const dim = process.stdout.isTTY ? '\x1b[2m' : '';
  const reset = process.stdout.isTTY ? '\x1b[0m' : '';
  const closeThinking = () => {
    if (thinking) process.stdout.write(reset + '\n[/thinking]\n');
    thinking = false;
  };
  return {
    delta(delta) {
      if (typeof delta.reasoning_content === 'string' && delta.reasoning_content) {
        if (!thinking) process.stdout.write('\n[thinking]\n' + dim);
        thinking = true;
        wrote = true;
        process.stdout.write(delta.reasoning_content);
      }
      if (typeof delta.content === 'string' && delta.content) {
        closeThinking();
        wrote = true;
        process.stdout.write(delta.content);
      }
    },
    end() {
      closeThinking();
      if (wrote) process.stdout.write('\n');
    }
  };
}

function callApi({ apiKey, baseUrl, payload }) {
  return new Promise((resolve, reject) => {
    const u = endpoint(baseUrl);
    const body = JSON.stringify({ ...payload, stream: true });
    const output = outputStream();
    let settled = false;
    let response;
    const finish = (err, message) => {
      if (settled) return;
      settled = true;
      output.end();
      if (err) {
        reject(err);
        response?.destroy();
        req.destroy();
      } else {
        resolve(message);
      }
    };
    const req = (u.protocol === 'http:' ? http : https).request({
      hostname: u.hostname.replace(/^\[|\]$/g, ''),
      port: u.port || (u.protocol === 'http:' ? 80 : 443),
      path: u.pathname + u.search,
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'text/event-stream',
        Authorization: 'Bearer ' + apiKey,
        'Content-Length': Buffer.byteLength(body)
      }
    }, (res) => {
      response = res;
      const decoder = new StringDecoder('utf8');
      const isError = res.statusCode < 200 || res.statusCode >= 300;
      let mode = /text\/event-stream/i.test(res.headers['content-type'] || '') ? 'sse' : '';
      let pending = '';
      let dataLines = [];
      let seenMessage = false;
      let done = false;
      const message = { content: '', reasoning_content: '' };
      const accept = (chunk) => {
        if (chunk.error) throw new Error(chunk.error.message || String(chunk.error));
        const delta = chunk.choices?.[0]?.delta || chunk.choices?.[0]?.message;
        if (!delta) return; // Usage-only and role-only chunks are valid.
        seenMessage = true;
        if (typeof delta.content === 'string') message.content += delta.content;
        if (typeof delta.reasoning_content === 'string') message.reasoning_content += delta.reasoning_content;
        output.delta(delta);
      };
      const dispatch = () => {
        const data = dataLines.join('\n').trim();
        dataLines = [];
        if (!data || done) return;
        if (data === '[DONE]') { done = true; return; }
        accept(JSON.parse(data));
      };
      const line = (value) => {
        if (!value) { dispatch(); return; }
        if (value.startsWith(':')) return;
        if (value.startsWith('data:')) dataLines.push(value.slice(5).replace(/^ /, ''));
      };
      const consume = (text, final = false) => {
        pending += text;
        if (isError) return;
        if (!mode) {
          const start = pending.trimStart();
          if (/^(?:data:|:|event:|id:|retry:)/.test(start)) mode = 'sse';
          else if (start.startsWith('{') || start.startsWith('[') || final) mode = 'json';
          else return;
        }
        if (mode !== 'sse') return;
        let newline;
        while ((newline = pending.indexOf('\n')) >= 0) {
          line(pending.slice(0, newline).replace(/\r$/, ''));
          pending = pending.slice(newline + 1);
        }
        if (final) {
          if (pending) line(pending.replace(/\r$/, ''));
          pending = '';
          dispatch();
        }
      };
      res.on('data', (chunk) => {
        if (settled) return;
        req.setTimeout(IDLE_TIMEOUT); // Reset the socket's idle timeout, including keep-alives.
        try { consume(decoder.write(chunk)); } catch (err) { finish(new Error('Invalid stream response: ' + err.message)); }
      });
      res.on('end', () => {
        if (settled) return;
        try {
          consume(decoder.end(), true);
          if (isError) {
            let detail = pending.trim();
            try {
              const parsed = JSON.parse(pending);
              detail = parsed.error?.message || parsed.message || detail;
            } catch { /* Preserve non-JSON HTTP errors for diagnostics and fallback detection. */ }
            const err = new Error('HTTP ' + res.statusCode + ': ' + (detail || res.statusMessage));
            err.statusCode = res.statusCode;
            err.details = pending;
            finish(err);
            return;
          }
          if (mode !== 'sse') accept(JSON.parse(pending));
          if (!seenMessage) throw new Error('Empty response from ' + DISPLAY_NAME);
          finish(null, message);
        } catch (err) {
          finish(err);
        }
      });
      res.on('aborted', () => finish(new Error('Response stream interrupted')));
      res.on('error', (err) => finish(err));
    });
    req.on('error', (err) => finish(err));
    req.setTimeout(IDLE_TIMEOUT, () => req.destroy(new Error('Request timed out')));
    req.end(body);
  });
}

function parseArgs(args) {
  const options = { files: [], prompt: [], stdin: false };
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === '--') { options.prompt = args.slice(i + 1); break; }
    if (!arg.startsWith('-')) { options.prompt = args.slice(i); break; }
    if (arg === '--version' || arg === '-v') options.version = true;
    else if (arg === '--help' || arg === '-h') options.help = true;
    else if (arg === '-') options.stdin = true;
    else if (PROVIDER === 'deepseek' && arg === '--fast') options.thinking = false;
    else if (PROVIDER === 'deepseek' && arg === '--think') options.thinking = true;
    else if (PROVIDER === 'deepseek' && arg === '--pro') options.model = 'deepseek-v4-pro';
    else if (PROVIDER === 'kimi' && (arg === '--fast' || arg === '--highspeed')) options.fast = true;
    else if (arg === '-m' || arg === '-f' || arg === '--file') {
      const value = args[++i];
      if (!value || value.startsWith('-')) throw new Error('Usage: ' + arg + ' requires a value');
      if (arg === '-m') options.model = value;
      else options.files.push(value);
    } else throw new Error('Unknown option: ' + arg + '. Use -- before prompt text beginning with "-".');
  }
  return options;
}

function usage() {
  console.log('Usage: ' + COMMAND + ' [-m model] [-f path | --file path]... [-] [--] [prompt]');
  if (PROVIDER === 'deepseek') console.log('  --fast disables thinking; --pro selects deepseek-v4-pro; --think enables thinking.');
  if (PROVIDER === 'kimi') console.log('  Default: ' + DEFAULTS.model + ', 1M context (1048576 tokens); --fast / --highspeed selects ' + FAST_MODEL + '.');
  console.log('  --version, -v    --help, -h');
  console.log('  ' + COMMAND + ' set-key <key> | set-key --stdin | set-key (interactive)');
  console.log('  No prompt on a terminal starts a REPL; /exit or /quit ends it.');
}

async function readStdin() {
  process.stdin.setEncoding('utf8');
  let text = '';
  for await (const chunk of process.stdin) text += chunk;
  return text;
}

async function setKey(args, cfg) {
  let key;
  if (args[1] === '--stdin') key = await readStdin();
  else if (args[1] && !args[1].startsWith('-')) key = args[1];
  else if (args.length > 1) throw new Error('Usage: ' + COMMAND + ' set-key <key> | set-key --stdin');
  else if (process.stdin.isTTY) {
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
    key = await new Promise((resolve) => {
      rl.once('close', () => resolve(''));
      rl.question('API key: ', (answer) => { resolve(answer); rl.close(); });
    });
  } else throw new Error('Missing API key. Use ' + COMMAND + ' set-key <key> or set-key --stdin.');
  key = key.trim();
  if (!key || /[\r\n]/.test(key)) throw new Error('API key must be one non-empty line.');
  saveConfig({ ...cfg, apiKey: key });
  console.log(DISPLAY_NAME + ' API key saved to ' + CONFIG_FILE);
}

function startRepl(runPrompt, model) {
  console.log(DISPLAY_NAME + ' Coding Harness (' + model + (PROVIDER === 'kimi' ? ', 1M context' : '') + ') — /exit or /quit to quit.');
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout, prompt: PROVIDER + '> ' });
  let lines = [];
  let timer;
  let queue = Promise.resolve();
  let closed = false;
  let exiting = false;
  // Debounce readline events so a pasted multiline block is sent as one prompt.
  const flush = () => {
    clearTimeout(timer);
    const text = lines.join('\n').trim();
    lines = [];
    if (!text) { if (!closed) rl.prompt(); return; }
    queue = queue.then(async () => {
      if (exiting) return;
      if (['exit', 'quit', '/exit', '/quit'].includes(text)) { exiting = true; rl.close(); return; }
      try { await runPrompt(text); } catch (err) { console.error('Error:', err.message); process.exitCode = 1; }
      if (!closed) rl.prompt();
    });
  };
  rl.on('line', (line) => {
    lines.push(line);
    clearTimeout(timer);
    timer = setTimeout(flush, 75);
  });
  rl.on('close', () => { closed = true; flush(); });
  rl.prompt();
}

async function main() {
  const args = process.argv.slice(2);
  if (args[0] === 'set-key') { await setKey(args, loadConfig()); return; }
  const options = parseArgs(args);
  if (options.version) { console.log(COMMAND + ' 1.1.0'); return; }
  if (options.help) { usage(); return; }
  const cfg = loadConfig();
  const pieces = [];
  if (options.prompt.length) pieces.push(options.prompt.join(' '));
  if (options.stdin || (!process.stdin.isTTY && !options.prompt.length)) pieces.push(await readStdin());
  for (const file of options.files) {
    pieces.push('--- File: ' + path.basename(file) + ' ---\n' + fs.readFileSync(file, 'utf8'));
  }
  const interactive = process.stdin.isTTY && !options.prompt.length && !options.files.length && !options.stdin;
  const prompt = pieces.filter((piece) => piece.trim()).join('\n\n');
  if (!interactive && !prompt.trim()) throw new Error('Usage: empty prompt. Pass text, -f <path>, or pipe stdin. See --help.');
  const apiKey = getApiKey(cfg);
  if (!apiKey) throw new Error(KEY_HINT);
  // An explicit -m wins; --fast / --highspeed (Kimi) wins over the environment and the stored config.
  const model = options.model || (options.fast ? FAST_MODEL : '') || process.env[MODEL_ENV] || cfg.model || DEFAULTS.model;
  const useThinking = options.thinking ?? (cfg.thinking !== false);
  const history = [{
    role: 'system',
    content: 'You are ' + DISPLAY_NAME + ' Coding Harness' + (PROVIDER === 'kimi' ? ' (1M context window)' : '') +
      ' operating in ' + path.basename(process.cwd()) + '. Provide concise, accurate, production-ready code.'
  }];
  const runPrompt = async (text) => {
    history.push({ role: 'user', content: text });
    try {
      const payload = PROVIDER === 'deepseek'
        ? { model, messages: history, thinking: { type: useThinking ? 'enabled' : 'disabled' } }
        : { model, messages: history, temperature: 0.3 };
      let message;
      try {
        message = await callApi({ apiKey, baseUrl: cfg.baseUrl, payload });
      } catch (err) {
        if (!shouldFallback(err)) throw err;
        const fallbackModel = PROVIDER === 'deepseek' ? (useThinking ? 'deepseek-reasoner' : 'deepseek-chat') : FALLBACK_MODEL;
        // The fallback itself was refused: retrying the same model would only repeat the error.
        if (fallbackModel === model) throw err;
        console.error(DISPLAY_NAME + ': model/API compatibility error; retrying once with ' + fallbackModel + '.');
        const fallback = { ...payload, model: fallbackModel };
        delete fallback.thinking;
        try {
          message = await callApi({ apiKey, baseUrl: cfg.baseUrl, payload: fallback });
        } catch (retryError) {
          throw new Error('Both ' + model + ' and fallback ' + fallbackModel + ' failed. Check baseUrl and available models; use -m <model> or ' + MODEL_ENV + '. ' + retryError.message);
        }
      }
      history.push({ role: 'assistant', content: message.content || '' });
    } catch (err) {
      history.pop();
      throw err;
    }
  };
  if (interactive) startRepl(runPrompt, model);
  else await runPrompt(prompt);
}

main().catch((err) => {
  console.error('Error:', err.message);
  process.exitCode = 1;
});
