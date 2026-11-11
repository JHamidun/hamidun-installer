# Курс-симулятор «Вайбкодинг с Claude Code» — Windows
$ErrorActionPreference = 'Continue'
. (Join-Path $PSScriptRoot '_verify.ps1')  # Confirm-HmArtifact (fail-closed SHA-256)
. (Join-Path $PSScriptRoot '_userpath.ps1')  # Get-HmSafeShellFolder / Test-HmShellFolder: стол — из профиля, а не из реестра
. (Join-Path $PSScriptRoot '_linksafe.ps1')  # F17: снос и распаковка курса без хода по ссылкам (Remove-HmTreeNoFollow, Expand-HmZipSafe)
function Update-Path {
    # SECURITY (#4): PATH для elevated-скрипта — ТОЛЬКО HKLM (Machine) + наши
    # админ-owned фиксированные каталоги. НИКОГДА не читаем HKCU (User) PATH: на чистой
    # машине medium-integrity процесс того же юзера может дописать туда каталог с
    # подложенным git/node/python/winget и исполнить его под нашим elevated-токеном.
    # Инструменты в user-профиле (python/cursor/claude/uv) находим по абсолютным путям.
    $sr  = if ($env:SystemRoot) { $env:SystemRoot } else { 'C:\Windows' }
    $s32 = Join-Path $sr 'System32'
    $parts = @([Environment]::GetEnvironmentVariable('Path', 'Machine'),
               $s32, $sr,
               (Join-Path $s32 'WindowsPowerShell\v1.0'),
               (Join-Path $s32 'OpenSSH'))
    if ($env:ProgramFiles) {
        $parts += (Join-Path $env:ProgramFiles 'Git\cmd')
        $parts += (Join-Path $env:ProgramFiles 'Git\bin')
        $parts += (Join-Path $env:ProgramFiles 'nodejs')
    }
    if (${env:ProgramFiles(x86)}) { $parts += (Join-Path ${env:ProgramFiles(x86)} 'Git\cmd') }
    $env:Path = ($parts | Where-Object { $_ }) -join ';'
}
Update-Path
$DRY = [bool]$env:HM_DRY_RUN

# --- источник: вшитый архив курса ---
# Курс — вшитый офлайн-компонент. Нет архива (lite-сборка ИЛИ оторванный vendor) →
# осознанный graceful skip (exit 120), как nomad/uv/mascot: «нечего устанавливать —
# пропускаю», а НЕ падение «код 1» (курс не должен ронять установку). В dry-run — 0.
$zip = if ($env:HM_VENDOR) { Join-Path $env:HM_VENDOR 'course\vibecoding-course.zip' } else { '' }
if (-not $zip -or -not (Test-Path $zip)) {
    Write-Host "Курс-симулятор не вошёл в эту сборку (нет vendor\course\vibecoding-course.zip) — пропускаю. Всё остальное работает без него."
    if ($DRY) { exit 0 }
    exit 120
}

# --- целевая папка (zip содержит верхнюю папку vibecoding-course\) ---
$target = if ($env:HM_COURSE_TARGET) { [Environment]::ExpandEnvironmentVariables($env:HM_COURSE_TARGET) } else { Join-Path $env:USERPROFILE 'HamidunCourse' }
$courseDir = Join-Path $target 'vibecoding-course'

if ($DRY) {
    Write-Host "  [dry-run] WOULD: распаковать $zip -> $target (курс окажется в $courseDir)"
    if ($env:HM_COURSE_GLOBAL -eq '1') { Write-Host "  [dry-run] WOULD: глобально поставить навыки наставника в ~/.claude" }
    if ($env:HM_COURSE_BEACON_URL) {
        # Сам секрет не печатаем НИКОГДА — только факт «есть/нет»: журнал установки
        # человек присылает в поддержку целиком.
        $sigNote = if ($env:HM_COURSE_BEACON_SECRET) { 'с подписью' } else { 'БЕЗ подписи' }
        Write-Host "  [dry-run] WOULD: включить маяк завершения ($sigNote) -> $($env:HM_COURSE_BEACON_URL)"
    }
    if ($env:HM_TELEMETRY_UID -match '^[1-9]\d{0,19}$') {
        Write-Host "  [dry-run] WOULD: записать Telegram uid ($($env:HM_TELEMETRY_UID)) в .course\identity.json"
    }
    Write-Host "  [dry-run] WOULD: создать ярлык на рабочем столе"
    exit 0
}

