# OpenCode CLI 2.6.6 (anomalyco/opencode, один файл opencode.exe, Node не нужен) — Windows
# 1. Уже есть opencode (наш в <профиль>\.local\bin или любой в PATH) и починка (HM_REPAIR) не запрошена — пропуск,
#    exit 120 (настройки при этом досоздаются, если их нет).
# 2. Архив opencode-windows-x64.zip берётся из докачанного или вшитого набора (HM_REMOTE_CACHE или HM_VENDOR, папка
#    opencode-bundle), иначе — с релиза GitHub v2.6.6. В ОБОИХ случаях SHA-256 архива сверяется с закреплённым
#    значением из официального SHA256SUMS релиза ДО распаковки (fail-closed: не совпал — ничего не распаковано,
#    exit 1), а SHA-256 самого opencode.exe — после распаковки и ДО переноса на место.
# 3. opencode.exe (279 МБ) распаковывается потоком во временный файл рядом с целью и переносится по имени; каталог
#    назначения закреплён на время записи (Open-HmPinnedDir), ссылка на пути — отказ. Запускать его под
#    администратором скрипт не станет: файл лежит в каталоге пользователя, подлинность доказывает SHA-256.
# 4. Настройки <профиль>\.config\opencode — только то, чего ещё нет: opencode.json (одна строка со схемой) и
#    AGENTS.md из пака. Скиллы не копируются: OpenCode 2.x сам читает ~/.claude/skills и AGENTS.md проекта.
# 5. <профиль>\.local\bin — в PATH пользователя (cmd, PowerShell и Git Bash берут его оттуда; opencode.exe Git Bash
#    находит и по имени opencode). Маркер <профиль>\.ai-driverpack\owned\opencode — по нему «Удалить» отличает наш файл.
# Тест: HM_TEST_SANDBOX=1 — профиль берётся из USERPROFILE и только внутри HM_SANDBOX_DIR, PATH пользователя в
# реестре не трогается, в сеть скрипт не ходит (архив — только из набора).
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
# HM_REPAIR — «1» (починить всё) или список id через запятую («opencode,gh»): починка одного компонента
# не переставляет соседние.
$REPAIR = ($env:HM_REPAIR -eq '1') -or ((',' + [string]$env:HM_REPAIR + ',') -match ',opencode,')

$ocVer       = '2.6.6'
$ocAsset     = 'opencode-windows-x64.zip'
$ocUrl       = "https://github.com/anomalyco/opencode/releases/download/v$ocVer/$ocAsset"
# SHA256SUMS релиза v2.6.6 (131 844 363 байта).
$ocSha256    = '27c459b7507a9d1c9177130113ddfc030dd2002a6377492a619eb0d8719bed02'
# Сам opencode.exe из этого архива (273 736 584 байта) — вычислено по архиву, сверенному с SHA256SUMS.
$ocExeSha256 = '0288c42bedd7c7694e382157f9cbb1b1ea98881b90247ba6c993eed02539cb9b'
$ocExeBytes  = 273736584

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
$binDir  = Join-Path $userHome '.local\bin'
$ocExe   = Join-Path $binDir 'opencode.exe'
$owned   = Join-Path $userHome '.ai-driverpack\owned\opencode'
$cfgDir  = Join-Path $userHome '.config\opencode'
$cfgFile = Join-Path $cfgDir 'opencode.json'
$cfgAgents = Join-Path $cfgDir 'AGENTS.md'

if ($DRY) {
    Write-Host "  [dry-run] WOULD: взять $ocAsset из набора opencode-bundle (HM_REMOTE_CACHE / HM_VENDOR) или скачать с релиза GitHub v$ocVer, сверить SHA-256 ($ocSha256) ДО распаковки и SHA-256 opencode.exe ($ocExeSha256) после неё, положить opencode.exe в $binDir (если opencode ещё нет)"
    Write-Host "  [dry-run] WOULD: досоздать настройки $cfgDir (opencode.json и AGENTS.md пака — только если их нет; скиллы OpenCode сам читает из ~/.claude/skills) и добавить $binDir в PATH пользователя"
    exit 0
}

