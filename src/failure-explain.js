'use strict';
// ===========================================================================
// ЧЕЛОВЕЧЕСКИЙ ПЕРЕВОД МАШИННОГО ПРОВАЛА (failure-explain.js)
// ===========================================================================
// Живой случай 07.08.2026 (Intel Mac): у ученика на экране была простыня вида
//   PYO3_PYTHON="/Users/.../.cache/uv/builds-v0/.tmp17xznI/bin/python"
//   "cargo" "rustc" "--profile" "release" ... error: ... openssl-sys v0.9.117
// По ней невозможно понять НИЧЕГО: ни что случилось, ни виноват ли ты, ни что
// делать. Компонент просто краснел «завершено с кодом 1».
//
// Предоставляет:
//   1) explainScriptFailure(tail) — легаси-совместимость (kind, short, lines)
//   2) summarizeFailure(tail, opts) — выжимка вывода (phase, lines, oneLine)
//   3) explainFailure(errorContext) — Interface Contract M1 (Failure Explainer) ↔ M4 (Nika Copilot):
//      explainFailure(errorContext: { code: string, rawLog: string, platform: 'win32' | 'darwin' }):
//        { summary: string, steps: string[], quickActionId?: string, rootCause?: string, kind?: string, retryable?: boolean }
//
// Порядок важен: правила проверяются сверху вниз, первое совпавшее выигрывает.
// Сверху — самые конкретные (компиляция из исходников, целостность, пути), снизу — общие (сеть).

const { redactSecrets } = require('./support-report');

