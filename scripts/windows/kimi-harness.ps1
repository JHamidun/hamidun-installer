# Kimi Coding Harness (kimi-code: Moonshot Kimi K3.1 Pro, контекст 1M, streaming) + официальный Kimi Code CLI — Windows
# 1. Вшитый рантайм kimi-agent.mjs → <профиль>\.ai-driverpack\kimi, команды kimi-code.cmd (cmd/PowerShell) и kimi-code
#    без расширения (Git Bash — им Claude Code зовёт команды) → <профиль>\.local\bin (PATH пользователя). Модель по
#    умолчанию — kimi-k3.1-pro; --fast / --highspeed — kimi-k3.1-pro-highspeed; запасная — kimi-k3.
#    Команды ведут на РАЗРЕШЁННЫЙ путь профиля (Get-HmProfileRoot), а не на %USERPROFILE%: переменную в окне терминала
#    можно переопределить. Путь с не-ASCII или «%» в .cmd буквально не пишется (cmd читает .cmd в кодовой странице
#    консоли) — там команда находит рантайм от собственного расположения (%~dp0), это тот же разрешённый профиль.
#    config.json хранит API-ключ человека: существующий НЕ перезаписывается (и при починке тоже).
# 2. Официальный Kimi Code CLI 2.10.2 (MoonshotAI/kimi-code, один файл kimi.exe, Node не нужен) → <профиль>\.local\bin.
#    Архив kimi-code-win32-x64.zip берётся из докачанного или вшитого набора (HM_REMOTE_CACHE или HM_VENDOR, папка
#    kimi-bundle), иначе — с релиза GitHub. В обоих случаях SHA-256 архива сверяется с закреплённым значением ДО
#    распаковки, а SHA-256 самого kimi.exe — с контрольной суммой из официального manifest.json релиза ПОСЛЕ неё
#    (fail-closed: не совпало — exit 1, чужой kimi.exe на месте не остаётся). Чужой kimi (не наш маркер владения
#    <профиль>\.ai-driverpack\owned\kimi) не перезаписывается. Нет набора и нет сети — команда kimi-code всё равно
#    ставится, про kimi сказано словами. HM_KIMI_NO_BINARY=1 — не ставить kimi.exe вовсе.
# Уже стоит всё текущей версии — exit 120; рантайм или команды прежней версии обновляются на месте (exit 0).
# Тест: HM_TEST_SANDBOX=1 — профиль берётся из USERPROFILE и только внутри HM_SANDBOX_DIR, PATH пользователя в
# реестре не трогается, в сеть скрипт не ходит (kimi.exe — только из набора).
$ErrorActionPreference = 'Continue'
$TEST = ($env:HM_TEST_SANDBOX -eq '1')
# Задач планировщика этот скрипт не создаёт: уборку осиротевших задач (_deelev.ps1 делает её при подключении) не зовём.
$script:HmSkipOrphanSweep = $true
. (Join-Path $PSScriptRoot '_userpath.ps1')
. (Join-Path $PSScriptRoot '_linksafe.ps1')
. (Join-Path $PSScriptRoot '_deelev.ps1')   # Test-HmAdmin, New-HmSecureStagingDir, Remove-HmSecureStagingDir
. (Join-Path $PSScriptRoot '_verify.ps1')   # Get-HmFileSha256 (SHA-256 на .NET, без модуля Utility)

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
$REPAIR = ($env:HM_REPAIR -eq '1') -or ((',' + [string]$env:HM_REPAIR + ',') -match ',kimi-harness,')

