'use strict';

// Фаза 2 (переделка): ЖЁСТКО ЗАШИТЫЙ per-component аллоулист целей деинсталляции.
// ЧИСТЫЙ модуль (без electron), тестируемый.
//
// МОДЕЛЬ ДОВЕРИЯ (новая): цели удаления вычисляет ТОЛЬКО этот доверенный код из
// ИЗВЕСТНЫХ мест установки (пути строятся от homedir/валидированных корней).
// Квитанции (receipts) в user-writable ~/.hamidun-setup БОЛЬШЕ НЕ являются
// источником путей удаления — они лишь installed-маркер {id, version, installedAt}
// для решения, показывать ли кнопку «Удалить» в UI. Компрометация/подмена
// квитанции НЕ может увести удаление в чужой путь: подобранные в ней artifacts
// игнорируются целиком.
//
// Типы целей (строго типизированные; исполняет main через uninstall-exec c guard-ом):
//   file        — ТОЧНЫЙ файл (не каталог); отсутствует → пропуск
//   dirtree     — точный allowlisted подкаталог с известным installer-owned контентом
//                 (контент курса, venv uv-тула, каталог приложения) — рекурсивно.
//                 НИКОГДА не применяется к каталогам с пользовательскими данными.
//   emptydir    — родительский каталог; удалять ТОЛЬКО если реально пуст
//   reg         — точное значение HKCU-реестра {key, value} (только Windows)
//   pathentry   — точная запись пользовательского PATH; убирается ТОЛЬКО если
//                 каталог установки реально ОТСУТСТВУЕТ (guard: не junction,
//                 не подменён — P0-5) после удаления файлов
//   profileline — ТОЧНАЯ installer-строка в разрешённом rc-файле (~/.zshrc и
//                 т.п., macOS); полное совпадение строки, не подстрока (P0-6)
//   launchagent — точный label + точный plist-путь (macOS)
//   appbundle   — точный .app-бандл; удаляется ТОЛЬКО при подтверждённой
//                 идентичности (CFBundleIdentifier из ДОВЕРЕННОГО vendor + пин TeamID)
//   killproc    — best-effort остановка НАШЕГО процесса перед удалением (Windows: image
//                 точного имени .exe; macOS: pattern — ERE для `pkill -f`, привязанный к
//                 исполняемому файлу установленного бандла, а не подстрока имени)
// (типа uvtool больше НЕТ — P0-2: деинсталлятор не запускает user-writable
//  uv.exe; инвентарь uv-тула удаляется напрямую file/dirtree-целями)
//
// preserve[] — пути, которые деинсталляция ОБЯЗАНА пережить (пользовательское
// состояние: прогресс курса, SSH-конфиг моста, заметки и граф ~/.ai-memory, API-ключи
// харнессов в config.json, ключи и память Hermes). Guard добавляет их в protected-набор;
// сами цели структурно их не задевают (siblings).

const path = require('path');

// P0 (портируемость тестов): ctx.platform — ЯВНЫЙ параметр, независимый от
// process.platform (продукт всегда вызывает с ctx.platform === process.platform,
// но тесты намеренно проверяют win32-ветку логики и на не-Windows CI-раннере —
// иначе win32-путь целиком непроверяем без физической Windows-машины). Общий
// require('path') резолвится в path.win32 ТОЛЬКО когда сам процесс — Windows;
// на macOS/Linux он был path.posix и молча ломал разделители в win32-сценарии
// (обратные слэши не считались разделителями). platformPath(ctx.platform)
// выбирает правильный модуль ПО ПАРАМЕТРУ, а не по хосту.
function platformPath(platform) { return platform === 'win32' ? path.win32 : path.posix; }

// v1: компоненты, у которых АВТО-УДАЛЕНИЕ ВРЕМЕННО ОТКЛЮЧЕНО (устанавливаются, но не
// удаляются установщиком). Nomad — из-за TOCTOU/data-loss риска в сносе venv/шимов
// (Codex P0). Гейт применяется и в UI (кнопка «Удалить» скрыта), и в main (ранний
// отказ уже на входе в uninstall-обработчик), и здесь (case возвращает пустой план).
const UNINSTALL_DISABLED = new Set(['nomad']);

// Пин издателя маскота (Apple Team ID) — как в scripts/macos/mascot.sh.
const MASCOT_TEAM_ID = '3VN93XA9DY';

// Порт, на котором скрепка слушает хуки Claude Code (PORT в её lib.rs; mascot.ps1/.sh ждут health
// именно на нём). По адресу с этим портом в settings.json опознаются её записи.
const MASCOT_HOOK_PORT = 45832;

// P0-6: ТОЧНАЯ installer-строка CLI-прокси моста — verbatim BRIDGE_RC_LINE из
// scripts/macos/bridge.sh. Деинсталляция убирает из rc ТОЛЬКО строки, целиком
// равные ей (после trim); строки, лишь СОДЕРЖАЩИЕ маркер-текст, не трогаются.
const BRIDGE_RC_LINE = '[ -f "$HOME/Library/Application Support/HamidunBridge/cli_proxy.env" ] && . "$HOME/Library/Application Support/HamidunBridge/cli_proxy.env" # Hamidun Bridge CLI proxy';