const FAILURE_RULES = [
  {
    kind: 'av-access-violation',
    code: '108',
    re: /0xC0000005|3221225477|STATUS_ACCESS_VIOLATION/i,
    short: 'антивирус заблокировал запуск процесса установки',
    summary: 'Процесс установки был принудительно прерван защитником или сторонним антивирусом (код 0xC0000005 / 3221225477).',
    rootCause: 'Сторонний антивирус (Kaspersky, Dr.Web, Avast) или агрессивный перехватчик заблокировал распаковку исполняемого файла.',
    steps: [
      'Временно приостанови защиту стороннего антивируса на 10 минут.',
      'Нажми «Повторить» на этом шаге.',
    ],
    quickActionId: 'retry_step',
    retryable: true,
    platform: 'win32',
    lines: [
      'Что произошло: сторонний антивирус оборвал процесс установки с кодом 0xC0000005.',
      'Что делать: поставь антивирус на паузу на 10 минут и нажми «Повторить».',
    ],
  },
  {
    kind: 'vpn-localhost-oauth',
    code: '109',
    re: /127\.0\.0\.1:\d{1,5}(?=[^\r\n]{0,300}oauth)[^\r\n]{0,300}(?:ECONNREFUSED|timeout)|localhost(?=[^\r\n]{0,300}failed)[^\r\n]{0,300}callback|verification_required[^\r\n]{0,300}403/i,
    short: 'VPN перехватил локальный вход или аккаунт ждёт подтверждения',
    summary: 'Локальный адрес 127.0.0.1 перехвачен VPN-клиентом при входе по OAuth, либо аккаунт просит подтверждение на сайте.',
    rootCause: 'Некоторые VPN в режиме TUN уводят трафик localhost/127.0.0.1 в туннель, и браузер не может вернуть токен в терминал.',
    steps: [
      'Добавь 127.0.0.1 и localhost в исключения (Bypass / Direct) своего VPN-клиента.',
      'Если видишь 403 verification_required — один раз открой claude.ai в браузере и подтверди вход.',
    ],
    quickActionId: 'open_start_here',
    retryable: true,
    lines: [
      'Что произошло: VPN увёл локальный адрес 127.0.0.1 в туннель либо аккаунт ждёт подтверждения в браузере.',
      'Что делать: добавь 127.0.0.1 и localhost в исключения VPN и проверь вход на сайте claude.ai.',
    ],
  },
  {
    kind: 'no-prebuilt-binary',
    re: /\bcargo\b|\brustc\b|PYO3_PYTHON|PYO3_ENVIRONMENT_SIGNATURE|maturin|setuptools[-_]rust|openssl-sys|Cargo\.toml|Rust compiler|error: linker/i,
    short: 'нет готовой версии под этот компьютер',
    summary: 'Для одной из библиотек нет готовой скомпилированной версии под тип процессора твоего компьютера.',
    rootCause: 'Программа попыталась собрать библиотеку из исходного кода с помощью компилятора Rust/C, но на обычном компьютере нет компиляторов и системных библиотек.',
    steps: [
      'Повторять установку бесполезно — результат будет тот же.',
      'Нажми «Скопировать отчёт для поддержки» и пришли текст боту поддержки — нужна сборка под твою машину.',
    ],
    quickActionId: 'copy_support_report',
    retryable: false,
    lines: [
      'Что произошло: одной из нужных библиотек больше не выпускают готовую версию',
      'для твоего типа компьютера. Программа попыталась собрать её прямо здесь из',
      'исходного кода (строки про cargo / rustc / PyO3 выше — это компилятор) и не',
      'смогла: на обычном компьютере нет ни компилятора, ни системных библиотек.',
      'Это НЕ поломка твоего компьютера и НЕ проблема с интернетом.',
      'Повторять установку бесполезно — результат будет тот же.',
      'Что делать: пришли этот журнал установки в бота поддержки. Нужна сборка',
      'под твою машину — сделаем и пришлём.',
    ],
  },
  {
    kind: 'no-distribution',
    re: /No matching distribution found|Could not find a version that satisfies|ERESOLVE|EBADPLATFORM|Unsupported platform/i,
    short: 'подходящей версии пакета не существует',
    summary: 'Подходящей версии одного из пакетов не существует для твоей операционной системы и процессора.',
    rootCause: 'Пакет отсутствует как во встроенном кэше установщика, так и в репозитории пакетов.',
    steps: [
      'Повторять установку бесполезно — это не проблема с сетью.',
      'Пришли отчёт установки в бота поддержки.',
    ],
    quickActionId: 'copy_support_report',
    retryable: false,
    lines: [
      'Что произошло: подходящей версии одного из пакетов нет ни внутри установщика,',
      'ни в интернете — именно для твоей операционной системы и типа процессора.',
      'Это НЕ проблема с сетью: повтор даст тот же результат.',
      'Что делать: пришли этот журнал установки в бота поддержки.',
    ],
  },
  {
    kind: 'artifact-integrity',
    code: '105',
    re: /БЕЗОПАСНОСТЬ:(?![^\r\n]{0,80}(?:fail-closed|подтвержден))|НЕ СОВПАЛ SHA-256|манифест целостности не найден|нет записи для|не задан HM_VENDOR|checksums\.json[^\r\n]{0,300}(?:missing|not found|invalid)|хэш не совпал|(?:SHA-?256|checksum|hash)[^\r\n]{0,80}(?:mismatch|does not match|failed)/i,
    short: 'файл не прошёл проверку подлинности',
    summary: 'Установочный файл не прошёл проверку контрольной суммы (SHA-256 не совпал с эталоном).',
    rootCause: 'Перед запуском установщик сверяет каждый файл с манифестом безопасности. Файл повреждён при скачивании либо подменён.',
    steps: [
      'Установщик намеренно заблокировал запуск неподтверждённого файла.',
      'Повтор даст тот же результат. Пришли отчёт в бота поддержки — выпустим проверенную сборку.',
    ],
    quickActionId: 'copy_support_report',
    retryable: false,
    lines: [
      'Что произошло: перед запуском мы сверяем каждый вшитый файл с эталоном, и',
      'сверка не сошлась. Мы намеренно НЕ запускаем такой файл.',
      'Твой компьютер тут ни при чём, и интернет тоже: повтор даст тот же результат.',
      'Что делать: пришли этот журнал установки в бота поддержки — почти наверняка',
      'нужна свежая сборка, и мы её выпустим.',
    ],
  },
  {
    kind: 'cyrillic-path',
    code: '101',
    re: /Non-ASCII characters in path|npm ERR! code ENOTEMPTY[^\r\n]{0,300}Users\\[^\x00-\x7F]|node-gyp(?=[^\r\n]{0,300}Users\\[^\x00-\x7F])[^\r\n]{0,300}failed|path contains non-ascii|кириллиц[^\r\n]{0,300}в пути|путь пользователя содержит русские/i,
    short: 'в пути к учётной записи содержатся русские буквы',
    summary: 'В пути к папке пользователя Windows присутствуют русские буквы или пробелы.',
    rootCause: 'Стандартные инсталляторы (Node.js, npm, uv, Python) падают из-за несовпадения кодировок Windows ANSI (CP1251) и UTF-8.',
    steps: [
      'Нажми кнопку «Исправить путь (NTFS junction)» для создания безопасного алиаса.',
      'Повтори установку компонента.',
    ],
    quickActionId: 'retry_with_linksafe',
    retryable: true,
    platform: 'win32',
    lines: [
      'Что произошло: путь к папке пользователя содержит русские буквы или пробелы.',
      'Инструменты Node.js, npm и Python падают из-за ошибок кодировки пути.',
      'Что делать: нажми «Исправить путь (NTFS junction)» и повтори установку.',
    ],
  },
  {
    kind: 'venv-locked',
    code: '102',
    re: /NodeService[^\r\n]{0,300}locked|cannot access[^\r\n]{0,300}venv\\Scripts|DirectorySearch[^\r\n]{0,300}venv|Resource temporarily unavailable[^\r\n]{0,300}venv|The process cannot access the file because it is being used by another process[^\r\n]{0,300}venv/i,
    short: 'файлы виртуального окружения заблокированы фоновым процессом',
    summary: 'Файлы виртуального окружения Python заняты другим процессом (службой VS Code).',
    rootCause: 'Фоновые процессы редактора VS Code удерживают дескрипторы каталога Scripts, блокируя обновление или очистку venv.',
    steps: [
      'Закрой все открытые окна VS Code и Cursor.',
      'Нажми «Закрыть процессы редактора и повторить».',
    ],
    quickActionId: 'close_vscode_and_retry',
    retryable: true,
    platform: 'win32',
    lines: [
      'Что произошло: каталог виртуального окружения занят фоновым процессом VS Code.',
      'Что делать: закрой редактор и нажми «Повторить».',
    ],
  },
  {
    kind: 'webview2-missing',
    re: /СКРЕПКА НЕ ЗАРАБОТАЕТ/i,
    short: 'в Windows нет компонента, которым скрепка рисует окно',
    summary: 'В системе не установлен компонент Microsoft Edge WebView2 Runtime.',
    rootCause: 'Tauri-приложению скрепки необходим системный рантайм WebView2 для отображения интерфейса.',
    steps: [
      'Скачай и установи Microsoft Edge WebView2 Runtime (Evergreen Standalone Installer).',
      'Запусти установщик заново (Claude Code и редактор работают и без скрепки).',
    ],
    quickActionId: 'install_webview2',
    retryable: false,
    platform: 'win32',
    lines: [
      'Что произошло: скрепке нужен WebView2 Runtime — часть Windows, которой она',
      'рисует своё окно. На Windows 11 он стоит из коробки, на части Windows 10 его',
      'нет. Файлы скрепки установлены, но показать себя ей нечем.',
      'Это НЕ поломка твоего компьютера и не проблема с интернетом.',
      'Что делать: поставь Microsoft Edge WebView2 Runtime (Evergreen Standalone',
      'Installer) с https://developer.microsoft.com/microsoft-edge/webview2/ и запусти',
      'скрепку заново. Всё остальное установлено и работает без неё: скрепка',
      'косметическая, Claude Code, редактор и курс от этого не страдают.',
    ],
  },
  {
    kind: 'disk-full',
    code: '106',
    re: /No space left on device|ENOSPC|not enough space|недостаточно места|нет свободного места|диск переполнен/i,
    short: 'закончилось место на диске',
    summary: 'На целевом диске закончилось свободное место для установки.',
    rootCause: 'Операционная система вернула ошибку ENOSPC при записи файлов распаковки.',
    steps: [
      'Освободи 5–10 ГБ на системном диске (Корзина, загрузки, временные файлы).',
      'Нажми «Повторить» на этом шаге.',
    ],
    quickActionId: 'free_disk_space_and_retry',
    retryable: false,
    lines: [
      'Что произошло: на диске закончилось свободное место.',
      'Что делать: освободи 5-10 ГБ (Корзина, «Хранилище» в настройках) и нажми',
      '«Повторить» на этом шаге.',
    ],
  },
  {
    kind: 'admin-cancelled',
    re: /User canceled|User cancelled|\(-128\)|отменено пользователем|Authorization cancel/i,
    short: 'окно с паролем закрыли',
    summary: 'Запрос пароля администратора был отклонён или закрыт.',
    rootCause: 'Для установки программы в системную папку требуются права администратора.',
    steps: [
      'Нажми «Повторить».',
      'Введи пароль от своей учётной записи на этом компьютере.',
    ],
    quickActionId: 'retry_step',
    retryable: true,
    lines: [
      'Что произошло: окно с запросом пароля администратора закрыли или пароль',
      'не подошёл — без него установить программу в системную папку нельзя.',
      'Что делать: нажми «Повторить» и введи пароль от своей учётной записи',
      'на этом компьютере (это НЕ пароль от Apple ID и не пароль от Claude).',
    ],
  },
  {
    kind: 'gatekeeper-quarantine',
    code: '103',
    re: /\/AppTranslocation\/|com\.apple\.quarantine/i,
    short: 'macOS изолировала приложение в карантин Gatekeeper',
    summary: 'macOS изолировала приложение в App Translocation из-за карантинного флага Gatekeeper.',
    rootCause: 'Скачанный DMG-образ находится под защитой Gatekeeper и изолирован от пакетов vendor.',
    steps: [
      'Нажми «Снять карантин и перезапустить».',
      'Либо выполни в Терминале: xattr -dr com.apple.quarantine "$DMG".',
    ],
    quickActionId: 'detach_quarantine',
    retryable: true,
    platform: 'darwin',
    lines: [
      'Что произошло: macOS изолировала приложение в App Translocation из-за карантинного флага.',
      'Что делать: нажми «Снять карантин и перезапустить» для автоматического исправления.',
    ],
  },
  {
    kind: 'gatekeeper',
    re: /spctl|not notarized|rejected source=|Gatekeeper|code signature|подпись\/нотаризац/i,
    short: 'система не смогла проверить подпись программы',
    summary: 'macOS не смогла подтвердить подпись или нотаризацию приложения.',
    rootCause: 'Проверка подписи не смогла связаться с серверами Apple из-за ограничений сети.',
    steps: [
      'Включи VPN или смени сеть и нажми «Повторить».',
    ],
    quickActionId: 'retry_step',
    retryable: true,
    lines: [
      'Что произошло: компьютер не смог подтвердить подпись устанавливаемой',
      'программы. Чаще всего это ограниченный интернет: проверка подписи ходит на',
      'серверы Apple, и из некоторых сетей они недоступны.',
      'Мы намеренно НЕ ставим программу, подпись которой не подтвердилась.',
      'Что делать: включи VPN или смени сеть и нажми «Повторить».',
    ],
  },
  {
    kind: 'bash-unbound-variable',
    re: /unbound variable|EMPTY_ARR[^\r\n]{0,300}unbound/i,
    short: 'ошибка скрипта bash 3.2: обращение к пустой переменной',
    summary: 'Скрипт оболочки macOS bash 3.2 завершился аварийно при раскрытии пустого массива.',
    rootCause: 'Стандартный /bin/bash 3.2 в macOS под режимом set -u считает пустое раскрытие "${arr[@]}" обращением к необъявленной переменной.',
    steps: [
      'Пришли отчёт установки в бота поддержки для выпуска исправления скрипта.',
    ],
    quickActionId: 'copy_support_report',
    retryable: false,
    platform: 'darwin',
    lines: [
      'Что произошло: системный bash 3.2 на Mac завершился с ошибкой unbound variable.',
      'Что делать: пришли журнал установки в бота поддержки.',
    ],
  },
  {
    kind: 'python-version-mismatch',
    code: '107',
    re: /Python 3\.12[^\r\n]{0,300}required|unsupported Python version|CLT-шим \/usr\/bin\/python3 без Command Line Tools|xcrun: error: invalid active developer path|No module named venv|Python3 не найден/i,
    short: 'неподходящая версия Python или не установлены Command Line Tools',
    summary: 'В системе не найден Python 3.12+ либо системный шим /usr/bin/python3 не активирован.',
    rootCause: 'На Mac не установлены инструменты Command Line Tools (CLT) либо в PATH обнаружена несовместимая версия Python.',
    steps: [
      'Выбери «Python-пакеты» (pydeps) и повтори установку: этот компонент устанавливает поддерживаемый Python.',
      'Если macOS сообщает об отсутствии Command Line Tools, выполни xcode-select --install и повтори шаг.',
    ],
    quickActionId: 'retry_step',
    retryable: true,
    lines: [
      'Что произошло: в системе отсутствует поддерживаемая версия Python 3.12+ или Command Line Tools.',
      'Что делать: выбери «Python-пакеты» (pydeps) и повтори установку.',
    ],
  },
  {
    kind: 'deelevation-refusal',
    code: '210',
    re: /НЕ medium -> exit 210|S-1-16-8192[^\r\n]{0,300}refused|de-elevation failed|обёртка увидела НЕ medium/i,
    short: 'отказ де-элевации: требуется запуск от имени обычного пользователя',
    summary: 'Программа требует исполнения с правами обычного пользователя (Medium Integrity), а не Администратора.',
    rootCause: 'Служба de-elevation не смогла безопасно понизить привилегии процесса до токена Medium Integrity (S-1-16-8192).',
    steps: [
      'Запусти установщик от имени обычного пользователя (без «Запуск от имени администратора»).',
    ],
    quickActionId: 'relaunch_without_elevation',
    retryable: true,
    platform: 'win32',
    lines: [
      'Что произошло: процесс запущен с повышенными привилегиями Администратора, которые не удалось безопасно понизить.',
      'Что делать: перезапусти установщик от имени обычного пользователя.',
    ],
  },
  {
    kind: 'exec-policy-blocked',
    code: '197',
    re: /PSSecurityException|running scripts is disabled on this system|UnauthorizedAccess[^\r\n]{0,300}execution of scripts|Execution_Policies/i,
    short: 'политика безопасности Windows блокирует запуск PowerShell',
    summary: 'Политика выполнения сценариев ExecutionPolicy в Windows блокирует скрипты установщика.',
    rootCause: 'В системе включён режим Restricted, запрещающий запуск неподписанных локальных сценариев .ps1.',
    steps: [
      'Нажми «Разрешить скрипты установщика» (-ExecutionPolicy Bypass).',
      'Повтори установку шага.',
    ],
    quickActionId: 'set_exec_policy_bypass',
    retryable: true,
    platform: 'win32',
    lines: [
      'Что произошло: политика безопасности Windows запрещает выполнение сценариев PowerShell.',
      'Что делать: разреши запуск скриптов с флагом Bypass и повтори.',
    ],
  },
  {
    kind: 'access-denied-403',
    re: /\(403\)|\bHTTP(?:\/\d(?:\.\d)?)?[ \t]{1,20}403\b|\b403[ \t]{1,20}(?:Forbidden|Запрещено|Request not allowed)|status(?:[ \t]{0,20}code)?[ \t:]{0,20}403\b|\b451[ \t]{1,20}(?:Unavailable|For Legal)/i,
    short: 'сервер отказал в доступе (ответ 403) — это не обрыв сети',
    summary: 'Сервер загрузки вернул ошибку 403 Forbidden или 451 Unavailable For Legal Reasons.',
    rootCause: 'Сайты Anthropic или OpenAI блокируют запросы из определённых стран и сетей.',
    steps: [
      'Включи системный VPN на весь компьютер (режим TUN).',
      'Нажми «Повторить» на этом шаге.',
    ],
    quickActionId: 'retry_with_vpn',
    retryable: true,
    lines: [
      'Что произошло: сервер ответил «доступ запрещён» (код 403). Интернет при этом',
      'работает. Так отвечают сайты, закрытые для твоей страны или сети (Anthropic,',
      'OpenAI), — или зеркало загрузки временно недоступно.',
      'Что делать: если это загрузка с сайта Anthropic или OpenAI — включи VPN на весь',
      'компьютер (режим TUN) и нажми «Повторить». Не помогло — пришли журнал в бота поддержки.',
    ],
  },
  {
    kind: 'file-locked',
    re: /\bEPERM\b|\bEACCES\b|\bEBUSY\b|operation not permitted|access is denied|отказано в доступе|доступ запрещ|используется другим процессом|being used by another process|UnauthorizedAccessException|sharing violation|-2147024891\b|-2147024864\b|0x80070005\b|0x80070020\b/i,
    short: 'система не дала записать файл (похоже на антивирус)',
    summary: 'Система заблокировала запись или переименование файла (файл занят антивирусом или программой).',
    rootCause: 'Антивирус проверяет вновь созданные файлы, либо дескриптор файла открыт в другом процессе.',
    steps: [
      'Нажми «Повторить» — обычно со второго раза проходит.',
      'Если не помогло: закрой лишние программы, на минуту приостанови антивирус и повтори.',
    ],
    quickActionId: 'retry_step',
    retryable: true,
    lines: [
      'Что произошло: компьютер не дал переименовать или перезаписать только что',
      'распакованный файл. Чаще всего в этот момент его держит антивирус (он',
      'проверяет всё новое) или файл открыт другой программой.',
      'Это НЕ поломка установщика и НЕ проблема с интернетом.',
      'Что делать: нажми «Повторить» — обычно со второго раза проходит. Если не',
      'помогло: закрой лишние программы, на минуту приостанови антивирус и повтори.',
    ],
  },
  {
    kind: 'editor-extension',
    re: /Не установились расширения|Не удалось безопасно доставить расширения|не подтвердилось|CLI VS Code \(code\.cmd\) не найден|расширения не поставить автоматически/i,
    short: 'редактор встал, а его панель — нет',
    summary: 'Редактор установлен, но дополнение (панель Claude Code или Codex) не подтвердилось.',
    rootCause: 'Редактор был открыт во время установки, либо каталог расширений был заблокирован.',
    steps: [
      'Закрой окно редактора и нажми «Повторить».',
      'Если снова не выйдет — открой редактор, раздел Extensions, найди «Claude Code» по имени и нажми Install.',
    ],
    quickActionId: 'open_extensions_in_editor',
    retryable: true,
    lines: [
      'Что произошло: сам редактор установлен, но дополнение (панель Claude Code',
      'или Codex) не подтвердилось. Так бывает, когда редактор в этот момент был',
      'открыт, или магазин расширений оказался недоступен.',
      'Это НЕ мешает работать: Claude Code запускается и из терминала командой claude.',
      'Что делать: нажми «Повторить», предварительно закрыв окно редактора. Если',
      'снова не выйдет — открой редактор, раздел Extensions, найди «Claude Code»',
      'по имени и нажми Install.',
    ],
  },
  {
    kind: 'store-region',
    re: /No package found matching input criteria|Не найден пакет, соответствующий условиям|Не найдено пакетов, соответствующих/i,
    short: 'приложения нет в Microsoft Store твоего региона',
    summary: 'Microsoft Store не отдаёт приложение для региона, указанного в Windows.',
    rootCause: 'Региональные ограничения в каталоге Microsoft Store для утилиты winget.',
    steps: [
      'Приложение необязательное — Claude Code и редактор работают без него.',
      'Если оно нужно: смени страну в параметрах Windows и установи из Microsoft Store вручную.',
    ],
    quickActionId: 'retry_step',
    retryable: true,
    platform: 'win32',
    lines: [
      'Что произошло: Microsoft Store не отдаёт это приложение для региона, который',
      'указан в Windows. Это НЕ поломка установщика и не обрыв сети.',
      'Что делать: приложение необязательное — Claude Code и редактор работают без него.',
      'Если оно нужно: смени страну в «Параметры → Время и язык → Язык и регион» и',
      'поставь его из Microsoft Store вручную.',
    ],
  },
  {
    kind: 'network',
    code: '104',
    re: /Could not resolve host|Connection refused|Connection reset|Temporary failure in name resolution|network is unreachable|timed out|SSL_ERROR|TLS handshake[^\r\n]{0,300}(?:failed|error|timeout)|ETIMEDOUT|ECONNRESET|ECONNREFUSED|ENOTFOUND|EAI_AGAIN/i,
    short: 'оборвалось соединение с интернетом',
    summary: 'Оборвалось соединение с интернетом во время загрузки компонентов.',
    rootCause: 'Сетевой запрос к удалённому серверу прервался по таймауту или сбросу соединения.',
    steps: [
      'Проверь подключение к сети (и VPN, если пользуешься).',
      'Нажми «Повторить» — установщик переключится на резервное зеркало.',
    ],
    quickActionId: 'retry_download',
    retryable: true,
    lines: [
      'Что произошло: оборвалось соединение с интернетом во время загрузки.',
      'Что делать: проверь подключение (и VPN, если пользуешься) и нажми «Повторить».',
    ],
  },
  {
    kind: 'claude-cli-path-missing',
    code: '41',
    re: /claude: command not found|новый Терминал его не видит[^\r\n]{0,300}export PATH|command -v claude[^\r\n]{0,300}exit 41/i,
    short: 'Claude CLI установлен, но командная оболочка не видит путь ~/.local/bin',
    summary: 'Утилита claude установлена в ~/.local/bin, но путь не прописан в переменной PATH нового терминала.',
    rootCause: 'Конфигурационный файл оболочки (.zprofile / .bash_profile) не был обновлён либо требует перезапуска сессии.',
    steps: [
      'Нажми «Добавить ~/.local/bin в PATH» для автоматического обновления профиля.',
      'Открой новое окно терминала.',
    ],
    quickActionId: 'add_local_bin_to_path',
    retryable: true,
    lines: [
      'Что произошло: утилита claude установлена, но командная строка её не видит.',
      'Что делать: добавь ~/.local/bin в PATH или перезапусти терминал.',
    ],
  },
  {
    kind: 'unsupported-os',
    re: /unsupported operating system|operating system is not supported|OS version[^\r\n]{0,300}not supported|версия (?:Windows|macOS)[^\r\n]{0,300}не поддерживается/i,
    short: 'версия операционной системы не поддерживается',
    summary: 'Эта версия операционной системы не поддерживается установщиком.',
    rootCause: 'Компонент требует более новой версии операционной системы.',
    steps: ['Проверь системные требования и обнови ОС.', 'Если обновление невозможно, отправь отчёт в поддержку.'],
    quickActionId: 'copy_support_report',
    retryable: false,
    lines: ['Что произошло: версия ОС не поддерживается.', 'Что делать: обнови ОС или обратись в поддержку.'],
  },
];