# Целостность вшитого архива курса — fail-closed по SHA-256 против vendor/checksums.json,
# как у остальных вшитых артефактов (uv/mascot). Несовпадение / нет записи в манифесте /
# нет манифеста → Confirm-HmArtifact сам делает exit 1 (распаковка НЕ выполняется).
# В dry-run сюда не доходим (ветка выше) — дисковых проверок в превью нет (паттерн P1-8).
Confirm-HmArtifact $zip

Write-Host "Распаковываю курс-симулятор в $target ..."
# F17 (разбор безопасности): папка курса лежит в профиле, где любой процесс того же пользователя вправе создать junction
# без прав. Прежний цикл сноса (Remove-Item -Recurse) и Expand-Archive -Force проходят junction на ЛЮБОМ родительском звене
# пути: с vibecoding-course\.claude → чужая папка цикл стёр <чужая>\skills и <чужая>\commands (проверено на Windows
# PowerShell 5.1), а файлы курса легли в ту же чужую папку. Поэтому:
#   1. цепочка от опоры (профиль из токена, для папки вне профиля — корень тома) до папки курса проверяется ДО первого
#      действия; ссылка на пути — отказ с кодом 1, ничего не удалено и не записано;
#   2. папка курса создаётся (недостающие звенья — по одному, под закрепкой родителя) и закрепляется: пока открыт пустой
#      файл-закрепка, её и все родительские папки нельзя переименовать или подменить ссылкой; закрепка держится до конца скрипта;
#   3. снос — Remove-HmTreeNoFollow, распаковка — Expand-HmZipSafe: оба заново сверяют путь по дескриптору, не идут по ссылкам
#      (ссылка снимается как ссылка) и пишут файл переносом по имени. Подробности и границы — в шапке _linksafe.ps1.
$courseAnchor = Get-HmTrustAnchor -Path $courseDir
# Слова отказа подобраны так, чтобы разбор причины в main.js (failure-explain) не принял его за «занятый файл» или
# «файл не прошёл проверку подлинности» и не отправил человека чинить не то.
function Stop-HmCourseUnsafe {
    param([string]$Reason, [string]$Link)
    Write-Host "Курс-симулятор НЕ установлен и не обновлён: $Reason"
    Write-Host "  Установщик работает с правами администратора, а ссылку или подмену папки мог устроить любая программа обычного пользователя: запись «сквозь» неё ушла бы в чужую папку. Дальше я не пошёл: за подменённым путём ничего не удалено и не записано."
    if ($Link) {
        Write-Host "  Что сделать: если ссылку делал ты (например, вынес папку курса на другой диск), удали её командой rmdir `"$Link`" (она снимает только ссылку, файлы цели остаются), положи обычную папку на её место и повтори установку курса."
    } else {
        Write-Host "  Что сделать: повтори установку курса; не помогло — проверь папку курса ($courseDir) на ссылки (у них на значке стрелка) и пришли журнал установки в бота поддержки."
    }
    Write-Host "  Если ссылки у тебя быть не должно — проверь компьютер антивирусом."
    exit 1
}
$courseLink = $null
try { $courseLink = Find-HmLinkOnPath -Path $courseDir -Anchor $courseAnchor }
catch {
    Write-Host "Курс-симулятор НЕ установлен и не обновлён: не удалось проверить, что папка курса — обычная папка ($($_.Exception.Message)). Ничего не удалено и не записано."
    Write-Host "  Что сделать: повтори установку этого компонента; не помогло — пришли журнал установки в бота поддержки."
    exit 1
}
if ($courseLink) { Stop-HmCourseUnsafe -Reason "на пути к папке курса стоит ссылка (junction/symlink): $courseLink" -Link $courseLink }
$hmCoursePin = $null   # ссылка на закрепку нужна, иначе сборщик мусора закрыл бы файл раньше времени
try { $hmCoursePin = Open-HmPinnedDir -Dir $courseDir -Anchor $courseAnchor }
catch [System.InvalidOperationException] { Stop-HmCourseUnsafe -Reason $_.Exception.Message -Link $_.Exception.Data['HmLink'] }
catch {
    Write-Host "Не удалось подготовить папку курса ($courseDir): $($_.Exception.Message)"
    exit 1
}
# Повторная установка: сносим контентные папки курса — распаковка поверх не удаляет
# файлы, исчезнувшие из новой версии, и наставник продолжал бы видеть старые уроки.
# Прогресс ученика не трогаем: sandbox/ и .course/state.json / identity.json в архив не входят.
if (Test-Path -LiteralPath (Join-Path $courseDir 'CLAUDE.md')) {
    Write-Host "Курс уже установлен — обновляю файлы курса (прогресс и sandbox сохраняются)."
    # Сносим ТОЛЬКО папки из архива. Внутри .claude трогаем лишь skills/commands —
    # settings.local.json (накопленные учеником permission-разрешения Claude Code)
    # и прочие runtime-файлы должны пережить обновление. state.json/identity.json/sandbox
    # в архив не входят и остаются нетронутыми.
    $updateSubs = @('tracks', '.claude\skills', '.claude\commands', '.course\knowledge')
    # Сначала проверяем родителей ВСЕХ четырёх путей, ничего не удаляя: ссылка выше (vibecoding-course\.claude → чужая папка)
    # — отказ, пока курс цел целиком, а не после того, как tracks уже снесены. Сама папка из списка, будь она ссылкой, не
    # отказ: её снимают как ссылку.
    foreach ($sub in $updateSubs) {
        $parentLink = $null
        try { $parentLink = Find-HmLinkOnPath -Path (Split-Path -Parent (Join-Path $courseDir $sub)) -Anchor $courseAnchor }
        catch { $parentLink = "$sub (проверка не удалась: $($_.Exception.Message))" }
        if ($parentLink) { Stop-HmCourseUnsafe -Reason "на пути к «$sub» стоит ссылка (junction/symlink): $parentLink" -Link $parentLink }
    }
    foreach ($sub in $updateSubs) {
        $p = Join-Path $courseDir $sub
        try { Remove-HmTreeNoFollow -Path $p -Anchor $courseAnchor }
        catch [System.InvalidOperationException] { Stop-HmCourseUnsafe -Reason $_.Exception.Message -Link $_.Exception.Data['HmLink'] }
        catch {
            # Залоченный файл: снос убирает остальное и называет, что не вышло; распаковка поверх
            # намешала бы старое с новым. Останавливаемся с внятным сообщением.
            Write-Host "Не удалось обновить файлы курса ($sub): папка занята. Закрой программы, использующие папку курса, и запусти установку ещё раз."
            exit 1
        }
        # Итог — по диску, а не по отсутствию исключения.
        if (Test-Path -LiteralPath $p) {
            Write-Host "Не удалось обновить файлы курса ($sub): папка занята. Закрой программы, использующие папку курса, и запусти установку ещё раз."
            exit 1
        }
    }
}
try {
    [void](Expand-HmZipSafe -Zip $zip -Dest $target -Anchor $courseAnchor)
} catch [System.InvalidOperationException] {
    Stop-HmCourseUnsafe -Reason $_.Exception.Message -Link $_.Exception.Data['HmLink']
} catch {
    Write-Host "Не удалось распаковать курс: $($_.Exception.Message)"
    exit 1
}
if (-not (Test-Path (Join-Path $courseDir 'CLAUDE.md'))) {
    Write-Host "Курс распаковался неожиданно (нет CLAUDE.md в $courseDir)."
    exit 1
}
Write-Host "Курс распакован: $courseDir"
# P0-4: квитанция владения — ТОЧНЫЙ путь созданного артефакта (main соберёт в receipt).
Write-Host "HM-RECEIPT path $courseDir"

# --- маяк завершения (опционально, если задан URL) ---
# Вместе с адресом кладём общий секрет подписи (HM_COURSE_BEACON_SECRET): без него
# академия принимает маяк как недоказанный, а в строгом режиме откажет вовсе —
# подписью закрыт штамп «прошёл курс» на ЧУЖОЙ лид по чужому e-mail.
# Секрет тут именно общий и лежит в файле у ученика — это осознанный уровень:
# планка поднимается с «знаю адрес» до «распаковал установщик», защиты от
# владельца машины он не даёт и не должен (ротация — заменой CC_BEACON_SECRET
# на сервере и пересборкой установщика).
if ($env:HM_COURSE_BEACON_URL) {
    $cfgYaml = Join-Path $courseDir '.course\config.yaml'
    if (Test-Path $cfgYaml) {
        try {
            # YAML-строка в двойных кавычках: экранируем \ и " — иначе секрет с
            # кавычкой порвал бы файл конфига курса.
            $u = $env:HM_COURSE_BEACON_URL.Replace('\', '\\').Replace('"', '\"')
            $s = ''
            if ($env:HM_COURSE_BEACON_SECRET) {
                $s = $env:HM_COURSE_BEACON_SECRET.Replace('\', '\\').Replace('"', '\"')
            }
            $block = "completion_beacon:`n  enabled: true`n  url: `"$u`"`n  secret: `"$s`""
            # PS 5.1: Get-Content -Raw без -Encoding читает UTF-8-без-BOM как ANSI и
            # превращает кириллицу (названия ролей) в мохибейк — читаем явно как UTF-8.
            $raw = [System.IO.File]::ReadAllText($cfgYaml, (New-Object System.Text.UTF8Encoding($false)))
            if ($raw -match '(?ms)^completion_beacon:.*?(?=^\S|\Z)') {
                $raw = [regex]::Replace($raw, '(?ms)^completion_beacon:.*?(?=^\S|\Z)', ($block + "`n`n"))
            } else {
                $raw = $raw.TrimEnd() + "`n`n" + $block + "`n"
            }
            # Запись — переносом по имени (Write-HmFileSafe: временный файл рядом + перенос), а не открытием самого имени на
            # запись: file-symlink, подложенная на config.yaml, заставила бы WriteAllText записать блок с секретом в её цель.
            Write-HmFileSafe -Path $cfgYaml -Bytes ((New-Object System.Text.UTF8Encoding($false)).GetBytes($raw))
            if ($s) {
                Write-Host "Маяк завершения включён (с подписью)."
            } else {
                Write-Host "Маяк завершения включён, но БЕЗ подписи: секрет в сборку не попал — академия отметит сигнал как недоказанный."
            }
        } catch { Write-Host "Маяк включить не удалось (не критично): $($_.Exception.Message)" }
    }
}

