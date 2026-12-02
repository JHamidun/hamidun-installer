# DeepSeek Coding Harness (deepseek-code: deepseek-flash + thinking, streaming) — Windows
# Вшитый рантайм deepseek-agent.mjs → <профиль>\.ai-driverpack\deepseek, команды deepseek-code.cmd (cmd/PowerShell) и
# deepseek-code без расширения (Git Bash — им Claude Code зовёт команды) → <профиль>\.local\bin (PATH пользователя).
# Модель по умолчанию — deepseek-flash (DeepSeek-V4.1-Flash, 1M); ключи рантайма: --pro (deepseek-v4-pro),
# --fast (без размышления), --think (с размышлением). SHA-256 установленного модуля сверяется с вшитым.
# Команды ведут на РАЗРЕШЁННЫЙ путь профиля (Get-HmProfileRoot), а не на %USERPROFILE%: переменную в окне терминала
# можно переопределить, и команда запускала бы чужой файл. Путь с не-ASCII или «%» в .cmd не пишется буквально
# (cmd читает .cmd в кодовой странице консоли, «%» раскрывает как переменную) — там команда находит рантайм от
# собственного расположения (%~dp0), что даёт тот же разрешённый профиль.
# config.json хранит API-ключ человека: существующий НЕ перезаписывается (и при починке тоже).
# Уже стоит та же версия рантайма с текущими командами — exit 120; рантайм или команды прежней версии обновляются
# на месте (exit 0). Тест: HM_TEST_SANDBOX=1 — профиль берётся из USERPROFILE и только внутри HM_SANDBOX_DIR, PATH
# пользователя в реестре не трогается.
$ErrorActionPreference = 'Continue'
$TEST = ($env:HM_TEST_SANDBOX -eq '1')
. (Join-Path $PSScriptRoot '_userpath.ps1')
. (Join-Path $PSScriptRoot '_linksafe.ps1')
. (Join-Path $PSScriptRoot '_verify.ps1')

