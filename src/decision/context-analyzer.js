'use strict';

/**
 * src/decision/context-analyzer.js — Multi-line cascade reasoning & history disambiguation
 */

const { CANONICAL_CATEGORIES, BACKWARDS_CATEGORIES } = require('./categories');
const { RULES } = require('./rules');

const CATEGORY_PRIORITIES = Object.freeze({
  [CANONICAL_CATEGORIES.FILE_LOCK]: 90,
  [CANONICAL_CATEGORIES.QUARANTINE_GATEKEEPER]: 85,
  [CANONICAL_CATEGORIES.PERMISSION_DENIED]: 80,
  [CANONICAL_CATEGORIES.INTEGRITY_ERROR]: 75,
  [CANONICAL_CATEGORIES.DEPENDENCY_MISSING]: 70,
  [CANONICAL_CATEGORIES.PATH_ENCODING]: 65,
  [CANONICAL_CATEGORIES.CONFIGURATION_ERROR]: 60,
  [CANONICAL_CATEGORIES.NETWORK_TIMEOUT]: 50,
  [CANONICAL_CATEGORIES.UNKNOWN_NORMAL]: 10
});

const CASCADE_RULES = Object.freeze([
  {
    // Secondary file not found preceded by network drop
    linePattern: /ENOENT|no such file or directory|failed to open|file not found/i,
    historyPattern: /ETIMEDOUT|ECONNRESET|ECONNREFUSED|ENOTFOUND|fetch failed|Could not resolve/i,
    resolveCategory: BACKWARDS_CATEGORIES.NETWORK_FAILURE,
    resolveCanonical: CANONICAL_CATEGORIES.NETWORK_TIMEOUT,
    boostConfidence: 0.93,
    rootCauseHint: 'Файл не найден, так как предшествующая загрузка по сети прервалась по таймауту.'
  },
  {
    // Command spawn failure preceded by non-ASCII / Cyrillic path
    linePattern: /Command failed|spawn[^\r\n]{0,200}failed|exit code 1\b|failed to execute/i,
    historyPattern: /UnicodeEncodeError|Non-ASCII|cannot decode byte/i,
    resolveCategory: BACKWARDS_CATEGORIES.PATH_ENCODING,
    resolveCanonical: CANONICAL_CATEGORIES.PATH_ENCODING,
    boostConfidence: 0.96,
    rootCauseHint: 'Сбой вызова команды вызван наличием кириллических символов в пути к профилю.'
  },
  {
    // Missing directory/vendor preceded by macOS AppTranslocation
    linePattern: /No such file or directory[^\r\n]{0,200}vendor|cannot find[^\r\n]{0,200}vendor/i,
    historyPattern: /AppTranslocation|com\.apple\.quarantine/i,
    resolveCategory: BACKWARDS_CATEGORIES.GATEKEEPER_QUARANTINE,
    resolveCanonical: CANONICAL_CATEGORIES.QUARANTINE_GATEKEEPER,
    boostConfidence: 0.97,
    rootCauseHint: 'Отсутствие каталога vendor вызвано изоляцией DMG в режиме macOS AppTranslocation.'
  },
  {
    // Access denied preceded by active editor lock
    linePattern: /EACCES|permission denied|Access is denied/i,
    historyPattern: /Code\.exe|VS Code|Cursor|NodeService[^\r\n]{0,200}locked|venv\\Scripts/i,
    resolveCategory: BACKWARDS_CATEGORIES.PYTHON_LOCK,
    resolveCanonical: CANONICAL_CATEGORIES.FILE_LOCK,
    boostConfidence: 0.98,
    rootCauseHint: 'Ошибка доступа вызвана блокировкой venv фоновым процессом редактора (VS Code).'
  }
]);

/**
 * Disambiguates an ambiguous match or cascade failure using sliding window of recent history
 * and generalized multi-match conflict arbitration.
 */