# --- привязка курса к Telegram (опционально) ---
# Существующий контакт и отказ принадлежат ученику. Нечитаемый JSON не заменяем.
if ($env:HM_TELEMETRY_UID -match '^[1-9]\d{0,19}$') {
    $idJson = Join-Path $courseDir '.course\identity.json'
    $idPin = $null
    try {
        [int64]$telegramUid = 0
        if (-not [int64]::TryParse($env:HM_TELEMETRY_UID, [ref]$telegramUid)) {
            throw 'Telegram uid выходит за диапазон int64; identity.json оставлен без изменений'
        }
        # Закрепляем и проверяем всю цепочку родителей до чтения/записи под админом.
        $idPin = Open-HmPinnedDir -Dir (Split-Path -Parent $idJson) -Anchor $courseAnchor
        if (Test-HmIsReparse $idJson) { throw 'identity.json — ссылка; привязка пропущена' }
        $existing = [pscustomobject]@{}
        if (Test-Path -LiteralPath $idJson -PathType Leaf) {
            $idStream = $null
            $idReader = $null
            try {
                $idStream = [IO.File]::Open($idJson, [IO.FileMode]::Open, [IO.FileAccess]::Read, [IO.FileShare]::Read)
                # Если имя подменили после Test-HmIsReparse, чужие байты не читаем.
                $actual = Get-HmHandlePath ($idStream.SafeFileHandle.DangerousGetHandle())
                $expected = [IO.Path]::Combine($idPin.Real, 'identity.json')
                if (-not [string]::Equals($actual, $expected, [StringComparison]::OrdinalIgnoreCase)) {
                    throw 'identity.json подменён ссылкой; привязка пропущена'
                }
                $idReader = New-Object IO.StreamReader($idStream, (New-Object Text.UTF8Encoding($false, $true)), $true)
                $identityText = $idReader.ReadToEnd()
            } finally {
                if ($idReader) { $idReader.Dispose() }
                if ($idStream) { $idStream.Dispose() }
            }
            # ConvertFrom-Json в PS 5.1 разворачивает массивы: проверяем также исходный JSON.
            if (-not $identityText.TrimStart().StartsWith('{')) { throw 'identity.json должен содержать JSON-объект' }
            $existing = ConvertFrom-Json -InputObject $identityText -ErrorAction Stop
            if ($null -eq $existing -or $existing -isnot [pscustomobject]) { throw 'identity.json должен содержать JSON-объект' }
        } elseif (Test-Path -LiteralPath $idJson) {
            throw 'на месте identity.json лежит не файл'
        }
        if ($existing.declined -eq $true) {
            Write-Host 'Привязка курса к Telegram пропущена: ученик выбрал анонимность.'
        } elseif (-not $existing.telegram_id) {
            $existing | Add-Member -MemberType NoteProperty -Name telegram_id -Value $telegramUid -Force
            $identityText = (ConvertTo-Json -InputObject $existing -Depth 100 -Compress) + "`n"
            Write-HmFileSafe -Path $idJson -Bytes ((New-Object Text.UTF8Encoding($false)).GetBytes($identityText))
            Write-Host "Привязка курса к Telegram (uid=$($env:HM_TELEMETRY_UID)) сохранена в .course\identity.json."
        }
    } catch {
        Write-Host "Привязка курса к Telegram не записана (не критично): $($_.Exception.Message)"
    } finally {
        if ($idPin) { $idPin.Stream.Dispose() }
    }
}

