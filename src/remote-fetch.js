'use strict';
/*
 * remote-fetch.js — докачка «тяжёлых» компонентов из CDN во время установки.
 *
 * Модель Ninite: установщик несёт тонкую офлайн-базу (vendor/), а крупные
 * рантаймы (uv, ffmpeg, браузеры…) НЕ вшиты в exe/dmg — они докачиваются из
 * облака (Reg.ru S3, позже + Cloudflare R2) только если пользователь выбрал
 * соответствующий компонент. Так дистрибутив остаётся лёгким, а «полный стек»
 * доступен по требованию.
 *
 * Этот модуль ЧИСТЫЙ (без electron) — его можно юнит-тестировать напрямую
 * (см. test/run-tests.js). main.js вызывает fetchRemote() ВНУТРИ обработчика
 * run-component: докачка+проверка+распаковка+запуск идут одной атомарной
 * операцией в main-процессе (renderer не может вклиниться между шагами).
 *
 * ═══ МОДЕЛЬ УГРОЗ (round-2, архитектурная) ═══
 * Установщик работает с ПОВЫШЕННЫМИ правами (Win: requireAdministrator) и
 * ЗАПУСКАЕТ бинари, которые сам скачал. Главный класс атаки — TOCTOU процессом
 * ТОГО ЖЕ пользователя (medium integrity): он не может elevate, но может писать
 * в user-writable каталоги (%LOCALAPPDATA%…) и подменять файл между «проверил» и
 * «запустил». Поэтому НИЧЕГО, что elevated-процесс проверяет и запускает, не
 * должно жить в каталоге, куда способен писать обычный процесс пользователя.
 *
 * ГЛАВНЫЙ ГЕЙТ ЦЕЛОСТНОСТИ — sha256-пиннинг (обязателен, безусловен): скачанное
 * сверяется с зашитым в реестр sha; не совпало → не публикуется и не запускается.
 * Именно он закрывает РЕАЛЬНЫЕ угрозы (компрометация CDN, MITM, повреждение). Всё
 * остальное ниже — DEFENSE-IN-DEPTH ПОВЕРХ пиннинга, а НЕ единственная защита.
 * ADMIN-OWNED STAGING (Win) — best-effort сужение остаточного TOCTOU-окна поверх
 * sha-гейта; на POSIX изоляция от процессов ТОГО ЖЕ юзера без root недостижима
 * (best-effort). Остаточный вектор (portable-exe с админ-правами, распакованный в
 * %TEMP% и запускаемый оттуда) владелец принял осознанно — см. THREAT-MODEL.md.
 *
 * Архитектурные гарантии (defense-in-depth поверх sha-пиннинга):
 *   • ADMIN-OWNED STAGING (Win): кэш/распаковка/запуск живут в СВЕЖЕМ random-leaf
 *     каталоге под %ProgramData%, рождённом АТОМАРНО с owner=Administrators + DACL
 *     {SYSTEM (*S-1-5-18), Administrators (*S-1-5-32-544)}, protection on, БЕЗ
 *     user-SID — одной операцией [IO.Directory]::CreateDirectory($dir,$sd) в
 *     PS-примитиве New-HmSecureStagingDir (main.js winMakeSecureDir). remote-fetch
 *     только ПРОВЕРЯЕТ (SID-based, локаль-независимо); каталог не рождён/не прошёл
 *     проверку → компонент НЕ ставится (fail-closed). Node create-then-icacls
 *     ЗАПРЕЩЁН — оставлял бы окно наследования ProgramData (owner/DACL-window +
 *     ZIP-TOCTOU на пред-созданный/удержанный <remoteId>.zip).
 *     mac/linux: uv-флоу неэлевейтед end-to-end (юзер копирует в ~/.local/bin и
 *     запускает под своим токеном) — эскалации нет; каталог 700 + проверка
 *     владельца best-effort. Полная изоляция от процессов ТОГО ЖЕ юзера без root
 *     на POSIX недостижима (нет integrity levels) — задокументировано.
 *   • HELD-FD: скачивание идёт в ОДИН удерживаемый дескриптор (O_EXCL), sha
 *     считается ПОТОКОВО по мере записи в этот же fd — никаких переоткрытий по
 *     имени между download и hash (окно подмены закрыто и под FIX-A, и в целом).
 *   • FRESH EXTRACTION fail-closed: старые unpacked-* удаляются; НЕ удалились →
 *     стоп (не продолжаем в старом каталоге). Распаковка в НОВЫЙ случайный
 *     каталог и публикация атомарным rename только при полном успехе.
 *   • RUN-FROM-PROTECTED: install-скрипт запускает бинарь ИЗ защищённого кэша
 *     (см. scripts/windows/uv.ps1 и scripts/macos/uv.sh), а user-writable копию
 *     под elevated-токеном НЕ исполняет.
 *   • sha256 ОБЯЗАТЕЛЕН и валиден (64-hex), сравнение БЕЗУСЛОВНОЕ (нет sha →
 *     не качаем и не запускаем).
 *   • Системные бинари (powershell/unzip/ditto…) — по АБСОЛЮТНЫМ путям из
 *     ВАЛИДИРОВАННОГО System32 (не из %SystemRoot% env, который можно подменить
 *     в crafted launch env); powershell не найден → fail-closed, без короткого
 *     имени. Очищенный env (trustedEnv) на всех системных спавнах.
 *   • только HTTPS (без http-downgrade), анти-SSRF (canonical IPv4/IPv6, включая
 *     mapped/NAT64), пиннинг всего проверенного DNS-снапшота (анти-rebinding,
 *     dual-stack-friendly), АБСОЛЮТНЫЙ дедлайн стартует ДО connect/DNS + контроль
 *     минимальной скорости + жёсткий size-cap.
 *
 * Только Node stdlib: https, crypto, fs, path, dns, net, child_process, url.
 */
const https = require('https');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const dns = require('dns');
const net = require('net');
const { spawnSync } = require('child_process');
const { URL } = require('url');

const CONNECT_TIMEOUT = 20000;             // ms на установление соединения/заголовки
const PROBE_DEADLINE = 8000;               // ms абсолютный дедлайн на пробинг зеркала
const DOWNLOAD_DEADLINE = 20 * 60 * 1000;  // ms абсолютный дедлайн на скачивание
const STALL_WINDOW = 20000;                // ms окно контроля минимальной скорости
const STALL_MIN_BYTES = 1024;              // байт за окно; меньше → соединение мёртвое
const WATCH_TICK = 2000;                   // ms период watchdog-тика
const MAX_SUB_ATTEMPTS = 4;                // сколько раз докачивать в рамках одного зеркала
const MAX_REDIRECTS = 6;
const USER_AGENT = 'hamidun-setup';
const SHA_RE = /^[0-9a-f]{64}$/;

// Транспорт (openStream) свапается ТОЛЬКО в юнит-тестах через __setOpenStreamImpl,
// чтобы детерминированно прогонять resume-ветки против локального http-сервера,
// не ослабляя боевые гейты (https-only/анти-SSRF живут в реальном openStream).
// В test-mode (транспорт подменён) fetchRemote пропускает Windows-ACL-гейт —
// подменить openStreamImpl атакующий не может (это in-proc переменная модуля).
let openStreamImpl = null;

// ---- утилиты --------------------------------------------------------

// Пригодный к скачиванию URL: ТОЛЬКО https, без плейсхолдеров ('<r2>', PLACEHOLDER…).
// R2-зеркало пока заглушка — оно должно молча отсекаться, а не падать сеть.
function isFetchableUrl(u) {
  if (typeof u !== 'string' || !u) return false;
  if (/[<>\s]/.test(u)) return false;
  if (/PLACEHOLDER/i.test(u)) return false;
  return /^https:\/\/[^/]+\/.+/.test(u); // только https (никакого http-downgrade)
}

function hostOf(u) { try { return new URL(u).host; } catch (e) { return u; } }
function fmtMB(n) { return (Number(n || 0) / (1024 * 1024)).toFixed(1) + ' МБ'; }
function trimOut(r) { return String(((r && (r.stderr || r.stdout)) || '') + '').trim(); }

// Выбрать запись реестра по remoteId с учётом платформы: сначала точное
// совпадение platform === текущая, затем платформо-независимая запись.
function pickEntry(registry, remoteId, platform) {
  const list = (registry && registry.components) || [];
  platform = platform || process.platform;
  let m = list.find((e) => e && e.remoteId === remoteId && e.platform === platform);
  if (!m) m = list.find((e) => e && e.remoteId === remoteId && !e.platform);
  return m || null;
}

// Потоковый SHA-256 файла (hex, lower). Возвращает '' при ошибке чтения.
// Используется ТОЛЬКО для cache-hit (файл в admin-owned кэше — подмена по имени
// исключена FIX-A). Свежескачанное хешируется ПОТОКОВО в held-fd (см. downloadToFd).
function sha256File(file) {
  return new Promise((resolve) => {
    try {
      const h = crypto.createHash('sha256');
      const s = fs.createReadStream(file);
      s.on('error', () => resolve(''));
      s.on('data', (c) => h.update(c));
      s.on('end', () => resolve(h.digest('hex').toLowerCase()));
    } catch (e) { resolve(''); }
  });
}

// ---- безопасность путей/каталогов -----------------------------------

function safeLstat(p) { try { return fs.lstatSync(p); } catch (e) { return null; } }

// Обычный файл, НЕ симлинк (reparse-point на Windows lstat тоже помечает симлинком).
function safeIsFile(p) {
  const st = safeLstat(p);
  return !!(st && st.isFile() && !st.isSymbolicLink());
}

// Каталог — настоящий каталог (не симлинк/junction); на POSIX best-effort owner+700.
function ensureSafeDir(dir) {
  const st = safeLstat(dir);
  if (!st) return { ok: false, error: 'кэш-каталог недоступен: ' + dir };
  if (st.isSymbolicLink()) return { ok: false, error: 'кэш-каталог — символическая ссылка (отклонено): ' + dir };
  if (!st.isDirectory()) return { ok: false, error: 'кэш-путь не является каталогом: ' + dir };
  if (process.platform !== 'win32') {
    try {
      if (typeof process.getuid === 'function' && st.uid !== process.getuid()) {
        return { ok: false, error: 'кэш-каталог принадлежит другому пользователю: ' + dir };
      }
      fs.chmodSync(dir, 0o700);
    } catch (e) { /* best-effort */ }
  }
  return { ok: true };
}

// ---- доверенные системные бинари / очищенный env (анти-PATH/ENV-hijack) ----

// Валидированный корень Windows: НЕ доверяем %SystemRoot%/%windir% env вслепую
// (crafted launch env может их подменить). Берём известный дефолт C:\Windows, а
// env-значение — только если пройдёт ту же проверку.
// #6: existsSync() проходит и для КАТАЛОГА/reparse-point с именем kernel32.dll, и
// junction на месте System32 увёл бы нас в чужой каталог. Поэтому проверяем КАЖДЫЙ
// сегмент (root, System32) как НАСТОЯЩИЙ каталог (не symlink/junction/reparse — на
// Windows Node помечает reparse как isSymbolicLink()), а kernel32.dll — как ОБЫЧНЫЙ
// ФАЙЛ (не dir, не symlink). Любой reparse-компонент → кандидат отвергается.
function winSystemRoot() {
  const cands = ['C:\\Windows'];
  const envr = process.env.SystemRoot || process.env.windir;
  if (envr && cands.indexOf(envr) === -1) cands.push(envr);
  for (const r of cands) {
    try {
      const rst = fs.lstatSync(r);
      if (!rst.isDirectory() || rst.isSymbolicLink()) continue;      // root — не reparse
      const s32 = path.join(r, 'System32');
      const sst = fs.lstatSync(s32);
      if (!sst.isDirectory() || sst.isSymbolicLink()) continue;      // System32 — не reparse
      const k = path.join(s32, 'kernel32.dll');
      const kst = fs.lstatSync(k);
      if (kst.isFile() && !kst.isSymbolicLink()) return r;           // обычный ФАЙЛ, не symlink
    } catch (e) { /* ignore — кандидат недоступен/некорректен */ }
  }
  return null;
}

