# Python packages for config tools — Windows
# Continue (не Stop): нативные команды (python/pip) пишут в stderr → под Stop = NativeCommandError и падение.
$ErrorActionPreference = 'Continue'
# UTF-8 для КАЖДОГО запуска Python в этом шаге — первой строкой, до любого python/pip. Раньше режим
# включался только перед установкой библиотек, а проба версии, установщик и доводка рантайма шли в
# кодовой странице системы: на русской Windows (cp1251) pip падал с «UnicodeDecodeError: 'charmap'
# codec can't decode byte 0x98» на чтении файла в UTF-8 (живой случай 27.10.2026).
$env:PYTHONUTF8 = '1'
$env:PYTHONIOENCODING = 'utf-8'
$script:HmSkipOrphanSweep = $true
. (Join-Path $PSScriptRoot '_verify.ps1')  # Confirm-HmArtifact (fail-closed SHA-256)
. (Join-Path $PSScriptRoot '_deelev.ps1')  # New-HmSecureStagingDir (Admins-only кэш для онлайн-фолбэка Python)
. (Join-Path $PSScriptRoot '_userpath.ps1')  # python в PATH пользователя, если команда ведёт в Магазин
. (Join-Path $PSScriptRoot '_linksafe.ps1')  # Open-HmPinnedDir: папка ms-playwright проверена по цепочке и закреплена на время копирования
function Protect-HmChildLine([string]$Line) {
    # Drop the whole credential-bearing line, including quoted or multi-field header values.
    $Line = $Line -replace '\x1b\[[0-9;]*m', ''
    if ($Line -match '\b(?:Bearer|Basic)\s+\S|(?:authorization|api[_-]?key|token|secret|passw(?:or)?d)["'']?\s*[:=]|\b(?:sk-|gh[pousr]_|github_pat_|nmd_|AIza|npm_|xox[abprs]-)[\w-]+|[a-z][a-z0-9+.-]*://[^\s/?#]+@') {
        return '[credential redacted]'
    }
    return $Line
}

$integrity = Get-HmSelfIntegrity -WhoamiExe ([IO.Path]::Combine([Environment]::SystemDirectory, 'whoami.exe'))
$needsLauncher = (Test-HmAdmin) -or $integrity -notin @('medium', 'low')

function Invoke-HmPythonDirect([string]$Exe, [string[]]$ToolArgs) {
    if ($needsLauncher) { throw 'Python: прямой запуск с повышенными или неизвестными правами запрещён.' }
    $global:LASTEXITCODE = 1
    if ($ToolArgs.Count -eq 1 -and $ToolArgs[0] -eq '--version') {
        $version = & $Exe @ToolArgs 2>&1
        if ($LASTEXITCODE -eq 0 -and "$version" -match 'Python \d') { return 0 }
        return 1
    }
    & $Exe @ToolArgs 2>&1 | ForEach-Object { Write-Host (Protect-HmChildLine ([string]$_)) }
    return $LASTEXITCODE
}

# The medium-token child sets its own Python encoding above, before its first invocation.
if ($args.Count -ge 1 -and $args[0] -eq 'hm-python-child') {
    if ($needsLauncher -or $integrity -ne 'medium' -or $args.Count -lt 3) { exit 210 }
    $toolArgs = foreach ($arg in $args[2..($args.Count - 1)]) {
        if (-not $arg.StartsWith('arg=')) { exit 210 }
        $arg.Substring(4)
    }
    exit (Invoke-HmPythonDirect $args[1] $toolArgs)
}
function Invoke-HmPython([string]$Exe, [string[]]$ToolArgs) {
    if (-not $needsLauncher) { return (Invoke-HmPythonDirect $Exe $ToolArgs) }
    $ps = [IO.Path]::Combine([Environment]::SystemDirectory, 'WindowsPowerShell\v1.0\powershell.exe')
    # PS 5.1 -File parses switches ending in ':' (pip --only-binary=:all:) as named
    # parameters with an empty value. Transport each argument as an ordinary string.
    $encodedArgs = @($ToolArgs | ForEach-Object { 'arg=' + $_ })
    $childArgs = @('-NoLogo','-NoProfile','-NonInteractive','-ExecutionPolicy','Bypass',
                   '-File',$PSCommandPath,'hm-python-child',$Exe) + $encodedArgs
    $r = Invoke-HmAsShellUser -Exe $ps -Arguments $childArgs -Label 'pydeps' -TimeoutSec 1800
    if ($null -eq $r -or $r.Gate -ne 'medium' -or $null -eq $r.Code -or $r.Code -eq 210) {
        throw "Python: не подтверждён безопасный запуск от имени пользователя (Gate=$($r.Gate))."
    }
    return $r.Code
}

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

