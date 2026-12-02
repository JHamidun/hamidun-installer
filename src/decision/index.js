'use strict';

/**
 * src/decision/index.js — Local System One Decision Classifier
 *
 * Deterministic, sub-millisecond, pure Node.js CommonJS log classifier.
 * Zero external runtime dependencies, zero cloud API calls, zero host mutation.
 * Implements M3 (Decision & Memory) ↔ M4 (Nika Copilot) interface contract.
 */

const { CANONICAL_CATEGORIES, BACKWARDS_CATEGORIES } = require('./categories');
const { RULES, sanitizeLineForScan } = require('./rules');
const { disambiguateWithHistory } = require('./context-analyzer');
const { getRemediationPill, normalizePillLang } = require('./remediation-pills');

const MAX_HISTORY_LINES = 10;

/**
 * History comes from the renderer over IPC: keep only strings, only the last 10, each bounded the
 * same way as the scanned line (a 100 MB history entry must not reach the cascade regexes).
 * @param {*} history
 * @returns {string[]}
 */
function sanitizeHistory(history) {
  if (!Array.isArray(history)) return [];
  return history
    .slice(-MAX_HISTORY_LINES)
    .filter((h) => typeof h === 'string')
    .map((h) => sanitizeLineForScan(h));
}

/**
 * Synchronous System One log classifier.
 *
 * @param {string} line - Current raw log entry line.
 * @param {string[]} [history=[]] - Preceding 5-10 log lines for cascade disambiguation.
 * @param {object} [options={}] - Options (e.g. platform, lang).
 * @returns {object} Diagnosis result object.
 */
function diagnoseLogEntry(line = '', history = [], options = {}) {
  const opts = (options && typeof options === 'object') ? options : {};
  const platform = (opts.platform === 'win32' || opts.platform === 'darwin') ? opts.platform : '';

  // 1. Boundary & Blank Defense (T2.12.1)
  if (!line || typeof line !== 'string') {
    return {
      category: BACKWARDS_CATEGORIES.NEUTRAL,
      canonicalCategory: CANONICAL_CATEGORIES.UNKNOWN_NORMAL,
      confidence: 1.0,
      requiresRemediation: false
    };
  }

  const trimmed = line.trim();
  if (!trimmed) {
    return {
      category: BACKWARDS_CATEGORIES.NEUTRAL,
      canonicalCategory: CANONICAL_CATEGORIES.UNKNOWN_NORMAL,
      confidence: 1.0,
      requiresRemediation: false
    };
  }

  // 2. Linear Bounding & ReDoS Defense (T2.12.2)
  const safeLine = sanitizeLineForScan(trimmed);

  // 3. Stage 1: Rule & Token Scanning
  const matches = [];
  for (const rule of RULES) {
    if (rule.platform && platform && rule.platform !== platform) {
      continue;
    }
    if (rule.re.test(safeLine)) {
      matches.push({
        category: rule.category,
        canonicalCategory: rule.canonicalCategory,
        pillKey: rule.pillKey,
        confidence: rule.confidence,
        actionId: rule.actionId,
        suggestedPill: rule.suggestedPill,
        rootCauseHint: rule.rootCauseHint,
        requiresRemediation: rule.requiresRemediation
      });
    }
  }

  // 4. Stage 2: Multi-Line History Disambiguation & Conflict Arbitration
  const disambiguated = disambiguateWithHistory(matches, safeLine, sanitizeHistory(history));
  let bestMatch = disambiguated || (matches.length > 0 ? matches[0] : null);

  // 5. Stage 3: Out-of-Scope (OOS) / Normal Information Fallback (T1.12.5)
  if (!bestMatch) {
    const isNormalProgress = /downloading|extracting|configuring|installed|verified|checking|progress/i.test(safeLine);
    return {
      category: BACKWARDS_CATEGORIES.GENERAL_INFO,
      canonicalCategory: CANONICAL_CATEGORIES.UNKNOWN_NORMAL,
      confidence: isNormalProgress ? 0.85 : 0.70,
      requiresRemediation: false
    };
  }

  // 6. Stage 4: Localization & Pill Packaging. The pill (label + action) and the localized root
  //    cause come from one catalog entry, so the label always names what the button really does.
  //    A rule may select its own entry (pillKey); cascades fall back to the canonical category.
  const pillKey = (typeof bestMatch.pillKey === 'string' && bestMatch.pillKey) || bestMatch.canonicalCategory;
  const pillDetails = getRemediationPill(pillKey, normalizePillLang(opts.lang));
  let finalPill = bestMatch.suggestedPill;
  let finalActionId = bestMatch.actionId;
  let finalRootCause = bestMatch.rootCauseHint;

  if (pillDetails) {
    finalPill = pillDetails.label || finalPill;
    finalActionId = pillDetails.actionId || finalActionId;
    finalRootCause = pillDetails.rootCause || finalRootCause;
  }

  return {
    category: bestMatch.category,
    canonicalCategory: bestMatch.canonicalCategory,
    confidence: bestMatch.confidence,
    suggestedPill: finalPill,
    actionId: finalActionId,
    rootCauseHint: finalRootCause,
    requiresRemediation: bestMatch.requiresRemediation !== false
  };
}

/**
 * Stateful stream classifier for live log monitoring.
 */
class DecisionModel {
  constructor(maxHistory = 10, options = {}) {
    this.maxHistory = maxHistory;
    this.options = options || {};
    this.historyBuffer = [];
  }

  processLine(line) {
    const result = diagnoseLogEntry(line, this.historyBuffer, this.options);
    this.historyBuffer.push(line);
    if (this.historyBuffer.length > this.maxHistory) {
      this.historyBuffer.shift();
    }
    return result;
  }

  reset() {
    this.historyBuffer = [];
  }
}

module.exports = {
  diagnoseLogEntry,
  DecisionModel,
  ...require('./categories'),
  ...require('./remediation-pills'),
  ...require('./rules'),
  ...require('./context-analyzer')
};