// Historical metadata only: exit numbers alone do not identify a failure.
const EXIT_CODE_MAP = Object.freeze({
  '41': 'claude-cli-path-missing',
  '42': 'claude-cli-path-missing',
  '101': 'cyrillic-path',
  '102': 'venv-locked',
  '103': 'gatekeeper-quarantine',
  '104': 'network',
  '105': 'artifact-integrity',
  '106': 'disk-full',
  '107': 'python-version-mismatch',
  '120': 'network',
  '121': 'editor-extension',
  '124': 'network',
  '197': 'exec-policy-blocked',
  '198': 'claude-cli-path-missing',
  '210': 'deelevation-refusal',
  '-2147024891': 'file-locked',
  '0x80070005': 'file-locked',
  '-2147024864': 'file-locked',
  '0x80070020': 'file-locked',
  '-1978335212': 'store-region',
  '0x8A150014': 'store-region',
  '267014': 'network',
  '0x41306': 'network',
});

// tail — последние строки вывода скрипта. Возвращает {kind, short, lines} или null.
// Отдельная чистая функция (без ФС и Electron) — её напрямую гоняет run-tests.js.
function boundedTail(outTail) {
  if (Array.isArray(outTail)) outTail = outTail.slice(-16384).join('\n');
  const safeTail = String(outTail || '').slice(-16384);
  return safeTail;
}