$KimiModel     = 'kimi-k3.1-pro'
$kimiVer       = '2.10.2'
$kimiAsset     = 'kimi-code-win32-x64.zip'
$kimiUrl       = "https://github.com/MoonshotAI/kimi-code/releases/download/%40moonshot-ai/kimi-code%40$kimiVer/$kimiAsset"
# kimi-code-win32-x64.zip.sha256 релиза @moonshot-ai/kimi-code@2.10.2 (57 717 792 байта).
$kimiSha256    = 'e61c8c15346c1fb654c1502c733c0ff961e0b0e0855468a374bb8803a57a5037'
# manifest.json того же релиза: platforms.win32-x64.checksum — сам kimi.exe (165 095 712 байт).
$kimiExeSha256 = '7eb464dc28dfa178044afcbb15574d11869513b8708974d62487c7c29cbad828'
$kimiExeBytes  = 165095712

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
$kpDir      = Join-Path $userHome '.ai-driverpack\kimi'
$binDir     = Join-Path $userHome '.local\bin'
$shimCmd    = Join-Path $binDir 'kimi-code.cmd'
$shimSh     = Join-Path $binDir 'kimi-code'
$runtimeDst = Join-Path $kpDir 'kimi-agent.mjs'
$kimiExe    = Join-Path $binDir 'kimi.exe'
$owned      = Join-Path $userHome '.ai-driverpack\owned\kimi'
$appRoot = Split-Path -Parent (Split-Path -Parent $PSScriptRoot)
$runtimeSrc = Join-Path $appRoot 'ai-driverpack\runtimes\kimi-agent.mjs'
if (-not (Test-Path -LiteralPath $runtimeSrc -PathType Leaf)) {
    $runtimeSrc = Join-Path $appRoot 'src\ai-driverpack\runtimes\kimi-agent.mjs'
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

# Архив официального CLI в докачанном или вшитом наборе: <корень>\kimi-bundle\<архив> либо <корень>\<архив>.
function Find-HmKimiBundleZip {
    foreach ($root in @($env:HM_REMOTE_CACHE, $env:HM_VENDOR)) {
        if (-not $root) { continue }
        foreach ($cand in @((Join-Path (Join-Path $root 'kimi-bundle') $kimiAsset), (Join-Path $root $kimiAsset))) {
            if ((Test-Path -LiteralPath $cand -PathType Leaf) -and -not (Test-HmIsReparse $cand)) { return $cand }
        }
    }
    return $null
}

# kimi.exe на месте и это ровно закреплённая сборка (размер и SHA-256).
function Test-HmKimiExeCurrent {
    if (-not (Test-Path -LiteralPath $kimiExe -PathType Leaf) -or (Test-HmIsReparse $kimiExe)) { return $false }
    try {
        if ((Get-Item -LiteralPath $kimiExe -Force).Length -ne $kimiExeBytes) { return $false }
        return ((Get-HmFileSha256 -Path $kimiExe) -eq $kimiExeSha256)
    } catch { return $false }
}

# Одна запись архива — потоком во временный файл рядом с целью (CreateNew) и перенос по имени: 163 МБ не читаются в
# память целиком. Каталог назначения закреплён на время записи (Open-HmPinnedDir), ссылка на пути — отказ. SHA-256
# распакованного файла сверяется ДО переноса: не совпал — на место цели не попадает ни байта.
function Expand-HmKimiExe {
    param([Parameter(Mandatory = $true)][string]$Zip)
    $pin = Open-HmPinnedDir -Dir $binDir -Anchor (Get-HmTrustAnchor -Path $binDir)
    $tmp = $kimiExe + '.hamidun-tmp-' + [guid]::NewGuid().ToString('N')
    $fs = $null; $za = $null; $out = $null; $created = $false
    try {
        if ((Test-HmIsReparse $binDir) -or (Test-HmIsReparse $kimiExe)) { throw "каталог или файл — ссылка (symlink/junction): $kimiExe" }
        $fs = New-Object System.IO.FileStream($Zip, [System.IO.FileMode]::Open, [System.IO.FileAccess]::Read, [System.IO.FileShare]::Read)
        $za = New-Object System.IO.Compression.ZipArchive($fs, [System.IO.Compression.ZipArchiveMode]::Read, $false)
        $entry = $null
        foreach ($e in $za.Entries) { if ([string]::Equals($e.FullName.Replace('\', '/'), 'kimi.exe', [System.StringComparison]::OrdinalIgnoreCase)) { $entry = $e; break } }
        if ($null -eq $entry) { throw 'в архиве нет kimi.exe' }
        if ($entry.Length -ne $kimiExeBytes) { throw "размер kimi.exe в архиве ($($entry.Length)) не совпал с ожидаемым ($kimiExeBytes)" }
        $out = [System.IO.File]::Open($tmp, [System.IO.FileMode]::CreateNew, [System.IO.FileAccess]::Write, [System.IO.FileShare]::None)
        $created = $true
        $in = $entry.Open()
        try { $in.CopyTo($out, 1048576) } finally { $in.Dispose() }
        $out.Dispose(); $out = $null
        $got = Get-HmFileSha256 -Path $tmp
        if ($got -ne $kimiExeSha256) { throw "SHA-256 распакованного kimi.exe ($got) не совпал с контрольной суммой релиза ($kimiExeSha256)" }
        if ((Test-HmIsReparse $binDir) -or (Test-HmIsReparse $kimiExe)) { throw "каталог или файл стал ссылкой (symlink/junction) во время записи: $kimiExe" }
        if (Test-Path -LiteralPath $kimiExe -PathType Leaf) { [System.IO.File]::Replace($tmp, $kimiExe, [NullString]::Value) }
        else { [System.IO.File]::Move($tmp, $kimiExe) }
        $created = $false
    } finally {
        if ($out) { $out.Dispose() }
        if ($za) { $za.Dispose() }
        if ($fs) { $fs.Dispose() }
        if ($created) { Remove-Item -LiteralPath $tmp -Force -ErrorAction SilentlyContinue }
        $pin.Stream.Dispose()
    }
}

# SHA-256 архива → распаковка kimi.exe → маркер владения. 0 — стоит; 1 — отказ (причина напечатана).
function Install-HmKimiFromZip {
    param([Parameter(Mandatory = $true)][string]$Zip, [Parameter(Mandatory = $true)][string]$From)
    $actual = ''
    try { $actual = Get-HmFileSha256 -Path $Zip } catch { $actual = '' }
    if ($actual -ne $kimiSha256) {
        Write-Host "БЕЗОПАСНОСТЬ: НЕ СОВПАЛ SHA-256 архива $kimiAsset ($From) — файл подменён или повреждён. Ничего не распаковано, установка остановлена."
        Write-Host "  ожидалось: $kimiSha256"
        Write-Host "  получено:  $(if ($actual) { $actual } else { 'не удалось вычислить' })"
        return 1
    }
    Write-Host "  Целостность подтверждена (SHA-256): $kimiAsset ($From)"
    try { Expand-HmKimiExe -Zip $Zip }
    catch {
        Write-Host "ОШИБКА: не удалось разложить kimi.exe в $binDir ($($_.Exception.Message)). Если kimi сейчас запущен — закрой его и нажми «Повторить»."
        return 1
    }
    try {
        [void](New-HmUserDir -Path (Split-Path -Parent $owned))
        Write-HmUserFile -Path $owned -Bytes ([System.Text.Encoding]::ASCII.GetBytes("kimi $kimiVer`n")) -ClearReadOnly
    } catch {
        Write-Host "  [warn] маркер владения $owned не записан ($($_.Exception.Message)) — «Удалить» оставит kimi.exe на месте."
    }
    return 0
}

if ($DRY) {
    Write-Host "  [dry-run] WOULD: развернуть Kimi Coding Harness ($KimiModel, 1M; --fast — kimi-k3.1-pro-highspeed) в $kpDir и команды kimi-code / kimi-code.cmd в $binDir (путь к рантайму — разрешённый профиль $userHome, без %USERPROFILE%)"
    Write-Host "  [dry-run] WOULD: поставить официальный Kimi Code CLI $kimiVer (kimi.exe) в $binDir из набора kimi-bundle или с релиза GitHub — SHA-256 архива ($kimiSha256) сверяется ДО распаковки, SHA-256 kimi.exe ($kimiExeSha256) — после; чужой kimi не перезаписывается"
    exit 0
}

if (-not (Test-Path -LiteralPath $runtimeSrc -PathType Leaf)) {
    Write-Host "ОШИБКА: вшитый модуль Kimi Harness не найден ($runtimeSrc)."
    exit 1
}
# Pin the bundled source before writing and verify the bytes at the installed path.
try {
    if (Test-HmIsReparse $runtimeSrc) { throw "runtime source is a link: $runtimeSrc" }
    $runtimeBytes = [IO.File]::ReadAllBytes($runtimeSrc)
    $sha = [Security.Cryptography.SHA256]::Create()
    try { $runtimeSha = ([BitConverter]::ToString($sha.ComputeHash($runtimeBytes)) -replace '-', '').ToLowerInvariant() }
    finally { $sha.Dispose() }
    if ($runtimeSha -cne '5aa617af96e3ddd27a9ea151ee219f6e80a0ec22138c4bfe815b5ed4d75921bb') { throw "SHA-256 вшитого модуля не совпал с закреплённым" }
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
$cmdBytes = $ascii.GetBytes((Get-HmHarnessCmdText -RuntimePath $runtimeDst -Title 'Kimi Coding Harness'))
$shBytes  = $utf8.GetBytes((Get-HmHarnessShText -RuntimePath $runtimeDst -Title 'Kimi Coding Harness'))

# --- Что с официальным kimi: наш и текущий / наш, но другой версии / чужой / нет ------------------------------------
$wantBinary = ($env:HM_KIMI_NO_BINARY -ne '1')
$ownedOurs  = (Test-Path -LiteralPath $owned -PathType Leaf)
$exeThere   = (Test-Path -LiteralPath $kimiExe -PathType Leaf)
$exeCurrent = ($exeThere -and (Test-HmKimiExeCurrent))
$foreignExe = ($exeThere -and -not $ownedOurs -and -not $exeCurrent)
$otherKimi  = $null
if (-not $exeThere) {
    $otherKimi = Get-Command kimi -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
}
$bundleZip  = if ($wantBinary) { Find-HmKimiBundleZip } else { $null }
$binaryTodo = ($wantBinary -and -not $foreignExe -and -not $otherKimi -and ((-not $exeCurrent) -or ($REPAIR -and $bundleZip)))

$harnessCurrent = (Test-HmInstalledRuntime) -and (Test-HmSameBytes $shimCmd $cmdBytes) -and (Test-HmSameBytes $shimSh $shBytes)
if ((-not $REPAIR) -and $harnessCurrent -and (-not $binaryTodo -or (-not $bundleZip -and $TEST))) {
    Write-Host "Kimi Coding Harness уже установлен (рантайм и команды актуальны) — сохраняю существующий профиль. Пропускаю."
    if (-not $TEST) { [void](Add-HmUserPath $binDir) }
    exit 120
}
$wasInstalled = (Test-Path -LiteralPath $runtimeDst -PathType Leaf)

if (-not (Get-Command node -ErrorAction SilentlyContinue)) {
    Write-Host "ОШИБКА: Node.js не найден — сначала установи компонент Node.js LTS."
    exit 1
}

# --- 1. Рантайм kimi-code и команды ---------------------------------------------------------------------------------
try {
    [void](New-HmUserDir -Path $kpDir)
    [void](New-HmUserDir -Path $binDir)
    Write-HmUserFile -Path $runtimeDst -Bytes $runtimeBytes -ClearReadOnly
    if (-not (Test-HmInstalledRuntime)) { throw "SHA-256 не совпал с вшитым модулем: $runtimeDst" }

    # config.json хранит API-ключ человека — существующий НЕ перезаписываем (и при починке тоже). Прежнюю
    # kimi-k2-0905-preview рантайм сам переводит на модель по умолчанию; kimi-k3 в старом конфиге остаётся как есть
    # (модель действующая), новая ставится ключом: kimi-code -m kimi-k3.1-pro.
    $cfgFile = Join-Path $kpDir 'config.json'
    if (-not (Test-Path -LiteralPath $cfgFile)) {
        $cfgJson = "{`n  `"baseUrl`": `"https://api.moonshot.ai/v1/chat/completions`",`n  `"model`": `"$KimiModel`"`n}`n"
        Write-HmUserFile -Path $cfgFile -Bytes ($ascii.GetBytes($cfgJson))
    }

    # cmd/PowerShell — kimi-code.cmd; Git Bash (им Claude Code зовёт команды) — команда без расширения.
    Write-HmUserFile -Path $shimCmd -Bytes $cmdBytes -ClearReadOnly
    Write-HmUserFile -Path $shimSh -Bytes $shBytes -ClearReadOnly
    if ($TEST) { Write-Host "  [sandbox] PATH пользователя в реестре не трогаю ($binDir)." }
    else { [void](Add-HmUserPath $binDir) }
} catch {
    Write-Host "ОШИБКА установки Kimi Harness: $($_.Exception.Message)"
    exit 1
}

foreach ($must in @($runtimeDst, $shimCmd, $shimSh)) {
    if (-not (Test-Path -LiteralPath $must -PathType Leaf)) {
        Write-Host "ОШИБКА: после установки нет файла $must — Kimi Harness не подтверждён."
        exit 1
    }
}
if ([System.Text.Encoding]::ASCII.GetString([System.IO.File]::ReadAllBytes($shimCmd)).IndexOf('%USERPROFILE%', [System.StringComparison]::OrdinalIgnoreCase) -ge 0) {
    Write-Host "ОШИБКА: в $shimCmd осталась переменная %USERPROFILE% — команда не подтверждена."
    exit 1
}
$verb = if ($wasInstalled) { 'обновлён' } else { 'установлен' }
$harnessLine = "Kimi Coding Harness ${verb}: команда kimi-code (модель $KimiModel, 1M context; --fast — kimi-k3.1-pro-highspeed; ключ: kimi-code set-key sk-... или переменная KIMI_API_KEY / MOONSHOT_API_KEY)"

# --- 2. Официальный Kimi Code CLI (kimi.exe) -----------------------------------------------------------------------
$partial = ''
if (-not $wantBinary) {
    Write-Host "Официальный Kimi Code CLI не ставлю (HM_KIMI_NO_BINARY=1)."
} elseif ($foreignExe) {
    Write-Host "В $binDir уже лежит kimi.exe, поставленный не этим установщиком, — не перезаписываю."
} elseif ($otherKimi) {
    Write-Host "Kimi Code CLI уже установлен ($($otherKimi.Source)) — не перезаписываю."
} elseif ($exeCurrent -and -not ($REPAIR -and $bundleZip)) {
    Write-Host "Официальный Kimi Code CLI $kimiVer уже на месте ($kimiExe)."
} else {
    $rc = 1
    if ($bundleZip) {
        Write-Host "Ставлю официальный Kimi Code CLI $kimiVer из набора ($bundleZip)..."
        $rc = @(Install-HmKimiFromZip -Zip $bundleZip -From 'набор установщика')[-1]
        if ($rc -ne 0) { Write-Host $harnessLine; exit 1 }
    } elseif ($TEST) {
        Write-Host "  [sandbox] набора kimi-bundle нет, в сеть не хожу — kimi.exe не ставлю."
        $rc = 0
    } else {
        $sysRoot  = if ($env:SystemRoot) { $env:SystemRoot } else { 'C:\Windows' }
        $icacls   = Join-Path (Join-Path $sysRoot 'System32') 'icacls.exe'
        $progData = Join-Path ([System.IO.Path]::GetPathRoot($sysRoot)) 'ProgramData'
        $isElev = (Test-HmAdmin)
        # Под администратором — запертая папка (Admins/SYSTEM): между проверкой SHA-256 и распаковкой архив не
        # подменить. Без прав — своя временная папка того же пользователя (границы прав там нет).
        $stage = $null
        if ($isElev) { $stage = New-HmSecureStagingDir -ProgramData $progData -Icacls $icacls -Elevated $true }
        else { try { $t = Join-Path ([System.IO.Path]::GetTempPath()) ('hm-dl-' + [Guid]::NewGuid().ToString('N')); [void][System.IO.Directory]::CreateDirectory($t); $stage = $t } catch { $stage = $null } }
        if (-not $stage) {
            $partial = 'не удалось создать защищённую папку для загрузки'
        } else {
            try {
                $zipFile = Join-Path $stage $kimiAsset
                $got = $false
                try {
                    try { [Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12 } catch { }
                    $ProgressPreference = 'SilentlyContinue'
                    Write-Host "Скачиваю официальный Kimi Code CLI $kimiVer (~55 МБ, $kimiUrl)..."
                    Invoke-WebRequest -Uri $kimiUrl -OutFile $zipFile -UseBasicParsing -TimeoutSec 900 -ErrorAction Stop
                    $got = $true
                } catch {
                    $partial = "архив с GitHub не скачался ($($_.Exception.Message))"
                }
                if ($got) {
                    $rc = @(Install-HmKimiFromZip -Zip $zipFile -From 'релиз GitHub')[-1]
                    if ($rc -ne 0) { Write-Host $harnessLine; exit 1 }
                }
            } finally {
                if ($isElev) { Remove-HmSecureStagingDir -Path $stage } else { Remove-Item -LiteralPath $stage -Recurse -Force -ErrorAction SilentlyContinue }
            }
        }
    }
    if ($rc -eq 0 -and (Test-Path -LiteralPath $kimiExe -PathType Leaf)) {
        Write-Host "Официальный Kimi Code CLI $kimiVer установлен: $kimiExe (команда kimi; для работы в Windows ему нужен Git Bash из компонента Git)"
    }
}

Write-Host $harnessLine
if ($partial) {
    Write-Host "ЧАСТИЧНО: команда kimi-code установлена, а официальный Kimi Code CLI (kimi) — нет: $partial. Проверь интернет и нажми «Повторить»"
    exit 121
}
exit 0
