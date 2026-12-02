'use strict';

/**
 * deepseek.js — DeepSeek Harness Provider (component `deepseek-harness`, command `deepseek-code`).
 *
 * Mirrors the runtime src/ai-driverpack/runtimes/deepseek-agent.mjs:
 *   • default model `deepseek-flash` (vendor retires `deepseek-chat` / `deepseek-reasoner`);
 *     `deepseek-v4-pro` is the heavier sibling;
 *   • reasoning is a REQUEST parameter now — `thinking: { type: 'enabled' | 'disabled' }` —
 *     not a separate model;
 *   • legacy names stay as the fallback the runtime retries WITHOUT `thinking` when a server or an
 *     OpenAI-compatible proxy answers 400/404 model_not_found / unknown field `thinking`.
 *
 * IDs: `id` keeps the short legacy harness id 'deepseek' (frozen M2↔M4 contract, sandbox/e2e
 * tests); `componentId` is the components.json id 'deepseek-harness'; `aliases` lists both.
 */

const COMPONENT_ID = 'deepseek-harness';
const LEGACY_ID = 'deepseek';
const ALIASES = Object.freeze([LEGACY_ID, COMPONENT_ID]);
const COMMAND = 'deepseek-code';

// OpenAI-compatible base and the exact endpoint the runtime calls (config.json → baseUrl).
const DEFAULT_BASE_URL = 'https://api.deepseek.com/v1';
const DEFAULT_CHAT_COMPLETIONS_URL = 'https://api.deepseek.com/chat/completions';

const DEFAULT_MODEL = 'deepseek-flash';
const PRO_MODEL = 'deepseek-v4-pro';
const FALLBACK_MODEL_CHAT = 'deepseek-chat';
const FALLBACK_MODEL_REASONER = 'deepseek-reasoner';
const LEGACY_MODELS = Object.freeze([FALLBACK_MODEL_CHAT, FALLBACK_MODEL_REASONER]);
// Old export names: they now mean the legacy FALLBACK models, not the defaults.
const DEFAULT_MODEL_CHAT = FALLBACK_MODEL_CHAT;
const DEFAULT_MODEL_REASONER = FALLBACK_MODEL_REASONER;
const MAX_THINKING_TOKENS_DEFAULT = 32000;

function sanitizeApiKey(key) {
  if (typeof key !== 'string') return '';
  return key.trim().replace(/[\r\n]/g, '');
}

function validateApiKey(key) {
  const sanitized = sanitizeApiKey(key);
  if (!sanitized) {
    return { valid: false, error: 'API key cannot be empty' };
  }
  return { valid: true, key: sanitized };
}

/** `{ type: 'enabled' | 'disabled' }` — the request field of the current DeepSeek API. */
function thinkingParam(thinking) {
  return { type: thinking ? 'enabled' : 'disabled' };
}

/** Legacy model the runtime retries with (without `thinking`) when the server rejects the new API. */
function fallbackModelFor(thinking) {
  return thinking ? FALLBACK_MODEL_REASONER : FALLBACK_MODEL_CHAT;
}

/** Endpoint for a base URL: `…/v1` → `…/v1/chat/completions`; a full endpoint stays as is. */
function chatCompletionsUrl(baseUrl) {
  const b = String(baseUrl || '').trim().replace(/\/+$/, '');
  if (!b) return DEFAULT_CHAT_COMPLETIONS_URL;
  return /\/chat\/completions$/.test(b) ? b : b + '/chat/completions';
}

function getDeepSeekMetadata() {
  return {
    id: LEGACY_ID,
    componentId: COMPONENT_ID,
    aliases: ALIASES.slice(),
    command: COMMAND,
    name: 'DeepSeek Harness',
    description: 'DeepSeek coding harness (deepseek-flash / deepseek-v4-pro) with streamed reasoning_content and thinking toggle',
    installed: false,
    disabled: false,
    supportsThinking: true,
    baseUrl: DEFAULT_BASE_URL,
    chatCompletionsUrl: DEFAULT_CHAT_COMPLETIONS_URL,
    defaultModel: DEFAULT_MODEL,
    models: [DEFAULT_MODEL, PRO_MODEL],
    fallbackModels: LEGACY_MODELS.slice()
  };
}

function createDeepSeekConfig(options = {}) {
  const opts = options || {};
  const rawKey = opts.apiKey !== undefined ? opts.apiKey : (opts.key || '');
  const keyValidation = validateApiKey(rawKey);
  const thinking = opts.thinking !== undefined ? !!opts.thinking : true;
  const rawThinkingTokens = opts.maxThinkingTokens !== undefined ? opts.maxThinkingTokens : (opts.max_thinking_tokens !== undefined ? opts.max_thinking_tokens : MAX_THINKING_TOKENS_DEFAULT);
  const maxThinkingTokens = Math.max(0, parseInt(rawThinkingTokens, 10) || 0);
  const rawBase = (typeof opts.baseUrl === 'string' && opts.baseUrl.trim()) ? opts.baseUrl.trim() : DEFAULT_BASE_URL;
  const baseUrl = rawBase.startsWith('http') ? rawBase : `https://${rawBase}`;

  // An explicit model is the caller's choice; otherwise the current default. Reasoning is the
  // `thinking` request field, not a model switch any more.
  const model = (typeof opts.model === 'string' && opts.model.trim()) ? opts.model.trim() : DEFAULT_MODEL;

  const config = {
    id: LEGACY_ID,
    componentId: COMPONENT_ID,
    provider: 'deepseek',
    apiKey: keyValidation.valid ? keyValidation.key : sanitizeApiKey(rawKey),
    baseUrl,
    chatCompletionsUrl: chatCompletionsUrl(baseUrl),
    model,
    thinking,
    thinkingParam: thinkingParam(thinking),
    fallbackModel: fallbackModelFor(thinking),
    supportsThinking: true
  };

  config.max_thinking_tokens = thinking ? maxThinkingTokens : 0;

  if (!keyValidation.valid) {
    config.ok = false;
    config.error = keyValidation.error;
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
  DEFAULT_MODEL,
  PRO_MODEL,
  FALLBACK_MODEL_CHAT,
  FALLBACK_MODEL_REASONER,
  LEGACY_MODELS,
  DEFAULT_MODEL_CHAT,
  DEFAULT_MODEL_REASONER,
  MAX_THINKING_TOKENS_DEFAULT,
  sanitizeApiKey,
  validateApiKey,
  thinkingParam,
  fallbackModelFor,
  chatCompletionsUrl,
  getDeepSeekMetadata,
  createDeepSeekConfig
};
