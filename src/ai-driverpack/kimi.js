'use strict';

/**
 * kimi.js — Kimi (Moonshot) Harness Provider (component `kimi-harness`, command `kimi-code`).
 *
 * Mirrors the runtime src/ai-driverpack/runtimes/kimi-agent.mjs: international endpoint
 * https://api.moonshot.ai/v1/chat/completions, default model `kimi-k3`
 * (`kimi-k2-0905-preview` is closed for new accounts, `kimi-k2-thinking` answers 404).
 *
 * Context window: the label is "1M context". Measured lower bound — kimi-k3 accepted a
 * 678 175-token prompt (22.08.2026); the old "200K" was never a property of this model.
 *
 * IDs: `id` keeps the short legacy harness id 'kimi' (frozen M2↔M4 contract, sandbox/e2e tests);
 * `componentId` is the components.json id 'kimi-harness'; `aliases` lists both.
 */

const COMPONENT_ID = 'kimi-harness';
const LEGACY_ID = 'kimi';
const ALIASES = Object.freeze([LEGACY_ID, COMPONENT_ID]);
const COMMAND = 'kimi-code';

const DEFAULT_BASE_URL = 'https://api.moonshot.ai/v1';
const DEFAULT_CHAT_COMPLETIONS_URL = 'https://api.moonshot.ai/v1/chat/completions';
const DEFAULT_CONTEXT_WINDOW = 1000000;
const MIN_CONTEXT_WINDOW = 128000;
const DEFAULT_MODEL = 'kimi-k3';
// Live on the Moonshot API (GET /v1/models, 22.08.2026).
const SUPPORTED_MODELS = [
  'kimi-k3',
  'kimi-k2.7-code',
  'kimi-k2.7-code-highspeed',
  'kimi-k2.6',
  'kimi-k2.5',
  'moonshot-v1-8k',
  'moonshot-v1-32k',
  'moonshot-v1-128k',
  'moonshot-v1-auto'
];
// Closed for new accounts / removed: configs that still name them are moved to the default.
const DEPRECATED_MODELS = Object.freeze(['kimi-k2-0905-preview', 'kimi-k2-thinking']);
const MODEL_NAME_RE = /^(moonshot-|kimi-k\d)/;

function sanitizeApiKey(key) {
  if (typeof key !== 'string') return '';
  return key.trim().replace(/[\r\n]/g, '');
}

function validateApiKey(key) {
  const sanitized = sanitizeApiKey(key);
  if (!sanitized) {
    return { valid: false, error: 'Moonshot API key cannot be empty' };
  }
  return { valid: true, key: sanitized };
}

/** Endpoint for a base URL: `…/v1` → `…/v1/chat/completions`; a full endpoint stays as is. */
function chatCompletionsUrl(baseUrl) {
  const b = String(baseUrl || '').trim().replace(/\/+$/, '');
  if (!b) return DEFAULT_CHAT_COMPLETIONS_URL;
  return /\/chat\/completions$/.test(b) ? b : b + '/chat/completions';
}

function getKimiMetadata() {
  return {
    id: LEGACY_ID,
    componentId: COMPONENT_ID,
    aliases: ALIASES.slice(),
    command: COMMAND,
    name: 'Kimi Harness',
    description: 'Moonshot Kimi coding harness (kimi-k3, 1M context) for large repositories and long documents',
    installed: false,
    disabled: false,
    contextWindow: DEFAULT_CONTEXT_WINDOW,
    contextLabel: '1M context',
    baseUrl: DEFAULT_BASE_URL,
    chatCompletionsUrl: DEFAULT_CHAT_COMPLETIONS_URL,
    defaultModel: DEFAULT_MODEL,
    models: SUPPORTED_MODELS.slice()
  };
}

function createKimiConfig(options = {}) {
  const opts = options || {};
  const rawKey = opts.apiKey !== undefined ? opts.apiKey : (opts.key || '');
  const keyValidation = validateApiKey(rawKey);
  const requested = (typeof opts.model === 'string' && opts.model.trim()) ? opts.model.trim() : DEFAULT_MODEL;

  let model = requested;
  let migratedFrom;
  if (DEPRECATED_MODELS.includes(requested)) {
    model = DEFAULT_MODEL;
    migratedFrom = requested;
  }

  let modelValid = true;
  let error = null;
  if (!MODEL_NAME_RE.test(model)) {
    modelValid = false;
    error = `Model '${requested}' is not a valid Moonshot model (must start with 'moonshot-' or 'kimi-k<N>')`;
  }

  const rawContext = opts.contextWindow !== undefined ? opts.contextWindow : (opts.context_window !== undefined ? opts.context_window : DEFAULT_CONTEXT_WINDOW);
  const parsedContext = parseInt(rawContext, 10);
  const contextWindow = Math.max(MIN_CONTEXT_WINDOW, isNaN(parsedContext) ? DEFAULT_CONTEXT_WINDOW : parsedContext);
  const rawBase = (typeof opts.baseUrl === 'string' && opts.baseUrl.trim()) ? opts.baseUrl.trim() : DEFAULT_BASE_URL;
  const baseUrl = rawBase.startsWith('http') ? rawBase : `https://${rawBase}`;

  const config = {
    id: LEGACY_ID,
    componentId: COMPONENT_ID,
    provider: 'moonshot',
    apiKey: keyValidation.valid ? keyValidation.key : sanitizeApiKey(rawKey),
    baseUrl,
    chatCompletionsUrl: chatCompletionsUrl(baseUrl),
    model,
    contextWindow
  };
  if (migratedFrom) config.migratedFrom = migratedFrom;

  if (!keyValidation.valid) {
    config.ok = false;
    config.error = keyValidation.error;
  } else if (!modelValid) {
    config.ok = false;
    config.error = error;
  } else {
    config.ok = true;
  }

  return config;
}

module.exports = {
  COMPONENT_ID,
  LEGACY_ID,
  ALIASES,
  COMMAND,
  DEFAULT_BASE_URL,
  DEFAULT_CHAT_COMPLETIONS_URL,
  DEFAULT_CONTEXT_WINDOW,
  MIN_CONTEXT_WINDOW,
  DEFAULT_MODEL,
  SUPPORTED_MODELS,
  DEPRECATED_MODELS,
  sanitizeApiKey,
  validateApiKey,
  chatCompletionsUrl,
  getKimiMetadata,
  createKimiConfig
};