function Get-Py {
    # Пропускаем Store-заглушку WindowsApps\python.exe (на чистой Win11 она пишет в stderr и роняла шаг).
    foreach ($name in 'python', 'python3') {
        $c = Get-Command "$name.exe" -CommandType Application -ErrorAction SilentlyContinue
        if ($c -and $c.Source -notmatch 'WindowsApps') {
            if ($DRY -or (Invoke-HmPython $c.Source @('--version')) -eq 0) { return $c.Source }
        }
    }
    # Реальный python по известным путям установки (InstallAllUsers=0 → LOCALAPPDATA).
    foreach ($p in @("$env:LOCALAPPDATA\Programs\Python\Python312\python.exe",
                     "$env:LOCALAPPDATA\Programs\Python\Python313\python.exe",
                     "$env:LOCALAPPDATA\Programs\Python\Python311\python.exe")) {
        if (Test-Path $p) { return $p }
    }
    $c = Get-Command py.exe -CommandType Application -ErrorAction SilentlyContinue
    if ($c -and $c.Source -notmatch 'WindowsApps') { return $c.Source }
    return $null
}

$py = Get-Py
if (-not $py) {
    $pyInst = if ($env:HM_VENDOR) { Join-Path $env:HM_VENDOR 'apps\python-setup.exe' } else { '' }
    if ($pyInst -and (Test-Path $pyInst)) {
        Write-Host "Ставлю Python из встроенного установщика (офлайн)..."
        if ($DRY) { Write-Host "  [dry-run] WOULD: $pyInst /quiet InstallAllUsers=0 PrependPath=1 Include_test=0" }
        else { Confirm-HmArtifact $pyInst; Start-Process -FilePath $pyInst -ArgumentList '/quiet','InstallAllUsers=0','PrependPath=1','Include_test=0' -Wait; Update-Path; $py = Get-Py }
    } elseif (Get-Command winget -ErrorAction SilentlyContinue) {
        if ($DRY) { Write-Host "  [dry-run] WOULD: winget install -e --id Python.Python.3.12 --silent" }
        else { Write-Host "Устанавливаю Python 3.12 через winget..."; winget install -e --id Python.Python.3.12 --silent --accept-package-agreements --accept-source-agreements 2>&1 | ForEach-Object { Write-Host (Protect-HmChildLine ([string]$_)) }; Update-Path; $py = Get-Py }
    }
    # Онлайн-фолбэк python.org (как в git.ps1). winget-ветка выше недостижима по построению:
    # Update-Path (SECURITY #4) собирает PATH только из Machine + фиксированных каталогов, а
    # winget живёт в user-writable %LOCALAPPDATA%\Microsoft\WindowsApps — Get-Command его не видит.
    # Качаем НЕ в user-writable %TEMP%, а в ADMIN-OWNED SECURE-CACHE (New-HmSecureStagingDir,
    # тот же примитив, что claude-desktop.ps1): мы elevated, файл в %TEMP% процесс того же юзера
    # мог бы подменить между скачиванием и запуском. Версия пришита к ABI вшитых колёс
    # (pywheels = cp312 / win_amd64; tools/fetch-vendor.ps1 -> 3.12.10).
    if (-not $py) {
        $pyVer = '3.12.10'
        $pyUrl = "https://www.python.org/ftp/python/$pyVer/python-$pyVer-amd64.exe"
        if ($DRY) {
            if (-not ($pyInst -and (Test-Path $pyInst))) { Write-Host "  [dry-run] WOULD: скачать $pyUrl в secure-cache, проверить подпись PSF и запустить /quiet InstallAllUsers=0 PrependPath=1" }
        } else {
            Write-Host "Python не установился из встроенных компонентов — качаю $pyVer с python.org напрямую..."
            $sysRoot  = if ($env:SystemRoot) { $env:SystemRoot } else { 'C:\Windows' }
            $icacls   = Join-Path (Join-Path $sysRoot 'System32') 'icacls.exe'
            $progData = Join-Path ([System.IO.Path]::GetPathRoot($sysRoot)) 'ProgramData'
            $cache = $null
            if ((Test-Path -LiteralPath $icacls) -and (Test-Path -LiteralPath $progData)) {
                $cache = New-HmSecureStagingDir -ProgramData $progData -Icacls $icacls -Elevated $true
            }
            if ($cache -and (Test-Path -LiteralPath $cache)) {
                $pyDl = Join-Path $cache "python-$pyVer-amd64.exe"
                try {
                    $ProgressPreference = 'SilentlyContinue'
                    Invoke-WebRequest -Uri $pyUrl -OutFile $pyDl -UseBasicParsing -TimeoutSec 600
                } catch { Write-Host "  Не удалось скачать Python с python.org (нет сети?): $(Protect-HmChildLine $_.Exception.Message)" }
                if (Test-Path -LiteralPath $pyDl) {
                    # Гейт подписи ДО запуска (fail-closed) — зеркало пина PSF Team ID в macos/pydeps.sh:
                    # elevated-запуск неподтверждённого exe недопустим даже из secure-cache.
                    # Одного Status='Valid' МАЛО: цепочку строит ПОЛЬЗОВАТЕЛЬСКИЙ chain-engine, и
                    # корень из HKCU\...\SystemCertificates\Root (пишется medium-малварью того же
                    # юзера БЕЗ UAC) тоже дал бы 'Valid'. Требуем корень в LocalMachine\Root + EKU
                    # Code Signing (Test-HmTrustedSigner), СОХРАНЯЯ прежний пин издателя PSF.
                    $why = Test-HmTrustedSigner -Path $pyDl -ExpectedSubjectMatch 'Python Software Foundation'
                    if (-not $why) {
                        Start-Process -FilePath $pyDl -ArgumentList '/quiet','InstallAllUsers=0','PrependPath=1' -WorkingDirectory $cache -Wait
                        Update-Path; $py = Get-Py
                    } else {
                        Write-Host "  БЕЗОПАСНОСТЬ: подпись установщика python.org не подтвердилась ($why) — НЕ запускаю (fail-closed)."
                    }
                }
                # Чистим Admins-only кэш (установщик уже отработал; больше не нужен). Best-effort.
                Remove-HmSecureStagingDir -Path $cache
            } else {
                Write-Host "  Не удалось создать защищённый кэш для скачивания — пропускаю онлайн-фолбэк Python."
            }
        }
    }
}
if ($DRY -and -not $py) { Write-Host "[dry-run] Python: install-ветка выбрана, без изменений."; exit 0 }
if (-not $py) { Write-Host "Python не найден и не установился — пропускаю зависимости."; exit 1 }

