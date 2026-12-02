'use strict';

/**
 * src/decision/rules.js — Pre-compiled linear regex rules and token scanning
 *
 * Every rule must require the context of a FAILURE, never a bare word. The previous rules fired on
 * `SHA-256` («Целостность подтверждена (SHA-256)», «SHA-256 fail-closed»), on `lock` (`--locked`,
 * `package-lock.json`, `Cargo.lock`), on `network` and on `cargo`/`pikepdf` in successful build and
 * install lines, so a healthy installation produced «fix it» cards (audit W3-09 / W4-06). Russian
 * Windows and the installer's own scripts print failures in Russian — those phrases are matched too
 * (audit W3-16). JS `\b` is ASCII-only, so Cyrillic alternatives are never wrapped in `\b…\b`.
 */

const { CANONICAL_CATEGORIES, BACKWARDS_CATEGORIES } = require('./categories');

const MAX_SCAN_CHARS = 4000;

// Window anchor for very long lines: the first failure marker (ASCII words with \b, Cyrillic without).
const SCAN_ANCHOR_RE = /\b(?:EBUSY|EACCES|EPERM|ETIMEDOUT|ECONNRESET|ECONNREFUSED|ENOTFOUND|EAI_AGAIN|locked|error|fail(?:ed|ure)?|timeout|quarantine|AppTranslocation|spctl|rejected|cargo|rustc|mismatch|denied|UnicodeEncodeError)\b|ОШИБКА|НЕ СОВПАЛ|не удалось|отказано в доступе|занят другим процессом|СКРЕПКА НЕ ЗАРАБОТАЕТ/i;

/**
 * Sanitizes and bounds input lines to prevent catastrophic regex backtracking (ReDoS defense).
 * Bounds evaluation window strictly to 4,000 characters around the first failure marker.
 * @param {*} line
 * @returns {string}
 */
function sanitizeLineForScan(line) {
  if (typeof line !== 'string') return '';
  const stripped = line.replace(/[\u200B-\u200D\uFEFF]/g, '');
  if (stripped.length <= MAX_SCAN_CHARS) return stripped;
  const match = stripped.search(SCAN_ANCHOR_RE);
  if (match >= 0) {
    const start = Math.max(0, match - MAX_SCAN_CHARS / 2);
    return stripped.slice(start, start + MAX_SCAN_CHARS);
  }
  return stripped.slice(0, MAX_SCAN_CHARS);
}

/**
 * Ordered list of diagnostic classification rules.
 * All regexes are linear: bounded `[^\r\n]{0,N}` gaps instead of `.*`, no nested quantifiers.
 * `pillKey` (optional) selects a remediation pill other than the canonical category's one.
 */