function disambiguateWithHistory(currentMatchOrMatches, line = '', history = []) {
  const lineStr = String(line || '');

  // 1. Gather all candidates matching the line
  let candidates = [];
  if (Array.isArray(currentMatchOrMatches)) {
    candidates = [...currentMatchOrMatches];
  } else if (currentMatchOrMatches && typeof currentMatchOrMatches === 'object') {
    candidates = [currentMatchOrMatches];
  } else {
    for (const rule of RULES) {
      if (rule.re.test(lineStr)) {
        candidates.push({
          category: rule.category,
          canonicalCategory: rule.canonicalCategory,
          confidence: rule.confidence,
          actionId: rule.actionId,
          suggestedPill: rule.suggestedPill,
          rootCauseHint: rule.rootCauseHint,
          requiresRemediation: rule.requiresRemediation
        });
      }
    }
  }

  // 2. Cascade history checks if history is present
  const hasHistory = Array.isArray(history) && history.length > 0;
  const recentHistory = hasHistory ? history.slice(-10) : [];
  const historyText = recentHistory.join('\n');

  if (hasHistory) {
    for (const rule of CASCADE_RULES) {
      if (rule.linePattern.test(lineStr) && rule.historyPattern.test(historyText)) {
        return {
          category: rule.resolveCategory,
          canonicalCategory: rule.resolveCanonical,
          confidence: Math.max(candidates[0] ? candidates[0].confidence : 0.7, rule.boostConfidence),
          actionId: candidates[0] ? candidates[0].actionId : undefined,
          suggestedPill: candidates[0] ? candidates[0].suggestedPill : undefined,
          rootCauseHint: rule.rootCauseHint,
          requiresRemediation: true,
          cascadeDetected: true
        };
      }
    }

    // Contextual conflict resolution when line mentions multiple failure modes
    const hasNetworkSignal = /\b(network|connect|download|fetch|curl|timeout|etimedout)\b/i.test(lineStr);
    const hasLockSignal = /\block(?:ed|ing)?\b|ebusy/i.test(lineStr);

    if (hasNetworkSignal && hasLockSignal) {
      const hasDownloadInHistory = /download|fetch|curl|http|cdn|socket/i.test(historyText);
      const hasInstallInHistory = /pip|npm|uv|venv|extract|wheel/i.test(historyText);

      if (hasDownloadInHistory && !hasInstallInHistory) {
        return {
          category: BACKWARDS_CATEGORIES.NETWORK_FAILURE,
          canonicalCategory: CANONICAL_CATEGORIES.NETWORK_TIMEOUT,
          confidence: 0.88,
          actionId: 'switch_to_offline_mode',
          suggestedPill: 'Перейти в офлайн-режим',
          rootCauseHint: 'Сетевое соединение прервано.',
          requiresRemediation: true
        };
      }

      if (hasInstallInHistory) {
        return {
          category: BACKWARDS_CATEGORIES.PYTHON_LOCK,
          canonicalCategory: CANONICAL_CATEGORIES.FILE_LOCK,
          confidence: 0.88,
          actionId: 'release_file_lock',
          suggestedPill: 'Разблокировать Python venv',
          rootCauseHint: 'Файлы виртуального окружения заблокированы фоновым процессом.',
          requiresRemediation: true
        };
      }
    }
  }

  // 3. Generalized conflict arbitration when multiple rules/signals trigger
  if (candidates.length > 1) {
    // Sort candidates by priority: execution-blocking issues take precedence
    candidates.sort((a, b) => {
      const prioA = CATEGORY_PRIORITIES[a.canonicalCategory] || 50;
      const prioB = CATEGORY_PRIORITIES[b.canonicalCategory] || 50;
      return prioB - prioA;
    });

    const winner = candidates[0];
    const arbitratedConfidence = Number(Math.min(0.92, Math.max(0.85, (winner.confidence || 0.9) * 0.95)).toFixed(2));

    return {
      category: winner.category,
      canonicalCategory: winner.canonicalCategory,
      pillKey: winner.pillKey,
      confidence: arbitratedConfidence,
      actionId: winner.actionId,
      suggestedPill: winner.suggestedPill,
      rootCauseHint: winner.rootCauseHint,
      requiresRemediation: winner.requiresRemediation
    };
  }

  if (candidates.length === 1) {
    return candidates[0];
  }

  return null;
}

module.exports = {
  CASCADE_RULES,
  CATEGORY_PRIORITIES,
  disambiguateWithHistory
};