# Список пакетов ищем в НЕСКОЛЬКИХ местах. В лёгком (lite) издании pydeps — remote-компонент,
# и HM_BUNDLED_CONFIG указывает на staging САМОГО pydeps, где config-pack нет (он приезжает в
# staging компонента config) — из-за этого шаг падал ВСЕГДА. Порядок кандидатов: сначала
# admin-owned источники (staging/вшитый vendor), и только потом легаси user-writable клон конфига.
$reqCands = New-Object System.Collections.Generic.List[string]
if ($env:HM_BUNDLED_CONFIG) { $reqCands.Add((Join-Path $env:HM_BUNDLED_CONFIG 'requirements.txt')) }
if ($env:HM_VENDOR)         { $reqCands.Add((Join-Path $env:HM_VENDOR 'config-pack\requirements.txt')) }
if ($env:HM_VENDOR_BUNDLED) { $reqCands.Add((Join-Path $env:HM_VENDOR_BUNDLED 'config-pack\requirements.txt')) }
# Вшитый vendor рядом со скриптами (<resources>\scripts\windows -> <resources>\vendor):
# в упакованном приложении это Program Files (admin-owned), в lite там лежит vendor-lite.
try {
    $bundledVendorGuess = Join-Path (Split-Path -Parent (Split-Path -Parent $PSScriptRoot)) 'vendor'
    $reqCands.Add((Join-Path $bundledVendorGuess 'config-pack\requirements.txt'))
} catch { }
# Легаси: клон конфига с GitHub (user-writable — поэтому ПОСЛЕДНИЙ, не основной источник).
$reqCands.Add((Join-Path $env:USERPROFILE '.hamidun-setup\config-repo\requirements.txt'))
$req = ''
foreach ($cand in $reqCands) {
    if ($cand -and (Test-Path -LiteralPath $cand -PathType Leaf)) { $req = $cand; break }
}
if (-not $req) {
    # Списка пакетов нет НЕ по вине пользователя (он не входит в эту сборку/редакцию) — это наша
    # ошибка упаковки. Красный крест здесь вводит в заблуждение: Python уже установлен и работает.
    # Честный graceful skip (120): main не пишет маркер установки, пользователь видит «пропущено».
    Write-Host "Список Python-пакетов (requirements.txt) не входит в эту сборку — пропускаю установку библиотек."
    Write-Host "  Проверенные пути: $($reqCands -join '; ')"
    Write-Host "  Python установлен и работает; библиотеки можно доставить позже, повторив этот компонент в обновлённой сборке."
    exit 120
}