function winSystem32() { const r = winSystemRoot(); return r ? path.join(r, 'System32') : null; }

// Абсолютный путь к системному бинарю из ВАЛИДИРОВАННОГО System32 (или null).
function sysBin(name) { const s = winSystem32(); return s ? path.join(s, name) : null; }

// Абсолютный powershell.exe из System32 — fail-closed: не найден → null (НИКАКОГО
// fallback в короткое имя 'powershell.exe', иначе PATH-hijack воскресает).
function winPowershellPath() {
  const s = winSystem32();
  if (!s) return null;
  const p = path.join(s, 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  try { if (fs.existsSync(p)) return p; } catch (e) { /* ignore */ }
  return null;
}

// powershell.exe пишет stdout/stderr в КОДОВОЙ СТРАНИЦЕ КОНСОЛИ (обычно CP866 на
// ru-RU Windows), а НЕ в UTF-8 — даже когда вывод перенаправлен в pipe (тот же
// класс дефекта уже закрыт в main.js для tasklist.exe примитивом decodeConsole).
// unpackZip читал этот вывод как 'utf8' — любая кириллица в тексте исключения
// .NET (локализованные сообщения) или в пути превращалась в кракозябры прямо в
// сообщении об ошибке, которое видит пользователь. Кодовую страницу определяем
// один раз за процесс через chcp.com (тот же бинарь, что и в main.js).
let _consoleCp;
function consoleCodePage() {
  if (_consoleCp !== undefined) return _consoleCp;
  _consoleCp = 0;
  try {
    const chcp = sysBin('chcp.com');
    if (chcp) {
      const r = spawnSync(chcp, [], { encoding: 'latin1', windowsHide: true, timeout: 8000 });
      const m = String(r.stdout || '').match(/(\d{3,5})/);
      if (m) _consoleCp = parseInt(m[1], 10) || 0;
    }
  } catch (e) { /* не определили — ниже честный фолбэк */ }
  return _consoleCp;
}
const _CP_LABELS = {
  65001: 'utf-8', 866: 'ibm866', 1251: 'windows-1251', 1252: 'windows-1252',
  437: null, 850: null, 852: null,   // DOS-страницы без WHATWG-имени → ASCII-путь
};
let _consoleDecoder;
function decodeConsole(buf) {
  if (!buf) return '';
  if (_consoleDecoder === undefined) {
    _consoleDecoder = null;
    const cp = consoleCodePage();
    const tries = [];
    if (_CP_LABELS[cp]) tries.push(_CP_LABELS[cp]);
    tries.push('cp' + cp, 'ibm' + cp, 'windows-' + cp);
    for (const label of tries) {
      try { _consoleDecoder = new TextDecoder(label); break; } catch (e) { /* следующий */ }
    }
  }
  if (_consoleDecoder) { try { return _consoleDecoder.decode(buf); } catch (e) { /* ниже */ } }
  return Buffer.isBuffer(buf) ? buf.toString('latin1') : String(buf);
}

// Каталог ProgramData на системном диске (admin-owned корень для staging).
// Диск берём из валидированного System32, а НЕ из %ProgramData% env (анти-spoof).
function winProgramData() {
  const root = winSystemRoot();
  const drive = root ? (path.parse(root).root || 'C:\\') : 'C:\\';
  return path.join(drive, 'ProgramData');
}

// Минимальный env для дочерних системных бинарей: только системные каталоги в
// PATH, чтобы powershell/unzip/ditto не подхватили подложенный бинарь.
function trustedEnv() {
  if (process.platform === 'win32') {
    const root = winSystemRoot() || 'C:\\Windows';
    const s32 = path.join(root, 'System32');
    const p = [s32, root, path.join(s32, 'WindowsPowerShell', 'v1.0')].join(';');
    return {
      SystemRoot: root, windir: root, PATH: p, Path: p,
      // PSModulePath задаём ЯВНО. Унаследованный ломает всё дважды:
      //  * запуск из окружения PowerShell 7 (терминал pwsh) подсовывает 5.1 модули из
      //    ...\PowerShell\7\Modules — .NET Core-сборки, которые 5.1 загрузить не может,
      //    и любой cmdlet из Microsoft.PowerShell.Security (Get-Acl) падает. Проверка
      //    защищённости каталога возвращала бы false на ИСПРАВНОМ каталоге, и докачка
      //    умирала бы «по соображениям безопасности»;
      //  * PSModulePath пишется medium-малварью того же юзера (HKCU\Environment) —
      //    штатный вектор module-hijack в elevated-процессе.
      PSModulePath: path.join(s32, 'WindowsPowerShell', 'v1.0', 'Modules'),
      TEMP: process.env.TEMP || process.env.TMP || '',
      TMP: process.env.TMP || process.env.TEMP || ''
    };
  }
  return { PATH: '/usr/bin:/bin:/usr/sbin:/sbin' };
}

// ---- Windows: проверка защищённости secure-каталога (SID-based, fail-closed) ----
//
// P0 (Codex круг 6): secure-каталоги (de-elevation staging И кэш докачки) РОЖДАЮТСЯ
// АТОМАРНО с owner=Administrators + DACL {SYSTEM,Administrators: FullControl} одной
// операцией [IO.Directory]::CreateDirectory($dir,$sd) в PS-примитиве
// New-HmSecureStagingDir (_deelev.ps1). Каталог кэша докачки порождает main.js
// (winMakeSecureDir → тот же примитив) и передаёт сюда УЖЕ защищённым. Node
// fs.mkdirSync + post-icacls (/setowner + /grant:r) ЗАПРЕЩЁН: между mkdirSync
// (каталог наследует ACL ProgramData — Users writable) и icacls остаётся окно, в
// котором medium-малварь ТОГО ЖЕ юзера успевает пред-создать/удержать <remoteId>.zip
// и подменить его до распаковки (owner/DACL-window + ZIP-TOCTOU). Поэтому здесь —
// ТОЛЬКО ПРОВЕРКА уже атомарно-защищённого каталога (verifyDirSecureWin), без
// создания и без icacls.

// Проверить (ПОСЛЕ применения ACL), что владелец — SYSTEM/Administrators и в DACL
// нет ни одного постороннего SID (никакого user-SID, Everyone, Users,
// Authenticated Users). SID-based через PowerShell → локаль-независимо. Путь
// передаём env-переменной (не в -Command строке) — без инъекций через путь.
// КРИТИЧНО (round-2): проверяем ВЛАДЕЛЬЦА — icacls /setowner как non-admin может
// молча выйти 0 НЕ сменив владельца; user-owner сохраняет неявный WRITE_DAC и
// сможет вернуть себе доступ. Owner != {SYSTEM,Admins} → INSECURE (fail-closed).
// Скрипт проверки — БЕЗ единого командлета (ни New-Object, ни Get-Acl, ни Write-Output, ни Test-Path): только язык,
// статические методы .NET и [Console]. Это условие скорости, а не стиль. Windows PowerShell 5.1 находит командлет через
// кэш анализа модулей; потомок идёт с урезанным окружением (trustedEnv: ни LOCALAPPDATA, ни PSModuleAnalysisCachePath),
// кэша у него нет, и первый же командлет заставляет PowerShell заново разобрать все модули System32. На чистом раннере
// GitHub это 18–32 с на КАЖДЫЙ запуск (замер 17.10.2026: три запуска подряд — те же 22 с, кэш между ними не копится),
// на слабом диске с антивирусом так же. Без командлетов тот же скрипт отрабатывает за ~0,15 с. Прежний вариант
// (New-Object + .Access + Write-Output) упирался в таймаут, проверка молча возвращала false, и lite не качал
// НИ ОДНОГО компонента («не подготовилась защищённая папка загрузки»).
// SID читаются напрямую (GetAccessRules с типом SecurityIdentifier): ни перевода в имена через LSA, ни Translate.
// Не командлет здесь и [System.IO.Directory]::GetAccessControl: статический метод есть в каждой .NET Framework 4.x.
const VERIFY_DIR_SCRIPT =
  "$ErrorActionPreference='Stop';" +
  "$d=$env:HM_VERIFY_DIR;" +
  "$allow=@('S-1-5-18','S-1-5-32-544');" +
  "try{$acl=[System.IO.Directory]::GetAccessControl($d)}catch{$e=$_.Exception;if($null -ne $e.InnerException){$e=$e.InnerException};[Console]::Out.Write('ERROR:'+$e.GetType().Name);exit 0};" +
  "$o=$acl.GetOwner([System.Security.Principal.SecurityIdentifier]).Value;" +
  "if($allow -notcontains $o){[Console]::Out.Write('INSECURE:owner='+$o);exit 0};" +
  "foreach($a in $acl.GetAccessRules($true,$true,[System.Security.Principal.SecurityIdentifier])){" +
  "$s=$a.IdentityReference.Value;" +
  "if($allow -notcontains $s){[Console]::Out.Write('INSECURE:ace='+$s);exit 0}};" +
  "[Console]::Out.Write('SECURE')";
// Запас: без командлетов проверка занимает доли секунды, но вызов синхронный и честный ответ на очень слабой машине
// (первый запуск после установки, антивирус) важнее, чем несколько секунд тишины окна.
const VERIFY_DIR_TIMEOUT_MS = 30000;

function verifyDirSecureWin(dir, log) {
  const ps = winPowershellPath();
  if (!ps) { log && log('  [sec] powershell не найден — не могу проверить ACL'); return false; }
  const env = Object.assign(trustedEnv(), { HM_VERIFY_DIR: dir });
  // Таймаут ОБЯЗАТЕЛЕН: вызов синхронный, и он идёт в цикле на старте приложения —
  // pruneStaleSecureDirs обходит все %ProgramData%\HmDeElev-* сразу после createWindow.
  // Без предела один затянувшийся powershell (первый запуск после установки, агрессивный
  // антивирус, повреждённый профиль) держит главный поток, и окно установщика не
  // появляется вовсе: человек видит, что «ничего не запустилось». Fail-closed ниже трактует
  // таймаут как «не подтвердили безопасность каталога» — то есть в сторону отказа, а не доверия;
  // причина при этом называется (вызывающий кладёт её в текст шага), а не теряется.
  const r = spawnSync(ps, ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', VERIFY_DIR_SCRIPT],
    { encoding: 'utf8', windowsHide: true, env, stdio: ['ignore', 'pipe', 'pipe'], timeout: VERIFY_DIR_TIMEOUT_MS });
  const out = String(r.stdout || '').trim();
  if (!r.error && r.status === 0 && /(^|\n)SECURE$/.test(out)) return true;
  const timedOut = r.error && (r.error.code === 'ETIMEDOUT' || /ETIMEDOUT/.test(String(r.error.message || '')));
  const why = out || trimOut(r)
    || (timedOut ? 'PowerShell не ответил за ' + (VERIFY_DIR_TIMEOUT_MS / 1000) + ' с' : (r.error && r.error.message))
    || ('exit ' + r.status);
  log && log('  [sec] проверка ACL не пройдена для ' + dir + ': ' + why);
  return false;
}

// Пакетная проверка: ОДИН запуск PowerShell на все каталоги. Нужна стартовой уборке (main.js pruneStaleSecureDirs):
// на машине, где установщик запускали много раз без прав администратора (разработка, тесты, сбои), в %ProgramData% копятся
// сотни запертых HmDeElev-* (у автора их 693), и проверка «по запуску на каталог» держала главный поток минутами —
// окно не показывалось вовсе (замер 17.10.2026: ≈2,8 с на каталог под нагрузкой). Один запуск на всех — доли секунды.
// Тот же принцип, что у VERIFY_DIR_SCRIPT: ни одного командлета; список путей идёт через stdin (в переменной окружения
// на сотнях путей легко упереться в предел блока окружения). Ответ — по строке на каталог: «вердикт TAB путь».
const VERIFY_DIRS_SCRIPT =
  "$ErrorActionPreference='Stop';" +
  "$allow=@('S-1-5-18','S-1-5-32-544');" +
  "$sid=[System.Security.Principal.SecurityIdentifier];" +
  "foreach($d in [Console]::In.ReadToEnd().Split([char]10)){" +
  "$d=$d.Trim();if($d.Length -eq 0){continue};" +
  "$v='SECURE';" +
  "try{" +
  "$acl=[System.IO.Directory]::GetAccessControl($d);" +
  "$o=$acl.GetOwner($sid).Value;" +
  "if($allow -notcontains $o){$v='INSECURE:owner='+$o}" +
  "else{foreach($a in $acl.GetAccessRules($true,$true,$sid)){$s=$a.IdentityReference.Value;if($allow -notcontains $s){$v='INSECURE:ace='+$s;break}}}" +
  "}catch{$e=$_.Exception;if($null -ne $e.InnerException){$e=$e.InnerException};$v='ERROR:'+$e.GetType().Name};" +
  "[Console]::Out.WriteLine($v+[string][char]9+$d)}";

// → Map<путь, true|false>. true — ТОЛЬКО если PowerShell назвал этот путь и вердикт SECURE; всё остальное (нет ответа,
// таймаут, ошибка чтения ACL, посторонний владелец или ACE) — false: тот, кто удаляет по этому ответу, не удаляет.
function verifyDirsSecureWin(dirs, log) {
  const verdicts = new Map();
  const list = Array.from(new Set((dirs || []).map(String).filter(Boolean)));
  if (!list.length) return verdicts;
  const ps = winPowershellPath();
  if (!ps) { log && log('  [sec] powershell не найден — не могу проверить ACL'); return verdicts; }
  // Путь с переводом строки или табуляцией разорвал бы протокол «строка = путь» — такой не проверяем вовсе (false).
  const clean = list.filter((d) => !/[\r\n\t]/.test(d));
  if (!clean.length) return verdicts;
  const budget = Math.min(120000, VERIFY_DIR_TIMEOUT_MS + 100 * clean.length);
  const r = spawnSync(ps, ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', VERIFY_DIRS_SCRIPT],
    { encoding: 'utf8', windowsHide: true, env: trustedEnv(), input: clean.join('\n') + '\n', timeout: budget, maxBuffer: 16 * 1024 * 1024 });
  if (r.error || r.status !== 0) {
    const timedOut = r.error && (r.error.code === 'ETIMEDOUT' || /ETIMEDOUT/.test(String(r.error.message || '')));
    log && log('  [sec] пакетная проверка ACL не удалась (' + clean.length + ' каталогов): ' +
      (timedOut ? 'PowerShell не ответил за ' + Math.round(budget / 1000) + ' с' : (trimOut(r) || (r.error && r.error.message) || ('exit ' + r.status))));
    return verdicts;                                                // ответа нет → ни один каталог не «безопасен»
  }
  const asked = new Set(clean);
  for (const line of String(r.stdout || '').split(/\r?\n/)) {
    const i = line.indexOf('\t');
    if (i < 0) continue;
    const verdict = line.slice(0, i);
    const dir = line.slice(i + 1);
    if (!asked.has(dir)) continue;                                  // чужая строка — не берём
    verdicts.set(dir, verdict === 'SECURE');
    if (verdict !== 'SECURE') log && log('  [sec] ' + dir + ': ' + verdict);
  }
  return verdicts;
}

// Убедиться, что кэш докачки безопасен. Fail-closed: небезопасно → { ok:false } и
// компонент НЕ ставится.
//   Windows: cacheDir УЖЕ рождён АТОМАРНО Admins-only (main.js winMakeSecureDir →
//     New-HmSecureStagingDir): свежий random-leaf каталог под ProgramData, owner=
//     Administrators + DACL {SYSTEM,Administrators}, protection on. ЗДЕСЬ — ТОЛЬКО
//     ПРОВЕРКА (не создаём, не icacls): существует, обычный каталог (не symlink/
//     reparse), owner=Admins и НЕТ посторонних ACE (verifyDirSecureWin, SID-based).
//     Любой сбой проверки (в т.ч. небезопасный пред-существующий каталог) → reject,
//     а НЕ «чиним» post-hoc. Так и .zip, и распаковка живут в Admins-only каталоге →
//     medium-малварь ТОГО ЖЕ юзера не может ни пред-положить, ни подменить архив, ни
//     держать write-handle между SHA-256 и ExtractToDirectory (ZIP-TOCTOU закрыт по
//     конструкции).
//   POSIX: mkdir + owner-check + chmod 700 (best-effort; установка uv неэлевейтед).
function ensureCacheSecure(cacheDir, log) {
  if (process.platform === 'win32') {
    // НЕ создаём и НЕ «чиним» icacls'ом — каталог обязан быть уже атомарно защищён.
    const st = safeLstat(cacheDir);
    if (!st) return { ok: false, error: 'защищённый кэш не найден (ожидался атомарно созданный Admins-only каталог): ' + cacheDir };
    if (st.isSymbolicLink() || !st.isDirectory()) return { ok: false, error: 'кэш небезопасен (симлинк/reparse/не каталог): ' + cacheDir };
    if (!verifyDirSecureWin(cacheDir, log)) return { ok: false, error: 'кэш не прошёл проверку защищённости (нужен owner=Administrators без посторонних ACE): ' + cacheDir };
    return { ok: true };
  }
  // POSIX
  try { fs.mkdirSync(cacheDir, { recursive: true }); }
  catch (e) { return { ok: false, error: 'не удалось создать кэш ' + cacheDir + ': ' + e.message }; }
  const dc = ensureSafeDir(cacheDir);
  if (!dc.ok) return { ok: false, error: dc.error };
  return { ok: true };
}

// Приватный temp-файл в каталоге: O_EXCL + уникальное случайное имя. Возвращает
// { fd, name }. Дескриптор УДЕРЖИВАЕТСЯ вызывающим — пишем и хешируем по нему,
// не переоткрывая по имени (окно подмены закрыто; в admin-owned кэше имя и так
// не подменить).
function openExclTemp(dir) {
  let lastErr;
  for (let i = 0; i < 8; i++) {
    const name = path.join(dir, '.dl-' + crypto.randomBytes(12).toString('hex') + '.part');
    try {
      const fd = fs.openSync(name, 'wx', 0o600); // 'wx' = O_CREAT|O_EXCL|O_WRONLY
      return { fd, name };
    } catch (e) { lastErr = e; if (e.code !== 'EEXIST') throw e; }
  }
  throw lastErr || new Error('не удалось создать временный файл в ' + dir);
}

// ---- анти-SSRF: только публичные адреса (canonical IPv4/IPv6) --------

// Снять [] и zone-id (%eth0) с host/адреса.
function normalizeIp(host) {
  return String(host || '').replace(/^\[/, '').replace(/\]$/, '').replace(/%[^%\]]*$/, '').trim();
}