# Настройки — только недостающее. Свои opencode.json и AGENTS.md человека не трогаем никогда.
function Install-HmOpencodeConfig {
    try {
        [void](New-HmUserDir -Path $cfgDir)
        if (-not (Test-Path -LiteralPath $cfgFile) -and -not (Test-HmIsReparse $cfgFile)) {
            $json = "{`n  `"`$schema`": `"https://opencode.ai/config.json`"`n}`n"
            Write-HmUserFile -Path $cfgFile -Bytes ([System.Text.Encoding]::ASCII.GetBytes($json))
            Write-Host "  Настройки OpenCode созданы: $cfgFile"
        }
        $packAgents = if ($env:HM_BUNDLED_CONFIG) { Join-Path $env:HM_BUNDLED_CONFIG 'AGENTS.md' } else { '' }
        if ($packAgents -and (Test-Path -LiteralPath $packAgents -PathType Leaf) -and -not (Test-Path -LiteralPath $cfgAgents) -and -not (Test-HmIsReparse $cfgAgents)) {
            Write-HmUserFile -Path $cfgAgents -Bytes ([System.IO.File]::ReadAllBytes($packAgents))
            Write-Host "  Карта пака для OpenCode: $cfgAgents"
        }
    } catch {
        Write-Host "  [warn] настройки OpenCode в $cfgDir не созданы ($($_.Exception.Message)) — на сам opencode это не влияет."
    }
}

function Add-HmOpencodePath {
    if ($TEST) { Write-Host "  [sandbox] PATH пользователя в реестре не трогаю ($binDir)."; return }
    [void](Add-HmUserPath $binDir)
}

# opencode.exe на месте и это ровно закреплённая сборка (размер и SHA-256).
function Test-HmOpencodeExeCurrent {
    if (-not (Test-Path -LiteralPath $ocExe -PathType Leaf) -or (Test-HmIsReparse $ocExe)) { return $false }
    try {
        if ((Get-Item -LiteralPath $ocExe -Force).Length -ne $ocExeBytes) { return $false }
        return ((Get-HmFileSha256 -Path $ocExe) -eq $ocExeSha256)
    } catch { return $false }
}

if (-not $REPAIR) {
    $have = Get-Command opencode -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
    if ((Test-Path -LiteralPath $ocExe -PathType Leaf) -or $have) {
        $where = if (Test-Path -LiteralPath $ocExe -PathType Leaf) { $ocExe } else { $have.Source }
        Write-Host "OpenCode уже установлен ($where) — пропускаю."
        Install-HmOpencodeConfig
        if (Test-Path -LiteralPath $ocExe -PathType Leaf) { Add-HmOpencodePath }
        exit 120
    }
}
# Чужой opencode.exe на нашем месте (нет маркера владения и это не закреплённая сборка) не перезаписываем и при починке.
if ((Test-Path -LiteralPath $ocExe -PathType Leaf) -and -not (Test-Path -LiteralPath $owned -PathType Leaf) -and -not (Test-HmOpencodeExeCurrent)) {
    Write-Host "В $binDir лежит opencode.exe, поставленный не этим установщиком, — не перезаписываю. Пропускаю."
    Install-HmOpencodeConfig
    exit 120
}

# Архив в докачанном или вшитом наборе: <корень>\opencode-bundle\<архив> либо <корень>\<архив>.
function Find-HmOpencodeBundleZip {
    foreach ($root in @($env:HM_REMOTE_CACHE, $env:HM_VENDOR)) {
        if (-not $root) { continue }
        foreach ($cand in @((Join-Path (Join-Path $root 'opencode-bundle') $ocAsset), (Join-Path $root $ocAsset))) {
            if ((Test-Path -LiteralPath $cand -PathType Leaf) -and -not (Test-HmIsReparse $cand)) { return $cand }
        }
    }
    return $null
}

