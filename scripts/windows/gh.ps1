# GitHub CLI (gh) 2.106.0 — Windows
# Официальный архив gh_2.106.0_windows_amd64.zip скачивается в защищённую папку, его SHA-256 сверяется с
# закреплённым значением ДО распаковки (fail-closed: не совпал — ничего не распаковано, exit 1), gh.exe
# ложится в ~/.local\bin через Expand-HmZipSafe (без хода по ссылкам, файл — переносом по имени).
# Маркер ~/.ai-driverpack\owned\gh пишется, только когда gh.exe положил сам установщик: по нему
# «Удалить» отличает наш gh.exe от того, что человек положил туда сам (src/uninstall-targets.js).
# Провал загрузки, проверки или распаковки — exit 1 (видно и можно повторить), а не «пропущено» 120.
$ErrorActionPreference = 'Continue'
. (Join-Path $PSScriptRoot '_userpath.ps1')
. (Join-Path $PSScriptRoot '_linksafe.ps1')
. (Join-Path $PSScriptRoot '_deelev.ps1')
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
        $parts += (Join-Path $env:ProgramFiles 'GitHub CLI')
    }
    if (${env:ProgramFiles(x86)}) { $parts += (Join-Path ${env:ProgramFiles(x86)} 'Git\cmd') }
    $env:Path = ($parts | Where-Object { $_ }) -join ';'
}
Update-Path
$DRY = [bool]$env:HM_DRY_RUN
# HM_REPAIR — «1» (починить всё) или список id через запятую («gh,ffmpeg»): починка одного компонента
# не переставляет соседние.
$REPAIR = ($env:HM_REPAIR -eq '1') -or ((',' + [string]$env:HM_REPAIR + ',') -match ',gh,')

$ghVer    = '2.106.0'
$ghAsset  = "gh_${ghVer}_windows_amd64.zip"
$ghUrl    = "https://github.com/cli/cli/releases/download/v$ghVer/$ghAsset"
$ghSha256 = 'd406f442ca0baa3d3e9c695e9cded1aa48e67dad3294b8947e5ab84f980b4844'

$userHome = Get-HmProfileRoot
if (-not $userHome) { $userHome = $env:USERPROFILE }
$binDir = Join-Path $userHome '.local\bin'
$ghDst  = Join-Path $binDir 'gh.exe'
$owned  = Join-Path $userHome '.ai-driverpack\owned\gh'

if ($DRY) {
    Write-Host "  [dry-run] WOULD: скачать $ghAsset, сверить SHA-256 ($ghSha256) ДО распаковки и положить gh.exe в $binDir (если gh ещё нет)"
    exit 0
}

if (-not $REPAIR) {
    $have = Get-Command gh -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
    if ((Test-Path -LiteralPath $ghDst -PathType Leaf) -or $have) {
        $where = if (Test-Path -LiteralPath $ghDst -PathType Leaf) { $ghDst } else { $have.Source }
        Write-Host "GitHub CLI (gh) уже установлен ($where) — пропускаю."
        exit 120
    }
}