// Известные install-корни, производные ТОЛЬКО от home (не из подменяемого env).
// Всегда Windows-контекст (вызываются только из isWin-веток) — path.win32 явно,
// вне зависимости от того, на каком хосте выполняется тест/сборка.
function winLocalAppData(home) { return path.win32.join(home, 'AppData', 'Local'); }
function winRoamingAppData(home) { return path.win32.join(home, 'AppData', 'Roaming'); }

// Экранирование строки для POSIX ERE: `pkill -f` принимает расширенное регулярное выражение, а
// путь к бандлу — это `.`, пробелы, а у людей с необычным именем учётки и `+`, `(`, `[`.
function escapeEre(s) { return String(s).replace(/[\\^$.|?*+()[\]{}]/g, '\\$&'); }

// AI DriverPack: маркер «этот бинарь положил установщик» для общих имён в ~/.local/bin (gh, rg,
// ffmpeg). Скрипты gh/ripgrep/ffmpeg пишут ~/.ai-driverpack/owned/<id> ТОЛЬКО когда сами
// скопировали бинарь в ~/.local/bin (Homebrew/winget/чужая копия маркера не получают). «Удалить
// всё» исполняет планы без квитанций — без этого гейта он снёс бы gh.exe/rg.exe/ffmpeg.exe,
// которые человек положил туда сам.
// An old install may have left a shim after its runtime was removed.
function readShim(file, ctx) {
  const fs = require('fs');
  if (!require('./uninstall-exec').checkTarget(file, ctx).ok) return '';
  try {
    const st = fs.lstatSync(file);
    return st.isFile() && st.size <= 8192 ? fs.readFileSync(file, 'utf8') : '';
  } catch (error) { return error.code === 'ENOENT' ? null : ''; }
}

function driverpackOwnedMarker(P, home, id) { return P.join(home, '.ai-driverpack', 'owned', id); }

// Store id of the local-decision router for (CLAUDE_HOME, AI_MEMORY_HOME): the same recipe as the router's store_id()
// and the hook's storeId() — normalised absolute paths, case-folded on Windows, 16 hex digits of SHA-256.
function localDecisionStoreId(P, isWin, claudeHome, memoryHome) {
  const norm = (p) => { const r = P.normalize(String(p)).replace(/[\\/]+$/, ''); return isWin ? r.toLowerCase() : r; };
  return require('crypto').createHash('sha256')
    .update('local-decision-store/v1\u0000' + norm(claudeHome) + '\u0000' + norm(memoryHome), 'utf8').digest('hex').slice(0, 16);
}

// План для утилиты из ~/.local/bin: бинари — только при маркере владения, затем сам маркер,
// пустые каталоги и (Windows) запись PATH, если ~/.local/bin исчез целиком.
function localBinToolPlan(P, home, isWin, id, names, targets, legacyIds = []) {
  const binDir = P.join(home, '.local', 'bin');
  const markers = [id, ...legacyIds].map(name => driverpackOwnedMarker(P, home, name));
  for (const n of names) {
    targets.push({ type: 'file', path: P.join(binDir, n), onlyIfOwnerMarker: markers });
  }
  for (const marker of markers) targets.push({ type: 'file', path: marker });
  targets.push({ type: 'emptydir', path: P.dirname(markers[0]) });
  targets.push({ type: 'emptydir', path: P.join(home, '.ai-driverpack') });
  targets.push({ type: 'emptydir', path: binDir });
  if (isWin) targets.push({ type: 'pathentry', dir: binDir, onlyIfDirGone: true });
}

// Целевая папка курса: значение из ВШИТОГО config.json (course.targetDirDefault),
// НЕ из renderer-env. Зеркало логики course.ps1/course.sh (expand %USERPROFILE%,
// защита от Windows-пути на macOS).
function resolveCourseTarget(raw, home, platform) {
  const P = platformPath(platform);
  const def = P.join(home, 'HamidunCourse');
  if (!raw || typeof raw !== 'string') return def;
  if (platform === 'win32') {
    return raw.replace(/%USERPROFILE%/gi, home);
  }
  // macOS/Linux: Windows-стилевые пути (% или \) → дефолт, ~ → home.
  if (/[%\\]/.test(raw)) return def;
  if (raw.startsWith('~')) return P.join(home, raw.slice(1));
  return raw;
}