function ipv4IsPrivate(ip) {
  const o = ip.split('.').map(Number);
  if (o.length !== 4 || o.some((n) => !(n >= 0 && n <= 255))) return true; // мусор → небезопасно
  if (o[0] === 0) return true;                                // 0.0.0.0/8
  if (o[0] === 127) return true;                              // loopback
  if (o[0] === 10) return true;                               // private
  if (o[0] === 172 && o[1] >= 16 && o[1] <= 31) return true;  // private
  if (o[0] === 192 && o[1] === 168) return true;              // private
  if (o[0] === 169 && o[1] === 254) return true;              // link-local
  if (o[0] === 100 && o[1] >= 64 && o[1] <= 127) return true; // CGNAT
  if (o[0] === 192 && o[1] === 0 && o[2] === 0) return true;  // IETF protocol
  if (o[0] === 192 && o[1] === 0 && o[2] === 2) return true;  // TEST-NET-1
  if (o[0] === 198 && (o[1] === 18 || o[1] === 19)) return true; // 198.18.0.0/15 benchmark (RFC 2544)
  if (o[0] === 192 && o[1] === 88 && o[2] === 99) return true; // 192.88.99.0/24 6to4 relay anycast (RFC 7526)
  if (o[0] === 198 && o[1] === 51 && o[2] === 100) return true; // TEST-NET-2
  if (o[0] === 203 && o[1] === 0 && o[2] === 113) return true; // TEST-NET-3
  if (o[0] >= 224) return true;                               // multicast/reserved
  return false;
}

// Развернуть IPv6-адрес (в т.ч. со встроенным IPv4) в 16 байт. null при мусоре.
function ipv6Bytes(addr) {
  addr = String(addr || '').toLowerCase();
  const dotM = addr.match(/(\d{1,3}(?:\.\d{1,3}){3})$/);
  let head = addr;
  if (dotM) {
    const v4 = dotM[1].split('.').map(Number);
    if (v4.some((n) => n > 255)) return null;
    const h1 = ((v4[0] << 8) | v4[1]).toString(16);
    const h2 = ((v4[2] << 8) | v4[3]).toString(16);
    head = addr.slice(0, addr.length - dotM[1].length) + h1 + ':' + h2;
  }
  const parts = head.split('::');
  if (parts.length > 2) return null;
  const toGroups = (s) => (s ? s.split(':').filter((x) => x !== '') : []);
  const left = toGroups(parts[0]);
  let groups;
  if (parts.length === 2) {
    const right = toGroups(parts[1]);
    const missing = 8 - (left.length + right.length);
    if (missing < 0) return null;
    groups = left.concat(new Array(missing).fill('0'), right);
  } else {
    groups = left;
  }
  if (groups.length !== 8) return null;
  const b = new Uint8Array(16);
  for (let i = 0; i < 8; i++) {
    if (!/^[0-9a-f]{1,4}$/.test(groups[i])) return null;
    const v = parseInt(groups[i], 16);
    b[i * 2] = (v >> 8) & 0xff; b[i * 2 + 1] = v & 0xff;
  }
  return b;
}