# Каталог в архиве, где лежит $Leaf («gh_<версия>_windows_amd64/bin/» или «bin/»); $null — такой записи нет.
function Get-HmZipLeafPrefix {
    param([Parameter(Mandatory = $true)][string]$Zip, [Parameter(Mandatory = $true)][string]$Leaf)
    $fs = $null; $za = $null
    try {
        $fs = New-Object System.IO.FileStream($Zip, [System.IO.FileMode]::Open, [System.IO.FileAccess]::Read, [System.IO.FileShare]::Read)
        $za = New-Object System.IO.Compression.ZipArchive($fs, [System.IO.Compression.ZipArchiveMode]::Read, $false)
        foreach ($e in $za.Entries) {
            $n = $e.FullName.Replace('\', '/')
            $i = $n.LastIndexOf('/')
            $name = if ($i -ge 0) { $n.Substring($i + 1) } else { $n }
            if ([string]::Equals($name, $Leaf, [System.StringComparison]::OrdinalIgnoreCase)) {
                if ($i -ge 0) { return $n.Substring(0, $i + 1) }
                return ''
            }
        }
    } finally { if ($za) { $za.Dispose() }; if ($fs) { $fs.Dispose() } }
    return $null
}

# Загрузка → SHA-256 → распаковка. Возвращает 0 или 1 (причина уже напечатана).
function Install-HmGhFromZip {
    param([Parameter(Mandatory = $true)][string]$Stage)
    $zipFile = Join-Path $Stage $ghAsset
    try {
        try { [Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12 } catch { }
        $ProgressPreference = 'SilentlyContinue'
        Write-Host "Скачиваю GitHub CLI $ghVer ($ghUrl)..."
        Invoke-WebRequest -Uri $ghUrl -OutFile $zipFile -UseBasicParsing -TimeoutSec 300 -ErrorAction Stop
    } catch {
        Write-Host "ОШИБКА: не удалось скачать GitHub CLI ($($_.Exception.Message)). Проверь интернет и нажми «Повторить»."
        return 1
    }
    $actual = ''
    try { $actual = Get-HmFileSha256 -Path $zipFile } catch { $actual = '' }
    if ($actual -ne $ghSha256) {
        Write-Host "БЕЗОПАСНОСТЬ: НЕ СОВПАЛ SHA-256 архива $ghAsset — файл подменён или повреждён. Ничего не распаковано, установка остановлена."
        Write-Host "  ожидалось: $ghSha256"
        Write-Host "  получено:  $(if ($actual) { $actual } else { 'не удалось вычислить' })"
        return 1
    }
    Write-Host "  Целостность подтверждена (SHA-256): $ghAsset"
    try {
        $prefix = Get-HmZipLeafPrefix -Zip $zipFile -Leaf 'gh.exe'
        if ($null -eq $prefix) { throw 'в архиве нет gh.exe' }
        $written = @(Expand-HmZipSafe -Zip $zipFile -Dest $binDir -Anchor (Get-HmTrustAnchor -Path $binDir) -Prefix $prefix -Only @('gh.exe'))
        if (-not $written.Count -or [int]$written[-1] -lt 1) { throw 'gh.exe не распаковался' }
    } catch {
        Write-Host "ОШИБКА: не удалось разложить gh.exe в $binDir ($($_.Exception.Message)). Если gh сейчас запущен — закрой его и нажми «Повторить»."
        return 1
    }
    return 0
}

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
    Write-Host "ОШИБКА: не удалось создать защищённую папку для загрузки GitHub CLI — установка не выполнена."
    exit 1
}

$rc = 1
try {
    $rc = @(Install-HmGhFromZip -Stage $stage)[-1]
} catch {
    Write-Host "ОШИБКА установки GitHub CLI: $($_.Exception.Message)"
    $rc = 1
} finally {
    if ($isElev) { Remove-HmSecureStagingDir -Path $stage } else { Remove-Item -LiteralPath $stage -Recurse -Force -ErrorAction SilentlyContinue }
}
if ($rc -ne 0) { exit 1 }

if (-not (Test-Path -LiteralPath $ghDst -PathType Leaf)) {
    Write-Host "ОШИБКА: после распаковки нет $ghDst — установка GitHub CLI не подтверждена."
    exit 1
}
try {
    [void](New-HmUserDir -Path (Split-Path -Parent $owned))
    Write-HmUserFile -Path $owned -Bytes ([System.Text.Encoding]::ASCII.GetBytes("gh $ghVer`n")) -ClearReadOnly
} catch {
    Write-Host "  [warn] маркер владения $owned не записан ($($_.Exception.Message)) — «Удалить» оставит gh.exe на месте."
}
[void](Add-HmUserPath $binDir)
Write-Host "GitHub CLI $ghVer установлен: $ghDst"
exit 0