function explainScriptFailure(tail) {
  const safeTail = boundedTail(tail);
  if (!safeTail) return null;
  for (const rule of FAILURE_RULES) {
    if (rule.re.test(safeTail)) return { kind: rule.kind, short: rule.short, lines: rule.lines ? rule.lines.slice() : [] };
  }
  return null;
}

// ===========================================================================
// ВЫЖИМКА ПРОВАЛА (summarizeFailure)
// ===========================================================================
const NOISE_RE = /^[\s=_*.\-–—]*$|^\s*\[?\d{1,3}\s*%|^HM-(RECEIPT|MASCOT)\b|^CHECK\s+(ok|fail|skip)\b/i;
const ERRISH_RE = /ошибк|не удал|не устан|не смог|не найден|не подтверд|не хватает|отказано|запрещ|провал|прерван|\berror\b|\bfail/i;
const ERRISH_EN_RE = /exception|traceback|denied|refused|cannot|can't|could not|unable|not found|no such|timed? out|fatal|abort|EPERM|EACCES|EBUSY|ENOENT|ENOSPC|exit code/i;
const PHASE_RE = /(\.\.\.|…)\s*$/;

function normLines(tail) {
  const arr = Array.isArray(tail) ? tail : String(tail == null ? '' : tail).split(/\r?\n/);
  const out = [];
  for (const raw of arr) {
    const s = redactSecrets(raw).replace(/\s+/g, ' ').trim();
    if (!s || NOISE_RE.test(s)) continue;
    out.push(s);
  }
  return out;
}

function summarizeFailure(tail, opts) {
  const o = opts || {};
  const maxChars = Math.max(40, Number(o.maxChars) || 280);
  const maxLines = Math.max(1, Number(o.maxLines) || 6);
  const lines = normLines(tail);

  let phase = '';
  for (let i = lines.length - 1; i >= 0; i--) {
    if (PHASE_RE.test(lines[i])) { phase = lines[i].replace(/(\.\.\.|…)\s*$/, '').trim(); break; }
  }

  const errish = lines.filter((s) => ERRISH_RE.test(s) || ERRISH_EN_RE.test(s));
  const picked = (errish.length ? errish : lines).slice(-maxLines);

  let phaseShort = phase.replace(/\s*\([^)]*\)\s*$/, '').trim() || phase;
  if (phaseShort.length > 70) phaseShort = phaseShort.slice(0, 69).trim() + '…';
  const head = 'код ' + (o.code === undefined || o.code === null ? '?' : redactSecrets(o.code))
    + (phaseShort ? ' · этап: ' + phaseShort : '');
  let body = '';
  for (let i = picked.length - 1; i >= 0; i--) {
    const next = picked[i] + (body ? ' | ' + body : '');
    if (head.length + 3 + next.length > maxChars) {
      if (!body) {
        const room = maxChars - head.length - 3 - 1;
        if (room > 8) body = picked[i].slice(0, room).trim() + '…';
      }
      break;
    }
    body = next;
  }
  const oneLine = body ? head + ' · ' + body : head;
  return { phase, lines: picked, oneLine };
}