Write-Host "Использую Python: $py"
$wheels =if ($env:HM_VENDOR) { Join-Path $env:HM_VENDOR 'pywheels' } else { '' }
if ($DRY) {
    if ($wheels -and (Test-Path $wheels)) { Write-Host "  [dry-run] WOULD: pip install --user --no-index --find-links $wheels -r $req" }
    else { Write-Host "  [dry-run] WOULD: pip install --user -r $req (онлайн)" }
    $pwbD = if ($env:HM_VENDOR) { Join-Path $env:HM_VENDOR 'playwright-browsers' } else { '' }
    if ($pwbD -and (Test-Path $pwbD)) { Write-Host "  [dry-run] WOULD: копировать Playwright-браузеры в %LOCALAPPDATA%\ms-playwright" }
    Write-Host "[dry-run] Python-зависимости: ветка выбрана, без изменений."; exit 0
}
# Lite inputs live in an admins-only cache. Give the shell user read-only access
# to copies of the pip inputs, scoped to this install.
$inputStage = $null
try {
    if ($needsLauncher -and $env:HM_REMOTE_CACHE) {
        $sys = [Environment]::SystemDirectory
        $data = Join-Path ([IO.Path]::GetPathRoot($sys)) 'ProgramData'
        $inputStage = New-HmSecureStagingDir -ProgramData $data -Icacls (Join-Path $sys 'icacls.exe') -Elevated $true
        if (-not $inputStage) { throw 'Python: не удалось подготовить копию пакетов для пользователя.' }
        $userSid = [Security.Principal.WindowsIdentity]::GetCurrent().User
        $acl = Get-HmDirAcl -Path $inputStage
        $acl.AddAccessRule((New-Object Security.AccessControl.FileSystemAccessRule(
            $userSid, 'ReadAndExecute', 'ContainerInherit,ObjectInherit', 'None', 'Allow')))
        Set-HmDirAcl -Path $inputStage -Acl $acl
        if (Test-HmPathInside $req $env:HM_REMOTE_CACHE) {
            $copy = Join-Path $inputStage 'requirements.txt'
            [IO.File]::Copy($req, $copy)
            $req = $copy
        }
        if ((Test-HmPathInside $wheels $env:HM_REMOTE_CACHE) -and (Test-Path -LiteralPath $wheels)) {
            $copy = Join-Path $inputStage 'pywheels'
            Copy-Item -LiteralPath $wheels -Destination $copy -Recurse -ErrorAction Stop
            $wheels = $copy
        }
    }
    if ($wheels -and (Test-Path $wheels)) {
        Write-Host "Ставлю библиотеки из встроенных wheels (офлайн)..."
        $pipCode = Invoke-HmPython $py @('-m','pip','install','--user','--no-index','--find-links',$wheels,'-r',$req)
        if ($pipCode -ne 0) {
            # Провал офлайн-ветки (часть колёс могла не вшиться под эту версию/архитектуру) —
            # НЕ жёсткий exit 1, а честный онлайн-фолбэк, как в macos/pydeps.sh: --find-links
            # оставляем, чтобы вшитые колёса всё равно использовались, сеть докачивает только дыры.
            Write-Host "  ВНИМАНИЕ: офлайн-установка из встроенных wheels не удалась — докачиваю недостающее из PyPI (онлайн)..."
            $null = Invoke-HmPython $py @('-m','pip','install','--user','--upgrade','pip')
            # Запасная установка — ТОЛЬКО готовые колёса (--only-binary=:all:), исключение одно: pyaes
            # (зависимость Telethon, у PyPI только исходники, чистый Python). Тот же набор правил, по
            # которому tools/fetch-vendor.ps1 собирает pywheels. Без запрета pip перебирал исходники
            # всех версий и падал «resolution-too-deep» (живой случай 22.11.2026) либо уходил собирать
            # библиотеку компилятором, которого на машине нет. Порядок флагов важен: --no-binary после
            # --only-binary снимает запрет только с pyaes.
            $pipCode = Invoke-HmPython $py @('-m','pip','install','--user','--find-links',$wheels,'--only-binary=:all:','--no-binary=pyaes','-r',$req)
        }
    } else {
        $null = Invoke-HmPython $py @('-m','pip','install','--user','--upgrade','pip')
        Write-Host "Ставлю библиотеки из PyPI (онлайн)..."
        $pipCode = Invoke-HmPython $py @('-m','pip','install','--user','-r',$req)
    }
    if ($pipCode -ne 0) { Write-Host "Часть библиотек не установилась — смотри лог."; exit 1 }
} finally {
    if ($inputStage) { Remove-HmSecureStagingDir -Path $inputStage }
}

