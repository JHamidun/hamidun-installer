# Nomad Agent — Windows (Python CLI via uv)
# Nomad и Hermes — РАЗНЫЕ агенты, и этот скрипт держит их врозь:
#   • каталог Nomad — NOMAD_HOME, иначе %LOCALAPPDATA%\nomad (там его читает сам Nomad). Каталог Hermes
#     (%LOCALAPPDATA%\hermes, <профиль>\.hermes) скрипт не читает и не пишет, переменную HERMES_HOME не смотрит;
#   • команды Nomad — только nmd, nomad-agent, nomad-acp. Имя hermes принадлежит Hermes: ярлык hermes, ведущий в
#     Nomad (его клали старые установки Nomad), переименовывается в сторону;
#   • порт API-сервера Nomad в его config.yaml — 8652 (у Hermes 8642); дашборд — 9120 (у Hermes 9119): запускалка nmd
#     (<профиль>\.ai-driverpack\nomad\bin, первой в PATH пользователя) дописывает --port 9120 к «nmd dashboard» без порта
#     и снимает унаследованную переменную HERMES_HOME — без неё Nomad берёт свой каталог, а не каталог Hermes;
#   • из пакета, который ставит uv, убрана команда hermes (в защищённой копии pyproject.toml, после сверки дерева):
#     uv не создаёт её ни в ~/.local\bin, ни в своём каталоге команд (UV_TOOL_BIN_DIR).
# Под администратором uv и Python из профиля НЕ исполняются: uv идёт от имени пользователя (токен оболочки Explorer,
# обычный уровень) из копии исходников в профиле; запустить так нельзя — установка останавливается (fail-closed).
# HM_TEST_SANDBOX=1 — профиль обязан лежать в HM_SANDBOX_DIR; реестр (PATH пользователя) в этом режиме не трогается.
# Continue (не Stop): нативные команды (git/uv/python) пишут в stderr → под Stop = NativeCommandError и падение.
$ErrorActionPreference = 'Continue'
# irm|iex (ПОСЛЕДНИЙ онлайн-фолбэк в секции 2) тянет ОФИЦИАЛЬНЫЙ установщик uv (astral.sh)
# по HTTPS (доверие = TLS). Форсим TLS 1.2. Основной путь — офлайн: уже установленный uv
# или вшитый vendor-uv через uv.ps1 (SHA-256 fail-closed).
try { [Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12 } catch {}
# #2: интегрити-гейт nomad-src (Confirm-HmArtifact + Get-HmTreeSha256 из _verify.ps1).
. (Join-Path $PSScriptRoot '_verify.ps1')
. (Join-Path $PSScriptRoot '_userpath.ps1')   # Add-HmUserPath: ~/.local\bin в PATH пользователя
. (Join-Path $PSScriptRoot '_linksafe.ps1')   # New-HmUserDir / Write-HmUserFile: брендинг и config.yaml пишутся без хода по ссылке

$TEST = ($env:HM_TEST_SANDBOX -eq '1')
if ($TEST) {
    $sbx = [string]$env:HM_SANDBOX_DIR
    foreach ($name in @('USERPROFILE', 'LOCALAPPDATA', 'APPDATA')) {
        $val = [Environment]::GetEnvironmentVariable($name)
        if (-not $sbx -or -not $val -or -not (Test-HmPathInside -Path $val -Root $sbx)) {
            Write-Host "ОШИБКА: тестовый режим (HM_TEST_SANDBOX=1) разрешён только с $name внутри HM_SANDBOX_DIR — настоящий профиль не трогаю."
            exit 1
        }
    }
    # Тот же шов, что в тестах библиотеки: опора проверки ссылок — песочный профиль, а не профиль из токена.
    function Get-HmProfileRoot { return $env:USERPROFILE }
    # PATH пользователя (HKCU) в песочнице теста не трогается: помощник подменён здесь же, вызовы в коде — прежние.
    function Add-HmUserPath {
        param([string]$Dir, [switch]$AllowMissing, [switch]$Prepend, [string]$RegistrySubKey = 'Environment')
        Write-Host "  [песочница] PATH пользователя в реестре не трогаю (HM_TEST_SANDBOX): $Dir"
        return $false
    }
}

# --- Под администратором uv и Python из профиля НЕ исполняются ------------------------------------------------------
# uv.exe (%LOCALAPPDATA%\Programs\uv, ~/.local\bin) и Python, который он ставит, лежат в профиле: подменить их может
# любой процесс того же пользователя, и запуск под администратором исполнил бы подложенное с правами администратора.
# Поэтому под администратором uv идёт ТОЛЬКО от имени пользователя — с токеном оболочки Explorer (обычный уровень, та
# же учётная запись; Invoke-HmAsShellUser проверяет токен ДО запуска), как npm у OpenClaw. Запустить так нельзя —
# установка останавливается: запасного пути «под администратором» нет. Песочница теста этот гейт НЕ снимает.
# Права не определились (сбой чтения токена) — считаем, что администратор: лишняя де-элевация безопасна, обратное нет.
$nomadElevated = $true
try {
    $nomadWho = New-Object System.Security.Principal.WindowsPrincipal([System.Security.Principal.WindowsIdentity]::GetCurrent())
    $nomadElevated = [bool]$nomadWho.IsInRole((New-Object System.Security.Principal.SecurityIdentifier('S-1-5-32-544')))
} catch { $nomadElevated = $true }

# Одна программа от имени пользователя. Возвращает её код выхода; $null — запуск от имени пользователя НЕ состоялся
# (причина напечатана): вызывающий останавливает установку, под администратором программу не запускает никто.
function Invoke-HmNomadAsUser {
    param([Parameter(Mandatory = $true)][string]$Exe, [string[]]$ToolArgs = @(),
          [Parameter(Mandatory = $true)][string]$Label, [int]$TimeoutSec = 3600)
    $r = $null
    try { $r = Invoke-HmAsShellUser -Exe $Exe -Arguments $ToolArgs -Label $Label -TimeoutSec $TimeoutSec } catch { $r = $null }
    if ($null -ne $r -and $r.Gate -eq 'medium') {
        if (-not $r.Logged -and $r.LogNote) { Write-Host "  ${Label}: вывод программы в журнал не записан ($($r.LogNote))" }
        return [int]$r.Code
    }
    $why = if ($null -eq $r) { 'запуск не вернул результата' } elseif ($r.Reason) { [string]$r.Reason } else { 'Gate=' + [string]$r.Gate }
    Write-Host "  ${Label}: от имени пользователя не запущено — $why"
    return $null
}

# Копия проверенных исходников из защищённой папки (её читают только администраторы) в НОВУЮ папку профиля: оттуда их
# собирает uv, запущенный от имени пользователя. Запись под администратором идёт без хода по ссылкам: каждый каталог
# закрепляется (Open-HmPinnedDir проверяет всю цепочку от профиля и создаёт недостающие звенья под закрепкой), а файлы
# создаются только новыми (CreateNew: на занятом имени, в том числе на ссылке, — отказ). Возвращает число файлов.
function Copy-HmNomadTreeToUser {
    param([Parameter(Mandatory = $true)][string]$From, [Parameter(Mandatory = $true)][string]$To)
    $fromFull = (Get-Item -LiteralPath $From -Force).FullName.TrimEnd('\')
    $anchor = Get-HmTrustAnchor -Path $To
    $dirs = New-Object System.Collections.Generic.List[string]
    $dirs.Add($fromFull)
    foreach ($sub in (Get-ChildItem -LiteralPath $fromFull -Recurse -Directory -Force)) {
        if ([int]$sub.Attributes -band [int][System.IO.FileAttributes]::ReparsePoint) { throw "в проверенной копии исходников оказалась ссылка: $($sub.FullName)" }
        $dirs.Add($sub.FullName)
    }
    $count = 0
    foreach ($dir in $dirs) {
        $rel = $dir.Substring($fromFull.Length).TrimStart('\')
        $dst = if ($rel) { [System.IO.Path]::Combine($To, $rel) } else { $To }
        $pin = Open-HmPinnedDir -Dir $dst -Anchor $anchor
        try {
            foreach ($file in [System.IO.Directory]::GetFiles($dir)) {
                $out = [System.IO.File]::Open([System.IO.Path]::Combine($dst, [System.IO.Path]::GetFileName($file)),
                    [System.IO.FileMode]::CreateNew, [System.IO.FileAccess]::Write, [System.IO.FileShare]::None)
                try {
                    $inp = [System.IO.File]::OpenRead($file)
                    try { $inp.CopyTo($out, 1048576) } finally { $inp.Dispose() }
                } finally { $out.Dispose() }
                $count++
            }
        } finally { $pin.Stream.Dispose() }
    }
    return $count
}

# Установка Nomad ОТ ИМЕНИ ПОЛЬЗОВАТЕЛЯ (ветка администратора): копия исходников в профиле → uv python install →
# uv tool install. Возвращает код uv tool install; $null — до него не дошло или запуск не состоялся (причина
# напечатана). Рабочая копия в профиле убирается сносом без хода по ссылкам (Remove-HmTreeNoFollow).
function Install-HmNomadAsUser {
    param([Parameter(Mandatory = $true)][string]$UvExe, [Parameter(Mandatory = $true)][string]$StagedSrc)
    $profileRoot = ''
    try { $profileRoot = [string](Get-HmProfileRoot) } catch { $profileRoot = '' }
    if (-not $profileRoot) { $profileRoot = [string]$env:USERPROFILE }
    $workRoot = Join-Path $profileRoot '.ai-driverpack\nomad'
    $work = Join-Path $workRoot ('build-' + [guid]::NewGuid().ToString('N').Substring(0, 8))
    $userSrc = Join-Path $work 'nomad-src'
    try {
        Write-Host "  Под администратором uv не запускаю: кладу копию исходников в профиль ($work) — её соберёт uv от имени пользователя (до минуты)..."
        [void](New-HmUserDir -Path $workRoot)
        $copied = Copy-HmNomadTreeToUser -From $StagedSrc -To $userSrc
        $want = @(Get-ChildItem -LiteralPath $StagedSrc -Recurse -File -Force).Count
        if ($copied -ne $want -or -not (Test-Path -LiteralPath (Join-Path $userSrc 'pyproject.toml') -PathType Leaf)) {
            Write-Host "Nomad: копия исходников в профиле неполная (файлов $copied из $want) — установка остановлена."
            return $null
        }
        $rc = Invoke-HmNomadAsUser -Exe $UvExe -ToolArgs @('python', 'install', '3.12') -Label 'nomad-uv-python' -TimeoutSec 1800
        if ($null -eq $rc) { return $null }
        if ($rc -ne 0) {
            Write-Host "ОШИБКА: uv python install 3.12 завершился с кодом $rc — прерываю (брендинг/квитанцию не пишу)."
            return $null
        }
        Write-Host "Устанавливаю Nomad (команды nmd/nomad-agent/nomad-acp) от имени пользователя — Python и библиотеки докачиваются, это займёт время..."
        return (Invoke-HmNomadAsUser -Exe $UvExe -ToolArgs @('tool', 'install', '--python', '3.12', $userSrc) -Label 'nomad-uv-tool' -TimeoutSec 3600)
    } catch {
        Write-Host "Nomad: не удалось подготовить установку от имени пользователя ($($_.Exception.Message)) — установка остановлена."
        return $null
    } finally {
        try {
            if ((Test-Path -LiteralPath $work) -or (Test-HmIsReparse $work)) { Remove-HmTreeNoFollow -Path $work -Anchor (Get-HmTrustAnchor -Path $workRoot) }
        } catch { Write-Host "  [warn] рабочая копия $work не убрана ($($_.Exception.Message)) — её можно удалить вручную." }
    }
}

# Имя hermes принадлежит другому агенту. Старые установки Nomad клали рядом с nmd ярлык hermes, ведущий в Nomad:
# человек набирал hermes — и получал Nomad (а пак навыков для Hermes ставился мимо). Такой ярлык переименовываем
# (не удаляем). Опознаём строго: ссылка на nomad-agent / nmd либо файл, в котором прописан nomad-agent или nomad_cli.
# Чужой hermes (настоящий Hermes, наша команда с меткой hm-managed) не трогаем.
# Каталоги, куда uv кладёт команды: ~/.local\bin и заданные переменными UV_TOOL_BIN_DIR / XDG_BIN_HOME — из окружения
# и (вне песочницы) из HKCU\Environment: это то, что видит uv, запущенный от имени пользователя. Каталог из переменной
# принимается, только если лежит ВНУТРИ профиля: переменную пишет любой процесс того же пользователя, а переименование
# здесь идёт под администратором.
function Get-HmNomadBinDirs {
    $out = New-Object System.Collections.Generic.List[string]
    $out.Add((Join-Path $env:USERPROFILE '.local\bin'))
    $prof = ''
    try { $prof = [string](Get-HmProfileRoot) } catch { $prof = '' }
    if (-not $prof) { $prof = [string]$env:USERPROFILE }
    $cands = New-Object System.Collections.Generic.List[string]
    foreach ($name in @('UV_TOOL_BIN_DIR', 'XDG_BIN_HOME')) {
        $v = [string][Environment]::GetEnvironmentVariable($name)
        if ($v) { $cands.Add($v) }
        if (-not $TEST) {
            try {
                $k = [Microsoft.Win32.Registry]::CurrentUser.OpenSubKey('Environment')
                if ($k) { try { $rv = [string]$k.GetValue($name, ''); if ($rv) { $cands.Add($rv) } } finally { $k.Close() } }
            } catch { }
        }
    }
    foreach ($c in $cands) {
        $full = ''
        try { $full = [System.IO.Path]::GetFullPath([Environment]::ExpandEnvironmentVariables($c.Trim())).TrimEnd('\') } catch { continue }
        if (-not $full) { continue }
        $profFull = ''
        try { $profFull = [System.IO.Path]::GetFullPath($prof).TrimEnd('\') } catch { continue }
        if (-not $full.StartsWith($profFull + '\', [System.StringComparison]::OrdinalIgnoreCase)) {
            Write-Host "  Каталог команд uv из переменной окружения ($full) лежит вне профиля — ярлык hermes в нём не проверяю: под администратором за пределы профиля не хожу."
            continue
        }
        $dup = $false
        foreach ($o in $out) { if ([string]::Equals($o.TrimEnd('\'), $full, [System.StringComparison]::OrdinalIgnoreCase)) { $dup = $true } }
        if (-not $dup) { $out.Add($full) }
    }
    return ,$out.ToArray()
}

# Признак установленного Nomad — настоящий файл команды: не каталог, не висячая ссылка и не пустышка от оборванной
# записи. Файл открывается только на чтение (ничего не исполняется); длина берётся по открытому файлу — у ссылки это
# длина её цели.
function Test-HmNomadRunnable([string]$Path) {
    try {
        if (-not $Path -or -not (Test-Path -LiteralPath $Path -PathType Leaf)) { return $false }
        $probe = [System.IO.File]::Open($Path, [System.IO.FileMode]::Open, [System.IO.FileAccess]::Read, ([System.IO.FileShare]::ReadWrite -bor [System.IO.FileShare]::Delete))
        try { return ($probe.Length -gt 0) } finally { $probe.Dispose() }
    } catch { return $false }
}

# Настоящий nmd.exe этой установки: в каталогах команд uv, затем в каталоге самого тула. '' — нет.
function Find-HmNomadRuntime {
    $cands = New-Object System.Collections.Generic.List[string]
    foreach ($bin in (Get-HmNomadBinDirs)) { $cands.Add((Join-Path $bin 'nmd.exe')) }
    $cands.Add((Join-Path $env:APPDATA 'uv\tools\nomad-agent\Scripts\nmd.exe'))
    $cands.Add((Join-Path $env:USERPROFILE '.local\share\uv\tools\nomad-agent\Scripts\nmd.exe'))
    foreach ($c in $cands) { if (Test-HmNomadRunnable $c) { return $c } }
    return ''
}

# Запускалка nmd: <профиль>\.ai-driverpack\nomad\bin\nmd.cmd (cmd, PowerShell) и nmd (Git Bash); каталог — ПЕРВЫМ в PATH
# пользователя, то есть раньше ~/.local\bin с командой от uv. Сам Nomad, его исходники и файлы uv не трогаются.
#   • снимает унаследованную HERMES_HOME: с ней Nomad (когда свой NOMAD_HOME не задан) работал бы в каталоге Hermes;
#   • к «nmd dashboard» без порта дописывает --port 9120 (у Hermes остаётся 9119). Запуск с явным портом
#     (--port / -p) и «nmd dashboard register» идут как есть.
# Путь к настоящему nmd.exe записан через %USERPROFILE% / $HOME: файлы остаются ASCII при любом имени профиля.
function Install-HmNomadLauncher {
    param([Parameter(Mandatory = $true)][string]$RealExe)
    $manual = 'Дашборд Nomad запускай так: nmd dashboard --port 9120'
    try {
        $prof = ''
        try { $prof = [string](Get-HmProfileRoot) } catch { $prof = '' }
        if (-not $prof) { $prof = [string]$env:USERPROFILE }
        $profFull = [System.IO.Path]::GetFullPath($prof).TrimEnd('\')
        $realFull = [System.IO.Path]::GetFullPath($RealExe)
        if (-not $realFull.StartsWith($profFull + '\', [System.StringComparison]::OrdinalIgnoreCase)) {
            Write-Host "  Запускалка nmd не создана: команда Nomad ($realFull) лежит вне профиля. $manual"
            return
        }
        $rel = $realFull.Substring($profFull.Length + 1)
        if ($rel -match '[^\x20-\x7E]' -or $rel -match '[%"''!^&<>|`$]') {
            Write-Host "  Запускалка nmd не создана: в пути к команде Nomad есть знаки, которые нельзя безопасно записать в файл команды ($rel). $manual"
            return
        }
        $dir = Join-Path $profFull '.ai-driverpack\nomad\bin'
        $cmdLines = @(
            '@echo off',
            'rem Nomad launcher (Hamidun Setup, AI DriverPack). hm-managed: nomad',
            'rem Nomad and Hermes are different agents: Nomad must not inherit the Hermes home (HERMES_HOME),',
            'rem and its dashboard stays off the Hermes port 9119 (nmd dashboard without a port uses 9120).',
            'setlocal DisableDelayedExpansion',
            'set "HERMES_HOME="',
            ('set "HM_NMD_REAL=%USERPROFILE%\' + $rel + '"'),
            'if not exist "%HM_NMD_REAL%" goto hm_missing',
            'set "HM_NMD_ADD="',
            'if not "%~1"=="dashboard" goto hm_run',
            'set "HM_NMD_ADD=--port 9120"',
            'set /a HM_NMD_N=0',
            ':hm_scan',
            'shift',
            'set /a HM_NMD_N+=1',
            'if %HM_NMD_N% GTR 64 goto hm_run',
            'set "HM_NMD_A=%~1"',
            'if not defined HM_NMD_A goto hm_scan',
            'if /i "%HM_NMD_A:~0,2%"=="-p" set "HM_NMD_ADD="',
            'if /i "%HM_NMD_A:~0,3%"=="--p" set "HM_NMD_ADD="',
            'if "%HM_NMD_A%"=="register" set "HM_NMD_ADD="',
            'goto hm_scan',
            ':hm_run',
            '"%HM_NMD_REAL%" %* %HM_NMD_ADD%',
            'exit /b %ERRORLEVEL%',
            ':hm_missing',
            'echo Nomad is not installed: "%HM_NMD_REAL%" not found. Run Hamidun Setup and install Nomad again. 1>&2',
            'exit /b 9009'
        )
        $shLines = @(
            '#!/bin/sh',
            '# Nomad launcher (Hamidun Setup, AI DriverPack). hm-managed: nomad',
            '# Nomad and Hermes are different agents: Nomad must not inherit the Hermes home (HERMES_HOME),',
            '# and its dashboard stays off the Hermes port 9119 (nmd dashboard without a port uses 9120).',
            'unset HERMES_HOME',
            ('real="$HOME/' + $rel.Replace('\', '/') + '"'),
            'if [ ! -f "$real" ]; then echo "Nomad is not installed: $real not found. Run Hamidun Setup and install Nomad again." >&2; exit 127; fi',
            'if [ "${1:-}" = "dashboard" ]; then',
            '  add=1',
            '  for a in "$@"; do',
            '    case "$a" in -p*|-P*|--p*|register) add=0 ;; esac',
            '  done',
            '  if [ "$add" = "1" ]; then exec "$real" "$@" --port 9120; fi',
            'fi',
            'exec "$real" "$@"'
        )
        Write-HmUserFile -Path (Join-Path $dir 'nmd.cmd') -Bytes ([System.Text.Encoding]::ASCII.GetBytes((($cmdLines -join "`r`n") + "`r`n"))) -ClearReadOnly
        Write-HmUserFile -Path (Join-Path $dir 'nmd') -Bytes ([System.Text.Encoding]::ASCII.GetBytes((($shLines -join "`n") + "`n"))) -ClearReadOnly
        [void](Add-HmUserPath $dir -Prepend)
        $script:NomadLauncherDir = $dir
        Write-Host "  Запускалка nmd: $dir (первой в PATH пользователя). «nmd dashboard» без порта открывается на 9120 (у Hermes 9119), а переменная HERMES_HOME от Hermes до Nomad не доходит."
    } catch { Write-Host "  [warn] запускалка nmd не создана: $($_.Exception.Message). $manual" }
}

function Move-HmNomadHermesAliasAside {
    $stamp = (Get-Date).ToString('yyyyMMdd-HHmmss')
    foreach ($bin in (Get-HmNomadBinDirs)) {
    if (-not (Test-Path -LiteralPath $bin -PathType Container)) { continue }
    foreach ($name in @('hermes.exe', 'hermes.cmd', 'hermes.bat', 'hermes')) {
        $p = Join-Path $bin $name
        $isLink = Test-HmIsReparse $p
        if (-not $isLink -and -not (Test-Path -LiteralPath $p -PathType Leaf)) { continue }
        $toNomad = $false
        try {
            if ($isLink) {
                $toNomad = ([string](Get-Item -LiteralPath $p -Force).Target) -match '(?i)nomad-agent|[\\/]nmd(\.exe)?$'
            } else {
                $fs = [System.IO.File]::Open($p, [System.IO.FileMode]::Open, [System.IO.FileAccess]::Read, [System.IO.FileShare]::ReadWrite)
                try {
                    $len = [int][Math]::Min([long]262144, $fs.Length)
                    [void]$fs.Seek(-$len, [System.IO.SeekOrigin]::End)
                    $buf = New-Object byte[] $len
                    [void]$fs.Read($buf, 0, $len)
                } finally { $fs.Dispose() }
                $text = [System.Text.Encoding]::GetEncoding(28591).GetString($buf)
                $toNomad = ($text -match '(?i)nomad-agent|nomad_cli') -and ($text -notmatch 'hm-managed: hermes')
            }
        } catch { $toNomad = $false }
        if (-not $toNomad) { continue }
        try {
            $pin = Open-HmPinnedDir -Dir $bin -Anchor (Get-HmTrustAnchor -Path $bin)
            try { [System.IO.File]::Move($p, (Join-Path $bin "$name.nomad-alias-$stamp.bak")) } finally { $pin.Stream.Dispose() }
            Write-Host "  Ярлык $name в $bin вёл в Nomad — переименован в $name.nomad-alias-$stamp.bak: имя hermes принадлежит агенту Hermes, Nomad запускается командой nmd."
        } catch { Write-Host "  [warn] ярлык $name, ведущий в Nomad, не переименован: $($_.Exception.Message)" }
    }
    }
}

function Update-Path {
    # SECURITY (#4): PATH для elevated-скрипта — ТОЛЬКО HKLM (Machine) + наши
    # админ-owned фиксированные каталоги. НИКОГДА не читаем HKCU (User) PATH: на чистой
    # машине medium-integrity процесс того же юзера может дописать туда каталог с
    # подложенным git/node/python/winget и исполнить его под нашим elevated-токеном.
    # uv/nomad ставятся в user-профиль (~/.local\bin) — резолвим их по АБСОЛЮТНОМУ пути
    # (Resolve-UvExe / abs-fallback ниже), а НЕ через user-writable каталог в PATH.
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

# uv/nomad живут в user-профиле (~/.local\bin) и НЕ в elevated-PATH (см. Update-Path #4).
# Резолвим uv по абсолютному пути. ПЕРВЫМ — офлайн-каталог нашего компонента uv
# (%LOCALAPPDATA%\Programs\uv — туда его кладёт uv.ps1), затем Get-Command (если вдруг
# в Machine-PATH) → ~/.local\bin → WinGet Links.
function Resolve-UvExe {
    $ours = Join-Path $env:LOCALAPPDATA 'Programs\uv\uv.exe'
    if (Test-Path -LiteralPath $ours -PathType Leaf) { return $ours }
    $c = Get-Command uv -ErrorAction SilentlyContinue
    if ($c -and $c.Source) { return $c.Source }
    foreach ($p in @((Join-Path $env:USERPROFILE '.local\bin\uv.exe'),
                     (Join-Path $env:LOCALAPPDATA 'Microsoft\WinGet\Links\uv.exe'))) {
        if (Test-Path $p) { return $p }
    }
    return $null
}

# Быстрая проба сети для секции 1b: TCP-коннект на 443 с коротким таймаутом (3 с),
# без скачиваний. github.com — оттуда `uv python install` тянет CPython
# (python-build-standalone), pypi.org — оттуда `uv tool install` резолвит зависимости.
# Достаточно ЛЮБОГО ответившего хоста (цель — отсечь полностью офлайн-машину).
# ТРИ попытки с растущим таймаутом, а не одна на 3 секунды. Единственная короткая проба
# решала судьбу компонента целиком: не ответила — exit 120, «поставь позже», и человек
# к этому шагу больше не возвращается. А не ответить она может на живой сети — холодный
# DNS на ноутбуке после сна, ещё переподключающийся Wi-Fi, VPN в момент подъёма. Цена
# ошибки несимметрична: лишние секунды ожидания против навсегда не поставленного агента.
# Реальный офлайн отвечает быстрым отказом DNS, а не таймаутом, поэтому длинные ожидания
# тратятся именно на «сеть висит» — тот случай, ради которого повтор и нужен.
function Test-NomadNetwork {
    foreach ($timeoutMs in @(3000, 5000, 8000)) {
        foreach ($nomadHost in @('github.com', 'pypi.org')) {
            try {
                $tcp = New-Object Net.Sockets.TcpClient
                $iar = $tcp.BeginConnect($nomadHost, 443, $null, $null)
                $ok  = $iar.AsyncWaitHandle.WaitOne($timeoutMs, $false)
                if ($ok -and $tcp.Connected) { $tcp.Close(); return $true }
                $tcp.Close()
            } catch {}
        }
        if ($timeoutMs -ne 8000) { Start-Sleep -Seconds 1 }
    }
    return $false
}

# Копия исходников Nomad для сборки: в ЗАЩИЩЁННОЙ папке (создаётся атомарно, доступ только у
# Администраторов и SYSTEM — тот же примитив New-HmSecureStagingDir, что у git/node/pydeps) и сверенная
# с манифестом УЖЕ ПОСЛЕ копирования.
# Почему так. uv не просто ставит пакет: несколько минут он резолвит и качает зависимости, а потом
# ИСПОЛНЯЕТ сборочный код проекта (pyproject.toml, setup.py, модули) — под администратором. Раньше копия
# лежала в %TEMP% (права пользователя): процесс обычного пользователя подменял в ней файл за эти минуты, и
# его код выполнялся у нас с правами администратора. Проверка суммы исходного дерева этого не закрывала:
# проверялся оригинал, а исполнялась копия. Теперь копия недоступна обычному процессу, и проверяется
# именно она — исполняется ровно то, что проверено.
# Возвращает { Stage; Path } или $null (причина напечатана, защищённая папка уже убрана). Папку Stage
# после сборки убирает вызывающий: Remove-HmSecureStagingDir. Нужен подключённый _deelev.ps1.
function New-HmNomadBuildCopy {
    param([Parameter(Mandatory = $true)][string]$Src, [Parameter(Mandatory = $true)][string]$TreeWant)
    $sysRoot  = if ($env:SystemRoot) { $env:SystemRoot } else { 'C:\Windows' }
    $icacls   = Join-Path (Join-Path $sysRoot 'System32') 'icacls.exe'
    $progData = Join-Path ([System.IO.Path]::GetPathRoot($sysRoot)) 'ProgramData'
    $stage = $null
    if ((Test-Path -LiteralPath $icacls) -and (Test-Path -LiteralPath $progData)) {
        $stage = New-HmSecureStagingDir -ProgramData $progData -Icacls $icacls -Elevated $true
    }
    if (-not ($stage -and (Test-Path -LiteralPath $stage))) {
        Write-Host "Nomad: не удалось создать защищённую папку для сборки в ProgramData — из общей временной папки собирать не буду: подменить в ней файлы мог бы любой процесс обычного пользователя. Установка Nomad остановлена."
        Write-Host "  Что делать: нажми «Повторить»; если не помогло — пришли журнал установки в бота поддержки."
        return $null
    }
    $dst = Join-Path $stage 'nomad-src'
    Write-Host "  Копирую исходники в защищённую папку и сверяю копию с манифестом (на медленном диске это до минуты)..."
    try {
        # Каталог копируем целиком в ЕЩЁ НЕ СУЩЕСТВУЮЩИЙ путь, без подстановок: Copy-Item -LiteralPath "...\*"
        # в Windows PowerShell 5.1 (боевой интерпретатор) НЕ раскрывает звёздочку и молча копирует НОЛЬ файлов.
        Copy-Item -LiteralPath $Src -Destination $dst -Recurse -Force -ErrorAction Stop
        # Молчаливый no-op копирования уже стоил компоненту установки — проверяем факт.
        if (-not (Test-Path -LiteralPath (Join-Path $dst 'pyproject.toml'))) {
            throw 'копия исходников пуста (нет pyproject.toml)'
        }
        $got = Get-HmTreeSha256 $dst
        if (-not $TreeWant -or $got -ne $TreeWant) {
            Write-Host "БЕЗОПАСНОСТЬ: НЕ СОВПАЛ SHA-256 КОПИИ nomad-src в защищённой папке — исходники менялись во время копирования. Установка Nomad остановлена."
            Write-Host "  ожидалось: $TreeWant"
            Write-Host "  получено:  $got"
            Remove-HmSecureStagingDir -Path $stage
            return $null
        }
        # Команда hermes принадлежит агенту Hermes. Пакет Nomad объявляет её вторым именем для nmd ([project.scripts]),
        # и uv создал бы hermes рядом с nmd — в ~/.local\bin или в своём каталоге команд (UV_TOOL_BIN_DIR). Объявление
        # убирается в УЖЕ сверенной копии (vendor и его манифест не трогаются): uv эту команду не создаёт нигде.
        $ppFile = Join-Path $dst 'pyproject.toml'
        $ppOut = New-Object System.Text.StringBuilder
        $ppInScripts = $false
        $ppDropped = 0
        foreach ($ppLine in [regex]::Split([System.IO.File]::ReadAllText($ppFile, [System.Text.Encoding]::UTF8), '(?<=\n)')) {
            if ($ppLine -match '^\s*\[') { $ppInScripts = ($ppLine -match '^\s*\[\s*project\s*\.\s*scripts\s*\]') }
            if ($ppInScripts -and $ppLine -match '^\s*(?:hermes|"hermes"|''hermes'')\s*=') { $ppDropped++; continue }
            [void]$ppOut.Append($ppLine)
        }
        if ($ppDropped -gt 0) {
            [System.IO.File]::WriteAllText($ppFile, $ppOut.ToString(), (New-Object System.Text.UTF8Encoding($false)))
            Write-Host "  Из копии pyproject.toml убрана команда hermes (это имя принадлежит агенту Hermes): Nomad ставится с командами nmd, nomad-agent, nomad-acp."
        }
    } catch {
        Write-Host "Nomad: не удалось подготовить копию исходников в защищённой папке ($($_.Exception.Message)) — установка остановлена."
        Remove-HmSecureStagingDir -Path $stage
        return $null
    }
    Write-Host "  Копия для сборки лежит в защищённой папке и сверена с манифестом."
    return [pscustomobject]@{ Stage = $stage; Path = $dst }
}

Update-Path
$DRY = [bool]$env:HM_DRY_RUN

# === Nomad Desktop v0.23.6 (нативное Electron-приложение + ядро Nomad Clean + 19 РФ MCP + 152-ФЗ) ===
# Ставится в %LOCALAPPDATA%\Programs\Nomad с полной изоляцией от Hermes (%LOCALAPPDATA%\hermes, ~/.hermes).
# Если в HM_VENDOR лежит nomad-desktop (подписанный Certum EV Nomad.exe + core + package), работает этот
# основной путь; иначе управление уходит в прежнюю ветку nomad-src (совместимость со старыми фикстурами).
$desktopSrc = if ($env:HM_NOMAD_DESKTOP) { $env:HM_NOMAD_DESKTOP }
              elseif ($env:HM_VENDOR) { Join-Path $env:HM_VENDOR 'nomad-desktop' }
              else { '' }
if ($desktopSrc -and
    (Test-Path -LiteralPath (Join-Path $desktopSrc 'app\Nomad.exe') -PathType Leaf) -and
    (Test-Path -LiteralPath (Join-Path $desktopSrc 'core\pyproject.toml') -PathType Leaf) -and
    (Test-Path -LiteralPath (Join-Path $desktopSrc 'package\distribution.yaml') -PathType Leaf)) {

    $NOMAD_DESKTOP_VER = '0.23.6'
    $PY_SERIES = '3.14'
    $lad = if ($env:LOCALAPPDATA) { $env:LOCALAPPDATA } else { Join-Path $env:USERPROFILE 'AppData\Local' }
    $nomadRoot = (Join-Path $lad 'Programs\Nomad').TrimEnd('\')
    $nomadExeTarget = Join-Path $nomadRoot 'Nomad.exe'
    $coreDir = Join-Path $nomadRoot 'core'
    $pkgDir = Join-Path $nomadRoot 'package'
    $venvDir = Join-Path $nomadRoot 'venv'
    $homeRoot = Join-Path $nomadRoot 'home'
    $profDir = Join-Path $homeRoot 'profiles\nomad'
    $binDir = Join-Path $nomadRoot 'bin'
    $toolsDir = Join-Path $nomadRoot 'tools'
    $venvPy = Join-Path $venvDir 'Scripts\python.exe'
    Write-Host "Nomad Desktop v$NOMAD_DESKTOP_VER → $nomadRoot"

    # 1. Fail-closed проверка целостности и цифровой подписи Certum EV ДО любого копирования.
    $desktopManifest = $desktopSrc.TrimEnd('\') + '.sha256'
    if (-not (Test-Path -LiteralPath $desktopManifest -PathType Leaf)) {
        Write-Host "ОШИБКА: отсутствует манифест целостности $desktopManifest — установка Nomad Desktop прервана (fail-closed)."
        exit 1
    }
    if (-not $DRY) {
        Confirm-HmArtifact $desktopManifest
        $bundleManifestPath = Join-Path $desktopSrc 'bundle-manifest.json'
        $srcExe = Join-Path $desktopSrc 'app\Nomad.exe'
        if (-not (Test-Path -LiteralPath $bundleManifestPath -PathType Leaf)) {
            Write-Host "ОШИБКА: отсутствует $bundleManifestPath — установка Nomad Desktop прервана."
            exit 1
        }
        $bm = Get-Content -LiteralPath $bundleManifestPath -Raw -Encoding UTF8 | ConvertFrom-Json
        if ($bm.version) { $NOMAD_DESKTOP_VER = [string]$bm.version }
        if ($bm.pythonSeries) { $PY_SERIES = [string]$bm.pythonSeries }
        $exeHash = (Get-FileHash -LiteralPath $srcExe -Algorithm SHA256).Hash.ToLower()
        if (-not $bm.nomadExeSha256 -or $exeHash -ne ([string]$bm.nomadExeSha256).ToLower()) {
            Write-Host "ОШИБКА: SHA-256 Nomad.exe ($exeHash) не совпал с bundle-manifest.json — файл повреждён или подменён."
            exit 1
        }
        # Цифровая подпись Certum EV (CN=Zhemal Khamidun, Valid, корень цепочки в LocalMachine\Root).
        $sig = Get-AuthenticodeSignature -LiteralPath $srcExe
        $cn = ''
        if ($sig -and $sig.SignerCertificate) {
            try { $cn = [string]$sig.SignerCertificate.GetNameInfo([System.Security.Cryptography.X509Certificates.X509NameType]::SimpleName, $false) } catch { $cn = '' }
        }
        $rootTrusted = $false
        if ($sig -and $sig.Status -eq 'Valid' -and $sig.SignerCertificate -and $cn -eq 'Zhemal Khamidun') {
            try {
                $chain = New-Object System.Security.Cryptography.X509Certificates.X509Chain
                $chain.ChainPolicy.RevocationMode = [System.Security.Cryptography.X509Certificates.X509RevocationMode]::NoCheck
                $chain.ChainPolicy.VerificationFlags = [System.Security.Cryptography.X509Certificates.X509VerificationFlags]::IgnoreNotTimeValid
                if ($chain.Build($sig.SignerCertificate) -and $chain.ChainElements.Count -gt 0) {
                    $rootThumb = $chain.ChainElements[$chain.ChainElements.Count - 1].Certificate.Thumbprint
                    $lmRoot = New-Object System.Security.Cryptography.X509Certificates.X509Store('Root', 'LocalMachine')
                    $lmRoot.Open('ReadOnly')
                    try {
                        $rootTrusted = ($lmRoot.Certificates.Find([System.Security.Cryptography.X509Certificates.X509FindType]::FindByThumbprint, $rootThumb, $false).Count -gt 0)
                    } finally { $lmRoot.Close() }
                }
            } catch { $rootTrusted = $false }
        }
        if (-not $rootTrusted) {
            Write-Host "ОШИБКА: цифровая подпись Nomad.exe не подтверждена (Status=$($sig.Status), CN=$cn) — fail-closed."
            exit 1
        }
        Write-Host "  Подпись Certum EV подтверждена: Nomad.exe (CN=$cn, sha256 $($exeHash.Substring(0,12))…)"
        # Полная сверка дерева nomad-desktop по nomad-desktop.sha256.
        $mLines = [IO.File]::ReadAllLines($desktopManifest) | Where-Object { $_.Trim() }
        $expectedMap = @{}
        foreach ($ml in $mLines) {
            if ($ml -match '^([0-9a-fA-F]{64})\s+(.+)$') {
                $expectedMap[$Matches[2].Trim()] = $Matches[1].ToLower()
            } else {
                Write-Host "ОШИБКА: повреждённая строка в nomad-desktop.sha256."
                exit 1
            }
        }
        $srcFull = (Get-Item -LiteralPath $desktopSrc -Force).FullName.TrimEnd('\')
        $actualFiles = @(Get-ChildItem -LiteralPath $srcFull -Recurse -Force)
        $actualCount = 0
        foreach ($it in $actualFiles) {
            if ([int]$it.Attributes -band [int][System.IO.FileAttributes]::ReparsePoint) {
                Write-Host "ОШИБКА: внутри бандла nomad-desktop обнаружена символическая ссылка ($($it.FullName)) — fail-closed."
                exit 1
            }
            if ($it.PSIsContainer) { continue }
            $rel = $it.FullName.Substring($srcFull.Length + 1).Replace('\', '/')
            if (-not $expectedMap.ContainsKey($rel)) {
                Write-Host "ОШИБКА: лишний файл в бандле nomad-desktop: $rel"
                exit 1
            }
            $got = (Get-FileHash -LiteralPath $it.FullName -Algorithm SHA256).Hash.ToLower()
            if ($got -ne $expectedMap[$rel]) {
                Write-Host "ОШИБКА: SHA-256 не совпал для $rel в nomad-desktop — бандл повреждён."
                exit 1
            }
            $actualCount++
        }
        if ($actualCount -ne $expectedMap.Count) {
            Write-Host "ОШИБКА: неполный бандл nomad-desktop (файлов $actualCount вместо $($expectedMap.Count))."
            exit 1
        }
        Write-Host "  Целостность дерева nomad-desktop подтверждена ($actualCount файлов)."
    }

    if ($DRY) {
        Write-Host "  [dry-run] WOULD: проверить подпись Certum EV Nomad.exe и манифест nomad-desktop.sha256"
        Write-Host "  [dry-run] WOULD: установить Nomad Desktop v$NOMAD_DESKTOP_VER в $nomadRoot (изолированно от %LOCALAPPDATA%\hermes)"
        Write-Host "  [dry-run] WOULD: развернуть Python $PY_SERIES через uv sync --frozen (от имени пользователя), собрать профиль 19 РФ MCP + 152-ФЗ"
        Write-Host "  [dry-run] WOULD: создать ярлыки Nomad.lnk на Рабочем столе и в меню Пуск, добавить $binDir в PATH"
        Write-Host "[dry-run] Nomad Desktop preview завершён."
        exit 0
    }

    # 2. Защита от symlink/junction: целевой каталог обязан лежать физически внутри профиля.
    $anchor = Get-HmTrustAnchor -Path $nomadRoot
    foreach ($dCheck in @($nomadRoot, $coreDir, $pkgDir, $homeRoot, $binDir, $toolsDir)) {
        $pPin = Open-HmPinnedDir -Dir $dCheck -Anchor $anchor
        $pPin.Stream.Dispose()
    }

    # 3. Остановить только процессы из ЭТОЙ же папки Nomad (чужие и Hermes не трогаем).
    $nomadPrefix = $nomadRoot + '\'
    $runningNomad = @(Get-CimInstance Win32_Process -ErrorAction SilentlyContinue | Where-Object {
        $_.ExecutablePath -and $_.ExecutablePath.StartsWith($nomadPrefix, [StringComparison]::OrdinalIgnoreCase) })
    foreach ($rp in $runningNomad) {
        Write-Host "  Останавливаю прежний процесс Nomad Desktop (pid $($rp.ProcessId))..."
        & taskkill /PID $rp.ProcessId /T /F 2>$null | Out-Null
    }
    $global:LASTEXITCODE = 0

    # 4. Копирование Electron-приложения, ядра и пакета оверлея.
    Write-Host "Копирую приложение Nomad Desktop v$NOMAD_DESKTOP_VER и ядро в $nomadRoot..."
    foreach ($pair in @(
        @((Join-Path $desktopSrc 'app'), $nomadRoot),
        @((Join-Path $desktopSrc 'core'), $coreDir),
        @((Join-Path $desktopSrc 'package'), $pkgDir)
    )) {
        & robocopy $pair[0] $pair[1] /E /R:2 /W:1 /MT:8 /NFL /NDL /NJH /NJS /NP | Out-Null
        $rc = $LASTEXITCODE
        $global:LASTEXITCODE = 0
        if ($rc -ge 8) {
            Write-Host "ОШИБКА: копирование $($pair[0]) → $($pair[1]) не удалось (robocopy код $rc)."
            exit 1
        }
    }
    Copy-Item -LiteralPath (Join-Path $desktopSrc 'nomad-profile.requirements.txt') -Destination (Join-Path $toolsDir 'nomad-profile.requirements.txt') -Force

    # 5. Находим проверенный uv.exe.
    $uvExe = ''
    $vendorUv = if ($env:HM_VENDOR) { Join-Path $env:HM_VENDOR 'apps\uv\uv.exe' } else { '' }
    if ($vendorUv -and (Test-Path -LiteralPath $vendorUv -PathType Leaf)) {
        Confirm-HmArtifact $vendorUv
        $uvExe = $vendorUv
    } else {
        foreach ($cand in @((Join-Path $lad 'Programs\uv\uv.exe'), (Join-Path $env:USERPROFILE '.local\bin\uv.exe'))) {
            if (Test-Path -LiteralPath $cand -PathType Leaf) { $uvExe = $cand; break }
        }
        if (-not $uvExe) {
            $uvCmd = Get-Command uv -ErrorAction SilentlyContinue
            if ($uvCmd) { $uvExe = $uvCmd.Source }
        }
    }
    if (-not $uvExe) {
        Write-Host "ОШИБКА: uv.exe не найден — без него невозможно развернуть окружение Python $PY_SERIES для Nomad Desktop."
        exit 1
    }

    # 6. Python 3.14 + uv sync --frozen + PyYAML --require-hashes + сборка профиля (ДЕ-ЭЛЕВИРОВАННО под админом!).
    Write-Host "Настраиваю изолированный Python $PY_SERIES, зависимости и профиль Nomad (19 РФ MCP, 152-ФЗ)..."
    $setupScript = Join-Path $toolsDir 'setup-nomad-desktop.ps1'
    $setupBody = @'
param([string]$NomadRoot, [string]$UvExe, [string]$PySeries)
$ErrorActionPreference = 'Continue'
$coreDir = Join-Path $NomadRoot 'core'
$pkgDir = Join-Path $NomadRoot 'package'
$venvDir = Join-Path $NomadRoot 'venv'
$homeRoot = Join-Path $NomadRoot 'home'
$profDir = Join-Path $homeRoot 'profiles\nomad'
$toolsDir = Join-Path $NomadRoot 'tools'
$venvPy = Join-Path $venvDir 'Scripts\python.exe'
$reqFile = Join-Path $toolsDir 'nomad-profile.requirements.txt'
$env:UV_PROJECT_ENVIRONMENT = $venvDir
$env:UV_PYTHON_INSTALL_DIR = Join-Path $toolsDir 'python'
$env:UV_LINK_MODE = 'copy'
foreach ($n in @('VIRTUAL_ENV', 'PYTHONPATH', 'PYTHONHOME', 'UV_PYTHON', 'UV_PYTHON_PREFERENCE')) {
    Remove-Item "Env:\$n" -ErrorAction SilentlyContinue
}
& $UvExe python install --no-bin --no-registry $PySeries
if ($LASTEXITCODE -ne 0) { Write-Host "ОШИБКА: uv python install $PySeries (код $LASTEXITCODE)"; exit 1 }
Push-Location $coreDir
try {
    & $UvExe sync --frozen --extra all --no-dev --managed-python --python $PySeries --compile-bytecode
    $rc = $LASTEXITCODE
} finally { Pop-Location }
if ($rc -ne 0) { Write-Host "ОШИБКА: uv sync --frozen (код $rc)"; exit 1 }
& $UvExe pip install --python $venvPy --require-hashes --no-deps -r $reqFile
if ($LASTEXITCODE -ne 0) { Write-Host "ОШИБКА: uv pip install pyyaml (код $LASTEXITCODE)"; exit 1 }
$oldCfg = Join-Path $profDir 'config.yaml'
if (Test-Path -LiteralPath $oldCfg) {
    $bakDir = Join-Path $profDir 'backups'
    New-Item -ItemType Directory -Force -Path $bakDir | Out-Null
    Copy-Item -LiteralPath $oldCfg -Destination (Join-Path $bakDir ('config.yaml.before-setup-' + (Get-Date -Format 'yyyyMMdd-HHmmss'))) -Force
}
$env:HERMES_HOME = $homeRoot
$env:PYTHONUTF8 = '1'
$env:PYTHONIOENCODING = 'utf-8'
& $venvPy -B (Join-Path $coreDir 'scripts\assemble_nomad_clean_home.py') --package $pkgDir --home-root $homeRoot
if ($LASTEXITCODE -ne 0) { Write-Host "ОШИБКА: assemble_nomad_clean_home.py (код $LASTEXITCODE)"; exit 1 }
& $venvPy -m compileall -q -j 0 -x '[\\/](optional-skills|skills|ui-tui|web|scripts|plugin-catalog|node_modules)[\\/]' $coreDir 2>&1 | Out-Null
& $venvPy -m compileall -q -j 0 (Join-Path $profDir 'plugins') (Join-Path $profDir 'hooks') 2>&1 | Out-Null
exit 0
'@
    [IO.File]::WriteAllText($setupScript, $setupBody, (New-Object Text.UTF8Encoding $true))
    $psExe = Join-Path (if ($env:SystemRoot) { $env:SystemRoot } else { 'C:\Windows' }) 'System32\WindowsPowerShell\v1.0\powershell.exe'
    $setupArgs = @('-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', $setupScript, '-NomadRoot', $nomadRoot, '-UvExe', $uvExe, '-PySeries', $PY_SERIES)
    if ($nomadElevated) {
        $setupRc = Invoke-HmNomadAsUser -Exe $psExe -ToolArgs $setupArgs -Label 'nomad-desktop-setup' -TimeoutSec 3600
        if ($null -eq $setupRc -or $setupRc -ne 0) {
            Write-Host "ОШИБКА: настройка окружения Nomad Desktop от имени пользователя не завершилась (код $setupRc)."
            exit 1
        }
    } else {
        & $psExe @setupArgs
        if ($LASTEXITCODE -ne 0) {
            Write-Host "ОШИБКА: настройка окружения Nomad Desktop не завершилась (код $LASTEXITCODE)."
            exit 1
        }
    }

    # 7. Запись NOMADNET_CP_URL и ключа Nomad Cloud (если передан из визарда) в .env профиля.
    $envFile = Join-Path $profDir '.env'
    $cloudUrl = if ($env:HM_NOMAD_CLOUD_BASEURL) { ($env:HM_NOMAD_CLOUD_BASEURL).Trim() } else { 'https://cp.nomadnet.ai/v1' }
    $cpOrigin = ($cloudUrl -replace '/+$', '') -replace '(?i)/v1$', ''
    $envLines = New-Object System.Collections.Generic.List[string]
    if (Test-Path -LiteralPath $envFile) { foreach ($l in [IO.File]::ReadAllLines($envFile)) { $envLines.Add($l) } }
    $upsertEnv = {
        param([string]$Key, [string]$Val, [bool]$OnlyIfEmpty)
        $rx = '^\s*' + [regex]::Escape($Key) + '\s*=(.*)$'
        for ($i = 0; $i -lt $envLines.Count; $i++) {
            if ($envLines[$i] -match $rx) {
                if ($OnlyIfEmpty -and $Matches[1].Trim().Trim('"').Trim("'")) { return }
                $envLines[$i] = "$Key=$Val"
                return
            }
        }
        $envLines.Add("$Key=$Val")
    }
    if ($cpOrigin -match '^https://[A-Za-z0-9.-]+(:\d+)?$') { & $upsertEnv 'NOMADNET_CP_URL' $cpOrigin $true }
    $cloudKey = if ($env:HM_NOMAD_CLOUD_KEY) { ($env:HM_NOMAD_CLOUD_KEY).Trim() } else { '' }
    if ($cloudKey -match '^nmd_[0-9A-Za-z]+_[A-Za-z0-9_-]+$') {
        & $upsertEnv 'NOMADNET_API_KEY' $cloudKey $false
        Write-Host "OK: ключ Nomad Cloud записан в профиль Nomad Desktop (.env)."
    }
    Write-HmUserFile -Path $envFile -Content (($envLines -join "`n") + "`n") -Anchor $anchor

    # 8. Изолированные CLI-команды nomad.cmd / nmd.cmd + приватный bin\shim\hermes.cmd (НЕ глобальный hermes!).
    $shimDir = Join-Path $binDir 'shim'
    $pShim = Open-HmPinnedDir -Dir $shimDir -Anchor $anchor
    $pShim.Stream.Dispose()
    $nl = "`r`n"
    $nomadCmd = '@echo off' + $nl +
        'setlocal' + $nl +
        'for %%I in ("%~dp0..") do set "NOMAD_ROOT=%%~fI"' + $nl +
        'set "HERMES_HOME=%NOMAD_ROOT%\home\profiles\nomad"' + $nl +
        'set "NOMAD_HOME=%NOMAD_ROOT%\home\profiles\nomad"' + $nl +
        'set "HERMES_WEB_DIST=%NOMAD_ROOT%\core\hermes_cli\web_dist"' + $nl +
        'set "PYTHONPATH="' + $nl +
        'set "PYTHONHOME="' + $nl +
        'set "VIRTUAL_ENV="' + $nl +
        'set "PATH=%NOMAD_ROOT%\bin\shim;%NOMAD_ROOT%\venv\Scripts;%PATH%"' + $nl +
        '"%NOMAD_ROOT%\venv\Scripts\python.exe" -m hermes_cli.main %*' + $nl +
        'exit /b %ERRORLEVEL%' + $nl
    $aliasCmd = '@echo off' + $nl + 'call "%~dp0nomad.cmd" %*' + $nl + 'exit /b %ERRORLEVEL%' + $nl
    $shimCmd = '@echo off' + $nl + 'call "%~dp0..\nomad.cmd" %*' + $nl + 'exit /b %ERRORLEVEL%' + $nl
    [IO.File]::WriteAllText((Join-Path $binDir 'nomad.cmd'), $nomadCmd, [Text.Encoding]::ASCII)
    [IO.File]::WriteAllText((Join-Path $binDir 'nmd.cmd'), $aliasCmd, [Text.Encoding]::ASCII)
    [IO.File]::WriteAllText((Join-Path $shimDir 'hermes.cmd'), $shimCmd, [Text.Encoding]::ASCII)
    [void](Add-HmUserPath -Dir $binDir -Prepend)

    # Убрать старый ярлык hermes -> Nomad, если остался от прошлых версий.
    if (Get-Command Move-HmNomadHermesAliasAside -ErrorAction SilentlyContinue) { Move-HmNomadHermesAliasAside }

    # 9. Ярлыки на Рабочий стол и в меню Пуск → настоящее окно Nomad.exe (через защищённые Get-HmSafeShellFolder + New-HmShortcutFile).
    if (-not $TEST) {
        try {
            $profRootLnk = Get-HmProfileRoot
            foreach ($kind in @('Desktop', 'Programs')) {
                $lnkDir = Get-HmSafeShellFolder -Kind $kind -ProfileDir $profRootLnk
                if ($lnkDir) {
                    $lnkPath = New-HmShortcutFile -Dir $lnkDir -Name 'Nomad.lnk' -ProfileDir $profRootLnk -Replace -Fill {
                        param($sc)
                        $sc.TargetPath = $nomadExeTarget
                        $sc.WorkingDirectory = $nomadRoot
                        $sc.IconLocation = "$nomadExeTarget,0"
                        $sc.Description = "Nomad Desktop v$NOMAD_DESKTOP_VER"
                    }
                    Write-Host "  Ярлык создан: $lnkPath"
                }
            }
        } catch {
            Write-Host "  [warn] ярлык Nomad.lnk не создан ($($_.Exception.Message)) — запускай напрямую: $nomadExeTarget"
        }
    }

    # 10. Увеличение таймаута плагина + финальная проверка запуска.
    $launcher = Join-Path $binDir 'nomad.cmd'
    if ($nomadElevated) {
        [void](Invoke-HmNomadAsUser -Exe $launcher -ToolArgs @('config', 'set', 'plugins.load_timeout_seconds', '120') -Label 'nomad-timeout' -TimeoutSec 120)
        $chkRc = Invoke-HmNomadAsUser -Exe $launcher -ToolArgs @('nomad', '--help') -Label 'nomad-verify' -TimeoutSec 180
        if ($null -eq $chkRc -or $chkRc -ne 0) {
            Write-Host "ОШИБКА: проверка плагина Nomad Desktop не прошла (код $chkRc)."
            exit 1
        }
    } else {
        & $launcher config set plugins.load_timeout_seconds 120 2>&1 | Out-Null
        & $launcher nomad --help 2>&1 | Out-Null
        if ($LASTEXITCODE -ne 0) {
            Write-Host "ОШИБКА: проверка плагина Nomad Desktop не прошла (код $LASTEXITCODE)."
            exit 1
        }
    }
    if (-not (Test-Path -LiteralPath $nomadExeTarget -PathType Leaf)) {
        Write-Host "ОШИБКА: $nomadExeTarget не найден после установки."
        exit 1
    }
    Write-Host "OK: Nomad Desktop v$NOMAD_DESKTOP_VER установлен ($nomadExeTarget)"
    Write-Host "  Изолирован от Hermes (%LOCALAPPDATA%\hermes не затронут). Запуск: ярлык Nomad на Рабочем столе или команда nmd."
    Write-Host "HM-RECEIPT path $nomadRoot"
    exit 0
}

# GUARD (Codex P0): не перезаписываем ЧУЖОЙ uv-tool/шимы. Если uv-tool nomad-agent ИЛИ
# команды nmd/nomad-agent/nomad-acp (entrypoints агента) уже существуют — НЕ ставим поверх
# (без принудительной перезаписи): осознанный skip (exit 120). Клонирования нет вовсе.
#
# Признак «чужое стоит» — ИСПОЛНЯЕМЫЙ ФАЙЛ, а не каталог тула. `uv tool install`
# создаёт каталог venv первым, а entrypoint'ы кладёт последними (проверено запуском
# вшитого uv): каталог без Scripts\nmd.exe — это не чужая установка, а огрызок нашей
# собственной, оборванной закрытым окном. Раньше такой огрызок давал exit 120 на
# КАЖДОМ повторном запуске, и человек не мог поставить агента вообще ничем.
if (-not $DRY) {
    $existingNomad = @(
        (Join-Path $env:APPDATA 'uv\tools\nomad-agent\Scripts\nmd.exe'),
        (Join-Path $env:APPDATA 'uv\tools\nomad-agent\Scripts\nomad-agent.exe'),
        (Join-Path $env:APPDATA 'uv\tools\nomad-agent\Scripts\nomad-acp.exe'),
        (Join-Path $env:USERPROFILE '.local\share\uv\tools\nomad-agent\Scripts\nmd.exe'),
        (Join-Path $env:USERPROFILE '.local\share\uv\tools\nomad-agent\bin\nmd'),
        (Join-Path $env:USERPROFILE '.local\bin\nmd.exe'),
        (Join-Path $env:USERPROFILE '.local\bin\nmd'),
        (Join-Path $env:USERPROFILE '.local\bin\nomad-agent.exe'),
        (Join-Path $env:USERPROFILE '.local\bin\nomad-agent'),
        (Join-Path $env:USERPROFILE '.local\bin\nomad-acp.exe'),
        (Join-Path $env:USERPROFILE '.local\bin\nomad-acp')
    ) | Where-Object { Test-HmNomadRunnable $_ }
    if ($existingNomad) {
        # Установлен — значит, до записи PATH внизу скрипта дело уже не дойдёт, а у людей с давно
        # поставленным Nomad ~/.local\bin в PATH пользователя как раз и нет («nmd не распознано»).
        # Чиним тут же, до выхода: запись идёт только в HKCU, шим не запускается. Причину пропуска печатаем
        # ПОСЛЕДНЕЙ строкой: именно её главный процесс показывает человеку под пропущенным шагом.
        $shimDir = Join-Path $env:USERPROFILE '.local\bin'
        if (Test-Path -LiteralPath (Join-Path $shimDir 'nmd.exe') -PathType Leaf) { [void](Add-HmUserPath $shimDir) }
        Move-HmNomadHermesAliasAside
        Write-Host "uv-tool nomad-agent или команды nmd/nomad-agent/nomad-acp уже установлены — не перезаписываю чужое (без принудительной перезаписи). Пропускаю."
        exit 120
    }
}

# 1. Источник Nomad — VENDOR-ONLY: ТОЛЬКО вшитый bundled vendor (HM_NOMAD_SRC с
#    pyproject.toml; путь задаёт main из vendorRoot, не renderer). Клонирования НЕТ:
#    ветка клонирования удалена целиком, и с ней ушла TOCTOU-P0 (Фаза 2, Codex round-7) —
#    подмена чужого pyproject.toml между Test-Path и клоном → исполнение чужого
#    build-backend под админом. Нет vendor → graceful skip 120 (НЕ клонируем, НЕ падаем).
$src = $env:HM_NOMAD_SRC
$srcTrusted = $false       # можно ли ставить из $src: доверенный вшитый vendor
if ($src -and (Test-Path (Join-Path $src 'pyproject.toml'))) {
    # Доверенный bundled vendor — единственный источник, из которого можно ставить.
    $srcTrusted = $true
}
# Vendor не вшит → осознанный skip: distinct-код 120 (main НЕ пишет маркер установки).
# В dry-run skip НЕ делаем — превьюим секции 2/3/4 ниже.
if (-not $DRY -and -not $srcTrusted) {
    Write-Host "Источник Nomad (vendor/nomad-src) не вшит — устанавливать нечего (клонирование не выполняется). Вшей vendor/nomad-src (см. tools/fetch-vendor.ps1). Пропускаю."
    exit 120
}
if ($DRY -and (-not $srcTrusted)) {
    Write-Host "  [dry-run] Источник Nomad (vendor) не вшит — продолжаю dry-run preview секций 2/3/4."
}

# 1b. Честная проверка сети (vendor-honesty): вшит только ИСХОДНИК Nomad —
#     `uv python install` тянет CPython с GitHub, а `uv tool install` резолвит
#     зависимости из PyPI (плюс возможный онлайн-фолбэк uv в секции 2). Полностью
#     офлайн-машина падала бы криптичной ошибкой uv → вместо этого осознанный skip 120
#     (НЕ красный крест): Nomad можно поставить позже при подключении.
#     В dry-run сеть не пробуем — превьюим секции дальше.
if (-not $DRY) {
    if (-not (Test-NomadNetwork)) {
        Write-Host "Nomad требует интернет (Python + библиотеки, ~300 МБ) — сеть недоступна. Поставь позже при подключении к интернету. Пропускаю."
        exit 120
    }
    Write-Host "Nomad докачивает Python и библиотеки из интернета (~300 МБ) — это займёт время..."
}

# 2. uv — менеджер Python (в user-профиле; резолвим по abs-пути, не через PATH).
#    Порядок источников (GAP-фикс ревью: nomad идёт РАНЬШЕ компонента uv в порядке
#    установки, поэтому надеяться на «uv уже поставлен» нельзя):
#      (a) uv уже установлен (Programs\uv / Machine-PATH / ~/.local/bin / WinGet) → используем;
#      (b) uv нет, но в сборку вшит vendor-uv (vendor\apps\uv) → ставим ЧЕРЕЗ uv.ps1 —
#          та же SHA-256 fail-closed логика, что у компонента uv (переиспользуем скрипт,
#          НЕ дублируем небезопасно);
#      (c) ничего из этого нет → онлайн astral.sh — ПОСЛЕДНИЙ фолбэк, честно пишем в лог.
$uv = Resolve-UvExe
$uvPlannedOffline = $false   # dry-run: uv будет поставлен из vendor — онлайн-фолбэк не превьюим
if (-not $uv) {
    $uvScript = Join-Path $PSScriptRoot 'uv.ps1'
    # В lite-издании nomad — remote-компонент, и HM_VENDOR указывает на его staging, где apps\uv
    # НЕТ (uv остаётся bundled-only и лежит во ВШИТОМ vendor рядом с checksums.json). Раньше из-за
    # этого ветка (b) молча пропускалась и основным путём становился онлайн-скрипт astral.sh под
    # админом. Ищем вшитый uv ещё и в bundled-корне: HM_VENDOR_BUNDLED (если main его пробросил)
    # либо <resources>\vendor рядом со скриптами (<resources>\scripts\windows -> ..\..\vendor).
    $uvRoots = New-Object System.Collections.Generic.List[string]
    if ($env:HM_VENDOR)         { $uvRoots.Add($env:HM_VENDOR) }
    if ($env:HM_VENDOR_BUNDLED) { $uvRoots.Add($env:HM_VENDOR_BUNDLED) }
    try { $uvRoots.Add((Join-Path (Split-Path -Parent (Split-Path -Parent $PSScriptRoot)) 'vendor')) } catch { }
    $uvRoot = ''
    foreach ($root in $uvRoots) {
        if ($root -and (Test-Path -LiteralPath (Join-Path $root 'apps\uv\uv.exe') -PathType Leaf)) { $uvRoot = $root; break }
    }
    if ($uvRoot -and (Test-Path -LiteralPath $uvScript -PathType Leaf)) {
        Write-Host "uv не найден — ставлю вшитый офлайн-uv (vendor\apps\uv, SHA-256 fail-closed, через uv.ps1)..."
        if ($DRY) {
            Write-Host "  [dry-run] WOULD: установить uv из vendor через uv.ps1 (офлайн, без сети)"
            $uvPlannedOffline = $true
        } else {
            # uv.ps1 (и Confirm-HmArtifact внутри) резолвит и бинарь, и checksums.json через
            # HM_VENDOR — на время вызова указываем на корень, где вшитый uv реально лежит, и
            # ОБЯЗАТЕЛЬНО восстанавливаем: секция 3 верифицирует nomad-src по staging-HM_VENDOR.
            # exit N внутри дочернего .ps1 возвращает управление сюда с $LASTEXITCODE=N.
            $savedVendor = $env:HM_VENDOR
            try { $env:HM_VENDOR = $uvRoot; & $uvScript } finally { $env:HM_VENDOR = $savedVendor }
            $uvRc = $LASTEXITCODE
            if ($uvRc -ne 0) {
                # РАЗЛИЧАЕМ ДВА ВИДА ОТКАЗА — они значат противоположное.
                #
                # 120 = «вшитого uv в этой сборке нет» (uv.ps1 делает graceful skip).
                # Это не поломка, а состав издания: онлайн-фолбэк тут законен и
                # ровно для этого случая и задуман.
                #
                # Любой другой ненулевой код = ПРОВЕРКА ЦЕЛОСТНОСТИ НЕ ПРОШЛА:
                # Confirm-HmArtifact внутри uv.ps1 выходит единицей, когда SHA-256
                # вшитого бинаря не сошёлся, то есть файл повреждён или подменён.
                # Уходить после этого в интернет — значит обесценить саму проверку:
                # мы обнаружили, что артефакту нельзя верить, и вместо остановки
                # молча взяли другой источник. Человек при этом видит слово «warn»
                # и установку, которая продолжается как ни в чём не бывало.
                #
                # Тот же приём, что с зеркалами докачки: «не ответил» и «ответил
                # отказом» — разные вещи, и повторять попытку осмысленно только
                # в первом случае.
                if ($uvRc -eq 120) {
                    Write-Host "  [warn] вшитого uv в этой сборке нет (код 120) — попробую онлайн-фолбэк."
                } else {
                    Write-Host "ОСТАНОВЛЕНО: проверка вшитого uv не прошла (код $uvRc)."
                    Write-Host "Это значит, что файл vendor\apps\uv повреждён или подменён — и качать замену из сети вместо разбирательства нельзя."
                    Write-Host "Что делать: переустанови из свежескачанного дистрибутива. Если повторится — напиши нам, это не нормальная ситуация."
                    exit 1
                }
            }
            Update-Path
            $uv = Resolve-UvExe
        }
    }
}
if (-not $uv -and -not $uvPlannedOffline) {
    Write-Host "uv не найден, офлайн-источник (vendor\apps\uv) недоступен — ставлю uv ОНЛАЙН с astral.sh (нужен интернет; это последний фолбэк)..."
    if ($DRY) { Write-Host "  [dry-run] WOULD: irm https://astral.sh/uv/install.ps1 | iex (онлайн-фолбэк)" }
    else {
        # -TimeoutSec ОБЯЗАТЕЛЕН: по умолчанию у Invoke-RestMethod он 0, то есть
        # бесконечность. На плохом канале или при DPI-перехвате вызов висит молча, а
        # watchdog установщика намеренно НЕ убивает процессы — шаг стоял бы вечно.
        # Это был единственный сетевой вызов в scripts/windows/ без таймаута; у всех
        # соседей он есть.
        if ($nomadElevated) {
            # Сетевой установщик uv под администратором не исполняется: тот же запуск идёт от имени пользователя.
            $nomadDeElevLib = Join-Path $PSScriptRoot '_deelev.ps1'
            . $nomadDeElevLib
            $nomadPsExe = Join-Path (Join-Path $(if ($env:SystemRoot) { $env:SystemRoot } else { 'C:\Windows' }) 'System32') 'WindowsPowerShell\v1.0\powershell.exe'
            $uvOnlineRc = Invoke-HmNomadAsUser -Exe $nomadPsExe -Label 'nomad-uv-online' -TimeoutSec 900 -ToolArgs @('-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', 'Invoke-RestMethod https://astral.sh/uv/install.ps1 -TimeoutSec 120 | Invoke-Expression')
            if ($null -eq $uvOnlineRc -or $uvOnlineRc -ne 0) {
                Write-Host "uv не установился: онлайн-установщик от имени пользователя $(if ($null -eq $uvOnlineRc) { 'не запустился (причина выше)' } else { 'завершился с кодом ' + $uvOnlineRc }). Под администратором его не запускаю."
                exit 1
            }
        } else {
            try { Invoke-RestMethod https://astral.sh/uv/install.ps1 -TimeoutSec 120 | Invoke-Expression }
            catch { Write-Host "uv не установился: $($_.Exception.Message)"; exit 1 }
        }
    }
    Update-Path
    $uv = Resolve-UvExe
}

# 3. Python 3.12 (pyproject требует <3.14) + установка nomad (команды nmd/nomad-agent/nomad-acp).
# БЕЗ принудительной перезаписи: uv-тул/шимы этого имени уже отсеяны guard-ом выше, а
# принудительная замена могла бы затронуть и не-uv бинарь того же имени — недопустимо.
if ($DRY) {
    Write-Host "  [dry-run] WOULD: uv python install 3.12; скопировать исходники в защищённую папку (ProgramData, только администраторы), сверить КОПИЮ с манифестом и поставить из неё: uv tool install --python 3.12 <копия> (без принудительной перезаписи)"
} else {
    if (-not $uv) { Write-Host "uv не найден после установки — прерываю."; exit 1 }
    # P1-5: коды нативных команд НЕ проглатываем ($ErrorActionPreference=Continue их
    # не ловит) — любой сбой = честный exit 1 ДО брендинга и квитанции. Иначе старый
    # nomad.exe в ~/.local/bin проходил финальную проверку и писался новый receipt.
    # Под администратором uv НЕ запускается вовсе (uv.exe и его Python лежат в профиле): и «python install», и
    # «tool install» идут ниже от имени пользователя (Install-HmNomadAsUser). Напрямую — только без прав администратора.
    if (-not $nomadElevated) {
        & $uv python install 3.12
        if ($LASTEXITCODE -ne 0) { Write-Host "ОШИБКА: uv python install 3.12 завершился с кодом $LASTEXITCODE — прерываю (брендинг/квитанцию не пишу)."; exit 1 }
    }
    Write-Host "Устанавливаю Nomad (команды nmd/nomad-agent/nomad-acp)..."
    # #2: fail-closed integrity-гейт nomad-src ПЕРЕД установкой (medium-малварь того же
    # юзера могла подменить pyproject.toml/любой .py в user-writable vendor до `uv tool
    # install` → build-hook под АДМИНОМ). Зеркало mac nomad.sh. Нет манифеста/несовпал → exit 1.
    $treeShaFile = if ($env:HM_VENDOR) { Join-Path $env:HM_VENDOR 'nomad-src.sha256' } else { '' }
    if (-not $treeShaFile -or -not (Test-Path $treeShaFile)) {
        Write-Host "БЕЗОПАСНОСТЬ: нет манифеста целостности nomad-src (vendor\nomad-src.sha256) — отказываюсь ставить Nomad из непроверенного дерева. Установка остановлена."
        exit 1
    }
    Confirm-HmArtifact $treeShaFile
    Confirm-HmArtifact (Join-Path $src 'pyproject.toml')
    $treeWant = ((Get-Content -Raw $treeShaFile) -replace '\s', '').ToLower()
    $treeGot = Get-HmTreeSha256 $src
    if (-not $treeWant -or $treeGot -ne $treeWant) {
        Write-Host "БЕЗОПАСНОСТЬ: НЕ СОВПАЛ SHA-256 дерева nomad-src — vendor подменён/повреждён. Установка Nomad остановлена."
        Write-Host "  ожидалось: $treeWant"
        Write-Host "  получено:  $treeGot"
        exit 1
    }
    Write-Host "  Целостность подтверждена (SHA-256 дерева): vendor\nomad-src"
    # Собираем из КОПИИ, а не из vendor напрямую. uv/setuptools кладут артефакты сборки
    # (build\, *.egg-info\) РЯДОМ С ИСХОДНИКОМ: после первой же установки дерево
    # vendor\nomad-src меняется, и при ПОВТОРНОМ запуске установщика гейт целостности
    # честно говорит «vendor подменён» — компонент больше не ставится никогда.
    # Проверено запуском: 4929 файлов в дереве превращались в 7374, SHA переставал
    # совпадать. На macOS это уже было сделано (nomad.sh, BUILD_SRC) — переносим сюда.
    # Копия лежит в ЗАЩИЩЁННОЙ папке (не в %TEMP%) и сверяется с манифестом после копирования —
    # подробности и причина в New-HmNomadBuildCopy. Не вышло — fail-closed, запасного пути
    # «из vendor напрямую» нет: он вернул бы исполнение непроверенного дерева.
    # _deelev.ps1 при подключении подметает осиротевшие задачи планировщика, поэтому подключаем его
    # только здесь, перед сборкой: ранние выходы выше (уже стоит, нет vendor, нет сети) обходятся без этого.
    . (Join-Path $PSScriptRoot '_deelev.ps1')   # New-HmSecureStagingDir, Remove-HmSecureStagingDir, Invoke-HmAsShellUser
    $build = New-HmNomadBuildCopy -Src $src -TreeWant $treeWant
    if (-not $build) { exit 1 }
    try {
        if ($nomadElevated) {
            # Администратор: uv и Python из профиля под этим токеном не исполняются — копия уходит в профиль, сборку
            # и установку ведёт uv от имени пользователя. $null — запуск не состоялся (fail-closed, см. ниже).
            $toolRc = Install-HmNomadAsUser -UvExe $uv -StagedSrc $build.Path
        } else {
            & $uv tool install --python 3.12 "$($build.Path)"
            $toolRc = $LASTEXITCODE
        }
    } finally {
        Remove-HmSecureStagingDir -Path $build.Stage
    }
    if ($null -eq $toolRc) { Write-Host "ОШИБКА: установка Nomad от имени пользователя не состоялась (причина выше) — под администратором uv не запускаю. Прерываю (брендинг/квитанцию не пишу)."; exit 1 }
    if ($toolRc -ne 0) { Write-Host "ОШИБКА: uv tool install завершился с кодом $toolRc — прерываю (брендинг/квитанцию не пишу)."; exit 1 }
    Update-Path
    # v1: ownership-маркеры в venv БОЛЬШЕ НЕ пишем (маркерная логика удалена вместе с
    # авто-удалением Nomad — см. src/uninstall-targets.js). Запись маркера-владения в
    # пользовательские candidate-venv была install-side P0 (портила чужой uv-tool).
}

# 4. Брендинг → КАТАЛОГ NOMAD: NOMAD_HOME, иначе %LOCALAPPDATA%\nomad — ровно там его читает сам Nomad
# (nomad_constants.py). Каталог Hermes (%LOCALAPPDATA%\hermes, <профиль>\.hermes) и переменная HERMES_HOME здесь НЕ
# участвуют. Раньше всё ниже ложилось в каталог Hermes: Nomad этих файлов не видел, настоящий Hermes человека получал
# SOUL.md «ты Nomad», выключатели .no-bundled-skills / .skip_upstream_prompt и чужой блок model:, а сам каталог потом
# принимался за «Hermes уже установлен». Брендинг-файл копируем ТОЛЬКО если целевого НЕТ.
$nomadHome = if ($env:NOMAD_HOME) { ([string]$env:NOMAD_HOME).Trim() } else { Join-Path $env:LOCALAPPDATA 'nomad' }
$nomadHomeWhy = ''
$nomadProfile = ''
try { $nomadProfile = [string](Get-HmProfileRoot) } catch { $nomadProfile = '' }
if (-not $nomadProfile) { $nomadProfile = [string]$env:USERPROFILE }
try { $nomadHome = [System.IO.Path]::GetFullPath($nomadHome).TrimEnd('\') } catch { $nomadHomeWhy = 'путь из переменной NOMAD_HOME не разбирается' }
if (-not $nomadHomeWhy -and $env:NOMAD_HOME) {
    # NOMAD_HOME выбирает корень записи под администратором, а пишет эту переменную любой процесс того же пользователя:
    # принимается только каталог строго внутри профиля (то же правило, что в src/nomad-key.js).
    $nomadProfileFull = [System.IO.Path]::GetFullPath($nomadProfile).TrimEnd('\')
    if (-not (Test-HmPathInside -Path $nomadHome -Root $nomadProfileFull) -or
        [string]::Equals($nomadHome, $nomadProfileFull, [System.StringComparison]::OrdinalIgnoreCase)) {
        $nomadHomeWhy = 'переменная NOMAD_HOME указывает вне твоего профиля'
    }
}
if (-not $nomadHomeWhy) {
    foreach ($hermesDir in @((Join-Path $env:LOCALAPPDATA 'hermes'), (Join-Path $nomadProfile '.hermes'))) {
        if (Test-HmPathInside -Path $nomadHome -Root $hermesDir) { $nomadHomeWhy = 'переменная NOMAD_HOME указывает на каталог Hermes, а это другой агент' }
    }
}
$wroteSoul = $false; $wroteSkin = $false
# Каталог агента лежит в профиле, и записи в него идут под администратором: junction на каталог Nomad (или на %LOCALAPPDATA%)
# уводил Copy-Item и WriteAllText в чужую папку, а file-symlink на SOUL.md/config.yaml — запись в её цель. Поэтому
# каталог создаётся и проверяется по цепочке от профиля (New-HmUserDir: ссылка — отказ), а файлы пишутся переносом по имени
# (Write-HmUserFile). Каталог небезопасен — брендинг и облачный блок пропускаются со строкой в журнал, сам Nomad уже стоит.
$nomadHomeSafe = $false
if ($nomadHomeWhy) {
    Write-Host "Nomad: брендинг и настройки НЕ записаны: $nomadHomeWhy. Сам Nomad установлен. Убери переменную NOMAD_HOME (Nomad возьмёт свой каталог в %LOCALAPPDATA%\nomad) и повтори установку Nomad."
} elseif ($DRY) {
    Write-Host "  [dry-run] WOULD: разложить брендинг, профиль и настройки Nomad в $nomadHome (каталог Hermes не читается и не пишется)"
} else {
    try {
        [void](New-HmUserDir -Path $nomadHome)
        [void](New-HmUserDir -Path (Join-Path $nomadHome 'skins'))
        $nomadHomeSafe = $true
    } catch { Write-Host "Nomad: брендинг и настройки НЕ записаны: каталог агента ($nomadHome) не прошёл проверку на ссылки ($($_.Exception.Message)). Сам Nomad установлен." }
}
if (-not $DRY -and $nomadHomeSafe) {
    $profSrc = if ($env:HM_NOMAD_PROFILE) { $env:HM_NOMAD_PROFILE } elseif ($env:HM_VENDOR) { Join-Path $env:HM_VENDOR 'nomad-profile' } else { '' }
    if ($profSrc -and (Test-Path -LiteralPath (Join-Path $profSrc 'distribution.yaml'))) {
        # Манифест профиля (nomad-profile.sha256 — SHA-256 дерева, тот же рецепт, что у nomad-src) лежит рядом с каталогом
        # профиля. Есть манифест — профиль сверяется ДО копирования; не сошёлся — профиль не раскладываем (сам Nomad стоит).
        $profOk = $true
        $profShaFile = @((Join-Path (Split-Path -Parent $profSrc) 'nomad-profile.sha256'),
                         $(if ($env:HM_VENDOR) { Join-Path $env:HM_VENDOR 'nomad-profile.sha256' } else { '' })) |
            Where-Object { $_ -and (Test-Path -LiteralPath $_ -PathType Leaf) } | Select-Object -First 1
        if ($profShaFile) {
            $profWant = ((Get-Content -Raw -LiteralPath $profShaFile) -replace '\s', '').ToLower()
            $profGot = Get-HmTreeSha256 $profSrc
            $profPin = if ($env:HM_VENDOR) { Get-HmChecksumEntry -ChkPath (Join-Path $env:HM_VENDOR 'checksums.json') -Name 'nomad-profile.sha256' } else { $null }
            if ($profPin -and (Get-HmFileSha256 -Path $profShaFile) -ne $profPin.sha256) {
                Write-Host "БЕЗОПАСНОСТЬ: манифест профиля Nomad (nomad-profile.sha256) не совпал с checksums.json — профиль НЕ раскладываю. Сам Nomad установлен."
                $profOk = $false
            } elseif (-not $profWant -or $profGot -ne $profWant) {
                Write-Host "БЕЗОПАСНОСТЬ: НЕ СОВПАЛ SHA-256 дерева nomad-profile — профиль Nomad подменён или повреждён, НЕ раскладываю. Сам Nomad установлен."
                Write-Host "  ожидалось: $profWant"
                Write-Host "  получено:  $profGot"
                $profOk = $false
            } else {
                Write-Host "  Целостность подтверждена (SHA-256 дерева): nomad-profile"
            }
        }
        if ($profOk) {
            Write-Host "Разворачиваю профиль Nomad (плагин, суверенные модели РФ, 11 коннекторов РФ, DLP 152-ФЗ, Бадди)..."
            try {
                [void](New-HmUserDir -Path (Join-Path $nomadHome 'profiles\nomad'))
                [void](New-HmUserDir -Path (Join-Path $nomadHome 'desktop-plugins\nomad'))
                [void](New-HmUserDir -Path (Join-Path $nomadHome 'profiles\nomad\desktop-plugins\nomad'))
                & robocopy "$profSrc" (Join-Path $nomadHome 'profiles\nomad') /E /NFL /NDL /NJH /NJS /NP | Out-Null
                & robocopy "$profSrc" "$nomadHome" /E /NFL /NDL /NJH /NJS /NP | Out-Null
                $dpSrc = Join-Path $profSrc 'plugins\nomad\desktop'
                if (Test-Path -LiteralPath $dpSrc) {
                    & robocopy "$dpSrc" (Join-Path $nomadHome 'desktop-plugins\nomad') /E /NFL /NDL /NJH /NJS /NP | Out-Null
                    & robocopy "$dpSrc" (Join-Path $nomadHome 'profiles\nomad\desktop-plugins\nomad') /E /NFL /NDL /NJH /NJS /NP | Out-Null
                }
                $global:LASTEXITCODE = 0
                # Выключатели встроенных навыков и системного промпта апстрима — в каталоге NOMAD: у Nomad свои навыки и свой
                # промпт. В каталоге Hermes эти же файлы лишили бы навыков и промпта настоящий Hermes.
                Write-HmUserFile -Path (Join-Path $nomadHome '.no-bundled-skills') -Bytes ([byte[]]@())
                Write-HmUserFile -Path (Join-Path $nomadHome '.skip_upstream_prompt') -Bytes ([byte[]]@())
            } catch { Write-Host "  [warn] профиль Nomad не развёрнут: $($_.Exception.Message)" }
        }
    }
    $soulDst = Join-Path $nomadHome 'SOUL.md'
    if (-not (Test-Path -LiteralPath $soulDst)) {
        $soulSrc = Join-Path $src 'branding\SOUL.md'
        if (Test-Path $soulSrc) {
            try { Write-HmUserFile -Path $soulDst -Bytes ([System.IO.File]::ReadAllBytes($soulSrc)); $wroteSoul = $true }
            catch { Write-Host "  [warn] SOUL.md не записан: $($_.Exception.Message)" }
        }
        else { Write-Host "  [warn] branding\SOUL.md не найден — пропускаю" }
    } else { Write-Host "  SOUL.md уже существует — не перезаписываю." }
    $skinDst = Join-Path $nomadHome 'skins\nomad.yaml'
    if (-not (Test-Path -LiteralPath $skinDst)) {
        $nomadYamlSrc = Join-Path $src 'branding\skins\nomad.yaml'
        if (Test-Path $nomadYamlSrc) {
            try { Write-HmUserFile -Path $skinDst -Bytes ([System.IO.File]::ReadAllBytes($nomadYamlSrc)); $wroteSkin = $true }
            catch { Write-Host "  [warn] skins\nomad.yaml не записан: $($_.Exception.Message)" }
        }
        else { Write-Host "  [warn] branding\skins\nomad.yaml не найден — пропускаю" }
    } else { Write-Host "  skins\nomad.yaml уже существует — не перезаписываю." }
    $cfgY = Join-Path $nomadHome 'config.yaml'
    if (-not (Test-Path $cfgY)) {
        $cfgTmpl = Join-Path $src 'branding\config.yaml.template'
        if (Test-Path $cfgTmpl) {
            try { Write-HmUserFile -Path $cfgY -Bytes ([System.IO.File]::ReadAllBytes($cfgTmpl)) }
            catch { Write-Host "  [warn] config.yaml не записан: $($_.Exception.Message)" }
        }
        else { Write-Host "  [warn] branding\config.yaml.template не найден — пропускаю" }
    }
}

# 5. Nomad Cloud (cp.nomadnet.ai) — доступ к ИИ-моделям через облако владельца (без VPN).
#    OpenAI-совместимый custom-провайдер: config.yaml model.provider=custom + base_url +
#    api_key + default. Ключ — ТОЛЬКО кабинетный ключ ДРУГА (HM_NOMAD_CLOUD_KEY), ключ
#    владельца нигде не зашит. Идемпотентно (управляемый блок между маркерами). Ключ не
#    задан → облачный блок НЕ пишем (graceful): любую нейросеть можно подключить позже
#    своим API-ключом через `nmd model`. Блок пишется в config.yaml КАТАЛОГА NOMAD.
$cfgY = Join-Path $nomadHome 'config.yaml'
$cloudKey   = if ($env:HM_NOMAD_CLOUD_KEY)     { ($env:HM_NOMAD_CLOUD_KEY).Trim() }     else { '' }
$cloudUrl   = if ($env:HM_NOMAD_CLOUD_BASEURL) { ($env:HM_NOMAD_CLOUD_BASEURL).Trim() } else { 'https://cp.nomadnet.ai/v1' }
$cloudModel = if ($env:HM_NOMAD_CLOUD_MODEL)   { ($env:HM_NOMAD_CLOUD_MODEL).Trim() }   else { 'nomadnet-auto' }
if (-not $cloudKey) {
    Write-Host "Ключ Nomad Cloud не задан — облачный блок НЕ пишу (graceful). Подключишь позже: nmd model → custom endpoint $cloudUrl или свой ключ любой нейросети."
} else {
    # Значения уходят в YAML в двойных кавычках — вычищаем кавычки/переводы строк.
    $keySan   = ($cloudKey   -replace '["\r\n]', '')
    $urlSan   = ($cloudUrl   -replace '["\r\n]', '')
    $modelSan = ($cloudModel -replace '["\r\n]', '')
    if ($DRY) {
        Write-Host "  [dry-run] WOULD: в $cfgY вписать model.provider=custom base_url=$urlSan default=$modelSan api_key=<скрыт>"
    } elseif (-not $nomadHomeSafe) {
        Write-Host "Nomad Cloud: ключ в config.yaml НЕ записан — каталог агента ($nomadHome) не принят (см. выше). Подключишь позже: nmd model."
    } elseif (Test-HmIsReparse $cfgY) {
        # Читать ссылку незачем: содержимое её цели (в том числе закрытого файла, который администратор прочитать может) легло
        # бы в обычный config.yaml пользователя вместе с ключом.
        Write-Host "Nomad Cloud: ключ в config.yaml НЕ записан — сам config.yaml это ссылка (symlink), а установщик работает с правами администратора и сквозь ссылки не пишет. Удали ссылку и повтори установку Nomad (или подключи облако позже: nmd model)."
    } else {
        $text = ''
        if (Test-Path $cfgY) { $text = [IO.File]::ReadAllText($cfgY, [Text.Encoding]::UTF8) }
        # (1) снять ранее вписанный управляемый блок — идемпотентность
        $text = [regex]::Replace($text, '(?sm)^# >>> nomad-cloud.*?# <<< nomad-cloud <<<\r?\n?', '')
        # (2) снять существующий top-level блок model: (шаблонный provider:auto или прежний custom)
        $text = [regex]::Replace($text, '(?m)^model:[ \t]*\r?\n(?:(?:[ \t].*\r?\n)|(?:[ \t]*\r?\n))*', '')
        # (3) вписать управляемый блок в НАЧАЛО файла
        $nl = "`r`n"
        $block = '# >>> nomad-cloud (managed by installer -- do not edit inside markers) >>>' + $nl +
                 'model:' + $nl +
                 '  provider: "custom"' + $nl +
                 '  base_url: "' + $urlSan + '"' + $nl +
                 '  api_key: "' + $keySan + '"' + $nl +
                 '  default: "' + $modelSan + '"' + $nl +
                 '# <<< nomad-cloud <<<' + $nl
        $text = $block + $text
        # config.yaml — данные: пишем БЕЗ BOM (BOM ломает YAML-парсер). Запись — переносом по имени, не открытием имени на запись.
        try {
            Write-HmUserFile -Path $cfgY -Bytes ((New-Object Text.UTF8Encoding $false).GetBytes($text))
            Write-Host "OK: Nomad подключён к облаку $urlSan (модель $modelSan). Ключ записан в config.yaml."
        } catch { Write-Host "Nomad Cloud: ключ в config.yaml НЕ записан: $($_.Exception.Message)" }
    }
}

# 5b. Порты. Nomad — форк Hermes, порты по умолчанию у них одни и те же (API-сервер 8642, дашборд 9119): запущенные рядом,
#     они делят порт. API-сервер Nomad переводится на 8652 ключом в ЕГО config.yaml (тот же блок пишет src/nomad-key.js).
#     Порт дашборда в этой версии Nomad задаётся только флагом — nmd dashboard --port 9120; в конфиге его нет
#     (флаг дописывает запускалка nmd, см. Install-HmNomadLauncher).
#     Свой раздел platforms: человека: второй такой же ключ верхнего уровня затёр бы его настройки, поэтому порт
#     вписывается ВНУТРЬ существующего раздела (api_server → extra → port), если своего порта там нет.

# Запись в фигурных скобках (flow-запись YAML, platforms: {telegram: {...}}) — тот же разбор, что scanFlowMap в
# src/nomad-key.js и fscan в scripts/macos/nomad.sh: ключи верхнего уровня записи, где у каждого значение и где
# закрывающая скобка. Строки в кавычках, вложенные { } и [ ], комментарии и переводы строк внутри учитываются.
# Возвращает @{ Entries = @(@{ Key; KeyEnd; Colon; ValStart; ValEnd }); Close } или $null — запись здесь надёжно не
# разбирается (якорь, тег, ссылка *, сложный ключ, скобки не сходятся): тогда файл остаётся как есть.
function Get-HmNomadFlowMap([string]$T, [int]$Open) {
    $n = $T.Length
    if ($Open -lt 0 -or $Open -ge $n -or $T[$Open] -ne [char]'{') { return $null }
    $wsChars = " `t`r`n"
    $stops = ',{}[]'
    function HmSkip([int]$I) {
        while ($true) {
            while ($I -lt $n -and $wsChars.IndexOf($T[$I]) -ge 0) { $I++ }
            if ($I -lt $n -and $T[$I] -eq [char]'#' -and ($I -eq 0 -or $wsChars.IndexOf($T[$I - 1]) -ge 0)) {
                while ($I -lt $n -and $T[$I] -ne [char]"`n") { $I++ }
                continue
            }
            return $I
        }
    }
    function HmQuoted([int]$I) {
        $q = $T[$I]
        for ($j = $I + 1; $j -lt $n; $j++) {
            if ($q -eq [char]'"' -and $T[$j] -eq [char]'\') { $j++; continue }
            if ($T[$j] -eq $q) {
                if ($q -eq [char]"'" -and ($j + 1) -lt $n -and $T[$j + 1] -eq [char]"'") { $j++; continue }
                return ($j + 1)
            }
        }
        return -1
    }
    function HmNested([int]$I) {
        $want = New-Object System.Text.StringBuilder
        for ($j = $I; $j -lt $n; $j++) {
            $c = $T[$j]
            if ($c -eq [char]'"' -or $c -eq [char]"'") { $q = HmQuoted $j; if ($q -lt 0) { return -1 }; $j = $q - 1; continue }
            if ($c -eq [char]'#' -and $j -gt 0 -and $wsChars.IndexOf($T[$j - 1]) -ge 0) {
                while ($j -lt $n -and $T[$j] -ne [char]"`n") { $j++ }
                continue
            }
            if ($c -eq [char]'{') { [void]$want.Append('}') }
            elseif ($c -eq [char]'[') { [void]$want.Append(']') }
            elseif ($c -eq [char]'}' -or $c -eq [char]']') {
                if ($want.Length -eq 0 -or $want[$want.Length - 1] -ne $c) { return -1 }
                [void]$want.Remove($want.Length - 1, 1)
                if ($want.Length -eq 0) { return ($j + 1) }
            }
            elseif ($c -eq [char]'&' -or $c -eq [char]'!') {
                while ($j + 1 -lt $n -and $wsChars.IndexOf($T[$j + 1]) -lt 0 -and $stops.IndexOf($T[$j + 1]) -lt 0) { $j++ }
            }
            elseif ($wsChars.IndexOf($c) -lt 0 -and $c -ne [char]',' -and $c -ne [char]':') {
                $j = [Math]::Max($j, (HmPlain $j) - 1)
            }
        }
        return -1
    }
    function HmPlain([int]$I) {
        $j = $I
        while ($j -lt $n) {
            $c = $T[$j]
            if ($stops.IndexOf($c) -ge 0) { break }
            if ($c -eq [char]':' -and (($j + 1) -ge $n -or $wsChars.IndexOf($T[$j + 1]) -ge 0 -or $stops.IndexOf($T[$j + 1]) -ge 0)) { break }
            if ($c -eq [char]'#' -and $j -gt $I -and $wsChars.IndexOf($T[$j - 1]) -ge 0) { break }
            $j++
        }
        while ($j -gt $I -and $wsChars.IndexOf($T[$j - 1]) -ge 0) { $j-- }
        return $j
    }
    $entries = New-Object System.Collections.Generic.List[object]
    $i = HmSkip ($Open + 1)
    while ($true) {
        if ($i -ge $n) { return $null }
        $c = $T[$i]
        if ($c -eq [char]'}') { return @{ Entries = $entries.ToArray(); Close = $i } }
        if ('{[]&*!?|>,:%@`'.IndexOf($c) -ge 0) { return $null }
        if ($c -eq [char]'"' -or $c -eq [char]"'") {
            $keyEnd = HmQuoted $i
            if ($keyEnd -lt 0) { return $null }
            $key = $T.Substring($i + 1, $keyEnd - $i - 2)
        } else {
            $keyEnd = HmPlain $i
            if ($keyEnd -eq $i) { return $null }
            $key = $T.Substring($i, $keyEnd - $i)
        }
        $i = HmSkip $keyEnd
        $colon = -1; $valStart = -1; $valEnd = -1
        if ($i -lt $n -and $T[$i] -eq [char]':') {
            $colon = $i
            $i = HmSkip ($i + 1)
            $valStart = $i
            if ($i -lt $n -and ($T[$i] -eq [char]',' -or $T[$i] -eq [char]'}')) {
                $valEnd = $i
            } else {
                if ($i -ge $n -or '&*!|>%@`'.IndexOf($T[$i]) -ge 0) { return $null }
                if ($T[$i] -eq [char]'{' -or $T[$i] -eq [char]'[') { $valEnd = HmNested $i }
                elseif ($T[$i] -eq [char]'"' -or $T[$i] -eq [char]"'") { $valEnd = HmQuoted $i }
                else { $valEnd = HmPlain $i }
                if ($valEnd -le $i) { return $null }
            }
            $i = HmSkip $valEnd
        }
        $entries.Add(@{ Key = $key; KeyEnd = $keyEnd; Colon = $colon; ValStart = $valStart; ValEnd = $valEnd })
        if ($i -lt $n -and $T[$i] -eq [char]',') { $i = HmSkip ($i + 1); continue }
        if ($i -lt $n -and $T[$i] -eq [char]'}') { return @{ Entries = $entries.ToArray(); Close = $i } }
        return $null
    }
}

# Дописать в запись { … } ($T[$Open] — «{») цепочку $Keys → … → port: 8652 — тот же приём, что flowEnsurePort в
# src/nomad-key.js: недостающий ключ встаёт сразу за «{» (с запятой, если в записи что-то есть), пустое значение
# (ничего, ~, null) заменяется записью { … }, вложенная запись дополняется так же; ключи и значения человека остаются
# байт в байт. @{ Text; Why }: Why '' — дописано; has-port — порт уже задан; inline — не дописать (Text прежний).
function Add-HmNomadFlowPort([string]$T, [int]$Open, [string[]]$Keys) {
    $m = Get-HmNomadFlowMap $T $Open
    if ($null -eq $m) { return @{ Text = $T; Why = 'inline' } }
    function HmSnip([string[]]$Ks) {
        $s = $Ks[$Ks.Count - 1] + ': 8652'
        for ($k = $Ks.Count - 2; $k -ge 0; $k--) { $s = $Ks[$k] + ': {' + $s + '}' }
        return $s
    }
    $e = $null
    foreach ($x in $m.Entries) { if ([string]$x.Key -ceq $Keys[0]) { $e = $x; break } }
    if ($null -eq $e) {
        # Перед первым ключом человека — запятая (и пробел, если запись продолжается на той же строке).
        $sep = ''
        if ($m.Entries.Count -gt 0) {
            $sep = if (($Open + 1) -lt $T.Length -and ($T[$Open + 1] -eq [char]"`n" -or $T[$Open + 1] -eq [char]"`r")) { ',' } else { ', ' }
        }
        return @{ Text = $T.Insert($Open + 1, (HmSnip $Keys) + $sep); Why = '' }
    }
    if ($Keys.Count -eq 1) { return @{ Text = $T; Why = 'has-port' } }
    $rest = [string[]]@($Keys[1..($Keys.Count - 1)])
    $inner = '{' + (HmSnip $rest) + '}'
    if ([int]$e.Colon -eq -1) { return @{ Text = $T.Insert([int]$e.KeyEnd, ': ' + $inner); Why = '' } }
    $vs = [int]$e.ValStart; $ve = [int]$e.ValEnd
    $v = $T.Substring($vs, $ve - $vs)
    if ($v -eq '' -or [regex]::IsMatch($v, '^(?:~|null)$', 'IgnoreCase')) {
        $lead = if ($vs -gt 0 -and " `t`r`n".IndexOf($T[$vs - 1]) -ge 0) { '' } else { ' ' }
        return @{ Text = $T.Substring(0, $vs) + $lead + $inner + $T.Substring($ve); Why = '' }
    }
    if ($T[$vs] -eq [char]'{') { return (Add-HmNomadFlowPort $T $vs $rest) }
    return @{ Text = $T; Why = 'inline' }
}

# Порт API-сервера в СУЩЕСТВУЮЩИЙ раздел platforms: — тот же разбор, что injectApiPort в src/nomad-key.js и awk в
# scripts/macos/nomad.sh. Блочная запись — недостающее api_server → extra → port вписывается строками; запись в
# фигурных скобках (в том числе на нескольких строках) дополняется внутри скобок (Add-HmNomadFlowPort), с пометкой
# строкой выше — раньше она оставалась как есть, и Nomad молча садился на 8642. Возвращает @{ Text; Changed; Why }:
# Why = inline — значение, куда порт надёжно не вписать (строка, список, якорь); has-port — порт человек задал сам.
function Add-HmNomadApiPort([string]$Text) {
    $note = '# nomad-ports (managed by installer): keeps the Nomad API server off the Hermes port 8642'
    $ls = New-Object System.Collections.Generic.List[string]
    foreach ($l in ($Text -split "`n")) { $ls.Add([string]$l) }
    function HmBare([int]$i) { return $ls[$i].TrimEnd([char]13) }
    function HmBlank([int]$i) { return [regex]::IsMatch((HmBare $i), '^[ \t]*(#.*)?$') }
    function HmIndent([int]$i) { return [regex]::Match((HmBare $i), '^ *').Length }
    function HmKind([string]$Rest) {
        $v = [regex]::Replace($Rest, '(^|[ \t])#.*$', '').Trim()
        if (-not $v) { return '' }
        if ([regex]::IsMatch($v, '^(\{[ \t]*\}|~|null)$', 'IgnoreCase')) { return 'empty' }
        if ($v.StartsWith('{')) { return 'flow' }
        return 'inline'
    }
    # Значение блочного ключа на следующей строке: «{» — запись в скобках, «[» или «- » — список.
    function HmNextKind([int]$i) {
        $s = (HmBare $i).TrimStart([char[]]@([char]32, [char]9))
        if ($s.StartsWith('{')) { return 'flow' }
        if ($s.StartsWith('[') -or [regex]::IsMatch($s, '^-(?:[ \t]|$)')) { return 'inline' }
        return ''
    }
    # Колонка «{» значения на строке ключа: первая скобка после двоеточия ($Rest — текст строки после него).
    function HmBraceAfterKey([int]$L, [string]$Rest) { $b = HmBare $L; return $b.IndexOf('{', $b.Length - $Rest.Length) }
    # Запись в скобках, «{» которой на строке $L в колонке $Col: порт дописывается внутрь, строкой выше (с отступом
    # строки $L) — пометка, кто и зачем его вписал.
    function HmViaFlow([int]$L, [int]$Col, [string[]]$Keys) {
        $off = 0
        for ($k = 0; $k -lt $L; $k++) { $off += $ls[$k].Length + 1 }
        $r = Add-HmNomadFlowPort ($ls.ToArray() -join "`n") ($off + $Col) $Keys
        if ($r.Why) { return @{ Text = $Text; Changed = $false; Why = [string]$r.Why } }
        $lineEol = if ($ls[$L].EndsWith("`r")) { "`r" } else { '' }
        $t2 = [string]$r.Text
        return @{ Text = ($t2.Substring(0, $off) + (' ' * (HmIndent $L)) + $note + $lineEol + "`n" + $t2.Substring($off)); Changed = $true; Why = '' }
    }
    function HmKeyRe([string]$Name) { return ('^( *)(?:' + $Name + '|"' + $Name + '"|''' + $Name + ''')[ \t]*:(.*)$') }
    function HmFirstReal([int]$From, [int]$To) {
        for ($i = $From; $i -lt $To; $i++) { if (-not (HmBlank $i)) { return $i } }
        return -1
    }
    function HmSectionEnd([int]$From, [int]$To, [int]$Level) {
        for ($i = $From; $i -lt $To; $i++) { if (-not (HmBlank $i) -and (HmIndent $i) -le $Level) { return $i } }
        return $To
    }
    function HmFindKey([int]$From, [int]$To, [int]$Level, [string]$Name) {
        $re = HmKeyRe $Name
        for ($i = $From; $i -lt $To; $i++) { if (-not (HmBlank $i) -and (HmIndent $i) -eq $Level -and [regex]::IsMatch((HmBare $i), $re)) { return $i } }
        return -1
    }
    $same = @{ Text = $Text; Changed = $false; Why = '' }
    $pRe = HmKeyRe 'platforms'
    $p = -1
    for ($i = 0; $i -lt $ls.Count; $i++) {
        $pm = [regex]::Match((HmBare $i), $pRe)
        if ($pm.Success -and $pm.Groups[1].Value -eq '') { $p = $i; break }
    }
    if ($p -eq -1) { $same.Why = 'no-section'; return $same }
    $eol = if ($ls[$p].EndsWith("`r")) { "`r" } else { '' }
    $apiKeys = @('api_server', 'extra', 'port')
    $pRest = [regex]::Match((HmBare $p), $pRe).Groups[2].Value
    $pKind = HmKind $pRest
    if ($pKind -eq 'inline') { $same.Why = 'inline'; return $same }
    if ($pKind -eq 'flow') { $col = HmBraceAfterKey $p $pRest; return (HmViaFlow $p $col $apiKeys) }
    if ($pKind -eq 'empty') { $ls[$p] = 'platforms:' + $eol }
    $e = $ls.Count
    for ($i = $p + 1; $i -lt $ls.Count; $i++) { if (-not (HmBlank $i) -and (HmIndent $i) -eq 0) { $e = $i; break } }
    if ($e -eq $ls.Count -and $ls.Count -gt ($p + 1) -and $ls[$ls.Count - 1] -eq '') { $e = $ls.Count - 1 }
    $f1 = HmFirstReal ($p + 1) $e
    if ($f1 -ne -1) {
        $nk = HmNextKind $f1
        if ($nk -eq 'inline') { $same.Why = 'inline'; return $same }
        if ($nk -eq 'flow') { $col = (HmBare $f1).IndexOf('{'); return (HmViaFlow $f1 $col $apiKeys) }
    }
    $ind1 = if ($f1 -eq -1) { 2 } else { HmIndent $f1 }
    $at = -1
    $add = @()
    $a = HmFindKey ($p + 1) $e $ind1 'api_server'
    if ($a -eq -1) {
        $at = $p + 1
        $add = @(((' ' * $ind1) + $note), ((' ' * $ind1) + 'api_server:'), ((' ' * ($ind1 + 2)) + 'extra:'), ((' ' * ($ind1 + 4)) + 'port: 8652'))
    } else {
        $aRest = [regex]::Match((HmBare $a), (HmKeyRe 'api_server')).Groups[2].Value
        $aKind = HmKind $aRest
        if ($aKind -eq 'inline') { $same.Why = 'inline'; return $same }
        if ($aKind -eq 'flow') { $col = HmBraceAfterKey $a $aRest; return (HmViaFlow $a $col @('extra', 'port')) }
        if ($aKind -eq 'empty') { $ls[$a] = (' ' * $ind1) + 'api_server:' + $eol }
        $ae = HmSectionEnd ($a + 1) $e $ind1
        $f2 = HmFirstReal ($a + 1) $ae
        if ($f2 -ne -1) {
            $nk = HmNextKind $f2
            if ($nk -eq 'inline') { $same.Why = 'inline'; return $same }
            if ($nk -eq 'flow') { $col = (HmBare $f2).IndexOf('{'); return (HmViaFlow $f2 $col @('extra', 'port')) }
        }
        $ind2 = if ($f2 -eq -1) { $ind1 + 2 } else { HmIndent $f2 }
        $x = HmFindKey ($a + 1) $ae $ind2 'extra'
        if ($x -eq -1) {
            $at = $a + 1
            $add = @(((' ' * $ind2) + $note), ((' ' * $ind2) + 'extra:'), ((' ' * ($ind2 + 2)) + 'port: 8652'))
        } else {
            $xRest = [regex]::Match((HmBare $x), (HmKeyRe 'extra')).Groups[2].Value
            $xKind = HmKind $xRest
            if ($xKind -eq 'inline') { $same.Why = 'inline'; return $same }
            if ($xKind -eq 'flow') { $col = HmBraceAfterKey $x $xRest; return (HmViaFlow $x $col @('port')) }
            if ($xKind -eq 'empty') { $ls[$x] = (' ' * $ind2) + 'extra:' + $eol }
            $xe = HmSectionEnd ($x + 1) $ae $ind2
            $f3 = HmFirstReal ($x + 1) $xe
            if ($f3 -ne -1) {
                $nk = HmNextKind $f3
                if ($nk -eq 'inline') { $same.Why = 'inline'; return $same }
                if ($nk -eq 'flow') { $col = (HmBare $f3).IndexOf('{'); return (HmViaFlow $f3 $col @('port')) }
            }
            $ind3 = if ($f3 -eq -1) { $ind2 + 2 } else { HmIndent $f3 }
            if ((HmFindKey ($x + 1) $xe $ind3 'port') -ne -1) { $same.Why = 'has-port'; return $same }
            $at = $x + 1
            $add = @(((' ' * $ind3) + $note), ((' ' * $ind3) + 'port: 8652'))
        }
    }
    for ($k = $add.Count - 1; $k -ge 0; $k--) { $ls.Insert($at, ([string]$add[$k] + $eol)) }
    return @{ Text = ($ls.ToArray() -join "`n"); Changed = $true; Why = '' }
}

if ($DRY) {
    if (-not $nomadHomeWhy) { Write-Host "  [dry-run] WOULD: в $cfgY дописать порт API-сервера Nomad 8652 (у Hermes остаётся 8642); дашборд — nmd dashboard --port 9120" }
} elseif ($nomadHomeSafe -and -not (Test-HmIsReparse $cfgY)) {
    try {
        $portsText = ''
        if (Test-Path -LiteralPath $cfgY -PathType Leaf) { $portsText = [IO.File]::ReadAllText($cfgY, [Text.Encoding]::UTF8) }
        if ($portsText -match '(?m)^# >>> nomad-ports') {
            # блок уже на месте
        } elseif ($portsText -cmatch '(?m)^(?:platforms|"platforms"|''platforms'')[ \t]*:') {
            # Свой раздел platforms: человека (в том числе в фигурных скобках). Раньше он означал «порт не трогаю» — и
            # API-сервер Nomad оставался на 8642. Ключ узнаётся и в кавычках: иначе рядом лёг бы второй platforms:, и
            # парсер (последний побеждает) потерял бы настройки человека.
            $portRes = Add-HmNomadApiPort $portsText
            if ($portRes.Changed) {
                Write-HmUserFile -Path $cfgY -Bytes ((New-Object Text.UTF8Encoding $false).GetBytes([string]$portRes.Text))
                Write-Host "  Порты Nomad: в твой раздел platforms: вписан порт API-сервера 8652 (api_server → extra → port), остальное в разделе не тронуто. У Hermes остаётся 8642."
            } elseif ($portRes.Why -eq 'has-port') {
                Write-Host "  В config.yaml Nomad порт API-сервера уже задан тобой — не меняю. Если там 8642, Nomad и Hermes делят порт: поставь api_server → extra → port: 8652."
            } else {
                Write-Host "  [warn] раздел platforms: в config.yaml Nomad (или api_server / extra в нём) записан так, что порт надёжно не вписать (строка, список, якорь) — порт API-сервера сам не вписан. Чтобы Nomad и Hermes не делили порт 8642, задай в нём api_server → extra → port: 8652."
            }
        } else {
            $pnl = if ($portsText.Contains("`r`n") -or -not $portsText) { "`r`n" } else { "`n" }
            if ($portsText.Length -gt 0 -and -not $portsText.EndsWith("`n")) { $portsText += $pnl }
            $portsBlock = '# >>> nomad-ports (managed by installer -- keeps Nomad off the Hermes ports 9119 / 8642) >>>' + $pnl +
                          '# API server port is read from here. Dashboard port is a command-line flag: nmd dashboard --port 9120' + $pnl +
                          'platforms:' + $pnl +
                          '  api_server:' + $pnl +
                          '    extra:' + $pnl +
                          '      port: 8652' + $pnl +
                          '# <<< nomad-ports <<<' + $pnl
            Write-HmUserFile -Path $cfgY -Bytes ((New-Object Text.UTF8Encoding $false).GetBytes($portsText + $portsBlock))
            Write-Host "  Порты Nomad: API-сервер 8652 (записан в config.yaml), дашборд — nmd dashboard --port 9120. У Hermes остаются 8642 и 9119."
        }
    } catch { Write-Host "  [warn] порт API-сервера Nomad в config.yaml не записан: $($_.Exception.Message)" }
}

if ($DRY) { Write-Host "[dry-run] Nomad preview завершён."; exit 0 }
Update-Path

# Шимы nmd/nomad-agent/nomad-acp лежат в ~/.local\bin, а его в PATH пользователя часто нет
# (uv лишь предупреждает «is not on your PATH»). Финал раньше обещал «nmd появится в PATH»
# и PATH не трогал — в новом окне человек получал «Имя "nmd" не распознано». Пишем в реестр
# (HKCU) с рассылкой WM_SETTINGCHANGE; PATH ЭТОГО процесса не трогаем — Get-Command nmd
# ниже не должен находить user-writable шим под администратором.
$localBin = Join-Path $env:USERPROFILE '.local\bin'
if (Test-HmNomadRunnable (Join-Path $localBin 'nmd.exe')) { [void](Add-HmUserPath $localBin) }
# Nomad отзывается только на nmd / nomad-agent / nomad-acp: ярлык hermes, ведущий в Nomad, убираем с дороги Hermes
# (в ~/.local\bin и в каталоге команд uv из UV_TOOL_BIN_DIR / XDG_BIN_HOME, если он задан).
Move-HmNomadHermesAliasAside
# Настоящая команда этой установки — по файлу (не каталог тула и не пустышка): по ней решается итог шага, к ней же
# ведёт запускалка nmd (порт дашборда 9120, без унаследованной HERMES_HOME).
$script:NomadLauncherDir = ''
$nomadExe = Find-HmNomadRuntime
if ($nomadExe) { Install-HmNomadLauncher -RealExe $nomadExe }

# P0-4: квитанция владения — ТОЧНЫЕ пути СОЗДАННЫХ артефактов (main соберёт в receipt).
# ВАЖНО: config.yaml каталога Nomad НЕ записываем в квитанцию — после установки это
# пользовательский конфиг (ключи/настройки), деинсталлятор его трогать не должен.
# Брендинг попадает в квитанцию ТОЛЬКО если МЫ его создали (чужой файл не присваиваем).
function Write-NomadReceipt {
    # Vendor-only: клона в LOCALAPPDATA\nomad-src больше нет — источник это вшитый vendor
    # (read-only ресурс приложения), его в квитанцию НЕ пишем.
    foreach ($shim in @('nmd.exe', 'nmd', 'nomad-agent.exe', 'nomad-agent', 'nomad-acp.exe', 'nomad-acp')) {
        $p = Join-Path $env:USERPROFILE ".local\bin\$shim"
        if (Test-Path -LiteralPath $p) { Write-Host "HM-RECEIPT path $p" }
    }
    # P1-4: uv-тул называется по pyproject [project].name = nomad-agent.
    foreach ($toolDir in @((Join-Path $env:APPDATA 'uv\tools\nomad-agent'),
                           (Join-Path $env:USERPROFILE '.local\share\uv\tools\nomad-agent'))) {
        if (Test-Path -LiteralPath $toolDir) { Write-Host "HM-RECEIPT path $toolDir" }
    }
    if ($wroteSoul) {
        $soul = Join-Path $nomadHome 'SOUL.md'
        if (Test-Path -LiteralPath $soul) { Write-Host "HM-RECEIPT path $soul" }
    }
    if ($wroteSkin) {
        $skin = Join-Path $nomadHome 'skins\nomad.yaml'
        if (Test-Path -LiteralPath $skin) { Write-Host "HM-RECEIPT path $skin" }
    }
    if ($script:NomadLauncherDir) {
        foreach ($launcher in @('nmd.cmd', 'nmd')) {
            $lp = Join-Path $script:NomadLauncherDir $launcher
            if (Test-Path -LiteralPath $lp -PathType Leaf) { Write-Host "HM-RECEIPT path $lp" }
        }
    }
}

if (Get-Command nmd -ErrorAction SilentlyContinue) {
    Write-NomadReceipt
    # Под администратором nmd не запускается даже ради версии: его запускалка и Python лежат в профиле.
    $nmdVer = if ($nomadElevated) { '' } else { " ($((nmd --version 2>&1 | Select-Object -First 1)))" }
    Write-Host "OK: Nomad установлен$nmdVer"; exit 0
}
# Итог — по настоящему файлу команды: каталог тула без nmd.exe или пустой файл установкой не считаются.
if ($nomadExe) {
    Write-NomadReceipt
    Write-Host "OK: Nomad установлен ($nomadExe) — открой НОВОЕ окно терминала, и команда nmd заработает."; exit 0
}
Write-Host "ОШИБКА: Nomad не установился — смотри лог выше."
exit 1