function Update-Path {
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
$REPAIR = ($env:HM_REPAIR -eq '1') -or ((',' + [string]$env:HM_REPAIR + ',') -match ',deepseek-harness,')

$userHome = Get-HmProfileRoot
if (-not $userHome) { $userHome = $env:USERPROFILE }
if ($TEST) {
    $sbx = [string]$env:HM_SANDBOX_DIR
    if (-not $sbx -or -not $env:USERPROFILE -or -not (Test-HmPathInside -Path $env:USERPROFILE -Root $sbx)) {
        Write-Host "ОШИБКА: тестовый режим (HM_TEST_SANDBOX=1) разрешён только с профилем внутри HM_SANDBOX_DIR — настоящий профиль не трогаю."
        exit 1
    }
    $userHome = $env:USERPROFILE
}
$dpDir      = Join-Path $userHome '.ai-driverpack\deepseek'
$binDir     = Join-Path $userHome '.local\bin'
$shimCmd    = Join-Path $binDir 'deepseek-code.cmd'
$shimSh     = Join-Path $binDir 'deepseek-code'
$runtimeDst = Join-Path $dpDir 'deepseek-agent.mjs'
$appRoot = Split-Path -Parent (Split-Path -Parent $PSScriptRoot)
$runtimeSrc = Join-Path $appRoot 'ai-driverpack\runtimes\deepseek-agent.mjs'
if (-not (Test-Path -LiteralPath $runtimeSrc -PathType Leaf)) {
    $runtimeSrc = Join-Path $appRoot 'src\ai-driverpack\runtimes\deepseek-agent.mjs'
}

# Текст команды для cmd/PowerShell. Буквальный путь — только если он целиком печатный ASCII без «%» и кавычки;
# иначе — от расположения самой команды (<профиль>\.local\bin → ..\..\.ai-driverpack\…).
function Get-HmHarnessCmdText([string]$RuntimePath, [string]$Title) {
    $target = $RuntimePath
    if ($RuntimePath -notmatch '^[\x20-\x7E]+$' -or $RuntimePath -match '[%"]') {
        $target = '%~dp0..\..\.ai-driverpack\' + (Split-Path -Leaf (Split-Path -Parent $RuntimePath)) + '\' + (Split-Path -Leaf $RuntimePath)
    }
    return "@echo off`r`nrem $Title (Hamidun Setup, AI DriverPack)`r`nnode `"$target`" %*`r`n"
}

# Текст команды для Git Bash: путь готовый, вида C:/Users/… (MSYS не переписывает его), в одинарных кавычках —
# имя профиля может содержать пробел, ' и кириллицу.
function Get-HmHarnessShText([string]$RuntimePath, [string]$Title) {
    $posix  = $RuntimePath.Replace('\', '/')
    $quoted = "'" + $posix.Replace("'", "'\''") + "'"
    return "#!/usr/bin/env sh`n# $Title (Hamidun Setup, AI DriverPack)`nexec node $quoted `"`$@`"`n"
}

function Test-HmSameBytes([string]$PathA, [byte[]]$BytesB) {
    try {
        if (-not (Test-Path -LiteralPath $PathA -PathType Leaf)) { return $false }
        $a = [System.IO.File]::ReadAllBytes($PathA)
        if ($a.Length -ne $BytesB.Length) { return $false }
        for ($i = 0; $i -lt $a.Length; $i++) { if ($a[$i] -ne $BytesB[$i]) { return $false } }
        return $true
    } catch { return $false }
}

if ($DRY) {
    Write-Host "  [dry-run] WOULD: проверить вшитый рантайм (${runtimeSrc}: deepseek-flash, --pro deepseek-v4-pro, --fast, --think) и развернуть DeepSeek Coding Harness в $dpDir"
    Write-Host "  [dry-run] WOULD: записать команды deepseek-code.cmd и deepseek-code в $binDir (путь к рантайму — разрешённый профиль $userHome, без %USERPROFILE%) и добавить $binDir в PATH пользователя"
    exit 0
}

if (-not (Test-Path -LiteralPath $runtimeSrc -PathType Leaf)) {
    Write-Host "ОШИБКА: вшитый модуль DeepSeek Harness не найден ($runtimeSrc)."
    exit 1
}

# Pin the bundled source before writing and verify the bytes at the installed path.
try {
    if (Test-HmIsReparse $runtimeSrc) { throw "runtime source is a link: $runtimeSrc" }
    $runtimeBytes = [IO.File]::ReadAllBytes($runtimeSrc)
    $sha = [Security.Cryptography.SHA256]::Create()
    try { $runtimeSha = ([BitConverter]::ToString($sha.ComputeHash($runtimeBytes)) -replace '-', '').ToLowerInvariant() }
    finally { $sha.Dispose() }
    if ($runtimeSha -cne '80e76487c010859618742ed236a1c2b8ff8765620680f52864d8757b581a74db') { throw "SHA-256 вшитого модуля не совпал с закреплённым" }
} catch {
    Write-Host "ОШИБКА: SHA-256 вшитого модуля не проверен ($($_.Exception.Message))."
    exit 1
}

function Test-HmInstalledRuntime {
    if (-not [IO.File]::Exists($runtimeDst) -or (Test-HmIsReparse $runtimeDst)) { return $false }
    return ((Get-HmFileSha256 -Path $runtimeDst) -ceq $runtimeSha)
}

$ascii = [System.Text.Encoding]::ASCII
$utf8  = New-Object System.Text.UTF8Encoding($false)
$cmdBytes = $ascii.GetBytes((Get-HmHarnessCmdText -RuntimePath $runtimeDst -Title 'DeepSeek Coding Harness'))
$shBytes  = $utf8.GetBytes((Get-HmHarnessShText -RuntimePath $runtimeDst -Title 'DeepSeek Coding Harness'))

$current = (Test-HmInstalledRuntime) -and (Test-HmSameBytes $shimCmd $cmdBytes) -and (Test-HmSameBytes $shimSh $shBytes)
if ((-not $REPAIR) -and $current) {
    Write-Host "DeepSeek Coding Harness уже установлен (рантайм и команды актуальны) — сохраняю существующий профиль. Пропускаю."
    if (-not $TEST) { [void](Add-HmUserPath $binDir) }
    exit 120
}
$wasInstalled = (Test-Path -LiteralPath $runtimeDst -PathType Leaf)

if (-not (Get-Command node -ErrorAction SilentlyContinue)) {
    Write-Host "ОШИБКА: Node.js не найден — сначала установи компонент Node.js LTS."
    exit 1
}

try {
    [void](New-HmUserDir -Path $dpDir)
    [void](New-HmUserDir -Path $binDir)
    Write-HmUserFile -Path $runtimeDst -Bytes $runtimeBytes -ClearReadOnly
    if (-not (Test-HmInstalledRuntime)) { throw "SHA-256 не совпал с вшитым модулем: $runtimeDst" }

    # config.json хранит API-ключ человека — существующий НЕ перезаписываем (и при починке тоже).
    # Старый конфиг с deepseek-chat/deepseek-reasoner рантайм понимает сам: шлёт deepseek-flash и
    # откатывается на старые имена, если сервер или прокси их ещё не знает.
    $cfgFile = Join-Path $dpDir 'config.json'
    if (-not (Test-Path -LiteralPath $cfgFile)) {
        $cfgJson = "{`n  `"baseUrl`": `"https://api.deepseek.com/chat/completions`",`n  `"model`": `"deepseek-flash`",`n  `"thinking`": true,`n  `"fallbackReasonerModel`": `"deepseek-reasoner`",`n  `"fallbackChatModel`": `"deepseek-chat`"`n}`n"
        Write-HmUserFile -Path $cfgFile -Bytes ($ascii.GetBytes($cfgJson))
    }

    # cmd/PowerShell — deepseek-code.cmd; Git Bash (им Claude Code зовёт команды) — команда без расширения.
    Write-HmUserFile -Path $shimCmd -Bytes $cmdBytes -ClearReadOnly
    Write-HmUserFile -Path $shimSh -Bytes $shBytes -ClearReadOnly
    if ($TEST) { Write-Host "  [sandbox] PATH пользователя в реестре не трогаю ($binDir)." }
    else { [void](Add-HmUserPath $binDir) }
} catch {
    Write-Host "ОШИБКА установки DeepSeek Harness: $($_.Exception.Message)"
    exit 1
}

foreach ($must in @($runtimeDst, $shimCmd, $shimSh)) {
    if (-not (Test-Path -LiteralPath $must -PathType Leaf)) {
        Write-Host "ОШИБКА: после установки нет файла $must — DeepSeek Harness не подтверждён."
        exit 1
    }
}
if ([System.Text.Encoding]::ASCII.GetString([System.IO.File]::ReadAllBytes($shimCmd)).IndexOf('%USERPROFILE%', [System.StringComparison]::OrdinalIgnoreCase) -ge 0) {
    Write-Host "ОШИБКА: в $shimCmd осталась переменная %USERPROFILE% — команда не подтверждена."
    exit 1
}

$verb = if ($wasInstalled) { 'обновлён' } else { 'установлен' }
Write-Host "DeepSeek Coding Harness ${verb}: команда deepseek-code (модель deepseek-flash; --pro — deepseek-v4-pro, --fast — без размышления, --think — с размышлением; ключ: deepseek-code set-key sk-... или переменная DEEPSEEK_API_KEY)"
exit 0