$pwb = if ($env:HM_VENDOR) { Join-Path $env:HM_VENDOR 'playwright-browsers' } else { '' }
$pwWarn = $false
if ($pwb -and (Test-Path $pwb)) {
    Write-Host "Ставлю встроенные браузеры Playwright (офлайн)..."
    $dst = Join-Path $env:LOCALAPPDATA 'ms-playwright'
    # Копия идёт под администратором в профиль: junction на %LOCALAPPDATA%\ms-playwright (или выше по пути) уводил New-Item и
    # Copy-Item -Recurse в чужую папку, а переименование папки в разгар многосекундной копии — тем более. Поэтому цепочка от
    # профиля проверяется до копии, папка создаётся под закрепкой и остаётся закреплённой, пока идёт копирование (открытый файл
    # внутри не даёт переименовать её и родителей). НЕ закрыто: ссылка ВНУТРИ уже существующего ms-playwright (скажем, заранее
    # подложенная chromium-NNNN) — это дерево в сотни мегабайт, link-safe копия по файлам для него отдельная задача.
    $pwPin = $null
    try { $pwPin = Open-HmPinnedDir -Dir $dst -Anchor (Get-HmTrustAnchor -Path $dst) }
    catch {
        # Итог шага решает `playwright install` ниже (его код возврата), а не эта строка: браузеры он докачает сам.
        Write-Host "  ВНИМАНИЕ: встроенные браузеры Playwright не скопированы: папка $dst не прошла проверку на ссылки ($($_.Exception.Message)). Установщик работает с правами администратора и сквозь ссылки не пишет."
    }
    if ($pwPin) {
        try {
            $nestedLink = $null
            if (Test-Path -LiteralPath $dst) {
                foreach ($it in (Get-ChildItem -LiteralPath $dst -Recurse -Force -ErrorAction SilentlyContinue)) {
                    if ($it.Attributes -band [System.IO.FileAttributes]::ReparsePoint) { $nestedLink = $it.FullName; break }
                }
            }
            if ($nestedLink) {
                Write-Host "  ВНИМАНИЕ: встроенные браузеры Playwright не скопированы: внутри $dst обнаружена ссылка ($nestedLink). Установщик работает с правами администратора и сквозь ссылки не пишет."
            } else {
                Copy-Item -Recurse -Force (Join-Path $pwb '*') $dst -ErrorAction SilentlyContinue
            }
        }
        finally { $pwPin.Stream.Dispose() }
    }
    # Вшитый набор может не совпасть с колесом playwright: ревизия Chromium прибита
    # к версии пакета (1.62 требует chromium-1234), и fetch-vendor вдобавок срезает
    # chromium_headless_shell — а headless-запуск (весь рендер-конвейер) идёт именно
    # через него. Раньше расхождение всплывало только в рантайме: «Executable doesn't
    # exist ... chrome-headless-shell.exe». `playwright install` идемпотентен: если
    # вшитое подходит — мгновенный no-op без сети, иначе докачивает недостающее.
    Write-Host "Сверяю ревизии браузеров с версией playwright..."
    if ((Invoke-HmPython $py @('-m','playwright','install','chromium')) -ne 0) {
        $pwWarn = $true
        Write-Host "  ВНИМАНИЕ: вшитые браузеры не совпали с версией playwright, а докачать не вышло (проверь сеть и повтори установку этого компонента)."
    }
} else {
    # Онлайн-докачка браузеров (~150 МБ, самый хрупкий по сети шаг). Раньше вывод глотался
    # Out-Null, а код возврата не проверялся — сбой давал ложный OK, и браузерные скиллы
    # потом падали без следа (зеркало macos/pydeps.sh). Стримим прогресс и честно предупреждаем.
    Write-Host "Ставлю браузер для Playwright (best-effort)..."
    if ((Invoke-HmPython $py @('-m','playwright','install','chromium')) -ne 0) {
        $pwWarn = $true
        Write-Host "  ВНИМАНИЕ: браузеры Playwright не скачались (проверь сеть и повтори установку этого компонента). Остальные Python-зависимости на месте."
    }
}