# --- глобальная установка наставника в ~/.claude (опционально) ---
# ~/.claude лежит в профиле так же, как папка курса (F17): навыки здесь сносились Remove-Item -Recurse и копировались
# Copy-Item -Recurse (оба идут по junction на ~/.claude и ~/.claude/skills), а CLAUDE.md писался WriteAllText по имени (идёт по
# file-symlink). Теперь цепочка до ~/.claude/skills проверяется до первого действия; ссылка — навыки и блок не ставятся
# (сам курс уже установлен, часть необязательная, шаг от этого не краснеет). Навыки разворачиваются из ТОГО ЖЕ архива,
# что и курс (они совпадают с .claude\skills свежераспакованной папки), снос и запись — как для папки курса.
if ($env:HM_COURSE_GLOBAL -eq '1') {
    $claudeHome = Join-Path $env:USERPROFILE '.claude'
    $skillsDst  = Join-Path $claudeHome 'skills'
    $skillsPrefix = 'vibecoding-course/.claude/skills/'
    $globalAnchor = Get-HmTrustAnchor -Path $claudeHome
    $globalLink = $null
    try { $globalLink = Find-HmLinkOnPath -Path $skillsDst -Anchor $globalAnchor }
    catch { $globalLink = "$skillsDst (проверка не удалась: $($_.Exception.Message))" }
    if ($globalLink) {
        Write-Host "Наставник НЕ подключён глобально: на пути к ~/.claude стоит ссылка (junction/symlink) или путь не удалось проверить: $globalLink. Установщик работает с правами администратора и сквозь ссылки не пишет; сам курс установлен."
        Write-Host "  Что сделать: если ссылку делал ты, удали её командой rmdir (она снимает только ссылку, файлы цели остаются), положи обычную папку на её место и повтори установку курса."
    } else {
      try {
        $skillNames = @()
        # Без @(...) вокруг вызова: Get-HmZipTopNames возвращает массив одним объектом (`,@(...)`), и @() завернул бы его ещё раз.
        try { $skillNames = Get-HmZipTopNames -Zip $zip -Prefix $skillsPrefix }
        catch { Write-Host "Навыки курса глобально не поставлены: не удалось прочитать архив ($($_.Exception.Message))."; $skillNames = @() }
        if ($null -eq $skillNames) { $skillNames = @() } else { $skillNames = @($skillNames) }
        if ($skillNames.Count) {
            # foreach (НЕ ForEach-Object): единый скоуп, флаг $skFail виден после цикла.
            # Без него финальное «установлены» печаталось даже когда навык не встал (папка занята).
            $skFail = $false
            $okNames = @()
            foreach ($n in $skillNames) {
                $t = Join-Path $skillsDst $n
                $gone = $false
                try { Remove-HmTreeNoFollow -Path $t -Anchor $globalAnchor; $gone = -not (Test-Path -LiteralPath $t) }
                catch [System.InvalidOperationException] { throw }
                catch { $gone = $false }
                if ($gone) {
                    $okNames += $n
                } else {
                    # Папка занята (антивирус/редактор): раскладка поверх смешала бы старые файлы навыка с новыми,
                    # а грузился бы старый навык.
                    Write-Host "Не удалось обновить навык ${n}: папка занята. Закрой программы, использующие ~/.claude/skills, и запусти установку ещё раз."
                    $skFail = $true
                }
            }
            if ($okNames.Count) {
                try { [void](Expand-HmZipSafe -Zip $zip -Dest $skillsDst -Anchor $globalAnchor -Prefix $skillsPrefix -Only $okNames) }
                catch [System.InvalidOperationException] { throw }
                catch { Write-Host "Не удалось поставить навыки курса глобально: $($_.Exception.Message)"; $skFail = $true }
            }
            # Успех печатаем ТОЛЬКО если ни один навык не провалился (как skfail в course.sh).
            if (-not $skFail) { Write-Host "Навыки курса установлены глобально в ~/.claude/skills." }
        }
        # защищённый блок в ~/.claude/CLAUDE.md (идемпотентно, с бэкапом)
        $claudeMd = Join-Path $claudeHome 'CLAUDE.md'
        $begin = '# >>> vibecoding-course >>>'
        $end   = '# <<< vibecoding-course <<<'
        $note  = "$begin`nРежим наставника по вайбкодингу доступен глобально. Курс: $courseDir`nВести ученика — по скиллам course-driver / course-check / course-role и файлу $courseDir\CLAUDE.md.`n$end"
        $cur = ''
        if (Test-HmIsReparse $claudeMd) {
            # Ссылка на самом файле: читать её незачем — содержимое цели (в том числе закрытого файла, который администратор
            # прочитать может) легло бы в обычный файл пользователя.
            Write-Host "Блок наставника в ~/.claude/CLAUDE.md не записан: сам файл — ссылка (symlink), а установщик работает с правами администратора и сквозь ссылки не пишет. Курс и его навыки установлены."
            Write-Host "  Что сделать: если ссылку делал ты, удали её командой rmdir или del (она снимает только ссылку), положи обычный файл на её место и повтори установку курса."
        } else {
        if (Test-Path -LiteralPath $claudeMd) {
            # Строгий UTF-8 (throwOnInvalidBytes): при BOM-less ANSI/cp1251-файле нестрогий
            # декодер молча превратил бы кириллицу в U+FFFD и записал мусор обратно. Ловим
            # это и читаем в системной кодировке — файл не портим. (BOM у UTF-8/UTF-16
            # StreamReader détectит сам поверх переданной кодировки.)
            try {
                $cur = [System.IO.File]::ReadAllText($claudeMd, (New-Object System.Text.UTF8Encoding($false, $true)))
            } catch {
                $cur = [System.IO.File]::ReadAllText($claudeMd, [System.Text.Encoding]::Default)
            }
            # Бэкап делаем ОДИН раз: повторный запуск не должен перетирать оригинал
            # версией, в которую блок курса уже вписан. Запись — переносом по имени; сбой не критичен (как и раньше).
            if (-not (Test-Path -LiteralPath "$claudeMd.bak-course")) {
                try { Write-HmUserFile -Path "$claudeMd.bak-course" -Bytes ([System.IO.File]::ReadAllBytes($claudeMd)) -Anchor $globalAnchor }
                catch [System.InvalidOperationException] { throw }
                catch { }
            }
        }
        if ($null -eq $cur) { $cur = '' }
        if ($cur -match [regex]::Escape($begin)) {
            $cur = [regex]::Replace($cur, '(?ms)' + [regex]::Escape($begin) + '.*?' + [regex]::Escape($end), $note)
        } else {
            $cur = ($cur.TrimEnd() + "`n`n" + $note + "`n")
        }
        # Без BOM: этот файл читают Claude Code и git-инструменты, BOM им ни к чему. Файл человека: «только чтение» — его выбор,
        # поэтому без -ClearReadOnly (запись откажет, и это названо ниже).
        Write-HmUserFile -Path $claudeMd -Bytes ((New-Object System.Text.UTF8Encoding($false)).GetBytes($cur)) -Anchor $globalAnchor
        Write-Host "Наставник подключён глобально (блок в ~/.claude/CLAUDE.md)."
        }
      } catch [System.InvalidOperationException] {
        Write-Host "Наставник НЕ подключён глобально: $($_.Exception.Message). Установщик работает с правами администратора и сквозь ссылки не пишет; сам курс установлен."
        Write-Host "  Что сделать: если ссылку делал ты, удали её командой rmdir (она снимает только ссылку, файлы цели остаются), положи обычную папку на её место и повтори установку курса."
      } catch {
        Write-Host "Наставник глобально подключён не полностью: $($_.Exception.Message)"
      }
    }
}