// Each translation is [summary, rootCause, ...steps]. Legacy Russian short/lines stay in RULES.
const FAILURE_TEXT = {
  "av-access-violation": {
    en: ["Antivirus interrupted the installer process.","A security tool blocked execution with 0xC0000005 / 3221225477.","Temporarily pause third-party antivirus for this trusted installer.","Retry the step, then restore protection."],
    ar: ["أوقف مضاد الفيروسات عملية التثبيت.","منعت أداة الحماية التنفيذ بالرمز 0xC0000005 / 3221225477.","أوقف مضاد الفيروسات الخارجي مؤقتاً لهذا المثبت الموثوق.","أعد محاولة الخطوة ثم أعد تفعيل الحماية."],
    fr: ["L’antivirus a interrompu le processus d’installation.","Un outil de sécurité a bloqué l’exécution avec le code 0xC0000005 / 3221225477.","Suspendez temporairement l’antivirus tiers pour cet installateur fiable.","Réessayez cette étape, puis réactivez la protection."],
    pt: ["O antivírus interrompeu o processo de instalação.","Uma ferramenta de segurança bloqueou a execução com 0xC0000005 / 3221225477.","Pause temporariamente o antivírus de terceiros para este instalador confiável.","Tente a etapa novamente e reative a proteção."],
    es: ["El antivirus interrumpió el proceso de instalación.","Una herramienta de seguridad bloqueó la ejecución con 0xC0000005 / 3221225477.","Pausa temporalmente el antivirus externo para este instalador de confianza.","Reintenta el paso y reactiva la protección."]
  },
  "vpn-localhost-oauth": {
    en: ["VPN or account verification blocked browser login.","The VPN may intercept the localhost OAuth callback; HTTP 403 verification_required can also require account verification.","Add 127.0.0.1 and localhost to VPN bypass rules.","For verification_required, open claude.ai and verify your account."],
    ar: ["منع VPN أو التحقق من الحساب تسجيل الدخول عبر المتصفح.","قد يعترض VPN رد OAuth على localhost؛ وقد يتطلب HTTP 403 verification_required تأكيد الحساب.","أضف 127.0.0.1 وlocalhost إلى استثناءات VPN.","عند ظهور verification_required افتح claude.ai وأكّد حسابك."],
    fr: ["Le VPN ou la vérification du compte bloque la connexion.","Le VPN peut intercepter le retour OAuth sur localhost ; HTTP 403 verification_required peut demander une vérification du compte.","Ajoutez 127.0.0.1 et localhost aux exceptions du VPN.","Pour verification_required, ouvrez claude.ai et vérifiez votre compte."],
    pt: ["O VPN ou a verificação da conta bloqueou o login.","O VPN pode interceptar o retorno OAuth em localhost; HTTP 403 verification_required também pode exigir verificação da conta.","Adicione 127.0.0.1 e localhost às exceções do VPN.","Para verification_required, abra claude.ai e verifique sua conta."],
    es: ["La VPN o la verificación de la cuenta bloqueó el acceso.","La VPN puede interceptar la respuesta OAuth en localhost; HTTP 403 verification_required también puede exigir verificar la cuenta.","Añade 127.0.0.1 y localhost a las excepciones de la VPN.","Para verification_required, abre claude.ai y verifica tu cuenta."]
  },
  "no-prebuilt-binary": {
    en: ["No precompiled binary is available for this computer.","A dependency fell back to a Rust/C source build without the required compiler or system libraries.","Retrying the same build will not help.","Copy the support report and request a compatible binary build."],
    ar: ["لا توجد حزمة جاهزة متوافقة مع هذا الحاسوب.","حاولت إحدى المكتبات البناء من المصدر باستخدام Rust/C دون توفر المترجم أو مكتبات النظام المطلوبة.","لن تفيد إعادة محاولة البناء نفسه.","انسخ تقرير الدعم واطلب حزمة جاهزة متوافقة."],
    fr: ["Aucun binaire précompilé n’est disponible pour cet ordinateur.","Une dépendance a tenté une compilation Rust/C sans le compilateur ou les bibliothèques système nécessaires.","Relancer la même compilation ne résoudra pas le problème.","Copiez le rapport d’assistance et demandez un binaire compatible."],
    pt: ["Não há um binário pré-compilado para este computador.","Uma dependência tentou compilar código Rust/C sem o compilador ou as bibliotecas de sistema necessários.","Repetir a mesma compilação não resolverá o problema.","Copie o relatório de suporte e solicite um binário compatível."],
    es: ["No hay un binario precompilado para este equipo.","Una dependencia intentó compilar código Rust/C sin el compilador o las bibliotecas del sistema necesarios.","Repetir la misma compilación no resolverá el problema.","Copia el informe de soporte y solicita un binario compatible."]
  },
  "no-distribution": {
    en: ["No compatible package version is available.","The package repository or bundled cache has no version for this operating system and processor.","Retrying the download will not help.","Send the installation report to support."],
    ar: ["لا يتوفر إصدار متوافق من الحزمة.","لا يحتوي مستودع الحزم أو مخزن المثبت على إصدار يناسب نظام التشغيل والمعالج.","لن تفيد إعادة محاولة التنزيل.","أرسل تقرير التثبيت إلى الدعم."],
    fr: ["Aucune version compatible du paquet n’est disponible.","Le dépôt ou le cache intégré ne contient aucune version pour ce système et ce processeur.","Relancer le téléchargement ne résoudra pas le problème.","Envoyez le rapport d’installation à l’assistance."],
    pt: ["Não há uma versão compatível do pacote.","O repositório ou cache integrado não contém uma versão para este sistema e processador.","Repetir o download não resolverá o problema.","Envie o relatório de instalação ao suporte."],
    es: ["No hay una versión compatible del paquete.","El repositorio o la caché integrada no contiene una versión para este sistema y procesador.","Repetir la descarga no resolverá el problema.","Envía el informe de instalación al soporte."]
  },
  "artifact-integrity": {
    en: ["An installation file failed integrity verification.","Its SHA-256 checksum differs from the trusted manifest, or the required manifest entry is missing.","Do not run the unverified file.","Send the support report and obtain a verified installer build."],
    ar: ["فشل التحقق من سلامة أحد ملفات التثبيت.","تختلف بصمة SHA-256 عن بيان التحقق الموثوق، أو أن السجل المطلوب مفقود.","لا تشغّل الملف الذي لم يجتز التحقق.","أرسل تقرير الدعم واحصل على نسخة موثوقة من المثبت."],
    fr: ["Un fichier d’installation a échoué au contrôle d’intégrité.","Son empreinte SHA-256 diffère du manifeste fiable, ou l’entrée requise est absente.","N’exécutez pas le fichier non vérifié.","Envoyez le rapport d’assistance et obtenez un installateur vérifié."],
    pt: ["Um arquivo de instalação falhou na verificação de integridade.","A soma SHA-256 difere do manifesto confiável ou a entrada necessária está ausente.","Não execute o arquivo não verificado.","Envie o relatório de suporte e obtenha um instalador verificado."],
    es: ["Un archivo de instalación falló la verificación de integridad.","Su suma SHA-256 difiere del manifiesto fiable o falta la entrada necesaria.","No ejecutes el archivo sin verificar.","Envía el informe de soporte y obtén un instalador verificado."]
  },
  "cyrillic-path": {
    en: ["The Windows user path contains unsupported characters.","Some tools cannot handle non-ASCII paths with the current Windows encoding.","Create a safe path alias with the NTFS junction action.","Retry the component installation."],
    ar: ["يحتوي مسار مستخدم Windows على أحرف غير مدعومة.","لا تتعامل بعض الأدوات مع المسارات غير اللاتينية بترميز Windows الحالي.","أنشئ اسماً بديلاً آمناً للمسار باستخدام NTFS junction.","أعد محاولة تثبيت المكوّن."],
    fr: ["Le chemin utilisateur Windows contient des caractères non pris en charge.","Certains outils ne gèrent pas les chemins non ASCII avec l’encodage Windows actuel.","Créez un alias de chemin sûr avec la jonction NTFS.","Relancez l’installation du composant."],
    pt: ["O caminho do usuário Windows contém caracteres incompatíveis.","Algumas ferramentas não aceitam caminhos não ASCII com a codificação atual do Windows.","Crie um alias de caminho seguro usando a junção NTFS.","Tente instalar o componente novamente."],
    es: ["La ruta del usuario de Windows contiene caracteres incompatibles.","Algunas herramientas no admiten rutas no ASCII con la codificación actual de Windows.","Crea un alias de ruta seguro mediante una unión NTFS.","Reintenta la instalación del componente."]
  },
  "venv-locked": {
    en: ["The Python virtual environment is locked.","An editor or background process is holding files in venv/Scripts.","Close VS Code and Cursor.","Close editor processes and retry the step."],
    ar: ["بيئة Python الافتراضية مقفلة.","يحتفظ محرر أو برنامج خلفي بملفات مفتوحة في venv/Scripts.","أغلق VS Code وCursor.","أغلق عمليات المحرر ثم أعد محاولة الخطوة."],
    fr: ["L’environnement virtuel Python est verrouillé.","Un éditeur ou processus en arrière-plan garde des fichiers ouverts dans venv/Scripts.","Fermez VS Code et Cursor.","Fermez les processus des éditeurs et réessayez."],
    pt: ["O ambiente virtual Python está bloqueado.","Um editor ou processo em segundo plano mantém arquivos abertos em venv/Scripts.","Feche o VS Code e o Cursor.","Feche os processos dos editores e tente novamente."],
    es: ["El entorno virtual de Python está bloqueado.","Un editor o proceso en segundo plano mantiene archivos abiertos en venv/Scripts.","Cierra VS Code y Cursor.","Cierra los procesos de los editores y reintenta el paso."]
  },
  "webview2-missing": {
    en: ["Microsoft Edge WebView2 Runtime is missing.","The desktop companion needs WebView2 to display its window.","Install Microsoft Edge WebView2 Runtime from https://developer.microsoft.com/microsoft-edge/webview2/.","Relaunch the companion; Claude Code and the editor can work without it."],
    ar: ["مكوّن Microsoft Edge WebView2 Runtime غير مثبت.","يحتاج رفيق سطح المكتب إلى WebView2 لعرض نافذته.","ثبّت Microsoft Edge WebView2 Runtime من https://developer.microsoft.com/microsoft-edge/webview2/.","أعد تشغيل الرفيق؛ يمكن استخدام Claude Code والمحرر بدونه."],
    fr: ["Microsoft Edge WebView2 Runtime est absent.","Le compagnon de bureau a besoin de WebView2 pour afficher sa fenêtre.","Installez Microsoft Edge WebView2 Runtime depuis https://developer.microsoft.com/microsoft-edge/webview2/.","Relancez le compagnon ; Claude Code et l’éditeur fonctionnent sans lui."],
    pt: ["O Microsoft Edge WebView2 Runtime não está instalado.","O assistente de desktop precisa do WebView2 para exibir sua janela.","Instale o Microsoft Edge WebView2 Runtime em https://developer.microsoft.com/microsoft-edge/webview2/.","Reabra o assistente; Claude Code e o editor funcionam sem ele."],
    es: ["Falta Microsoft Edge WebView2 Runtime.","El asistente de escritorio necesita WebView2 para mostrar su ventana.","Instala Microsoft Edge WebView2 Runtime desde https://developer.microsoft.com/microsoft-edge/webview2/.","Reabre el asistente; Claude Code y el editor funcionan sin él."]
  },
  "disk-full": {
    en: ["The installation disk is full.","The operating system could not write extracted files because free space ran out.","Free 5–10 GB on the installation disk.","Retry only after freeing enough space."],
    ar: ["امتلأ قرص التثبيت.","تعذر على نظام التشغيل كتابة الملفات بعد نفاد المساحة الحرة.","حرّر من 5 إلى 10 غيغابايت على قرص التثبيت.","أعد المحاولة بعد توفير مساحة كافية."],
    fr: ["Le disque d’installation est plein.","Le système n’a pas pu écrire les fichiers extraits faute d’espace libre.","Libérez 5 à 10 Go sur le disque d’installation.","Réessayez après avoir libéré suffisamment d’espace."],
    pt: ["O disco de instalação está cheio.","O sistema não conseguiu gravar os arquivos extraídos por falta de espaço livre.","Libere de 5 a 10 GB no disco de instalação.","Tente novamente após liberar espaço suficiente."],
    es: ["El disco de instalación está lleno.","El sistema no pudo escribir los archivos extraídos por falta de espacio libre.","Libera entre 5 y 10 GB en el disco de instalación.","Reintenta cuando haya espacio suficiente."]
  },
  "admin-cancelled": {
    en: ["The administrator password prompt was cancelled.","Installing into a system folder requires administrator authorization.","Retry the step.","Enter the password for your account on this computer."],
    ar: ["أُلغي طلب كلمة مرور المسؤول.","يتطلب التثبيت في مجلد النظام إذن المسؤول.","أعد محاولة الخطوة.","أدخل كلمة مرور حسابك على هذا الحاسوب."],
    fr: ["La demande de mot de passe administrateur a été annulée.","L’installation dans un dossier système exige une autorisation administrateur.","Réessayez cette étape.","Saisissez le mot de passe de votre compte sur cet ordinateur."],
    pt: ["A solicitação de senha de administrador foi cancelada.","A instalação em uma pasta do sistema exige autorização de administrador.","Tente a etapa novamente.","Digite a senha da sua conta neste computador."],
    es: ["Se canceló la solicitud de contraseña de administrador.","La instalación en una carpeta del sistema requiere autorización de administrador.","Reintenta el paso.","Introduce la contraseña de tu cuenta en este equipo."]
  },
  "gatekeeper-quarantine": {
    en: ["macOS isolated the installer with Gatekeeper quarantine.","App Translocation can prevent the mounted installer from accessing its bundled packages.","Use the quarantine repair action for this trusted installer.","Reopen the installer from the mounted DMG."],
    ar: ["عزل macOS المثبت في حجر Gatekeeper.","قد يمنع App Translocation المثبت من الوصول إلى حزمه المرفقة.","استخدم إجراء إصلاح الحجر لهذا المثبت الموثوق.","أعد فتح المثبت من صورة DMG المركّبة."],
    fr: ["macOS a isolé l’installateur avec la quarantaine Gatekeeper.","App Translocation peut empêcher l’accès aux paquets intégrés de l’installateur.","Utilisez la réparation de quarantaine pour cet installateur fiable.","Rouvrez l’installateur depuis le DMG monté."],
    pt: ["O macOS isolou o instalador na quarentena do Gatekeeper.","O App Translocation pode impedir o acesso aos pacotes incluídos no instalador.","Use a ação de reparo da quarentena para este instalador confiável.","Reabra o instalador a partir do DMG montado."],
    es: ["macOS aisló el instalador en la cuarentena de Gatekeeper.","App Translocation puede impedir el acceso a los paquetes incluidos en el instalador.","Usa la reparación de cuarentena para este instalador de confianza.","Reabre el instalador desde el DMG montado."]
  },
  "gatekeeper": {
    en: ["macOS could not verify the component signature.","Signature or notarization validation failed; Apple verification servers may be unreachable.","Enable your VPN or change networks.","Retry this installation step."],
    ar: ["تعذر على macOS التحقق من توقيع المكوّن.","فشل التحقق من التوقيع أو التوثيق؛ قد تكون خوادم تحقق Apple غير متاحة.","فعّل VPN أو غيّر الشبكة.","أعد محاولة خطوة التثبيت هذه."],
    fr: ["macOS n’a pas pu vérifier la signature du composant.","La validation de signature ou de notarisation a échoué ; les serveurs Apple peuvent être inaccessibles.","Activez votre VPN ou changez de réseau.","Réessayez cette étape d’installation."],
    pt: ["O macOS não conseguiu verificar a assinatura do componente.","A validação de assinatura ou notarização falhou; os servidores da Apple podem estar inacessíveis.","Ative o VPN ou mude de rede.","Tente esta etapa de instalação novamente."],
    es: ["macOS no pudo verificar la firma del componente.","Falló la validación de firma o notarización; los servidores de Apple pueden estar inaccesibles.","Activa la VPN o cambia de red.","Reintenta este paso de instalación."]
  },
  "bash-unbound-variable": {
    en: ["The macOS shell script accessed an unset variable.","The system /bin/bash 3.2 can reject an empty array expansion under set -u.","Copy the installation report.","Send it to support for a corrected script."],
    ar: ["حاول سكربت macOS استخدام متغير غير معرّف.","قد يرفض /bin/bash 3.2 توسيع مصفوفة فارغة عند استخدام set -u.","انسخ تقرير التثبيت.","أرسله إلى الدعم للحصول على سكربت مصحّح."],
    fr: ["Le script macOS a utilisé une variable non définie.","Le shell /bin/bash 3.2 peut refuser un tableau vide avec set -u.","Copiez le rapport d’installation.","Envoyez-le à l’assistance pour obtenir un script corrigé."],
    pt: ["O script do macOS acessou uma variável não definida.","O /bin/bash 3.2 pode rejeitar a expansão de um array vazio com set -u.","Copie o relatório de instalação.","Envie-o ao suporte para obter um script corrigido."],
    es: ["El script de macOS accedió a una variable sin definir.","El intérprete /bin/bash 3.2 puede rechazar un array vacío con set -u.","Copia el informe de instalación.","Envíalo al soporte para obtener un script corregido."]
  },
  "python-version-mismatch": {
    en: ["A supported Python installation is missing.","Python 3.12+ is unavailable, or the macOS /usr/bin/python3 shim lacks Command Line Tools.","Select Python packages (pydeps) and retry to install the supported Python runtime.","If macOS reports missing Command Line Tools, run xcode-select --install and retry."],
    ar: ["لا يتوفر تثبيت مدعوم من Python.","لا يتوفر Python 3.12+ أو أن مشغّل /usr/bin/python3 في macOS يفتقد Command Line Tools.","اختر حزم Python ‏(pydeps) وأعد المحاولة لتثبيت الإصدار المدعوم.","إذا أبلغ macOS عن غياب Command Line Tools فنفّذ xcode-select --install ثم أعد المحاولة."],
    fr: ["Une installation compatible de Python est absente.","Python 3.12+ est indisponible, ou le lanceur macOS /usr/bin/python3 manque de Command Line Tools.","Sélectionnez les paquets Python (pydeps) et relancez l’installation de la version compatible.","Si macOS signale l’absence de Command Line Tools, lancez xcode-select --install puis réessayez."],
    pt: ["Uma instalação compatível do Python está ausente.","O Python 3.12+ não está disponível ou o iniciador /usr/bin/python3 do macOS precisa de Command Line Tools.","Selecione os pacotes Python (pydeps) e tente novamente para instalar a versão compatível.","Se o macOS informar que faltam Command Line Tools, execute xcode-select --install e tente novamente."],
    es: ["Falta una instalación compatible de Python.","Python 3.12+ no está disponible o el lanzador /usr/bin/python3 de macOS necesita Command Line Tools.","Selecciona los paquetes Python (pydeps) y reintenta para instalar la versión compatible.","Si macOS indica que faltan Command Line Tools, ejecuta xcode-select --install y reintenta."]
  },
  "deelevation-refusal": {
    en: ["The installer needs a normal user session.","It could not safely drop administrator privileges to Medium Integrity.","Close the elevated installer.","Launch it as a normal user without Run as administrator."],
    ar: ["يحتاج المثبت إلى جلسة مستخدم عادية.","تعذر خفض صلاحيات المسؤول بأمان إلى Medium Integrity.","أغلق المثبت الذي يعمل بصلاحيات مرتفعة.","شغّله كمستخدم عادي دون خيار التشغيل كمسؤول."],
    fr: ["L’installateur nécessite une session utilisateur normale.","Il n’a pas pu réduire les privilèges administrateur au niveau Medium Integrity.","Fermez l’installateur lancé avec élévation.","Relancez-le sans l’option Exécuter en tant qu’administrateur."],
    pt: ["O instalador precisa de uma sessão de usuário comum.","Não foi possível reduzir os privilégios de administrador para Medium Integrity com segurança.","Feche o instalador com privilégios elevados.","Inicie-o como usuário comum, sem Executar como administrador."],
    es: ["El instalador necesita una sesión de usuario normal.","No pudo reducir los privilegios de administrador a Medium Integrity de forma segura.","Cierra el instalador con privilegios elevados.","Inícialo como usuario normal, sin Ejecutar como administrador."]
  },
  "exec-policy-blocked": {
    en: ["Windows blocked the installer PowerShell script.","The current ExecutionPolicy disallows running the local script.","Allow this installer script with -ExecutionPolicy Bypass.","Retry the step."],
    ar: ["منع Windows سكربت PowerShell الخاص بالمثبت.","تمنع ExecutionPolicy الحالية تشغيل السكربت المحلي.","اسمح بتشغيل سكربت المثبت باستخدام -ExecutionPolicy Bypass.","أعد محاولة الخطوة."],
    fr: ["Windows a bloqué le script PowerShell de l’installateur.","La stratégie ExecutionPolicy actuelle interdit l’exécution du script local.","Autorisez ce script avec -ExecutionPolicy Bypass.","Réessayez cette étape."],
    pt: ["O Windows bloqueou o script PowerShell do instalador.","A ExecutionPolicy atual impede a execução do script local.","Permita este script com -ExecutionPolicy Bypass.","Tente a etapa novamente."],
    es: ["Windows bloqueó el script PowerShell del instalador.","La política ExecutionPolicy actual impide ejecutar el script local.","Permite este script con -ExecutionPolicy Bypass.","Reintenta el paso."]
  },
  "claude-cli-path-missing": {
    en: ["The terminal cannot find the Claude CLI.","The shell PATH does not include ~/.local/bin, or its profile has not been reloaded.","Add ~/.local/bin to PATH.","Open a new terminal window."],
    ar: ["لا تستطيع الطرفية العثور على Claude CLI.","لا يتضمن PATH المسار ~/.local/bin أو لم تُحمّل إعدادات الطرفية مجدداً.","أضف ~/.local/bin إلى PATH.","افتح نافذة طرفية جديدة."],
    fr: ["Le terminal ne trouve pas le CLI Claude.","Le PATH du shell ne contient pas ~/.local/bin, ou son profil n’a pas été rechargé.","Ajoutez ~/.local/bin au PATH.","Ouvrez une nouvelle fenêtre de terminal."],
    pt: ["O terminal não encontra o CLI do Claude.","O PATH do shell não inclui ~/.local/bin ou o perfil ainda não foi recarregado.","Adicione ~/.local/bin ao PATH.","Abra uma nova janela de terminal."],
    es: ["El terminal no encuentra la CLI de Claude.","El PATH del intérprete no incluye ~/.local/bin o el perfil no se ha recargado.","Añade ~/.local/bin al PATH.","Abre una nueva ventana de terminal."]
  },
  "access-denied-403": {
    en: ["The download server denied access with HTTP 403 or 451.","The server may restrict your network or region even though the internet connection works.","Enable a system-wide VPN in TUN mode.","Retry the step; send the report to support if access is still denied."],
    ar: ["رفض خادم التنزيل الوصول بالرمز HTTP 403 أو 451.","قد يقيّد الخادم شبكتك أو منطقتك رغم عمل اتصال الإنترنت.","فعّل VPN على مستوى الجهاز في وضع TUN.","أعد محاولة الخطوة وأرسل التقرير إلى الدعم إذا استمر الرفض."],
    fr: ["Le serveur de téléchargement a refusé l’accès avec HTTP 403 ou 451.","Le serveur peut restreindre votre réseau ou région même si la connexion internet fonctionne.","Activez un VPN système en mode TUN.","Réessayez ; si le refus persiste, envoyez le rapport à l’assistance."],
    pt: ["O servidor de download negou o acesso com HTTP 403 ou 451.","O servidor pode restringir sua rede ou região mesmo com a internet funcionando.","Ative um VPN para todo o sistema no modo TUN.","Tente novamente; se o acesso continuar negado, envie o relatório ao suporte."],
    es: ["El servidor de descarga denegó el acceso con HTTP 403 o 451.","El servidor puede restringir tu red o región aunque la conexión a internet funcione.","Activa una VPN para todo el sistema en modo TUN.","Reintenta; si el acceso sigue denegado, envía el informe al soporte."]
  },
  "file-locked": {
    en: ["A file is locked or access was denied.","An editor, antivirus or file permissions prevented writing or renaming the file.","Close programs using the file and check its permissions.","Release the file lock and retry the step."],
    ar: ["الملف مقفل أو تم رفض الوصول إليه.","منع محرر أو مضاد فيروسات أو إذن ملف عملية الكتابة أو إعادة التسمية.","أغلق البرامج التي تستخدم الملف وتحقق من أذوناته.","حرّر قفل الملف ثم أعد محاولة الخطوة."],
    fr: ["Un fichier est verrouillé ou son accès a été refusé.","Un éditeur, un antivirus ou les permissions ont empêché l’écriture ou le renommage.","Fermez les programmes utilisant le fichier et vérifiez ses permissions.","Libérez le fichier et réessayez cette étape."],
    pt: ["Um arquivo está bloqueado ou o acesso foi negado.","Um editor, antivírus ou permissões impediram a gravação ou renomeação do arquivo.","Feche os programas que usam o arquivo e verifique suas permissões.","Libere o arquivo e tente a etapa novamente."],
    es: ["Un archivo está bloqueado o se denegó el acceso.","Un editor, antivirus o los permisos impidieron escribir o renombrar el archivo.","Cierra los programas que usan el archivo y revisa sus permisos.","Libera el archivo y reintenta el paso."]
  },
  "editor-extension": {
    en: ["The editor extension installation was not confirmed.","The editor may be open, its extension directory locked, or the extension store unavailable.","Close the editor and retry.","If needed, open Extensions, find Claude Code and select Install."],
    ar: ["لم يتم تأكيد تثبيت إضافة المحرر.","قد يكون المحرر مفتوحاً أو مجلد الإضافات مقفلاً أو متجر الإضافات غير متاح.","أغلق المحرر ثم أعد المحاولة.","عند الحاجة افتح Extensions وابحث عن Claude Code واختر Install."],
    fr: ["L’installation de l’extension de l’éditeur n’est pas confirmée.","L’éditeur peut être ouvert, son dossier d’extensions verrouillé ou la boutique indisponible.","Fermez l’éditeur et réessayez.","Au besoin, ouvrez Extensions, recherchez Claude Code et choisissez Installer."],
    pt: ["A instalação da extensão do editor não foi confirmada.","O editor pode estar aberto, a pasta de extensões bloqueada ou a loja indisponível.","Feche o editor e tente novamente.","Se necessário, abra Extensões, encontre Claude Code e selecione Instalar."],
    es: ["No se confirmó la instalación de la extensión del editor.","El editor puede estar abierto, la carpeta de extensiones bloqueada o la tienda inaccesible.","Cierra el editor y reintenta.","Si es necesario, abre Extensiones, busca Claude Code y selecciona Instalar."]
  },
  "store-region": {
    en: ["The app is unavailable in your Microsoft Store region.","The winget catalog has no matching package for the configured Windows region.","This optional app is not required for Claude Code or the editor.","If needed, change the Windows region and install it from Microsoft Store."],
    ar: ["التطبيق غير متاح في منطقة Microsoft Store الخاصة بك.","لا يحتوي كتالوج winget على حزمة مطابقة لمنطقة Windows المحددة.","هذا التطبيق اختياري ولا يلزم لتشغيل Claude Code أو المحرر.","عند الحاجة غيّر منطقة Windows وثبّته من Microsoft Store."],
    fr: ["L’application est indisponible dans votre région Microsoft Store.","Le catalogue winget ne contient pas de paquet adapté à la région Windows configurée.","Cette application est facultative pour Claude Code et l’éditeur.","Au besoin, changez la région Windows et installez-la depuis Microsoft Store."],
    pt: ["O aplicativo não está disponível na sua região da Microsoft Store.","O catálogo winget não tem um pacote correspondente à região configurada no Windows.","Este aplicativo é opcional para Claude Code e o editor.","Se necessário, altere a região do Windows e instale pela Microsoft Store."],
    es: ["La aplicación no está disponible en tu región de Microsoft Store.","El catálogo winget no tiene un paquete para la región configurada en Windows.","Esta aplicación es opcional para Claude Code y el editor.","Si la necesitas, cambia la región de Windows e instálala desde Microsoft Store."]
  },
  "network": {
    en: ["Network connection error.","The download failed because of a timeout, DNS failure or connection reset.","Check the internet connection and VPN settings.","Retry the download or switch to offline installation mode."],
    ar: ["حدث خطأ في الاتصال بالشبكة.","فشل التنزيل بسبب انتهاء المهلة أو تعذر DNS أو انقطاع الاتصال.","تحقق من اتصال الإنترنت وإعدادات VPN.","أعد التنزيل أو انتقل إلى وضع التثبيت دون اتصال."],
    fr: ["Erreur de connexion réseau.","Le téléchargement a échoué à cause d’un délai dépassé, d’une erreur DNS ou d’une connexion interrompue.","Vérifiez la connexion internet et les réglages VPN.","Relancez le téléchargement ou passez en mode d’installation hors ligne."],
    pt: ["Erro de conexão de rede.","O download falhou por tempo esgotado, falha de DNS ou conexão interrompida.","Verifique a conexão com a internet e as configurações do VPN.","Repita o download ou use o modo de instalação offline."],
    es: ["Error de conexión de red.","La descarga falló por tiempo agotado, un error de DNS o una conexión interrumpida.","Comprueba la conexión a internet y los ajustes de VPN.","Repite la descarga o usa el modo de instalación sin conexión."]
  },
  "unsupported-os": {
    en: ["This operating system version is not supported.","The component requires a newer operating system.","Check the system requirements and update the operating system.","If updating is not possible, send the report to support."],
    ar: ["إصدار نظام التشغيل هذا غير مدعوم.","يتطلب المكوّن إصداراً أحدث من نظام التشغيل.","راجع متطلبات النظام وحدّث نظام التشغيل.","إذا تعذر التحديث فأرسل التقرير إلى الدعم."],
    fr: ["Cette version du système d’exploitation n’est pas prise en charge.","Le composant nécessite un système d’exploitation plus récent.","Vérifiez la configuration requise et mettez le système à jour.","Si la mise à jour est impossible, envoyez le rapport à l’assistance."],
    pt: ["Esta versão do sistema operacional não é compatível.","O componente exige um sistema operacional mais recente.","Confira os requisitos e atualize o sistema operacional.","Se não for possível atualizar, envie o relatório ao suporte."],
    es: ["Esta versión del sistema operativo no es compatible.","El componente requiere un sistema operativo más reciente.","Comprueba los requisitos y actualiza el sistema operativo.","Si no puedes actualizarlo, envía el informe al soporte."]
  },
  "generic-failure": {
    ru: ["Не удалось завершить шаг.","В журнале недостаточно данных для определения причины.","Повтори шаг и проверь новые строки журнала.","Если ошибка повторится, скопируй отчёт и отправь в поддержку."],
    en: ["The step could not be completed.","The log does not contain enough evidence to identify the cause.","Retry the step and check the new log entries.","If it fails again, copy the report and send it to support."],
    ar: ["تعذر إكمال الخطوة.","لا يحتوي السجل على أدلة كافية لتحديد السبب.","أعد محاولة الخطوة وافحص أسطر السجل الجديدة.","إذا تكرر الفشل فانسخ التقرير وأرسله إلى الدعم."],
    fr: ["L’étape n’a pas pu être terminée.","Le journal ne contient pas assez d’éléments pour identifier la cause.","Réessayez et consultez les nouvelles lignes du journal.","En cas de nouvel échec, copiez le rapport et envoyez-le à l’assistance."],
    pt: ["Não foi possível concluir a etapa.","O log não contém evidências suficientes para identificar a causa.","Tente novamente e confira as novas linhas do log.","Se falhar novamente, copie o relatório e envie ao suporte."],
    es: ["No se pudo completar el paso.","El registro no contiene suficientes pruebas para identificar la causa.","Reintenta el paso y revisa las nuevas líneas del registro.","Si vuelve a fallar, copia el informe y envíalo al soporte."]
  },
  "success": {
    ru: ["Установка выполнена успешно.","Шаг завершился без ошибки."],
    en: ["Installation succeeded.","The step completed without an error."],
    ar: ["اكتمل التثبيت بنجاح.","اكتملت الخطوة دون خطأ."],
    fr: ["Installation réussie.","L’étape s’est terminée sans erreur."],
    pt: ["Instalação concluída.","A etapa terminou sem erros."],
    es: ["Instalación completada.","El paso terminó sin errores."]
  }
};