// ctx: {
//   platform: 'win32'|'darwin',
//   home: абсолютный homedir,
//   desktop: рабочий стол, УЖЕ проверенный (main.js safeDesktopDir: внутри профиля из токена, без ссылок); пусто → <профиль>/Desktop,
//   courseTargetRaw: config.json course.targetDirDefault (вшитый ресурс),
//   courseShortcut: config.json course.shortcutName (вшитый ресурс),
//   nomadTool: config.json nomad.packageName (вшитый ресурс; после гигиены,
//              иначе дефолт 'hermes-agent') — P1-4,
//   mascotMac: { appName, bundleId } | null — из ДОВЕРЕННОГО vendor-бандла
//              (main резолвит на macOS; null = vendor недоступен → .app НЕ удаляем)
// }
// Возврат: { targets: [...], preserve: [...], notes: [...] } либо null (id не поддержан).
function uninstallTargets(id, ctx) {
  if (!ctx || !ctx.home || !ctx.platform) return null;
  const home = ctx.home;
  const isWin = ctx.platform === 'win32';
  const P = platformPath(ctx.platform);
  const targets = [];
  const preserve = [];
  const notes = [];

  switch (id) {
    case 'course': {
      const target = resolveCourseTarget(ctx.courseTargetRaw, home, ctx.platform);
      const courseDir = P.join(target, 'vibecoding-course');
      // Контент архива курса (тот же набор, что install-скрипт сносит при обновлении).
      for (const sub of ['tracks', P.join('.claude', 'skills'), P.join('.claude', 'commands'), P.join('.course', 'knowledge')]) {
        targets.push({ type: 'dirtree', path: P.join(courseDir, sub), why: 'контент архива курса' });
      }
      // Список сверен С АРХИВОМ (vendor/course/vibecoding-course.zip, листинг: 133 файла).
      // send_beacon.mjs в нём есть, а в плане удаления его не было — .course не пустел,
      // и emptydir-цель ниже молча не срабатывала.
      //
      // sandbox/README.md сюда НЕ добавлен, хотя в архиве он тоже есть: sandbox стоит в
      // preserve ниже, то есть объявлен защищённым намеренно — это песочница ученика.
      // Проверка защиты (uninstall-exec.js) такую цель отклоняет как «внутри
      // защищённого», и правильно делает: один наш README не стоит того, чтобы
      // ковыряться внутри неприкосновенной папки. Он останется — вместе с работой.
      for (const f of ['CLAUDE.md', 'AGENTS.md', 'README.md',
        P.join('.course', 'config.yaml'), P.join('.course', 'state.example.json'),
        P.join('.course', 'send_beacon.mjs')]) {
        targets.push({ type: 'file', path: P.join(courseDir, f) });
      }
      // Лаунчер, который кладёт САМ установщик (course.ps1:212) — внутрь папки курса,
      // а не на стол. Его в архиве нет, поэтому в «контенте архива» он не значился и
      // не удалялся вовсе. На macOS лаунчер лежит на рабочем столе и уже покрыт целью
      // ярлыка ниже.
      if (isWin) targets.push({ type: 'file', path: P.join(courseDir, 'Запустить курс.cmd') });
      // Ярлык на рабочем столе — имя ТОЛЬКО из вшитого config.json.
      const shortcut = String(ctx.courseShortcut || 'Курс вайбкодинг (Claude Code)');
      const desktop = ctx.desktop || P.join(home, 'Desktop');
      targets.push({ type: 'file', path: P.join(desktop, shortcut + (isWin ? '.lnk' : '.command')) });
      // Родители — только если пусты. ПРОГРЕСС УЧЕНИКА СВЯЩЕНЕН: sandbox,
      // state.json, identity.json, settings.local.json переживают удаление —
      // если они есть, каталоги НЕ пусты и остаются.
      targets.push({ type: 'emptydir', path: P.join(courseDir, '.claude') });
      targets.push({ type: 'emptydir', path: P.join(courseDir, '.course') });
      targets.push({ type: 'emptydir', path: courseDir });
      targets.push({ type: 'emptydir', path: target });
      preserve.push(
        P.join(courseDir, 'sandbox'),
        P.join(courseDir, '.course', 'state.json'),
        P.join(courseDir, '.course', 'identity.json'),
        P.join(courseDir, '.claude', 'settings.local.json')
      );
      notes.push('Прогресс курса (sandbox, state.json, identity.json, накопленные разрешения) НЕ удаляется.');
      notes.push('Наставник в ~/.claude и твои данные НЕ тронуты.');
      break;
    }

    case 'uv': {
      if (isWin) {
        const dest = P.join(winLocalAppData(home), 'Programs', 'uv');
        // ТОЛЬКО наши точные файлы — НЕ рекурсивный снос каталога.
        targets.push({ type: 'file', path: P.join(dest, 'uv.exe') });
        targets.push({ type: 'file', path: P.join(dest, 'uvx.exe') });
        targets.push({ type: 'emptydir', path: dest });
        // PATH-запись убираем ТОЛЬКО если каталог опустел/исчез (чужие файлы в нём →
        // запись остаётся, чтобы не сломать чужие инструменты).
        targets.push({ type: 'pathentry', dir: dest, onlyIfDirGone: true });
      } else {
        targets.push({ type: 'file', path: P.join(home, '.local', 'bin', 'uv') });
        targets.push({ type: 'file', path: P.join(home, '.local', 'bin', 'uvx') });
        // ~/.local/bin — ОБЩИЙ каталог (claude/nomad и др.): НИКОГДА не удаляем.
      }
      notes.push('Python и чужие инструменты НЕ трогаю.');
      break;
    }

    case 'bridge': {
      if (isWin) {
        const dst = P.join(winLocalAppData(home), 'HamidunBridge');
        targets.push({ type: 'file', path: P.join(dst, 'bridge_agent.py') });
        // config.json (SSH-креды ученика) СОХРАНЯЕТСЯ → каталог не пуст → остаётся.
        targets.push({ type: 'emptydir', path: dst });
        targets.push({ type: 'reg', hive: 'HKCU', key: 'Software\\Microsoft\\Windows\\CurrentVersion\\Run', value: 'HamidunBridge' });
        preserve.push(P.join(dst, 'config.json'));
      } else {
        const dst = P.join(home, 'Library', 'Application Support', 'HamidunBridge');
        targets.push({
          type: 'launchagent', label: 'com.hamidun.bridge',
          plist: P.join(home, 'Library', 'LaunchAgents', 'com.hamidun.bridge.plist')
        });
        targets.push({ type: 'file', path: P.join(dst, 'bridge_agent.py') });
        targets.push({ type: 'emptydir', path: dst });
        // P0-6: удаляем ТОЛЬКО строку, ТОЧНО РАВНУЮ installer-строке из bridge.sh
        // (BRIDGE_RC_LINE, verbatim) — НЕ любую строку, содержащую маркер-подстроку.
        targets.push({ type: 'profileline', file: P.join(home, '.zshrc'), line: BRIDGE_RC_LINE });
        targets.push({ type: 'profileline', file: P.join(home, '.bash_profile'), line: BRIDGE_RC_LINE });
        preserve.push(P.join(dst, 'config.json'));
      }
      notes.push('config.json моста (SSH-настройки) НЕ удаляется.');
      break;
    }

    case 'mascot': {
      // Хуки в ~/.claude/settings.json прописывает само приложение скрепки при запуске
      // (четырнадцать http-записей на её порт 45832); установщик лишь подставляет порт в
      // плейсхолдер пака, если пак его несёт (mascot.ps1 §4 / mascot.sh). Снять их при
      // удалении надо, иначе записи навсегда остаются указывать на порт, где никто не
      // слушает. Замер: обращение на закрытый локальный порт под Windows отбивается НЕ
      // мгновенно (SYN уходит в повтор) — 2,2 с на попытку, то есть около полуминуты
      // мёртвого ожидания в КАЖДОЙ сессии Claude Code. Самолечение живёт внутри самой
      // скрепки и после удаления сработать не может.
      //
      // Записи УДАЛЯЮТСЯ (только скрепочные — по адресу, см. isMascotHookUrl). Раньше адрес
      // возвращали к плейсхолдеру пака `127.0.0.1:VSCODE_PORT/hook`, но это не URL
      // (new URL бросает ERR_INVALID_URL): Claude Code видел в settings.json невалидный хук и
      // показывал Settings Error — удаление воспроизводило поломку, ради которой его ждали.
      //
      // Операция платформонезависимая: файл один и тот же на Windows и macOS.
      targets.push({
        type: 'hookentries',
        file: P.join(home, '.claude', 'settings.json'),
        port: MASCOT_HOOK_PORT,
        why: 'записи хуков скрепки (адрес http://127.0.0.1:' + MASCOT_HOOK_PORT + '/hook) убрать из settings.json'
      });
      if (isWin) {
        const destDir = P.join(winLocalAppData(home), 'Programs', 'ClaudeMascot');
        targets.push({ type: 'killproc', image: 'claude-mascot.exe' });
        // Каталог приложения (installer-owned, пользовательских данных не содержит).
        targets.push({ type: 'dirtree', path: destDir, why: 'каталог приложения скрепки' });
        targets.push({ type: 'file', path: P.join(home, '.claude-mascot', '.installed') });
        targets.push({ type: 'emptydir', path: P.join(home, '.claude-mascot') });
        // Ярлык в меню «Пуск»: с 06.10.2026 mascot.ps1 кладёт его ВМЕСТО автозапуска
        // (решение владельца, строка A26). Корень — от home, как у остальных целей.
        // bestEffort: профиль, где AppData\Roaming лежит за junction, установка обходит молча
        // (ярлыка там нет), и обязательная цель делала бы каждое «Удалить» невыполнимым из-за
        // файла, которого нет. Ярлык, оставленный перенаправлением папки, — косметика.
        targets.push({ type: 'file', bestEffort: true, path: P.join(winRoamingAppData(home), 'Microsoft', 'Windows', 'Start Menu', 'Programs', 'Claude Mascot.lnk') });
        // Автозапуск прошлых версий: до 06.10.2026 установка прописывала его всегда, и у
        // людей со старой установкой он есть — снять его при удалении всё ещё наша работа.
        // onlyIfValueIs: имя ClaudeMascot могло занять и чужое значение — снимаем, только если оно
        // ведёт на наш exe (установка при повторном запуске рассуждает так же: _mascot.ps1).
        targets.push({ type: 'reg', hive: 'HKCU', key: 'Software\\Microsoft\\Windows\\CurrentVersion\\Run', value: 'ClaudeMascot', onlyIfValueIs: P.join(destDir, 'claude-mascot.exe') });
      } else {
        // LaunchAgent прошлых версий (с 06.10.2026 mascot.sh его не ставит, а оставшийся
        // от старой установки снимает) — у старых установок он есть, удалить его нужно.
        targets.push({
          type: 'launchagent', label: 'com.hamidun.claude-mascot',
          plist: P.join(home, 'Library', 'LaunchAgents', 'com.hamidun.claude-mascot.plist')
        });
        if (ctx.mascotMac && ctx.mascotMac.appName && /\.app$/i.test(ctx.mascotMac.appName)) {
          // Шаблон для `pkill -f` — по полной командной строке. Прежнее голое «claude-mascot» убивало
          // ЛЮБОЙ процесс того же пользователя, где эта подстрока просто встречается (редактор,
          // открытый на ~/.claude-mascot, tail по журналу, терминал в папке проекта). Теперь
          // это исполняемый файл ИМЕННО установленного бандла: в форме `/Contents/MacOS/…`, как
          // mascot.sh при установке, и привязанный к началу командной строки (argv[0] — путь к
          // бинарю; редактор, получивший этот путь аргументом, под шаблон не попадает).
          const mascotBundle = P.join(home, 'Applications', ctx.mascotMac.appName);
          targets.push({ type: 'killproc', pattern: '^' + escapeEre(mascotBundle + '/Contents/MacOS/') });
          targets.push({
            type: 'appbundle',
            path: P.join(home, 'Applications', ctx.mascotMac.appName),
            expectBundleId: String(ctx.mascotMac.bundleId || ''),
            teamId: MASCOT_TEAM_ID
          });
        } else {
          // Vendor недоступен (например, .app перетащили из dmg) → имя/идентичность
          // бандла подтвердить нечем → .app НЕ удаляем (fail-closed).
          notes.push('Vendor недоступен — .app скрепки не удаляю (не могу подтвердить идентичность). Удали из ~/Applications вручную.');
        }
        targets.push({ type: 'file', path: P.join(home, '.claude-mascot', '.installed') });
        targets.push({ type: 'emptydir', path: P.join(home, '.claude-mascot') });
      }
      notes.push('Из ~/.claude/settings.json убираю только записи хуков скрепки (адрес http://127.0.0.1:' + MASCOT_HOOK_PORT + '/hook); твои хуки и остальные настройки НЕ трогаю.');
      break;
    }

    // ---- AI DriverPack ---------------------------------------------------------------
    // Все цели — точные файлы, положенные scripts/{windows,macos}/<id>.{ps1,sh}. Пользовательские
    // данные (заметки памяти, API-ключи в config.json, состояние Hermes) — в preserve.

    case 'ai-memory': {
      const memHome = P.join(home, '.ai-memory');
      const binDir = P.join(home, '.local', 'bin');
      const runtime = P.join(memHome, 'ai-memory-runtime.mjs');
      for (const name of isWin ? ['ai-memory', 'ai-memory.cmd'] : ['ai-memory']) {
        const file = P.join(binDir, name);
        const shim = readShim(file, ctx);
        if (shim === null) targets.push({ type: 'file', path: file, onlyIfOwnerMarker: [runtime] });
        else if (/\.ai-memory[\\/]ai-memory-runtime\.mjs/.test(shim)) targets.push({ type: 'file', path: file });
      }
      targets.push({ type: 'file', path: runtime });
      // Совместимый вход bin/ai-decide.mjs (одна строка import рантайма) — его тоже кладёт установщик.
      targets.push({ type: 'file', path: P.join(memHome, 'bin', 'ai-decide.mjs') });
      targets.push({ type: 'emptydir', path: P.join(memHome, 'bin') });
      targets.push({ type: 'file', path: P.join(memHome, 'mcp-config.json') });
      targets.push({ type: 'file', path: P.join(memHome, 'tfidf-index.json'), why: 'кэш поиска (пересобирается из заметок)' });
      targets.push({ type: 'file', path: P.join(binDir, 'ai-decide') });
      if (isWin) targets.push({ type: 'file', path: P.join(binDir, 'ai-decide.cmd') });
      targets.push({ type: 'emptydir', path: binDir });
      if (isWin) targets.push({ type: 'pathentry', dir: binDir, onlyIfDirGone: true });
      preserve.push(
        P.join(memHome, 'notes'),
        P.join(memHome, 'MEMORY.md'),
        P.join(memHome, 'graph.json'),
        P.join(memHome, 'trajectories.jsonl'),
        P.join(memHome, 'sessions.jsonl')
      );
      notes.push('Твоя память НЕ удаляется: заметки (notes), MEMORY.md, граф, траектории и журнал сессий в ~/.ai-memory остаются.');
      notes.push('Запись «ai-memory» в ~/.claude.json не трогаю — после удаления убери её из mcpServers, чтобы Claude Code не искал сервер.');
      break;
    }

    case 'local-decision': {
      // Первым снимается разрешение ~/.ai-driverpack/local-decision.json: без него хук молчит, а тёплый
      // сервер роутера сам завершается за доли секунды и отпускает decision-venv. Файлы внутри ~/.claude —
      // bestEffort: uninstall-exec защищает весь ~/.claude от удаления (protectedRoots), и сейчас они честно
      // остаются с пометкой «оставлен», не превращая «Удалить» и «Удалить всё» в вечный провал.
      const ad = P.join(home, '.ai-driverpack');
      const ch = P.join(home, '.claude');
      const mg = P.join(ch, 'memory-graph');
      const owned = driverpackOwnedMarker(P, home, 'local-decision');
      targets.push({ type: 'file', path: P.join(ad, 'local-decision.json'), why: 'разрешение компонента: без него хук молчит' });
      targets.push({ type: 'file', bestEffort: true, path: P.join(ch, 'hooks', 'skill-decision-hook.mjs') });
      targets.push({ type: 'file', bestEffort: true, path: P.join(ch, 'scripts', 'skill_decision_router.py') });
      // Shared caches of the first release (directly in memory-graph) — still cleaned up after an upgrade.
      for (const f of ['skills_router_vectors.npz', 'skills_router_meta.json', 'skills_router_server.json']) {
        targets.push({ type: 'file', bestEffort: true, path: P.join(mg, f) });
      }
      // Private IPC of the warm server (memory-graph/ipc, owner-only): state with the token and the start marker of
      // the default store. Only files — never a tree or an «emptydir» inside the protected ~/.claude; the server
      // itself deletes its state when the permit above disappears.
      const ldSid = localDecisionStoreId(P, isWin, ch, P.join(home, '.ai-memory'));
      for (const f of ['server_' + ldSid + '.json', 'server_' + ldSid + '.json.starting']) {
        targets.push({ type: 'file', bestEffort: true, path: P.join(mg, 'ipc', f), why: 'состояние тёплого сервера роутера (токен)' });
      }
      // Router caches of the default store in the private memory-graph/cache (note text, paths, vectors): files only.
      for (const f of ['skills_router_vectors_' + ldSid + '.npz', 'skills_router_meta_' + ldSid + '.json',
        'notes_vectors_' + ldSid + '.npz', 'notes_vectors_' + ldSid + '.json']) {
        targets.push({ type: 'file', bestEffort: true, path: P.join(mg, 'cache', f), why: 'кэш роутера (тексты и пути заметок, векторы)' });
      }
      // Модель — только если её положил сам установщик (маркер владения): иначе это модель человека,
      // и её же читает поиск памяти memory_vec.py из конфига.
      let ownsModel = false;
      try { ownsModel = require('fs').lstatSync(owned).isFile(); } catch (e) { ownsModel = false; }
      if (ownsModel) {
        for (const f of ['model_quantized.onnx', 'tokenizer.json', 'config.json', 'tokenizer_config.json', 'special_tokens_map.json']) {
          targets.push({ type: 'file', bestEffort: true, path: P.join(mg, 'onnx', f), why: 'модель ONNX, скачанная установщиком' });
        }
      }
      targets.push({ type: 'file', path: owned });
      targets.push({ type: 'emptydir', path: P.dirname(owned) });
      targets.push({ type: 'file', path: P.join(ad, 'decision-python.txt') });
      targets.push({ type: 'dirtree', path: P.join(ad, 'decision-venv'), why: 'окружение Python роутера (onnxruntime, tokenizers, numpy)' });
      targets.push({ type: 'emptydir', path: ad });
      preserve.push(
        P.join(ch, 'projects'),
        P.join(home, '.ai-memory'),
        P.join(ch, 'settings.json'),
        P.join(mg, 'notes_vectors.npz'),
        P.join(mg, 'notes_vectors.json')
      );
      notes.push('Твоя память и настройки НЕ удаляются: ~/.claude/projects, ~/.ai-memory, ~/.claude/settings.json и индекс заметок notes_vectors остаются.');
      notes.push('Каталог ~/.claude защищён от удаления: роутер, хук и кэши ' + (ownsModel ? 'и скачанная модель ' : '') +
        'остаются на месте, но компонент выключен — хук молчит. Убрать вручную: ~/.claude/scripts/skill_decision_router.py, ~/.claude/hooks/skill-decision-hook.mjs, ~/.claude/memory-graph/cache и ~/.claude/memory-graph/skills_router_*.');
      if (!ownsModel) notes.push('Модель ONNX в ~/.claude/memory-graph/onnx не трогаю: её положил не установщик, ею пользуется поиск памяти memory_vec.py.');
      notes.push('Запись UserPromptSubmit со skill-decision-hook.mjs в ~/.claude/settings.json не трогаю — после удаления убери её вручную, иначе Claude Code напишет, что файла хука нет.');
      break;
    }

    case 'deepseek-harness':
    case 'kimi-harness': {
      const isDs = id === 'deepseek-harness';
      if (!isDs) {
        localBinToolPlan(P, home, isWin, 'kimi', [isWin ? 'kimi.exe' : 'kimi'], targets, ['kimi-harness']);
      }
      const sub = isDs ? 'deepseek' : 'kimi';
      const runtime = isDs ? 'deepseek-agent.mjs' : 'kimi-agent.mjs';
      const cmd = isDs ? 'deepseek-code' : 'kimi-code';
      const dir = P.join(home, '.ai-driverpack', sub);
      const binDir = P.join(home, '.local', 'bin');
      targets.push({ type: 'file', path: P.join(dir, runtime) });
      targets.push({ type: 'file', path: P.join(binDir, cmd) });
      if (isWin) targets.push({ type: 'file', path: P.join(binDir, cmd + '.cmd') });
      // config.json (API-ключ) сохраняется → каталог не пуст → остаётся.
      targets.push({ type: 'emptydir', path: dir });
      targets.push({ type: 'emptydir', path: P.join(home, '.ai-driverpack') });
      targets.push({ type: 'emptydir', path: binDir });
      if (isWin) targets.push({ type: 'pathentry', dir: binDir, onlyIfDirGone: true });
      preserve.push(P.join(dir, 'config.json'));
      notes.push('config.json с твоим API-ключом ' + (isDs ? 'DeepSeek' : 'Moonshot') + ' (~/.ai-driverpack/' + sub + ') НЕ удаляется.');
      break;
    }

    case 'opencode': {
      localBinToolPlan(P, home, isWin, id, [isWin ? 'opencode.exe' : 'opencode'], targets);
      preserve.push(P.join(home, '.config', 'opencode'));
      break;
    }
    case 'openclaw': {
      const state = P.join(home, '.openclaw');
      // Existing CLI installations can receive skills on a skipped install. Only a
      // successful CLI install creates a receipt; its contents never supply paths.
      if (ctx.openclawInstalledBySetup) {
        const prefix = isWin ? P.join(winRoamingAppData(home), 'npm') : P.join(home, '.local');
        const pkg = isWin ? P.join(prefix, 'node_modules', id) : P.join(prefix, 'lib', 'node_modules', id);
        if (isWin) {
          for (const shim of ['openclaw', 'openclaw.cmd', 'openclaw.ps1']) {
            targets.push({ type: 'file', path: P.join(prefix, shim) });
          }
        } else {
          targets.push({ type: 'file', path: P.join(prefix, 'bin', id), npmLinkPackage: pkg });
        }
        targets.push({ type: 'dirtree', path: pkg, onlyIfContains: 'package.json' });
      }
      targets.push({ type: 'file', path: driverpackOwnedMarker(P, home, 'openclaw-skills') });
      targets.push({ type: 'emptydir', path: state });
      if (isWin) targets.push({ type: 'emptydir', path: P.join(home, '.ai-driverpack', 'openclaw') });
      preserve.push(P.join(state, 'openclaw.json'), P.join(state, 'skills'));
      notes.push('Настройки шлюза и навыки в ~/.openclaw сохраняются.');
      break;
    }
    case 'hermes': {
      const hp = P.join(home, '.ai-driverpack', 'hermes');
      const binDir = P.join(home, '.local', 'bin');
      targets.push({ type: 'file', path: P.join(binDir, 'hermes-harness') });
      if (isWin) targets.push({ type: 'file', path: P.join(binDir, 'hermes-harness.cmd') });
      for (const name of isWin ? ['hermes', 'hermes.cmd'] : ['hermes']) {
        const file = P.join(binDir, name);
        // The installer may have left a pre-existing standalone Hermes command in place.
        if ((readShim(file, ctx) || '').includes('hm-managed: hermes')) targets.push({ type: 'file', path: file });
      }
      targets.push({ type: 'dirtree', path: P.join(hp, 'hermes-agent'), onlyIfContains: 'install-stamp.json' });
      // Both installers reserve this runtime directory under the managed Hermes root.
      if (ctx.hermesInstalledBySetup) targets.push({ type: 'dirtree', path: P.join(hp, 'python') });
      targets.push({ type: 'dirtree', path: P.join(hp, 'venv'), why: 'изолированный venv hermes-agent' });
      targets.push({ type: 'file', path: P.join(hp, 'config.yaml') });
      targets.push({ type: 'emptydir', path: hp });
      targets.push({ type: 'emptydir', path: P.join(home, '.ai-driverpack') });
      // Состояние самого Hermes (HERMES_HOME = ~/.ai-driverpack/hermes): ключи, память, сессии, навыки.
      preserve.push(
        P.join(hp, '.env'),
        P.join(hp, 'memories'),
        P.join(hp, 'sessions'),
        P.join(hp, 'skills')
      );
      notes.push('Хостовый Hermes (%LOCALAPPDATA%\\hermes, ~/.hermes) установщик не ставил и не трогает.');
      notes.push('Ключи (.env), память, сессии и навыки Hermes в ~/.ai-driverpack/hermes НЕ удаляются.');
      break;
    }

    case 'gh': {
      localBinToolPlan(P, home, isWin, 'gh', [isWin ? 'gh.exe' : 'gh'], targets);
      notes.push('Удаляю только gh, который установщик сам положил в ~/.local/bin. gh из Homebrew/winget и вход в GitHub (~/.config/gh) НЕ трогаю.');
      break;
    }

    case 'ripgrep': {
      localBinToolPlan(P, home, isWin, 'ripgrep', [isWin ? 'rg.exe' : 'rg'], targets);
      notes.push('Удаляю только rg, который установщик сам положил в ~/.local/bin; ripgrep из Homebrew НЕ трогаю.');
      break;
    }

    case 'ffmpeg': {
      localBinToolPlan(P, home, isWin, 'ffmpeg',
        isWin ? ['ffmpeg.exe', 'ffprobe.exe'] : ['ffmpeg', 'ffprobe'], targets);
      notes.push(isWin
        ? 'Удаляю только ffmpeg.exe и ffprobe.exe, которые установщик сам положил в ~/.local/bin.'
        : 'На macOS FFmpeg ставится через Homebrew — его удаляет `brew uninstall ffmpeg`; чужие копии в ~/.local/bin НЕ трогаю.');
      break;
    }

    case 'nomad': {
      // v1: АВТО-УДАЛЕНИЕ NOMAD ОТКЛЮЧЕНО (уровень целей). Codex нашёл 4 P0 + 2 P1,
      // ВСЕ — в удалении Nomad (TOCTOU-нора при сносе venv/шимов + клона исходников,
      // риск затереть чужой uv-tool/venv пользователя с тем же именем пакета). Решение
      // владельца: в v1 Nomad ПО-ПРЕЖНЕМУ СТАВИТСЯ, но НЕ авто-удаляется — так разом
      // снимается весь data-loss риск. Возвращаем ПУСТОЙ план + явный флаг
      // uninstallSupported:false: доверенный код НЕ вычисляет НИ ОДНОЙ цели удаления
      // Nomad; исполнять нечего. main дополнительно отбивает Nomad-uninstall ранним
      // гейтом (UNINSTALL_DISABLED), а UI не показывает кнопку «Удалить» для Nomad.
      // Полноценный Nomad-uninstall вернём позже отдельной фазой, когда TOCTOU закроем.
      notes.push('Авто-удаление Nomad в этой версии отключено — Nomad остаётся установленным (при необходимости удали вручную). uv, Python и твой config.yaml не трогаются.');
      return { targets: [], preserve: [], notes, uninstallSupported: false };
    }

    default:
      return null; // компонент не поддерживает деинсталляцию — отказ (fail-closed)
  }

  return { targets, preserve, notes };
}