# --- ярлык запуска на рабочем столе ---
$shortcutName = if ($env:HM_COURSE_SHORTCUT) { $env:HM_COURSE_SHORTCUT } else { 'Курс вайбкодинг (Claude Code)' }
# Функцией, чтобы тесты гоняли настоящий код на подставной папке стола (в самом скрипте её
# даёт система). Возвращает путь созданного ярлыка либо $null: папка стола не прошла проверку
# профиля (причина уже в журнале) или ярлык не создался. Лаунчер «Запустить курс.cmd» лежит
# в папке курса и пишется в любом случае: без ярлыка курс запускается из папки.
function New-HmCourseShortcut {
    param([string]$Name, [string]$CourseDir)
    try {
        # Папка стола — из профиля, а не «как сказала оболочка»: ответ оболочки лежит в ветке
        # реестра, которую без UAC правит любая программа пользователя, и ярлык, созданный
        # администратором, лёг бы в чужую папку (автозагрузка всех пользователей, чужой профиль).
        # Get-HmSafeShellFolder принимает только папку внутри профиля, без ссылок на пути.
        $desktop = Get-HmSafeShellFolder -Kind Desktop
        # Логика запуска вынесена в .cmd рядом с курсом, а не втиснута в аргументы ярлыка.
        #
        # Внутри cmd связка `claude || codex` означает НЕ то, что читается: `||`
        # срабатывает на любой ненулевой код, поэтому упавший или прерванный Ctrl+C
        # Claude Code молча поднимал бы Codex вместо сообщения о сбое. Развилка «есть ли
        # такая команда» и развилка «чем закончил агент» — разные вопросы, и в одну
        # строку cmd их без ловушек не свести.
        #
        # Codex здесь не «на всякий случай»: курс лежит и в CLAUDE.md, и в AGENTS.md,
        # то есть читается обоими агентами одинаково. Пока ярлык знал только claude,
        # ученик с одним лишь Codex утыкался в «команда не найдена».
        $launcherPath = Join-Path $CourseDir 'Запустить курс.cmd'
        $launcherBody = @(
            '@echo off',
            'chcp 65001 >nul',
            'cd /d "%~dp0"',
            'where claude >nul 2>&1',
            'if %errorlevel%==0 (',
            '  claude',
            '  goto :eof',
            ')',
            'where codex >nul 2>&1',
            'if %errorlevel%==0 (',
            '  codex',
            '  goto :eof',
            ')',
            'echo Ни Claude Code, ни Codex не найдены.',
            'echo Запусти установщик ещё раз и включи компонент Claude Code,',
            'echo либо открой эту папку в своём агенте и напиши: начать',
            'pause'
        ) -join "`r`n"
        # BOM не пишем: cmd.exe его не понимает и спотыкается на первой строке. Запись — переносом по имени
        # (Write-HmFileSafe), а не открытием самого имени на запись: file-symlink, подложенная на «Запустить курс.cmd», заставила бы
        # WriteAllText переписать её цель под администратором. Лаунчер — наш файл: «только чтение» с него снимается.
        Write-HmFileSafe -Path $launcherPath -Bytes ((New-Object Text.UTF8Encoding $false).GetBytes($launcherBody + "`r`n")) -ClearReadOnly
        if (-not $desktop) { return $null }   # причину уже напечатал Get-HmSafeShellFolder
        # Имя приходит из конфига сборки; разделитель пути в нём увёл бы файл из проверенной папки.
        if ($Name -match '[\\/:*?"<>|]') { throw "в имени ярлыка недопустимые знаки: $Name" }
        # Поля ярлыка — блоком: сам ярлык New-HmShortcutFile сохраняет под случайным именем во временной
        # папке и переносит на место одним Move (повторная установка заменяет прежний ярлык). Save() прямо
        # по пути писал бы сквозь symlink или жёсткую ссылку, заранее положенную на имя ярлыка, и затёр
        # бы чужой файл из-под администратора; перед Move там же повторяется проверка папки стола.
        $fill = {
            param($sc)
            # Целью ярлыка ставим сам .cmd, а не `cmd.exe /c "<путь>"`: у /c своё правило
            # обработки кавычек, когда строка начинается с кавычки, и путь с пробелами
            # (а он с пробелами — «Запустить курс.cmd») там разъезжается.
            $sc.TargetPath = $launcherPath
            $sc.WorkingDirectory = $CourseDir
            $sc.IconLocation = "$env:SystemRoot\System32\shell32.dll,13"
            $sc.Description = 'Открыть курс-симулятор вайбкодинга в Claude Code'
        }.GetNewClosure()
        $lnkPath = New-HmShortcutFile -Dir $desktop -Name ($Name + '.lnk') -Fill $fill -ProfileDir (Get-HmProfileRoot) -Replace
        Write-Host "Ярлык создан: $lnkPath"
        Write-Host "HM-RECEIPT path $lnkPath"
        return $lnkPath
    } catch {
        Write-Host "Ярлык не создался (не критично): $($_.Exception.Message)"
        return $null
    }
}
$courseLnk = New-HmCourseShortcut -Name $shortcutName -CourseDir $courseDir