// ru, en, ar, fr, pt, es; labels describe the action actually returned.
const ACTION_LABELS = {
  "retry_step": ["Повторить шаг","Retry step","إعادة محاولة الخطوة","Réessayer l’étape","Tentar a etapa novamente","Reintentar paso"],
  "copy_support_report": ["Скопировать отчёт для поддержки","Copy support report","نسخ تقرير الدعم","Copier le rapport d’assistance","Copiar relatório de suporte","Copiar informe de soporte"],
  "request_binary_build": ["Запросить готовую сборку","Request a binary build","طلب حزمة جاهزة","Demander un binaire compatible","Solicitar binário compatível","Solicitar binario compatible"],
  "open_start_here": ["Открыть инструкцию по входу","Open login guide","فتح دليل تسجيل الدخول","Ouvrir le guide de connexion","Abrir guia de acesso","Abrir guía de acceso"],
  "retry_with_linksafe": ["Исправить путь (NTFS junction)","Fix path (NTFS junction)","إصلاح المسار (NTFS junction)","Corriger le chemin (jonction NTFS)","Corrigir caminho (junção NTFS)","Corregir ruta (unión NTFS)"],
  "close_vscode_and_retry": ["Закрыть редакторы и повторить","Close editors and retry","إغلاق المحررات وإعادة المحاولة","Fermer les éditeurs et réessayer","Fechar editores e tentar novamente","Cerrar editores y reintentar"],
  "install_webview2": ["Установить WebView2","Install WebView2","تثبيت WebView2","Installer WebView2","Instalar WebView2","Instalar WebView2"],
  "free_disk_space_and_retry": ["Освободить место и повторить","Free disk space and retry","تحرير مساحة وإعادة المحاولة","Libérer de l’espace et réessayer","Liberar espaço e tentar novamente","Liberar espacio y reintentar"],
  "mac_gatekeeper_selfheal": ["Снять карантин и перезапустить","Repair quarantine and relaunch","إصلاح الحجر وإعادة التشغيل","Lever la quarantaine et relancer","Remover quarentena e reiniciar","Quitar cuarentena y reiniciar"],
  "relaunch_without_elevation": ["Перезапустить обычным пользователем","Relaunch as a normal user","إعادة التشغيل كمستخدم عادي","Relancer en utilisateur normal","Reiniciar como usuário comum","Reiniciar como usuario normal"],
  "set_exec_policy_bypass": ["Разрешить скрипты установщика","Allow installer scripts","السماح بسكربتات المثبت","Autoriser les scripts d’installation","Permitir scripts do instalador","Permitir scripts del instalador"],
  "add_local_bin_to_path": ["Добавить ~/.local/bin в PATH","Add ~/.local/bin to PATH","إضافة ~/.local/bin إلى PATH","Ajouter ~/.local/bin au PATH","Adicionar ~/.local/bin ao PATH","Añadir ~/.local/bin al PATH"],
  "retry_with_vpn": ["Повторить с VPN","Retry with VPN","إعادة المحاولة باستخدام VPN","Réessayer avec un VPN","Tentar novamente com VPN","Reintentar con VPN"],
  "release_file_lock": ["Разблокировать файл и повторить","Release file lock and retry","تحرير قفل الملف وإعادة المحاولة","Libérer le fichier et réessayer","Liberar arquivo e tentar novamente","Liberar archivo y reintentar"],
  "open_extensions_in_editor": ["Открыть расширения редактора","Open editor extensions","فتح إضافات المحرر","Ouvrir les extensions de l’éditeur","Abrir extensões do editor","Abrir extensiones del editor"],
  "switch_to_offline_mode": ["Переключиться на офлайн-режим","Switch to offline mode","الانتقال إلى وضع عدم الاتصال","Passer en mode hors ligne","Usar modo offline","Usar modo sin conexión"]
};