const RULES = Object.freeze([
  // 1. Python venv / file locks (Windows). No bare `lock`: `--locked`, `package-lock.json`,
  //    `Cargo.lock`, `uv.lock`, `yarn.lock`, `pnpm-lock.yaml` are normal output.
  {
    category: BACKWARDS_CATEGORIES.PYTHON_LOCK,
    canonicalCategory: CANONICAL_CATEGORIES.FILE_LOCK,
    re: /\bEBUSY\b|resource busy or locked|sharing violation|0x80070020|-2147024864|being used by another process|file is being used|PermissionError:\s*\[WinError 32\]|error:\s*failed to remove[^\r\n]{0,80}\.venv|\b(?:file|files|venv|directory|folder|resource)\s+(?:is\s+|are\s+)?locked\b|Resource temporarily unavailable[^\r\n]{0,200}venv|cannot access[^\r\n]{0,200}venv|NodeService[^\r\n]{0,200}\blocked\b|процесс не может получить доступ к файлу|занят другим процессом|используется другим процессом/i,
    confidence: 0.98,
    actionId: 'release_file_lock',
    suggestedPill: 'Разблокировать Python venv',
    rootCauseHint: 'Файлы виртуального окружения или исполняемые файлы заблокированы фоновым процессом (VS Code / антивирус).',
    requiresRemediation: true,
    platform: 'win32'
  },
  // 2. macOS quarantine / AppTranslocation of the installer itself. No bare `quarantine` word
  //    (the uninstall «quarantine» folders and informational lines mention it).
  {
    category: BACKWARDS_CATEGORIES.GATEKEEPER_QUARANTINE,
    canonicalCategory: CANONICAL_CATEGORIES.QUARANTINE_GATEKEEPER,
    re: /com\.apple\.quarantine(?![^\r\n]{0,40}(?:removed|cleared|снят|удалён|удален))|\bAppTranslocation\b/i,
    confidence: 0.96,
    actionId: 'mac_gatekeeper_selfheal',
    suggestedPill: 'Исправить Gatekeeper',
    rootCauseHint: 'macOS Gatekeeper поместил приложение в карантин AppTranslocation; требуется снятие атрибута карантина.',
    requiresRemediation: true,
    platform: 'darwin'
  },
  // 3. macOS could not verify the signature of a program being INSTALLED (Cursor, Handy…): a retry
  //    after switching network/VPN — never the self-heal of our own DMG (audit W4-03).
  {
    category: BACKWARDS_CATEGORIES.GATEKEEPER_QUARANTINE,
    canonicalCategory: CANONICAL_CATEGORIES.QUARANTINE_GATEKEEPER,
    pillKey: 'signature_check',
    re: /\bspctl\b[^\r\n]{0,200}\brejected\b|\bnot notarized\b|Gatekeeper[^\r\n]{0,80}(?:\bblock|\breject|\bdenied|отклон|заблок)|code signature[^\r\n]{0,80}(?:invalid|not valid|failed|missing)|подпись\/нотаризац[^\r\n]{0,60}не подтвержден/i,
    confidence: 0.94,
    actionId: 'retry_step',
    suggestedPill: 'Повторить шаг',
    rootCauseHint: 'macOS не смогла подтвердить подпись устанавливаемой программы — чаще всего серверы Apple недоступны из этой сети.',
    requiresRemediation: true,
    platform: 'darwin'
  },
  // 4. Network outage & timeouts: concrete failure codes and phrases only (no bare `network`).
  {
    category: BACKWARDS_CATEGORIES.NETWORK_FAILURE,
    canonicalCategory: CANONICAL_CATEGORIES.NETWORK_TIMEOUT,
    re: /\b(?:ETIMEDOUT|ECONNRESET|ECONNREFUSED|ENOTFOUND|EAI_AGAIN|ESOCKETTIMEDOUT|ERR_SOCKET_TIMEOUT|ENETUNREACH|EHOSTUNREACH|SSL_ERROR(?:_[A-Z_]+)?)\b|\bgetaddrinfo\b|Could not resolve host|Temporary failure in name resolution|TLS handshake[^\r\n]{0,40}(?:timeout|timed out|fail|error)|failed to connect|fetch failed|network is unreachable|Operation timed out|сеть оборвалась|не удалось подключиться|превышено время ожидания|соединение (?:разорвано|сброшено)/i,
    confidence: 0.92,
    actionId: 'switch_to_offline_mode',
    suggestedPill: 'Повторить скачивание',
    rootCauseHint: 'Сетевое соединение прервалось по таймауту или сервер недоступен.',
    requiresRemediation: true
  },
  // 5. Missing compilers & binary dependencies: the tool name must stand next to an error marker
  //    («Successfully installed pikepdf-…» and a successful `"cargo" "rustc" … "--locked"` call are
  //    not failures).
  {
    category: BACKWARDS_CATEGORIES.MISSING_BINARY,
    canonicalCategory: CANONICAL_CATEGORIES.DEPENDENCY_MISSING,
    re: /(?:\berror\b|\bfailed\b|not found|\bmissing\b|exited with code|could not compile|No matching distribution)[^\r\n]{0,120}\b(?:cargo|rustc|PYO3_PYTHON|VCRUNTIME140|MSVCP140|xcode-select|pikepdf|qpdf|maturin|setuptools[-_]rust)\b|\b(?:cargo|rustc|pikepdf|qpdf|VCRUNTIME140|MSVCP140|xcode-select)\b[^\r\n]{0,120}(?:\berror\b|\bfailed\b|not found|\bmissing\b|exited with code)|error:\s*(?:failed to run custom build command|could not compile)|compiler missing|no prebuilt binary|No matching distribution found|Microsoft Visual C\+\+ 14\.0 or greater is required|СКРЕПКА НЕ ЗАРАБОТАЕТ/i,
    confidence: 0.99,
    actionId: 'request_binary_build',
    suggestedPill: 'Повторить шаг',
    rootCauseHint: 'В операционной системе отсутствует системный компилятор C++/Rust или системный рантайм.',
    requiresRemediation: true
  },
  // 6. Checksum integrity mismatch: a real failed verification only — «Целостность подтверждена
  //    (SHA-256)» and «SHA-256 fail-closed» are healthy lines.
  {
    category: BACKWARDS_CATEGORIES.INTEGRITY_ERROR,
    canonicalCategory: CANONICAL_CATEGORIES.INTEGRITY_ERROR,
    re: /НЕ СОВПАЛ SHA-256|нет записи для|hash mismatch|sha-?256(?![^\r\n]{0,40}\b0\s+errors?\b)[^\r\n]{0,40}(?:mismatch|failed|invalid|(?<!\b0\s)error\b)|integrity (?:check failed|error)|\bEINTEGRITY\b|хэш не совпал|контрольная сумма[^\r\n]{0,40}не совпал|манифест целостности не найден/i,
    confidence: 0.97,
    actionId: 'verify_checksums',
    suggestedPill: 'Повторить шаг',
    rootCauseHint: 'Контрольная сумма файла не совпала с эталоном — установщик намеренно не запускает такой файл.',
    requiresRemediation: true
  },
  // 7. Harness configuration / API key missing
  {
    category: BACKWARDS_CATEGORIES.CONFIGURATION_ERROR,
    canonicalCategory: CANONICAL_CATEGORIES.CONFIGURATION_ERROR,
    re: /without DEEPSEEK_API_KEY|without KIMI_API_KEY|missing API key|API key not found/i,
    confidence: 0.88,
    actionId: 'open_settings',
    suggestedPill: 'Настроить API-ключ',
    rootCauseHint: 'Конфигурация харнесса не содержит обязательного API ключа или параметров.',
    requiresRemediation: true
  },
  // 8. Non-ASCII profile path. A bare `'charmap' codec can't encode` / UnicodeEncodeError is the
  //    encoding of redirected OUTPUT (see scripts/windows/config.ps1), not a Cyrillic path: path
  //    context is required.
  {
    category: BACKWARDS_CATEGORIES.PATH_ENCODING,
    canonicalCategory: CANONICAL_CATEGORIES.PATH_ENCODING,
    re: /Non-ASCII characters in path|non-ascii path|path contains non-ascii|(?:UnicodeEncodeError|UnicodeDecodeError|codec can't (?:en|de)code|cannot decode byte)[^\r\n]{0,200}(?:\bpath\b|Users[\\/]+[^\x00-\x7F])|кириллиц[^\r\n]{0,40}в пути|путь пользователя содержит/i,
    confidence: 0.95,
    actionId: 'retry_with_linksafe',
    suggestedPill: 'Повторить шаг',
    rootCauseHint: 'Путь к профилю пользователя содержит кириллицу или пробелы, а часть инструментов с такими путями работает с ошибками.',
    requiresRemediation: true
  },
  // 9. Filesystem permission denied. 0xC0000005 / 3221225477 is an access VIOLATION (usually an
  //    antivirus killing the process), not missing rights — src/failure-explain.js explains it.
  {
    category: BACKWARDS_CATEGORIES.PERMISSION_DENIED,
    canonicalCategory: CANONICAL_CATEGORIES.PERMISSION_DENIED,
    re: /\b(?:EACCES|EPERM|UnauthorizedAccess(?:Exception)?|0x80070005)\b|-2147024891\b|Access (?:is|to the path[^\r\n]{0,200}is) denied|Permission denied|Operation not permitted|requires elevation|отказано в доступе|доступ запрещ[её]н/i,
    confidence: 0.92,
    actionId: 'request_elevation',
    suggestedPill: 'Повторить шаг',
    rootCauseHint: 'Отказано в доступе к файлу или папке: чаще всего файл держит антивирус или открытая программа.',
    requiresRemediation: true
  }
]);

module.exports = {
  RULES,
  MAX_SCAN_CHARS,
  sanitizeLineForScan
};