# Одна запись архива — потоком во временный файл рядом с целью (CreateNew) и перенос по имени: 279 МБ не читаются в
# память целиком. SHA-256 распакованного файла сверяется ДО переноса: не совпал — на место цели не попадает ни байта.
function Expand-HmOpencodeExe {
    param([Parameter(Mandatory = $true)][string]$Zip)
    $pin = Open-HmPinnedDir -Dir $binDir -Anchor (Get-HmTrustAnchor -Path $binDir)
    $tmp = $ocExe + '.hamidun-tmp-' + [guid]::NewGuid().ToString('N')
    $fs = $null; $za = $null; $out = $null; $created = $false
    try {
        if ((Test-HmIsReparse $binDir) -or (Test-HmIsReparse $ocExe)) { throw "каталог или файл — ссылка (symlink/junction): $ocExe" }
        $fs = New-Object System.IO.FileStream($Zip, [System.IO.FileMode]::Open, [System.IO.FileAccess]::Read, [System.IO.FileShare]::Read)
        $za = New-Object System.IO.Compression.ZipArchive($fs, [System.IO.Compression.ZipArchiveMode]::Read, $false)
        $entry = $null
        foreach ($e in $za.Entries) { if ([string]::Equals($e.FullName.Replace('\', '/'), 'opencode.exe', [System.StringComparison]::OrdinalIgnoreCase)) { $entry = $e; break } }
        if ($null -eq $entry) { throw 'в архиве нет opencode.exe' }
        if ($entry.Length -ne $ocExeBytes) { throw "размер opencode.exe в архиве ($($entry.Length)) не совпал с ожидаемым ($ocExeBytes)" }
        $out = [System.IO.File]::Open($tmp, [System.IO.FileMode]::CreateNew, [System.IO.FileAccess]::Write, [System.IO.FileShare]::None)
        $created = $true
        $in = $entry.Open()
        try { $in.CopyTo($out, 1048576) } finally { $in.Dispose() }
        $out.Dispose(); $out = $null
        $got = Get-HmFileSha256 -Path $tmp
        if ($got -ne $ocExeSha256) { throw "SHA-256 распакованного opencode.exe ($got) не совпал с закреплённым ($ocExeSha256)" }
        if ((Test-HmIsReparse $binDir) -or (Test-HmIsReparse $ocExe)) { throw "каталог или файл стал ссылкой (symlink/junction) во время записи: $ocExe" }
        if (Test-Path -LiteralPath $ocExe -PathType Leaf) { [System.IO.File]::Replace($tmp, $ocExe, [NullString]::Value) }
        else { [System.IO.File]::Move($tmp, $ocExe) }
        $created = $false
    } finally {
        if ($out) { $out.Dispose() }
        if ($za) { $za.Dispose() }
        if ($fs) { $fs.Dispose() }
        if ($created) { Remove-Item -LiteralPath $tmp -Force -ErrorAction SilentlyContinue }
        $pin.Stream.Dispose()
    }
}

# SHA-256 архива → распаковка. Возвращает 0 или 1 (причина уже напечатана).
function Install-HmOpencodeFromZip {
    param([Parameter(Mandatory = $true)][string]$Zip, [Parameter(Mandatory = $true)][string]$From)
    $actual = ''
    try { $actual = Get-HmFileSha256 -Path $Zip } catch { $actual = '' }
    if ($actual -ne $ocSha256) {
        Write-Host "БЕЗОПАСНОСТЬ: НЕ СОВПАЛ SHA-256 архива $ocAsset ($From) — файл подменён или повреждён. Ничего не распаковано, установка остановлена."
        Write-Host "  ожидалось: $ocSha256"
        Write-Host "  получено:  $(if ($actual) { $actual } else { 'не удалось вычислить' })"
        return 1
    }
    Write-Host "  Целостность подтверждена (SHA-256): $ocAsset ($From)"
    try {
        [void](New-HmUserDir -Path $binDir)
        Expand-HmOpencodeExe -Zip $Zip
    } catch {
        Write-Host "ОШИБКА: не удалось разложить opencode.exe в $binDir ($($_.Exception.Message)). Если opencode сейчас запущен — закрой его и нажми «Повторить»."
        return 1
    }
    return 0
}

$rc = 1
$bundleZip = Find-HmOpencodeBundleZip
if ($bundleZip) {
    Write-Host "Ставлю OpenCode $ocVer из набора ($bundleZip)..."
    try { $rc = @(Install-HmOpencodeFromZip -Zip $bundleZip -From 'набор установщика')[-1] }
    catch { Write-Host "ОШИБКА установки OpenCode: $($_.Exception.Message)"; $rc = 1 }
} elseif ($TEST) {
    Write-Host "ОШИБКА: [sandbox] набора opencode-bundle нет (HM_REMOTE_CACHE / HM_VENDOR), а в сеть тестовый режим не ходит — OpenCode не установлен."
    exit 1
} else {
    $sysRoot  = if ($env:SystemRoot) { $env:SystemRoot } else { 'C:\Windows' }
    $icacls   = Join-Path (Join-Path $sysRoot 'System32') 'icacls.exe'
    $progData = Join-Path ([System.IO.Path]::GetPathRoot($sysRoot)) 'ProgramData'
    $isElev = (Test-HmAdmin)
    # Под администратором — запертая папка (Admins/SYSTEM): между проверкой SHA-256 и распаковкой архив не
    # подменить. Без прав — своя временная папка того же пользователя (границы прав там нет).
    $stage = $null
    if ($isElev) {
        $stage = New-HmSecureStagingDir -ProgramData $progData -Icacls $icacls -Elevated $true
    } else {
        try { $t = Join-Path ([System.IO.Path]::GetTempPath()) ('hm-dl-' + [Guid]::NewGuid().ToString('N')); [void][System.IO.Directory]::CreateDirectory($t); $stage = $t } catch { $stage = $null }
    }
    if (-not $stage) {
        Write-Host "ОШИБКА: не удалось создать защищённую папку для загрузки OpenCode — установка не выполнена."
        exit 1
    }
    try {
        $zipFile = Join-Path $stage $ocAsset
        $got = $false
        try {
            try { [Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12 } catch { }
            $ProgressPreference = 'SilentlyContinue'
            Write-Host "Скачиваю OpenCode $ocVer (~126 МБ, $ocUrl)..."
            Invoke-WebRequest -Uri $ocUrl -OutFile $zipFile -UseBasicParsing -TimeoutSec 1800 -ErrorAction Stop
            $got = $true
        } catch {
            Write-Host "ОШИБКА: не удалось скачать OpenCode ($($_.Exception.Message)). Проверь интернет и нажми «Повторить»."
        }
        if ($got) { $rc = @(Install-HmOpencodeFromZip -Zip $zipFile -From 'релиз GitHub')[-1] }
    } catch {
        Write-Host "ОШИБКА установки OpenCode: $($_.Exception.Message)"
        $rc = 1
    } finally {
        if ($isElev) { Remove-HmSecureStagingDir -Path $stage } else { Remove-Item -LiteralPath $stage -Recurse -Force -ErrorAction SilentlyContinue }
    }
}
if ($rc -ne 0) { exit 1 }

if (-not (Test-HmOpencodeExeCurrent)) {
    Write-Host "ОШИБКА: после распаковки $ocExe отсутствует или его SHA-256 не совпал с закреплённым — установка OpenCode не подтверждена."
    exit 1
}
try {
    [void](New-HmUserDir -Path (Split-Path -Parent $owned))
    Write-HmUserFile -Path $owned -Bytes ([System.Text.Encoding]::ASCII.GetBytes("opencode $ocVer`n")) -ClearReadOnly
} catch {
    Write-Host "  [warn] маркер владения $owned не записан ($($_.Exception.Message)) — «Удалить» оставит opencode.exe на месте."
}
Install-HmOpencodeConfig
Add-HmOpencodePath

# Новое окно терминала (cmd, PowerShell, Git Bash — все берут PATH пользователя) обязано найти opencode.
if (-not $TEST) {
    $found = Find-HmOnPath -Name 'opencode' -PathText (Get-HmFreshShellPath)
    if (-not $found) {
        Write-Host "OpenCode $ocVer установлен: $ocExe"
        Write-Host "ЧАСТИЧНО: opencode установлен, но $binDir не попал в PATH пользователя — добавь его вручную (Параметры → Система → О системе → Дополнительные параметры системы → Переменные среды) и открой новое окно терминала"
        exit 121
    }
}
Write-Host "OpenCode $ocVer установлен: $ocExe (команда opencode в новом окне терминала; скиллы из ~/.claude/skills и AGENTS.md проекта OpenCode читает сам)"
exit 0
