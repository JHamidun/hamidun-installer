'use strict';

/**
 * src/ai-driverpack/index.js — AI DriverPack Registry Master Module
 *
 * Exports harness metadata providers (DeepSeek, Kimi, Hermes), configuration generators,
 * streaming delta parsers, and registry persistence utilities.
 *
 * IDs. components.json names the components 'deepseek-harness', 'kimi-harness', 'hermes'.
 * The M2↔M4 contract objects keep the short legacy `id` ('deepseek', 'kimi', 'hermes') that the
 * UI selector and the sandbox/e2e suites already match on; every object also carries
 * `componentId` (the components.json id) and `aliases`. resolveHarnessId()/findHarness() accept
 * either spelling.
 */

const fs = require('fs');
const path = require('path');
const deepseek = require('./deepseek');
const kimi = require('./kimi');
const hermes = require('./hermes');
const streamParser = require('./stream-parser');

// alias → components.json id
const HARNESS_ALIASES = Object.freeze({
  deepseek: deepseek.COMPONENT_ID,
  'deepseek-harness': deepseek.COMPONENT_ID,
  kimi: kimi.COMPONENT_ID,
  'kimi-harness': kimi.COMPONENT_ID,
  hermes: hermes.COMPONENT_ID
});

/**
 * Canonical components.json id for a harness id or alias; null if unknown.
 * @param {string} id
 * @returns {string|null}
 */
function resolveHarnessId(id) {
  const k = String(id == null ? '' : id).trim().toLowerCase();
  return Object.prototype.hasOwnProperty.call(HARNESS_ALIASES, k) ? HARNESS_ALIASES[k] : null;
}

/**
 * Find a harness descriptor in a list by id, componentId or alias.
 * @param {Array<object>} list
 * @param {string} idOrAlias
 * @returns {object|undefined}
 */
function findHarness(list, idOrAlias) {
  const cid = resolveHarnessId(idOrAlias);
  if (!cid || !Array.isArray(list)) return undefined;
  return list.find((h) => h && (h.componentId === cid || resolveHarnessId(h.id) === cid));
}

/**
 * getAvailableHarnesses(env)
 * Implements M2 (Harness Registry) ↔ M4 (UI Component Selector) interface contract:
 * Signature: getAvailableHarnesses(env: { hostHasHermes: boolean }): Array<{ id: string, name: string, description: string, installed: boolean, disabled: boolean, tooltip?: string }>
 */
function getAvailableHarnesses(env = {}) {
  const hostHasHermes = env && env.hostHasHermes !== undefined
    ? !!env.hostHasHermes
    : hermes.detectHostHermes(env);

  return [
    deepseek.getDeepSeekMetadata(),
    kimi.getKimiMetadata(),
    hermes.getHermesMetadata({ hostHasHermes })
  ];
}

/**
 * saveHarnessConfig(harnesses, targetPath)
 * Writes active AI DriverPack harness configurations to ai-harnesses.json
 * (temporary file next to the target + rename: a crash never leaves half a file).
 */
function saveHarnessConfig(harnesses, targetPath) {
  if (!targetPath) return false;
  const list = Array.isArray(harnesses) ? harnesses : [harnesses];
  const dir = path.dirname(targetPath);
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
  }
  const tmp = `${targetPath}.tmp-${process.pid}-${Math.random().toString(16).slice(2)}`;
  try {
    fs.writeFileSync(tmp, JSON.stringify({ harnesses: list }, null, 2), { encoding: 'utf8', mode: 0o600 });
    fs.renameSync(tmp, targetPath);
  } catch (e) {
    try { fs.unlinkSync(tmp); } catch (e2) { /* tmp never created */ }
    throw e;
  }
  return true;
}

module.exports = {
  HARNESS_ALIASES,
  resolveHarnessId,
  findHarness,
  getAvailableHarnesses,
  detectHostHermes: hermes.detectHostHermes,
  assertHermesSafe: hermes.assertHermesSafe,
  createDeepSeekConfig: deepseek.createDeepSeekConfig,
  getDeepSeekMetadata: deepseek.getDeepSeekMetadata,
  createKimiConfig: kimi.createKimiConfig,
  getKimiMetadata: kimi.getKimiMetadata,
  parseStreamChunk: streamParser.parseStreamChunk,
  createStreamParser: streamParser.createStreamParser,
  saveHarnessConfig,
  deepseek,
  kimi,
  hermes,
  streamParser
};