const LANGUAGES = ['ru', 'en', 'ar', 'fr', 'pt', 'es'];
const BARE_EXIT_RE = /^[ \t]{0,32}(?:(?:process[ \t]{1,20})?(?:exit(?:ed)?(?:[ \t]{1,20}with)?(?:[ \t]{1,20}(?:code|status))?|return(?:ed)?(?:[ \t]{1,20}code)?|code|код(?:[ \t]{1,20}завершения)?)[ \t:=]{0,32})?(?:-?\d+|0x[0-9a-f]+)[ \t.!]{0,32}$/i;

function normalizeLang(value) {
  const lang = typeof value === 'string' ? value.trim().toLowerCase().split(/[-_]/)[0] : '';
  return LANGUAGES.includes(lang) ? lang : 'ru';
}

// Applied only to display text, never to machine IDs. Reapplying is idempotent.
function isolateLTR(value) {
  return String(value).replace(/[\u2066\u2069]/g, '').replace(
    /[A-Za-z0-9_~@/$%\\.-][A-Za-z0-9_~@/$%\\.:=+()[\]{}"'<>|*?!,-]*(?:[ \t]+[A-Za-z0-9_~@/$%\\.-][A-Za-z0-9_~@/$%\\.:=+()[\]{}"'<>|*?!,-]*)*/g,
    (token) => {
      const suffix = (token.match(/[.,!?;:]+$/) || [''])[0];
      const content = suffix ? token.slice(0, -suffix.length) : token;
      return content ? '\u2066' + content + '\u2069' + suffix : token;
    }
  );
}

/**
 * Localized diagnostic API. Numeric exit codes are ambiguous across scripts:
 * only a symbolic kind or actual log evidence can select a specific rule.
 */
function explainFailure(input, opts) {
  const ctx = input && typeof input === 'object' && !Array.isArray(input) ? input : { rawLog: input };
  const optionLang = typeof opts === 'string' ? opts : opts && opts.lang;
  const lang = normalizeLang(ctx.lang || optionLang);
  const code = ctx.code == null ? '' : redactSecrets(ctx.code).trim();
  const safeTail = boundedTail(ctx.rawLog);
  const evidence = safeTail.split(/\r?\n/).filter((line) => !BARE_EXIT_RE.test(line)).join('\n');
  const platform = ctx.platform || process.platform;
  const display = lang === 'ar' ? isolateLTR : (text) => text;
  let rule = null;

  if (code !== '0') {
    // An explicit diagnostic kind is not an exit code.
    rule = FAILURE_RULES.find((candidate) => candidate.kind === code) || null;
    if (!rule) {
      rule = FAILURE_RULES.find((candidate) =>
        (!candidate.platform || candidate.platform === platform) && candidate.re.test(evidence)
      ) || null;
    }
  }

  const kind = code === '0' ? 'success' : rule ? rule.kind : 'generic-failure';
  const text = lang === 'ru' && rule
    ? [rule.summary, rule.rootCause, ...rule.steps]
    : FAILURE_TEXT[kind][lang];
  const actionOverrides = {
    'no-prebuilt-binary': 'request_binary_build',
    'gatekeeper-quarantine': 'mac_gatekeeper_selfheal',
    'file-locked': 'release_file_lock',
    network: 'switch_to_offline_mode'
  };
  const quickActionId = kind === 'success' ? undefined
    : rule ? actionOverrides[kind] || rule.quickActionId : 'retry_step';
  const pillLabel = quickActionId ? ACTION_LABELS[quickActionId][LANGUAGES.indexOf(lang)] : '';

  const summaryRaw = (kind === 'generic-failure' && code) ? `${text[0]} (${code})` : text[0];
  return {
    summary: display(summaryRaw),
    rootCause: display(text[1]),
    steps: text.slice(2).map(display),
    pillLabel: display(pillLabel),
    retryable: kind !== 'success' && (!rule || rule.retryable !== false),
    quickActionId,
    kind
  };
}

module.exports = {
  FAILURE_RULES,
  EXIT_CODE_MAP,
  explainScriptFailure,
  summarizeFailure,
  explainFailure,
  isolateLTR,
};