// A27: План полного удаления стека («Удалить всё»).
// По умолчанию ~/.claude и ~/CLAUDE.md сохраняются; если includeClaude === true,
// перед их удалением создаётся резервная копия секретов и базы чатов в ~/.claude-backup-<ts>.
function uninstallAllPlan(ctx = {}) {
  const platform = (ctx && ctx.platform) || process.platform;
  const home = (ctx && ctx.home) || '';
  if (!home) return null;
  const P = platformPath(platform);
  const includeClaude = !!(ctx && ctx.includeClaude);
  // AI DriverPack идёт после uv: планы делят ~/.local/bin, а emptydir/pathentry каждого плана
  // срабатывают, только когда каталог действительно опустел.
  const componentIds = ['mascot', 'bridge', 'course', 'uv',
    'ai-memory', 'local-decision', 'deepseek-harness', 'kimi-harness', 'hermes', 'openclaw', 'opencode', 'gh', 'ripgrep', 'ffmpeg'];
  const backupTargets = [
    P.join(home, '.claude', '.credentials.master.env'),
    P.join(home, '.claude', 'chats.db'),
    P.join(home, '.claude', 'chats.db-wal'),
    P.join(home, '.claude', 'chats.db-shm'),
    P.join(home, '.claude', 'memory'),
    P.join(home, '.claude', 'settings.local.json'),
    P.join(home, '.claude', 'CLAUDE.md'),
    P.join(home, 'CLAUDE.md')
  ];
  const extraTargets = [
    { type: 'dirtree', path: P.join(home, 'HamidunStart'), why: 'памятка HamidunStart' }
  ];
  if (includeClaude) {
    extraTargets.push({
      type: 'dirtree',
      path: P.join(home, '.claude'),
      why: 'каталог конфига ~/.claude (после резервной копии секретов)',
      allowClaudeCleanup: true
    });
    extraTargets.push({
      type: 'file',
      path: P.join(home, 'CLAUDE.md'),
      why: 'корневой ~/CLAUDE.md',
      allowClaudeCleanup: true
    });
  }
  extraTargets.push({
    type: 'dirtree',
    path: P.join(home, '.hamidun-setup'),
    why: 'служебный каталог установщика ~/.hamidun-setup',
    allowSetupCleanup: true
  });
  const extraPaths = extraTargets.map((t) => t.path);
  const componentPlans = {};
  for (const cid of componentIds) {
    componentPlans[cid] = uninstallTargets(cid, Object.assign({}, ctx, { platform, home }));
  }
  return {
    componentIds,
    includeClaude,
    backupTargets,
    extraPaths,
    extraTargets,
    componentPlans
  };
}

module.exports = {
  uninstallTargets,
  uninstallAllPlan,
  resolveCourseTarget,
  MASCOT_TEAM_ID,
  MASCOT_HOOK_PORT,
  BRIDGE_RC_LINE,
  UNINSTALL_DISABLED
};