function ipv6IsPrivate(addr) {
  const b = ipv6Bytes(addr);
  if (!b) return true; // непарсибельно → небезопасно (fail-closed)
  const v4tail = () => [b[12], b[13], b[14], b[15]].join('.');
  if (b.every((x) => x === 0)) return true;                                   // :: unspecified
  if (b.slice(0, 15).every((x) => x === 0) && b[15] === 1) return true;       // ::1 loopback
  if (b[0] === 0xfe && (b[1] & 0xc0) === 0x80) return true;                   // fe80::/10 link-local
  if ((b[0] & 0xfe) === 0xfc) return true;                                    // fc00::/7 ULA
  if (b[0] === 0xff) return true;                                             // ff00::/8 multicast
  if (b.slice(0, 10).every((x) => x === 0) && b[10] === 0xff && b[11] === 0xff) return ipv4IsPrivate(v4tail()); // ::ffff:0:0/96
  if (b[0] === 0x00 && b[1] === 0x64 && b[2] === 0xff && b[3] === 0x9b &&
      b.slice(4, 12).every((x) => x === 0)) return ipv4IsPrivate(v4tail());   // 64:ff9b::/96 NAT64 (well-known)
  // #10: 64:ff9b:1::/48 — NAT64 LOCAL-USE prefix (IANA), НЕ global-reachable. Весь
  // /48 (первые 6 байт = 00 64 ff 9b 00 01) отвергаем безусловно (fail-closed).
  if (b[0] === 0x00 && b[1] === 0x64 && b[2] === 0xff && b[3] === 0x9b &&
      b[4] === 0x00 && b[5] === 0x01) return true;                            // 64:ff9b:1::/48 NAT64 local-use
  // #30: 2002::/16 — 6to4: встроенный IPv4 лежит в байтах 2..5 (2002:7f00:1:: = 127.0.0.1).
  // Классифицируем ПО вложенному адресу, как для ::ffff:/96 и 64:ff9b::/96.
  if (b[0] === 0x20 && b[1] === 0x02) return ipv4IsPrivate([b[2], b[3], b[4], b[5]].join('.')); // 2002::/16 6to4
  if (b.slice(0, 12).every((x) => x === 0)) return ipv4IsPrivate(v4tail());   // ::a.b.c.d (deprecated)
  return false;
}

function ipInPrivateRange(ip) {
  const s = normalizeIp(ip);
  const v = net.isIP(s);
  if (v === 4) return ipv4IsPrivate(s);
  if (v === 6) return ipv6IsPrivate(s);
  // Не распознан как IP-литерал: если похоже на IPv6 (есть ':') — пытаемся
  // классифицировать (форма с zone-id уже снята); иначе — небезопасно.
  if (s.indexOf(':') !== -1) return ipv6IsPrivate(s);
  return true;
}

// Проверка URL перед КАЖДЫМ соединением (первичным и на каждом редиректе):
// только https; хост не должен резолвиться в приватный/loopback/link-local адрес.
// cb(err) | cb(null, parsedUrl, pinned) — pinned = ВЕСЬ проверенный DNS-снапшот
// (массив {address,family}) для анти-rebinding и dual-stack; null для IP-литерала.
function guardUrl(u, cb) {
  let parsed;
  try { parsed = new URL(u); } catch (e) { cb(new Error('битый URL: ' + u)); return; }
  if (parsed.protocol !== 'https:') { cb(new Error('разрешён только https (получено ' + parsed.protocol + ')')); return; }
  const host = parsed.hostname;
  const lit = normalizeIp(host);
  if (net.isIP(lit)) {
    if (ipInPrivateRange(lit)) { cb(new Error('запрещённый хост-адрес: ' + host)); return; }
    cb(null, parsed, null); return;
  }
  dns.lookup(host, { all: true }, (err, addrs) => {
    if (err || !addrs || !addrs.length) { cb(new Error('DNS-ошибка для ' + host + (err ? ': ' + err.message : ''))); return; }
    for (const a of addrs) {
      if (ipInPrivateRange(a.address)) { cb(new Error('хост резолвится в приватный адрес (' + a.address + '): ' + host)); return; }
    }
    cb(null, parsed, addrs.map((a) => ({ address: a.address, family: a.family })));
  });
}

// GET с ручным следованием редиректам (S3/CDN могут редиректить). Каждый хоп
// проходит guardUrl. Заголовки (в т.ч. Range) сохраняются между хопами.
// opts.onRequest(req) вызывается на каждый созданный запрос (для внешнего abort
// по дедлайну/watchdog). cb(err, res).
function openStream(url, opts, cb) {
  if (openStreamImpl) { openStreamImpl(url, opts, cb); return; }
  let redirects = 0;
  const maxRedirects = opts.maxRedirects || MAX_REDIRECTS;
  // #8: цепочку редиректов надо разруливать герметично, иначе (а) каждый 302 просто
  // сливал тело и переходил дальше, перезаписывая activeReq — старый redirect-сокет
  // жил вечно (watchdog видит только новейший req); (б) поздняя ошибка старого хопа
  // могла выиграть общий колбэк. Держим ВСЮ цепочку req'ов, глушим её при
  // завершении, а cb вызываем РОВНО один раз (settled-гейт). Ошибка учитывается
  // только от ТЕКУЩЕГО хопа (currentReq) — обрыв старого (destroy при переходе) молчит.
  let settled = false;
  let currentReq = null;
  const chain = [];
  const finishOne = (err, res) => {
    if (settled) { if (res) { try { res.destroy(); } catch (e) { /* ignore */ } } return; }
    settled = true;
    const keep = res && res.req;                 // сокет, который отдаём наружу, не рвём
    for (const r of chain) { if (r !== keep) { try { r.destroy(); } catch (e) { /* ignore */ } } }
    cb(err, res);
  };
  const go = (u) => {
    if (settled) return;
    guardUrl(u, (gerr, parsed, pinned) => {
      if (settled) return;
      if (gerr) { finishOne(gerr); return; }
      const reqOpts = { method: 'GET', headers: opts.headers || {} };
      if (pinned && pinned.length) {
        // Соединяемся строго по проверенным адресам; SNI/Host = домен из URL.
        // Отдаём ВЕСЬ снапшот (dual-stack CDN не падает), Node зовёт lookup с
        // {all:true} и ждёт массив — поддерживаем обе формы.
        reqOpts.lookup = (hostname, options, lcb) => {
          if (options && options.all) lcb(null, pinned.map((a) => ({ address: a.address, family: a.family })));
          else lcb(null, pinned[0].address, pinned[0].family);
        };
      }
      let req;
      try {
        req = https.request(parsed, reqOpts, (res) => {
          if (settled) { try { res.destroy(); } catch (e) { /* ignore */ } return; }
          const sc = res.statusCode;
          if (sc >= 300 && sc < 400 && res.headers.location) {
            try { res.destroy(); } catch (e) { /* ignore */ } // #8: рвём тело редиректа (не держим сокет; прежде тут был resume-слив)
            if (++redirects > maxRedirects) { finishOne(new Error('слишком много редиректов')); return; }
            let next;
            try { next = new URL(res.headers.location, parsed).toString(); }
            catch (e) { finishOne(new Error('битый Location: ' + res.headers.location)); return; }
            const prev = currentReq; currentReq = null; // ошибки старого хопа больше не в счёт
            try { prev && prev.destroy(); } catch (e) { /* ignore */ }
            go(next);
            return;
          }
          finishOne(null, res);
        });
      } catch (e) { finishOne(e); return; }
      currentReq = req;
      chain.push(req);
      try { opts.onRequest && opts.onRequest(req); } catch (e) { /* ignore */ }
      req.setTimeout(opts.timeoutMs || CONNECT_TIMEOUT, () => {
        req.destroy(new Error('таймаут соединения (' + parsed.host + ')'));
      });
      req.on('error', (e) => { if (req === currentReq) finishOne(e); }); // только текущий хоп
      req.end();
    });
  };
  go(url);
}

// Пробинг зеркала: Range bytes=0-0, живо = 200/206. Абсолютный дедлайн
// PROBE_DEADLINE с реальным destroy() зависшего запроса (без утечки сокета).
function probeMirror(url, timeoutMs) {
  return new Promise((resolve) => {
    const t0 = Date.now();
    let done = false;
    let hard = null;
    let activeReq = null;
    const finish = (r) => {
      if (done) return; done = true;
      if (hard) clearTimeout(hard);
      try { activeReq && activeReq.destroy(); } catch (e) { /* ignore */ }
      resolve(r);
    };
    hard = setTimeout(() => finish({ url, ok: false, code: 0, ms: Date.now() - t0 }), PROBE_DEADLINE);
    openStream(url, {
      headers: { 'User-Agent': USER_AGENT, Range: 'bytes=0-0' },
      timeoutMs: Math.min(timeoutMs || CONNECT_TIMEOUT, PROBE_DEADLINE), maxRedirects: MAX_REDIRECTS,
      onRequest: (req) => { activeReq = req; if (done) { try { req.destroy(); } catch (e) { /* ignore */ } } }
    }, (err, res) => {
      if (err) { finish({ url, ok: false }); return; }
      const sc = res.statusCode;
      try { res.destroy(); } catch (e) { /* ignore */ } // заголовков достаточно
      finish({ url, ok: sc === 200 || sc === 206, code: sc, ms: Date.now() - t0 });
    });
  });
}