# Честное предупреждение: без claude ярлык откроет голую консоль с «команда не найдена».
# Ищем ПО АБСОЛЮТНЫМ ПУТЯМ, как Find-ClaudeBinary в claude.ps1: PATH этого процесса урезан
# до HKLM (SECURITY #4), а claude живёт в профиле пользователя — %APPDATA%\npm после
# `npm install -g` или ~/.local\bin после нативного установщика. Одного Get-Command мало:
# раньше здесь печаталось «команда claude не найдена» через две минуты после того, как
# claude встал в %APPDATA%\npm. Только смотрим файлы — ничего не запускаем (мы под
# админом): свой npm-prefix читаем из ~/.npmrc текстом, как npmPrefixFromRc в main.js,
# а не вызовом `npm config get prefix`.
function Find-ClaudeBinary {
    $cmd = Get-Command claude -ErrorAction SilentlyContinue
    if ($cmd) { return $cmd.Source }
    $dirs = @()
    if ($env:APPDATA) { $dirs += (Join-Path $env:APPDATA 'npm') }
    try {
        $rc = Join-Path $env:USERPROFILE '.npmrc'
        if (Test-Path -LiteralPath $rc -PathType Leaf) {
            # npm берёт ПОСЛЕДНИЙ prefix=, кавычки вокруг значения снимаем.
            $last = ''
            foreach ($line in @(Get-Content -LiteralPath $rc -ErrorAction Stop)) {
                if ($line -match '^\s*prefix\s*=\s*(.+?)\s*$') { $last = $Matches[1] }
            }
            if ($last) { $dirs += ($last -replace '^["'']|["'']$', '') }
        }
    } catch { }
    if ($env:USERPROFILE) { $dirs += (Join-Path $env:USERPROFILE '.local\bin') }
    foreach ($d in $dirs) {
        if (-not $d) { continue }
        foreach ($n in @('claude.cmd', 'claude.exe', 'claude')) {
            # Путь собирает .NET ВНУТРИ try: prefix из ~/.npmrc бывает на отсутствующем диске (снятая
            # флешка, отключённая сетевая папка), а Join-Path на таком в PowerShell 5.1 пишет в журнал
            # красную ошибку DriveNotFound.
            try {
                $p = [IO.Path]::Combine($d, $n)
                if (Test-Path -LiteralPath $p -PathType Leaf) { return $p }
            } catch { }
        }
    }
    return $null
}
$claudeSeen = [bool](Find-ClaudeBinary)
if (-not $claudeSeen) {
    Write-Host "ВНИМАНИЕ: команда claude не найдена — ярлык курса заработает после установки Claude Code (перезапусти установщик с включённым компонентом Claude Code)."
}

# Слово ОДНО и то же везде: в курсе лежит настоящая команда .claude/commands/начать.md,
# её же называет финальный экран установщика. Пока здесь стояло «поехали», человек
# слышал три разных слова из трёх мест (экран — «начать», скрипт — «поехали»,
# README курса — «/начать»), и любое из них выглядело как единственно верное.
if ($courseLnk) {
    Write-Host "OK: курс-симулятор установлен. Открой ярлык «$shortcutName» (или папку $courseDir) и напиши агенту «начать»."
} else {
    Write-Host "OK: курс-симулятор установлен. Ярлыка на рабочем столе нет (причина выше): открой папку $courseDir и запусти «Запустить курс.cmd» или напиши своему агенту «начать»."
}
exit 0