# Доводка рантайма: маркетплейсы плагинов, зависимости dev-browser, интерпретатор для
# MCP. Скрипт лежит в паке и умеет всё это сам, но зовут его только из config.ps1 — а
# config идёт РАНЬШЕ нас (pydeps needs=["config"]), и Python на тот момент ещё не
# установлен. Там он честно печатал «после установки Python запусти вручную» и на этом
# всё заканчивалось: перезапустить его было некому, и на чистой машине доводка не
# выполнялась НИ РАЗУ. Ровно те полчаса ручной возни, ради устранения которых он писался.
#
# Здесь Python уже есть — тот самый $py. Скрипт идемпотентен: повторный прогон занимает
# секунды и ничего не ломает, поэтому двойной вызов (из config, если Python там всё же
# нашёлся, и отсюда) безвреден.
$runtimeScript = Join-Path $env:USERPROFILE '.claude\scripts\setup_runtime.py'
if (Test-Path $runtimeScript) {
    Write-Host "Довожу рантайм (браузер Playwright, маркетплейсы плагинов, зависимости)..."
    if ((Invoke-HmPython $py @($runtimeScript)) -ne 0) {
        Write-Host "  ВНИМАНИЕ: часть доводки не прошла. На работу конфига это не влияет —"
        Write-Host "  затронуты только соответствующие навыки. Повторить: python `"$runtimeScript`""
    }
} else {
    Write-Host "  (пропускаю доводку рантайма: $runtimeScript не найден — конфиг ещё не разложен)"
}

# Команда python в НОВОМ терминале человека (A09): если она ведёт в заглушку Магазина, а не в
# установленный Python, каталог Python встаёт в начало PATH пользователя — как сделала бы
# галочка «Add python.exe to PATH». Логика общая с verify.ps1 (там она идёт на КАЖДОМ прогоне,
# даже когда у pydeps снята галочка): Repair-HmPythonPath в _userpath.ps1.
[void](Repair-HmPythonPath $py)

if ($pwWarn) { Write-Host "Python-зависимости установлены, но браузеры Playwright — нет (повтори установку этого компонента)." }
else { Write-Host "OK: Python-зависимости установлены." }
exit 0