// Скачать URL в УДЕРЖИВАЕМЫЙ дескриптор fd с ПОТОКОВЫМ sha (held-fd, FIX-B).
// Внутри — bounded resume (докачка после обрыва от текущего смещения) + жёсткий
// size-cap + контроль минимальной скорости + АБСОЛЮТНЫЙ дедлайн, который тикает
// с САМОГО НАЧАЛА (до connect/DNS) — покрывает висящий DNS/connect и медленную
// отдачу заголовков (header-trickle). Promise завершается РОВНО один раз.
// → { ok:true, bytes, sha } | { ok:false, error }
function downloadToFd(url, fd, expectedSize, onProgress, timeoutMs, deadlineAt, tuning) {
  tuning = tuning || {};
  const stallWindow = tuning.stallWindow || STALL_WINDOW;
  const stallMinBytes = (tuning.stallMinBytes != null) ? tuning.stallMinBytes : STALL_MIN_BYTES;
  const tickMs = tuning.tickMs || WATCH_TICK;
  const cap = expectedSize || 0;

  return new Promise((resolve) => {
    let hash = crypto.createHash('sha256');
    let written = 0;
    let done = false;
    let subAttempts = 0;
    let lastProgressMark = 0; // #31: отметка прогресса, по которой сбрасывается бюджет попыток
    let activeReq = null;
    let activeRes = null;
    let lastTick = Date.now();
    let lastTickBytes = 0;
    let lastPct = -1;

    const finish = (r) => {
      if (done) return; done = true;
      clearInterval(watch);
      try { activeRes && activeRes.destroy(); } catch (e) { /* ignore */ }
      try { activeReq && activeReq.destroy(); } catch (e) { /* ignore */ }
      resolve(r);
    };

    // FIX-F: watchdog СТАРТУЕТ СЕЙЧАС, ДО openStream (до DNS/connect).
    const watch = setInterval(() => {
      if (done) return;
      if (deadlineAt && Date.now() > deadlineAt) { finish({ ok: false, error: 'дедлайн скачивания превышен' }); return; }
      const now = Date.now();
      if (now - lastTick >= stallWindow) {
        if (written - lastTickBytes < stallMinBytes) { finish({ ok: false, error: 'скорость ниже минимума — обрыв' }); return; }
        lastTick = now; lastTickBytes = written;
      }
    }, tickMs);

    const restartFresh = () => {
      try { fs.ftruncateSync(fd, 0); } catch (e) { /* ignore */ }
      hash = crypto.createHash('sha256');
      written = 0;
      // #8: прогресс откатился к нулю — окно min-rate watchdog'а ОБЯЗАНО откатиться
      // вместе с ним, иначе written(0) - lastTickBytes(уже скачанное) < минимума и
      // ЖИВОЕ соединение убивается «скорость ниже минимума» сразу после рестарта.
      lastTick = Date.now(); lastTickBytes = 0; lastPct = -1;
    };

    const attempt = () => {
      if (done) return;
      // #31: бюджет попыток считаем ПОДРЯД идущими безрезультатными. Если докачка
      // реально продвинулась с прошлой попытки — бюджет обновляем; общая длительность
      // всё равно ограничена deadlineAt и stall-watchdog'ом. restartFresh() обнуляет
      // written, поэтому 416/Range-ignore-петля бюджет не восстанавливает.
      if (written > lastProgressMark) { lastProgressMark = written; subAttempts = 0; }
      if (++subAttempts > MAX_SUB_ATTEMPTS) { finish({ ok: false, error: 'исчерпаны попытки докачки' }); return; }
      let cbUsed = false;    // openStream может позвать cb дважды (res, потом поздний error) — учитываем 1 раз
      let advanced = false;  // этот attempt уже уступил место resume — не дублируем из error/close/end
      let localErr = false;
      const nextAttempt = () => { if (advanced || done) return; advanced = true; attempt(); };
      const headers = { 'User-Agent': USER_AGENT };
      if (written > 0) headers.Range = 'bytes=' + written + '-';
      openStream(url, {
        headers, timeoutMs, maxRedirects: MAX_REDIRECTS,
        onRequest: (req) => { activeReq = req; if (done) { try { req.destroy(); } catch (e) { /* ignore */ } } }
      }, (err, res) => {
        if (done) { try { res && res.destroy(); } catch (e) { /* ignore */ } return; }
        if (cbUsed) return; // повторный вызов cb для того же запроса (поздний error после res) — игнор
        cbUsed = true;
        if (err) { nextAttempt(); return; } // обрыв на connect/DNS → bounded retry
        activeRes = res;
        const code = res.statusCode;

        if (code === 416) { restartFresh(); try { res.destroy(); } catch (e) { /* ignore */ } nextAttempt(); return; }
        if (written > 0 && code === 206) {
          const cr = String(res.headers['content-range'] || '');
          const mr = cr.match(/bytes\s+(\d+)-/i);
          if (mr && Number(mr[1]) !== written) { restartFresh(); try { res.destroy(); } catch (e) { /* ignore */ } nextAttempt(); return; }
          // корректная докачка от written — пишем хвост в этот же response
        } else if (code === 200) {
          if (written > 0) restartFresh(); // сервер проигнорировал Range → пишем full с нуля из этого response
        } else if (code >= 400) { finish({ ok: false, error: 'HTTP ' + code }); return; }
        else if (code >= 300) { finish({ ok: false, error: 'HTTP ' + code }); return; }
        // иначе 2xx при written===0 — пишем с нуля

        // #12: завершённость этого ответа определяем по ТРАНСПОРТУ (Content-Length),
        // а НЕ по registry sizeBytes (cap — лишь верхняя граница/DoS-предел). Неточный
        // cap оператора не должен зацикливать resume при совпадающем sha.
        const clen = Number(res.headers['content-length'] || 0);
        const respBase = written;                                  // байт до этого ответа
        const respExpected = clen > 0 ? respBase + clen : 0;       // 0 = длина неизвестна

        res.on('data', (chunk) => {
          if (done || localErr) return;
          // #9 (held-fd short-write): fs.writeSync возвращает ЧИСЛО реально записанных
          // байт. При коротком записи хешировать весь чанк нельзя — файл окажется
          // КОРОЧЕ проверенного, а sha/size «совпадут» → публикуется обрезанный. Пишем
          // в цикле по возвращаемому счётчику; фейлим при нулевом прогрессе; хешируем
          // ТОЛЬКО реально записанные байты; written растёт строго на записанное.
          let off = 0;
          while (off < chunk.length) {
            let n;
            try { n = fs.writeSync(fd, chunk, off, chunk.length - off, written + off); }
            catch (e) { localErr = true; try { res.destroy(); } catch (x) { /* ignore */ } finish({ ok: false, error: 'запись на диск: ' + String(e.message || e) }); return; }
            if (!(n > 0)) { localErr = true; try { res.destroy(); } catch (x) { /* ignore */ } finish({ ok: false, error: 'нулевой прогресс записи на диск (short-write)' }); return; }
            hash.update(chunk.subarray(off, off + n)); // хешируем РОВНО записанный сегмент
            off += n;
          }
          written += off; // off === chunk.length после полной записи
          if (cap && written > cap) { localErr = true; try { res.destroy(); } catch (x) { /* ignore */ } finish({ ok: false, error: 'превышен ожидаемый размер (' + written + ' > ' + cap + ')' }); return; }
          if (cap) {
            const pct = Math.min(100, Math.floor((written / cap) * 100));
            if (pct !== lastPct) { lastPct = pct; try { onProgress && onProgress({ received: written, total: cap, pct }); } catch (e) { /* ignore */ } }
          } else {
            try { onProgress && onProgress({ received: written, total: 0, pct: null }); } catch (e) { /* ignore */ }
          }
        });
        // Обрыв в середине: 'error' или 'close' без 'end' → одна попытка resume от written.
        res.on('error', () => { if (done || localErr) return; activeRes = null; nextAttempt(); });
        res.on('close', () => { if (done || localErr) return; activeRes = null; nextAttempt(); });
        res.on('end', () => {
          if (done || localErr) return;
          activeRes = null;
          // Тело недобрано ОТНОСИТЕЛЬНО Content-Length этого ответа (сервер закрыл раньше)
          // → докачиваем. registry-cap для этого решения НЕ используем (#12).
          if (respExpected > 0 && written < respExpected) { nextAttempt(); return; }
          // #9: перед публикацией — РЕАЛЬНЫЙ размер файла на диске == хешированному (written).
          let fsize = -1;
          try { fsize = fs.fstatSync(fd).size; }
          catch (e) { finish({ ok: false, error: 'fstat перед публикацией не удался: ' + String(e.message || e) }); return; }
          if (fsize !== written) { finish({ ok: false, error: 'размер на диске (' + fsize + ') не совпал с записанным (' + written + ')' }); return; }
          // Целостность гарантирует sha (сверяется в fetchRemote); cap — лишь верхняя
          // граница (превышение отбито в data-хендлере). written<cap при совпавшем sha —
          // НОРМА (оператор завысил sizeBytes), НЕ провал (#12).
          finish({ ok: true, bytes: written, sha: hash.digest('hex').toLowerCase() });
        });
      });
    };

    attempt();
  });
}

// ---- ZIP: центральный каталог, проверка путей, сверка распакованного ----------------
//
// ПОЧЕМУ ЭТО ЕСТЬ (живой провал win/lite 25.11.2026, компонент nomad):
//   [artifact-integrity] … DirectoryNotFoundException,Microsoft.PowerShell.Commands.ForEachObjectCommand
// Распаковка шла .NET ExtractToDirectory в unpacking-<18 hex> (префикс ~86 знаков), а потом
// каталог переименовывался в unpacked-<64 hex> — на 45 знаков ДЛИННЕЕ. Глубокие пути
// nomad-src (166 знаков) и config-pack (171) в staging ещё помещались в MAX_PATH (260), а
// после переименования — уже нет (до 302), и первый же читатель старыми средствами Windows
// (Get-HmTreeSha256 в nomad.ps1: Get-ChildItem | ForEach-Object { [IO.File]::OpenRead }) падал
// «не найдена часть пути». Лечится двумя вещами сразу:
//   1) имена каталогов распаковки короткие (unpacked-<12 hex>, unpacking-<12 hex>), и
//      итоговый каталог НЕ длиннее staging — что распаковалось, то и читается;
//   2) сама распаковка не упирается в MAX_PATH вовсе: поэлементно через \\?\ (длинные пути
//      .NET 4.6.2+, проверено на powershell 5.1: UseLegacyPathHandling=false), запасной
//      путь — системный tar.exe (libarchive сам строит \\?\-пути).
// Вместе с этим каталог архива проверяется ДО распаковки (zip-slip, ссылки, ADS, имена
// устройств) и распакованное сверяется с ним ПОСЛЕ (каждый файл на месте и нужного размера):
// «распаковщик вернул 0» больше не единственный признак успеха.
const ZIP_EOCD = 0x06054b50;
const ZIP64_LOCATOR = 0x07064b50;
const ZIP64_EOCD = 0x06064b50;
const ZIP_CDH = 0x02014b50;
const MAX_PATH_WIN = 259;   // MAX_PATH (260) минус завершающий NUL: предел старых API Windows
const WIN_RESERVED_NAME = /^(con|prn|aux|nul|com[0-9]|lpt[0-9]|conin\$|conout\$)(\..*)?$/i;

// Разбор центрального каталога zip без распаковки (ZIP64 — тоже: config-pack и pywheels
// могут перешагнуть 65535 записей / 4 ГБ). → { ok:true, entries:[{ name, size, isDir,
// isLink }] } | { ok:false, error }.
function readZipEntries(zipPath) {
  let fd = null;
  try {
    fd = fs.openSync(zipPath, 'r');
    const size = fs.fstatSync(fd).size;
    if (size < 22) return { ok: false, error: 'архив короче записи конца каталога — это не zip' };
    const tailLen = Math.min(size, 22 + 0xFFFF + 20);
    const tail = Buffer.alloc(tailLen);
    fs.readSync(fd, tail, 0, tailLen, size - tailLen);
    let eocd = -1;
    for (let i = tailLen - 22; i >= 0; i--) { if (tail.readUInt32LE(i) === ZIP_EOCD) { eocd = i; break; } }
    if (eocd < 0) return { ok: false, error: 'нет записи конца центрального каталога — архив повреждён или не zip' };
    let total = tail.readUInt16LE(eocd + 10);
    let cdSize = tail.readUInt32LE(eocd + 12);
    let cdOff = tail.readUInt32LE(eocd + 16);
    if (total === 0xFFFF || cdSize === 0xFFFFFFFF || cdOff === 0xFFFFFFFF) {
      const loc = eocd - 20;
      if (loc < 0 || tail.readUInt32LE(loc) !== ZIP64_LOCATOR) return { ok: false, error: 'ZIP64 без локатора — архив повреждён' };
      const z64 = Buffer.alloc(56);
      fs.readSync(fd, z64, 0, 56, Number(tail.readBigUInt64LE(loc + 8)));
      if (z64.readUInt32LE(0) !== ZIP64_EOCD) return { ok: false, error: 'ZIP64: нет записи конца каталога — архив повреждён' };
      total = Number(z64.readBigUInt64LE(32));
      cdSize = Number(z64.readBigUInt64LE(40));
      cdOff = Number(z64.readBigUInt64LE(48));
    }
    if (cdOff + cdSize > size || cdSize > 1024 * 1024 * 1024) return { ok: false, error: 'центральный каталог за пределами архива — архив повреждён' };
    const cd = Buffer.alloc(cdSize);
    fs.readSync(fd, cd, 0, cdSize, cdOff);
    const entries = [];
    let p = 0;
    for (let i = 0; i < total; i++) {
      if (p + 46 > cd.length || cd.readUInt32LE(p) !== ZIP_CDH) return { ok: false, error: 'центральный каталог повреждён (запись ' + (i + 1) + ')' };
      const madeBy = cd.readUInt16LE(p + 4);
      const flags = cd.readUInt16LE(p + 8);
      let usize = cd.readUInt32LE(p + 24);
      const nlen = cd.readUInt16LE(p + 28);
      const xlen = cd.readUInt16LE(p + 30);
      const clen = cd.readUInt16LE(p + 32);
      const ext = cd.readUInt32LE(p + 38);
      if (p + 46 + nlen + xlen + clen > cd.length) return { ok: false, error: 'центральный каталог обрезан' };
      const nameBuf = cd.subarray(p + 46, p + 46 + nlen);
      const utf8 = !!(flags & 0x800);
      const ascii = nameBuf.every((b) => b < 0x80);
      if (!utf8 && !ascii) return { ok: false, error: 'не-ASCII имя записи ZIP без флага UTF-8' };
      const name = nameBuf.toString('utf8');
      if (!ascii && !Buffer.from(name, 'utf8').equals(nameBuf)) return { ok: false, error: 'неверный UTF-8 в имени записи ZIP' };
      if (usize === 0xFFFFFFFF) {
        // ZIP64 extra (0x0001): первые 8 байт — несжатый размер, когда поле переполнено.
        let q = p + 46 + nlen;
        const end = q + xlen;
        while (q + 4 <= end) {
          const id = cd.readUInt16LE(q);
          const len = cd.readUInt16LE(q + 2);
          if (id === 0x0001 && len >= 8) { usize = Number(cd.readBigUInt64LE(q + 4)); break; }
          q += 4 + len;
        }
      }
      const unixMode = (madeBy >> 8) === 3 ? (ext >>> 16) : 0;
      const type = unixMode & 0o170000;
      entries.push({
        name,
        size: usize,
        isDir: /[/\\]$/.test(name) || type === 0o040000 || ((madeBy >> 8) === 0 && !!(ext & 0x10)),
        isLink: type === 0o120000,
      });
      p += 46 + nlen + xlen + clen;
    }
    return { ok: true, entries };
  } catch (e) {
    return { ok: false, error: 'архив не читается: ' + String(e.message || e) };
  } finally {
    if (fd !== null) { try { fs.closeSync(fd); } catch (e) { /* ignore */ } }
  }
}

// Проверка путей архива ДО распаковки — ЧИСТАЯ функция (платформа параметром, для тестов).
// Отказ, если хоть одна запись могла бы лечь вне destDir или стать не тем, чем выглядит:
// абсолютный путь/диск/UNC, сегмент «..» или «.», пустой сегмент, двоеточие (поток NTFS
// «файл:поток» или диск), символическая ссылка (запись сквозь неё ушла бы наружу; наши
// архивы ссылок не несут — push-component их не пакует), дубль имени. На Windows — ещё
// управляющие символы, <>"|?*, хвостовые точка/пробел и имена устройств (CON, NUL, COM1…):
// через \\?\ они создаются буквально и становятся недоступны обычным программам.
// → { ok:true, maxRelLen } | { ok:false, error }.
function validateZipEntries(entries, destDir, platform) {
  const target = platform || process.platform;
  const win = target === 'win32';
  const fold = win || target === 'darwin';
  const P = win ? path.win32 : path.posix;
  const root = P.resolve(destDir);
  const seen = new Set();
  let maxRelLen = 0;
  for (const e of entries) {
    const raw = String(e.name || '');
    const bad = (why) => ({ ok: false, error: 'небезопасная запись в архиве «' + raw.slice(0, 160) + '»: ' + why + ' (распаковка отменена)' });
    if (e.comparable === false) return bad('кодировка имени не подтверждена');
    if (!raw) return bad('пустое имя');
    if (raw.indexOf('\0') !== -1) return bad('нулевой байт в имени');
    if (/^[/\\]/.test(raw)) return bad('абсолютный путь');
    if (/^[A-Za-z]:/.test(raw) || raw.indexOf(':') !== -1) return bad('двоеточие в имени (диск или поток NTFS)');
    if (e.isLink) return bad('символическая ссылка');
    const segs = raw.replace(/[/\\]+$/, '').split(/[/\\]/);
    for (const s of segs) {
      if (s === '' ) return bad('пустой сегмент пути');
      if (s === '..' || s === '.') return bad('сегмент «' + s + '»');
      if (win) {
        if (/[\x00-\x1f<>"|?*]/.test(s)) return bad('символ, недопустимый в имени файла Windows');
        if (/[. ]$/.test(s)) return bad('имя оканчивается точкой или пробелом');
        if (WIN_RESERVED_NAME.test(s)) return bad('имя устройства Windows');
      }
    }
    const rel = segs.join(P.sep);
    const full = P.resolve(root, rel);
    if (full !== root && full.indexOf(root.endsWith(P.sep) ? root : root + P.sep) !== 0) return bad('путь выходит за каталог распаковки');
    const key = fold ? rel.normalize('NFD').toLowerCase().toUpperCase().normalize('NFD') : rel;
    if (seen.has(key)) return bad('имя повторяется в архиве' + (fold ? ' (без учёта регистра)' : ''));
    seen.add(key);
    if (rel.length > maxRelLen) maxRelLen = rel.length;
  }
  return { ok: true, maxRelLen };
}

// Сверка распакованного с каталогом архива: каждый файл на месте, обычный файл, нужного
// размера. fs Node на Windows сам переводит длинные пути в \\?\ — сверка идёт и там, где
// старые средства Windows уже не видят файл. → { ok:true, files } | { ok:false, error }.
function verifyUnpacked(entries, destDir, platform = process.platform) {
  const valid = validateZipEntries(entries, destDir, platform);
  if (!valid.ok) return valid;
  // Filesystem case/normalization tables can differ from JavaScript's Unicode version.
  const fileIds = platform === 'darwin' || platform === 'win32' ? new Set() : null;
  let files = 0;
  for (const e of entries) {
    const rel = String(e.name).split(/[/\\]/).filter(Boolean);
    const f = path.join(destDir, ...rel);
    let st = null;
    try { st = fs.lstatSync(f, { bigint: true }); } catch (x) { st = null; }
    if (e.isDir) {
      if (!st || !st.isDirectory()) return { ok: false, error: 'после распаковки нет каталога ' + rel.join('/') };
      continue;
    }
    if (!st || !st.isFile()) return { ok: false, error: 'после распаковки нет файла ' + rel.join('/') + ' — распаковка неполная' };
    if (fileIds && st.ino !== 0n) {
      const id = st.dev + '/' + st.ino;
      if (fileIds.has(id)) return { ok: false, error: 'записи архива указывают на один файл: ' + rel.join('/') };
      fileIds.add(id);
    }
    if (Number(st.size) !== Number(e.size)) return { ok: false, error: 'после распаковки у ' + rel.join('/') + ' размер ' + st.size + ' вместо ' + e.size + ' — распаковка неполная' };
    files++;
  }
  return { ok: true, files };
}

// Поэлементная распаковка для Windows PowerShell 5.1. Без единого командлета (как
// VERIFY_DIR_SCRIPT выше): потомок с урезанным окружением на первом командлете заново
// разбирает модули System32 — 18–32 с на запуск. Прежний вариант с Add-Type платил это
// на КАЖДОМ компоненте. Сборки грузятся по полному имени (GAC), пути приходят окружением
// (HM_UNZIP_SRC/HM_UNZIP_DST), а не текстом команды — экранировать нечего. Каждый путь
// получает префикс \\?\ ([char]92 вместо обратных косых, чтобы не путаться в экранировании
// JS): .NET 4.6.2+ в powershell 5.1 работает без старой обработки путей, и MAX_PATH ему не
// предел. Проверки путей здесь — второй рубеж: основной — validateZipEntries в Node ДО запуска.
const UNZIP_WIN_SCRIPT =
  "$ErrorActionPreference='Stop';" +
  "[void][System.Reflection.Assembly]::Load('System.IO.Compression, Version=4.0.0.0, Culture=neutral, PublicKeyToken=b77a5c561934e089');" +
  "[void][System.Reflection.Assembly]::Load('System.IO.Compression.FileSystem, Version=4.0.0.0, Culture=neutral, PublicKeyToken=b77a5c561934e089');" +
  "$bs=[string][char]92;" +
  "$root=[System.IO.Path]::GetFullPath($env:HM_UNZIP_DST).TrimEnd([char]92)+$bs;" +
  "if($root.StartsWith($bs+$bs)){$lp=$bs+$bs+'?'+$bs+'UNC'+$bs+$root.Substring(2)}else{$lp=$bs+$bs+'?'+$bs+$root};" +
  "$z=[System.IO.Compression.ZipFile]::OpenRead($env:HM_UNZIP_SRC);$n=0;" +
  "$made=[System.Collections.Generic.HashSet[string]]::new([System.StringComparer]::OrdinalIgnoreCase);" +
  "try{foreach($e in $z.Entries){" +
  "$rel=$e.FullName.Replace([char]47,[char]92);" +
  "if($rel.Length -eq 0 -or $rel.StartsWith($bs) -or $rel.Contains(':')){throw ('HMUNZIP-UNSAFE '+$e.FullName)};" +
  "foreach($s in $rel.TrimEnd([char]92).Split([char]92)){if($s -eq '..' -or $s -eq '.' -or $s -eq ''){throw ('HMUNZIP-UNSAFE '+$e.FullName)}};" +
  "$full=$lp+$rel;" +
  "if($rel.EndsWith($bs)){if($made.Add($full.TrimEnd([char]92))){[void][System.IO.Directory]::CreateDirectory($full)};continue};" +
  "$dir=$full.Substring(0,$full.LastIndexOf([char]92));" +
  "if($made.Add($dir)){[void][System.IO.Directory]::CreateDirectory($dir)};" +
  "[System.IO.Compression.ZipFileExtensions]::ExtractToFile($e,$full,$false);$n++" +
  "}}finally{$z.Dispose()};" +
  "[Console]::Out.Write('HMUNZIP-OK '+$n)";

// Распаковка zip доверенным системным распаковщиком по АБСОЛЮТНОМУ пути с
// очищенным env (анти-PATH-hijack). Пересоздаёт целевой каталог с нуля.
// Порядок: каталог архива проверяется (validateZipEntries) → распаковка → сверка
// распакованного (verifyUnpacked). → { ok:true, files, maxRelLen, via } | { ok:false, error }.
function unpackZip(zipPath, destDir) {
  try {
    try { fs.rmSync(destDir, { recursive: true, force: true }); } catch (e) { /* ignore */ }
    fs.mkdirSync(destDir, { recursive: true });
    const env = trustedEnv();
    const listing = readZipEntries(zipPath);
    if (!listing.ok) return { ok: false, error: listing.error };
    const valid = validateZipEntries(listing.entries, destDir, process.platform);
    if (!valid.ok) return { ok: false, error: valid.error };
    // Таймаут распаковки. Она идёт СИНХРОННО в главном процессе Electron: пока
    // spawnSync не вернулся, окно не перерисовывается и кнопки не отвечают. Без предела
    // повисший распаковщик (сетевой диск отвалился, антивирус держит файл, битый
    // архив на файловой системе, которая не отдаёт ошибку) морозил установщик
    // НАВСЕГДА — человек видел мёртвое окно и мог только убить процесс. Порог щедрый:
    // архивы до гигабайта на медленном диске распаковываются минутами, рвать честную
    // работу нельзя. Ниже таймаут отдаёт r.error и превращается во внятный отказ шага.
    const UNPACK_TIMEOUT_MS = 15 * 60 * 1000;
    let via = '';
    if (process.platform === 'win32') {
      // 1) powershell 5.1, поэлементно через \\?\ (UNZIP_WIN_SCRIPT). Нет powershell в
      //    System32 — сразу к запасному tar.exe: проверка путей выше уже пройдена.
      const ps = winPowershellPath();
      let psErr = ps ? '' : 'powershell не найден в System32';
      if (ps) {
        // encoding НЕ 'utf8': powershell.exe пишет в кодовой странице консоли
        // (см. decodeConsole выше) — берём вывод буфером и декодируем реальной CP,
        // иначе кириллица в тексте .NET-исключения приезжает пользователю мусором.
        const r = spawnSync(ps,
          ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', UNZIP_WIN_SCRIPT],
          { windowsHide: true, env: Object.assign({}, env, { HM_UNZIP_SRC: zipPath, HM_UNZIP_DST: destDir }),
            stdio: ['ignore', 'pipe', 'pipe'], timeout: UNPACK_TIMEOUT_MS });
        if (r.error) {
          const timedOut = r.error && (r.error.code === 'ETIMEDOUT' || /ETIMEDOUT/.test(String(r.error.message || '')));
          // Таймаут не повторяем другим распаковщиком: тот упёрся бы в то же (диск, антивирус).
          if (timedOut) return { ok: false, error: 'распаковка не завершилась за 15 минут и была прервана (диск занят, антивирус или повреждённый архив) — повтори шаг' };
          psErr = String(r.error.message || r.error);
        }
        if (!r.error && r.status !== 0) {
          const text = decodeConsole(r.stderr) || decodeConsole(r.stdout);
          psErr = (text || ('powershell exit ' + r.status)).trim();
          // Отказ по пути — не «распаковщик не справился», а «архив опасен»: второй путь не пробуем.
          if (/HMUNZIP-UNSAFE/.test(psErr)) return { ok: false, error: 'небезопасная запись в архиве (распаковка отменена): ' + psErr.slice(0, 300) };
        }
        if (!r.error && r.status === 0) via = 'powershell';
      }
      // 2) Запасной путь — системный tar.exe (Windows 10 1803+; libarchive сам строит
      //    \\?\-пути и по умолчанию не пишет за пределы -C). Каталог — с нуля.
      if (!via) {
        const tar = sysBin('tar.exe');
        if (!tar || !safeIsFile(tar)) return { ok: false, error: psErr + '; запасного tar.exe в System32 нет — распаковка невозможна (fail-closed)' };
        try { fs.rmSync(destDir, { recursive: true, force: true }); } catch (e) { /* ignore */ }
        fs.mkdirSync(destDir, { recursive: true });
        const t = spawnSync(tar, ['-x', '-f', zipPath, '-C', destDir],
          { windowsHide: true, env, stdio: ['ignore', 'pipe', 'pipe'], timeout: UNPACK_TIMEOUT_MS });
        if (t.error || t.status !== 0) {
          const ttext = t.error ? String(t.error.message || t.error) : (decodeConsole(t.stderr) || decodeConsole(t.stdout) || ('tar exit ' + t.status)).trim();
          return { ok: false, error: psErr + '; запасной tar.exe тоже не справился: ' + ttext.slice(0, 300) };
        }
        via = 'tar';
      }
    } else {
      // ditto ПЕРВЫМ, unzip — запасным. Причина из живой установки: в архивах есть
      // файлы с кириллическими именами и флагом UTF-8, а штатный unzip в macOS
      // (Info-ZIP 6.0) флаг не понимает — имя превращается в мусор, запись падает, и
      // unzip ЗАДАЁТ ВОПРОС «Continue? (y/n)», подвешивая шаг навсегда. ditto — родной
      // распаковщик, имена читает верно и вопросов не задаёт.
      // stdin закрыт у ОБОИХ: любой вопрос получает EOF и процесс честно падает.
      // Тот же предел, что и у Windows-ветки выше, и по той же причине: распаковка
      // синхронна, а главный процесс — единственный, кто рисует окно.
      let r = spawnSync('/usr/bin/ditto', ['-x', '-k', zipPath, destDir],
        { encoding: 'utf8', env, stdio: ['ignore', 'pipe', 'pipe'], timeout: UNPACK_TIMEOUT_MS });
      via = 'ditto';
      if (r.error || r.status !== 0) {
        r = spawnSync('/usr/bin/unzip', ['-o', '-q', zipPath, '-d', destDir],
          { encoding: 'utf8', env, stdio: ['ignore', 'pipe', 'pipe'], timeout: UNPACK_TIMEOUT_MS });
        via = 'unzip';
        if (r.error || r.status !== 0) {
          const timedOut = r.error && (r.error.code === 'ETIMEDOUT' || /ETIMEDOUT/.test(String(r.error.message || '')));
          return { ok: false, error: timedOut
            ? 'распаковка не завершилась за 15 минут и была прервана (диск занят или повреждённый архив) — повтори шаг'
            : String((r.stderr || (r.error && r.error.message) || 'распаковка не удалась')).trim() };
        }
      }
    }
    // Код возврата распаковщика — не доказательство: сверяем каждый файл с каталогом архива.
    const check = verifyUnpacked(listing.entries, destDir);
    if (!check.ok) return { ok: false, error: check.error + ' (' + via + ')' };
    return { ok: true, files: check.files, maxRelLen: valid.maxRelLen, via };
  } catch (e) { return { ok: false, error: String(e) }; }
}

// Удалить ВСЕ прежние unpacked-*/unpacking-* каталоги. Fail-closed: если хоть
// один НЕ удалился — { ok:false } (не продолжаем в старом каталоге).
//
// ВАЖНО про параллельные запуски. На POSIX кэш общий и предсказуемый
// (~/Library/Caches/HamidunSetup/<remoteId>), поэтому второй экземпляр
// установщика вычистил бы отсюда unpacked-<sha>, который прямо сейчас отдан
// установочному скрипту как HM_VENDOR и читается им минутами (uv tool install,
// ditto, раскладка конфига) — скрипты падали бы на «нет файла» посреди установки.
// Второго экземпляра теперь не бывает: app.requestSingleInstanceLock() в main.js
// стоит ДО создания окна, и повторный запуск лишь поднимает уже открытое окно.
// Если эта блокировка когда-нибудь будет снята — сюда обязан вернуться lock-файл
// на cacheDir (иначе дефект воскреснет молча).
function removeOldUnpacked(cacheDir) {
  let names;
  try { names = fs.readdirSync(cacheDir); }
  catch (e) { return { ok: false, error: 'чтение кэша ' + cacheDir + ': ' + String(e.message || e) }; }
  for (const name of names) {
    if (name.indexOf('unpacked') === 0 || name.indexOf('unpacking') === 0) {
      const p = path.join(cacheDir, name);
      try { fs.rmSync(p, { recursive: true, force: true }); }
      catch (e) { return { ok: false, error: 'не удалить старую распаковку ' + p + ': ' + String(e.message || e) }; }
      if (safeLstat(p)) return { ok: false, error: 'старая распаковка не удалилась: ' + p };
    }
  }
  return { ok: true };
}

// Ошибки, за которыми стоит НЕ «нельзя», а «прямо сейчас занято»: Windows отдаёт их,
// когда файл внутри каталога держит открытым другой процесс. У нас это почти всегда
// антивирус: он открывает на проверку каждый только что распакованный файл, а каталог
// с открытым внутри файлом переименовать нельзя. Через секунду-другую он отпускает.
function isBusyFsError(e) {
  const c = String((e && e.code) || '');
  return c === 'EPERM' || c === 'EACCES' || c === 'EBUSY' || c === 'ENOTEMPTY';
}
// Паузы между попытками публикации (мс). Первая попытка — без паузы.
const PUBLISH_BACKOFF_MS = [0, 150, 400, 900, 1800];
// Синхронная пауза без холостого цикла: freshUnpack вызывается из синхронного
// участка (fetchRemote await'ит его как обычное значение), setTimeout здесь не к чему
// привязать. Atomics.wait просто усыпляет поток на нужное время.
function sleepSync(ms) {
  if (!(ms > 0)) return;
  try { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms); }
  catch (e) { const t = Date.now() + ms; while (Date.now() < t) { /* фолбэк, если SAB запрещён */ } }
}

// Свежая распаковка (FIX-C): fail-closed чистка старых unpacked-* → распаковка в
// НОВЫЙ случайный staging → публикация (rename) в finalDir ТОЛЬКО при полном успехе.
// Ошибка распаковки/освобождения цели → { ok:false } (ничего не публикуем).
//
// ПРО ПУБЛИКАЦИЮ (правка 20.08.2026). Раньше единственный fs.renameSync без ретрая
// был жёстким провалом всего компонента: у учеников это ловилось как
//   EPERM: operation not permitted, rename '…\unpacking-…' -> '…\unpacked-…'
// на шаге VS Code. Причина не в правах: каталог только что распакован НАМИ в нашем же
// защищённом кэше — его на секунду держит антивирус. Поэтому:
//   1) rename повторяется с нарастающими паузами (до ~3.2 с суммарно);
//   2) если и после этого занято — работаем ПРЯМО ИЗ staging и возвращаем его путь.
// Второй пункт ничего не ослабляет: staging — тот же самый ребёнок того же Admins-only
// кэша с теми же правами, содержимое уже проверено по SHA-256, и распаковка полная
// (иначе мы бы сюда не дошли). Атомарность публикации нужна была ради «никогда не
// отдать половину» — а мы отдаём готовый каталог целиком, просто под другим именем.
// → { ok:true, path, published } | { ok:false, error }
// Самый длинный путь распакованного дерева вылез за MAX_PATH — сказать об этом в журнал.
// Распаковка и сверка такие пути переносят (\\?\, fs Node), но install-скрипт, читающий
// дерево старыми средствами Windows (Get-ChildItem | [IO.File]::OpenRead без \\?\), споткнулся
// бы — и в телеметрию ушло бы безликое DirectoryNotFoundException. Пусть причина будет видна.
function longPathNote(dir, maxRelLen) {
  if (process.platform !== 'win32' || !(maxRelLen > 0)) return '';
  const total = String(dir).length + 1 + maxRelLen;
  if (total <= MAX_PATH_WIN) return '';
  return 'внимание: самый длинный путь распаковки — ' + total + ' знаков (предел старых программ Windows ' +
    (MAX_PATH_WIN + 1) + '); если шаг упадёт на «не найдена часть пути», причина в длине пути, а не в файлах';
}

function freshUnpack(zipPath, finalDir, cacheDir, opts) {
  const o = opts || {};
  const sleep = o.sleep || sleepSync;                       // тест подменяет паузы
  const backoff = o.backoffMs || PUBLISH_BACKOFF_MS;
  const rm = removeOldUnpacked(cacheDir);
  if (!rm.ok) return { ok: false, error: rm.error };
  // Имя staging НЕ короче итогового каталога (unpacked-<12 hex>, см. fetchRemote): что
  // поместилось при распаковке, то и прочитается после переименования. Раньше staging было
  // на 45 знаков короче итога — и глубокие пути ломались ровно на переименовании.
  const staging = path.join(cacheDir, 'unpacking-' + crypto.randomBytes(6).toString('hex'));
  const u = unpackZip(zipPath, staging);
  if (!u.ok) { try { fs.rmSync(staging, { recursive: true, force: true }); } catch (e) { /* ignore */ } return { ok: false, error: u.error }; }
  if (safeLstat(finalDir)) { try { fs.rmSync(finalDir, { recursive: true, force: true }); } catch (e) { /* ignore */ } }
  if (safeLstat(finalDir)) { try { fs.rmSync(staging, { recursive: true, force: true }); } catch (e) { /* ignore */ } return { ok: false, error: 'целевой каталог распаковки не освобождён: ' + finalDir }; }
  const lpNote = longPathNote(finalDir, u.maxRelLen);
  let lastErr = null;
  for (let i = 0; i < backoff.length; i++) {
    if (backoff[i]) sleep(backoff[i]);
    try {
      fs.renameSync(staging, finalDir);
      return lpNote
        ? { ok: true, path: finalDir, published: true, attempts: i + 1, note: lpNote }
        : { ok: true, path: finalDir, published: true, attempts: i + 1 };
    } catch (e) {
      lastErr = e;
      if (!isBusyFsError(e)) break;                          // не «занято» — повтор не поможет
    }
  }
  // Занято до конца — но распакованное на месте и полное: используем его как есть.
  if (isBusyFsError(lastErr) && safeLstat(staging)) {
    return {
      ok: true, path: staging, published: false, attempts: backoff.length,
      note: 'публикация распаковки занята (' + String((lastErr && lastErr.code) || '') +
        ') — работаю из рабочего каталога распаковки без переименования',
    };
  }
  try { fs.rmSync(staging, { recursive: true, force: true }); } catch (x) { /* ignore */ }
  return { ok: false, error: 'атомарная публикация распаковки не удалась: ' + String((lastErr && lastErr.message) || lastErr) };
}

// ---- основной вход --------------------------------------------------

// fetchRemote({ entry, cacheDir, onProgress, onLog, timeoutMs, downloadDeadlineMs, tuning })
//   entry     — запись реестра (remoteId, sizeBytes, sha256, mirrors[], …)
//   cacheDir  — admin-owned staging (main.js: %ProgramData%\HamidunSetup\cache\<id>)
//   onProgress({received,total,pct}) — прогресс докачки (для step-list)
//   onLog(str)                       — человекочитаемый лог (в общий лог)
// → { ok:true, path:<unpacked>, bytes, sha256, mirror, cached? } | { ok:false, error }
async function fetchRemote(opts) {
  opts = opts || {};
  const entry = opts.entry;
  const cacheDir = opts.cacheDir;
  const onProgress = opts.onProgress;
  const timeoutMs = opts.timeoutMs || CONNECT_TIMEOUT;
  const dlDeadline = opts.downloadDeadlineMs || DOWNLOAD_DEADLINE;
  const tuning = opts.tuning || null;
  const log = (m) => { try { opts.onLog && opts.onLog(m); } catch (e) { /* ignore */ } };

  if (!entry || !entry.remoteId) return { ok: false, error: 'нет записи реестра для компонента' };
  if (!cacheDir) return { ok: false, error: 'не задан cacheDir' };

  // P0-1 (fail-closed): sha256 ОБЯЗАТЕЛЕН и валиден. Нет валидного sha в реестре →
  // компонент НЕ ставится. Проверяем ПЕРВЫМ — до любой файловой активности.
  const expectedSha = String(entry.sha256 || '').toLowerCase();
  if (!SHA_RE.test(expectedSha)) {
    return { ok: false, error: 'нет валидного SHA-256 в реестре для «' + entry.remoteId + '» — установка remote-компонента заблокирована (fail-closed)' };
  }
  const expectedSize = Number(entry.sizeBytes || 0);

  // Проверяем защищённость staging (Windows: каталог УЖЕ рождён атомарно Admins-only
  // в main.js winMakeSecureDir; здесь ТОЛЬКО verify, без create/icacls). Fail-closed:
  // не защищён → НЕ ставим. В test-mode (транспорт подменён юнит-тестом) ACL-гейт
  // пропускаем — подменить openStreamImpl атакующий не может (in-proc переменная).
  if (!openStreamImpl) {
    const h = ensureCacheSecure(cacheDir, log);
    if (!h.ok) return { ok: false, error: 'staging-каталог не защищён — установка remote-компонента заблокирована (fail-closed): ' + h.error };
  } else {
    try { fs.mkdirSync(cacheDir, { recursive: true }); }
    catch (e) { return { ok: false, error: 'не удалось создать кэш ' + cacheDir + ': ' + e.message }; }
    const dc = ensureSafeDir(cacheDir);
    if (!dc.ok) return { ok: false, error: dc.error };
  }

  const archivePath = path.join(cacheDir, entry.remoteId + '.zip');
  // 12 hex sha в имени, а не все 64: на Windows кэш — C:\ProgramData\HmDeElev-<32 hex>, и
  // полный sha удлинял КАЖДЫЙ путь распаковки на 52 знака — глубокие файлы nomad-src и
  // config-pack уходили за MAX_PATH (живой провал win/lite 25.11.2026, см. readZipEntries).
  // Уникальность имени здесь не защита: removeOldUnpacked чистит всё прежнее до распаковки.
  const unpackDir = path.join(cacheDir, 'unpacked-' + expectedSha.slice(0, 12));

  // Идемпотентность: валидный архив уже в кэше (sha ок) → сеть не трогаем, но
  // РАСПАКОВЫВАЕМ ЗАНОВО в свежий каталог (FIX-C). Файл в admin-owned кэше — имя
  // не подменить, поэтому name-based sha256File здесь безопасен.
  if (safeIsFile(archivePath)) {
    const got = await sha256File(archivePath);
    if (got === expectedSha) {
      const u = freshUnpack(archivePath, unpackDir, cacheDir);
      if (!u.ok) return { ok: false, error: 'кэш валиден, но распаковка не удалась: ' + u.error };
      if (u.note) log('  ' + u.note);
      log('Уже в кэше (SHA-256 совпал) — пропускаю скачивание: ' + entry.remoteId);
      return { ok: true, path: u.path || unpackDir, cached: true, sha256: expectedSha, bytes: expectedSize };
    }
    try { fs.unlinkSync(archivePath); } catch (e) { /* ignore */ }
  } else if (safeLstat(archivePath)) {
    try { fs.rmSync(archivePath, { recursive: true, force: true }); } catch (e) { /* ignore */ }
  }

  const mirrors = (entry.mirrors || []).map((m) => m && m.url).filter(isFetchableUrl);
  if (!mirrors.length) return { ok: false, error: 'нет доступных зеркал для ' + entry.remoteId + ' (R2 — заглушка)' };

  // Пробинг с абсолютным дедлайном на каждый (allSettled — один зависший probe
  // не блокирует остальные). Живые — по возрастанию латентности, мёртвые в хвост.
  const settled = await Promise.allSettled(mirrors.map((u) => probeMirror(u, timeoutMs)));
  const probes = settled.map((r, i) => (r.status === 'fulfilled' ? r.value : { url: mirrors[i], ok: false }));
  const live = probes.filter((p) => p.ok).sort((a, b) => a.ms - b.ms).map((p) => p.url);
  const dead = mirrors.filter((u) => live.indexOf(u) === -1);
  const order = live.concat(dead);
  log('Зеркал живых: ' + live.length + ' из ' + mirrors.length +
      (live.length ? ' (быстрейшее: ' + hostOf(live[0]) + ')' : ''));

  let lastErr = 'неизвестно';
  for (const url of order) {
    const deadlineAt = Date.now() + dlDeadline;
    log('Качаю ' + entry.remoteId + ' из ' + hostOf(url) + ' …');

    // Приватный temp-файл (O_EXCL) в защищённом кэше; УДЕРЖИВАЕМ fd весь download+hash.
    let tmp;
    try { tmp = openExclTemp(cacheDir); }
    catch (e) { lastErr = 'temp: ' + String(e.message || e); log('  ! ' + lastErr); continue; }

    let dr;
    try {
      dr = await downloadToFd(url, tmp.fd, expectedSize, onProgress, timeoutMs, deadlineAt, tuning);
      try { fs.fsyncSync(tmp.fd); } catch (e) { /* ignore */ }
    } finally { try { fs.closeSync(tmp.fd); } catch (e) { /* ignore */ } }

    if (!dr.ok) {
      lastErr = dr.error || 'скачивание не удалось';
      try { fs.unlinkSync(tmp.name); } catch (e) { /* ignore */ }
      log('  ! ' + lastErr);
      continue; // сетевой сбой/дедлайн этого зеркала — следующее зеркало
    }

    // sha посчитан ПОТОКОВО по held-fd — без переоткрытия по имени (FIX-B).
    if (dr.sha !== expectedSha) {
      lastErr = 'SHA-256 не совпал (ожид ' + expectedSha.slice(0, 12) + '…, получено ' + (dr.sha || '?').slice(0, 12) + '…)';
      try { fs.unlinkSync(tmp.name); } catch (e) { /* ignore */ }
      log('  ! ' + lastErr + ' — удаляю, пробую следующее зеркало');
      continue;
    }

    // sha ок → атомарно фиксируем стабильный <remoteId>.zip и распаковываем заново.
    try {
      try { fs.rmSync(archivePath, { recursive: true, force: true }); } catch (e) { /* ignore */ }
      fs.renameSync(tmp.name, archivePath);
    } catch (e) {
      try { fs.unlinkSync(tmp.name); } catch (x) { /* ignore */ }
      lastErr = 'не удалось зафиксировать архив: ' + String(e.message || e);
      log('  ! ' + lastErr);
      continue;
    }
    const u = freshUnpack(archivePath, unpackDir, cacheDir);
    if (!u.ok) { lastErr = 'распаковка: ' + u.error; log('  ! ' + lastErr); return { ok: false, error: 'распаковка не удалась (fail-closed): ' + u.error }; }
    if (u.note) log('  ' + u.note);

    log('Готово: ' + entry.remoteId + ' — ' + fmtMB(dr.bytes) + ', целостность подтверждена (SHA-256).');
    return { ok: true, path: u.path || unpackDir, bytes: dr.bytes, sha256: dr.sha, mirror: url };
  }

  return { ok: false, error: 'все зеркала не сработали: ' + lastErr };
}

module.exports = {
  fetchRemote,
  pickEntry,
  isFetchableUrl,
  sha256File,
  unpackZip,
  readZipEntries,         // тесты: разбор центрального каталога (ZIP64, флаг UTF-8, ссылки)
  validateZipEntries,     // тесты: zip-slip / ссылки / ADS / имена устройств — ДО распаковки
  verifyUnpacked,         // тесты: сверка распакованного с каталогом архива
  UNZIP_WIN_SCRIPT,       // тест-хук: скрипт распаковки (без командлетов, пути через env)
  freshUnpack,
  removeOldUnpacked,
  probeMirror,
  downloadToFd,
  ipInPrivateRange,
  // системные пути (для main.js — единый источник правды по FIX-E)
  winSystemRoot,
  winSystem32,
  sysBin,
  winPowershellPath,
  winProgramData,
  decodeConsole,          // для тестов: ошибка распаковки декодируется реальной CP консоли
  consoleCodePage,        // для тестов: некоторые DOS-страницы (437/850/852) не кодируют кириллицу вовсе
  // security-хелперы (для отчёта/тестов)
  ensureCacheSecure,      // Windows: проверка атомарно-защищённого кэша (без create/icacls)
  verifyDirSecureWin,     // SID-based проверка owner+DACL (Windows)
  VERIFY_DIR_SCRIPT,      // тест-хук: текст скрипта проверки (тест следит, что в нём нет командлетов)
  verifyDirsSecureWin,    // пакетная проверка одним запуском PowerShell (стартовая уборка main.js)
  VERIFY_DIRS_SCRIPT,     // тест-хук: скрипт пакетной проверки (тоже без командлетов)
  // тест-хук: подмена транспорта openStream для детерминированных resume-тестов.
  __setOpenStreamImpl: (fn) => { openStreamImpl = fn || null; }
};
