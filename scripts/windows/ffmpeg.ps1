# FFmpeg 9.1 (essentials, gyan.dev) — Windows
# Архив ffmpeg-9.1-essentials_build.zip с НЕИЗМЕННОГО релизного тега GyanD/codexffmpeg 9.1 (не плавающая
# сборка master/latest: её содержимое менялось бы от прогона к прогону, и закрепить хэш было бы нельзя)
# скачивается в защищённую папку, его SHA-256 сверяется с закреплённым значением ДО распаковки (fail-closed:
# не совпал — ничего не распаковано, exit 1). ffmpeg.exe и ffprobe.exe ложатся в ~/.local\bin через
# Expand-HmZipSafe (без хода по ссылкам, каждый файл — переносом по имени). Маркер ~/.ai-driverpack\owned\ffmpeg
# пишется, только когда файлы положил сам установщик (src/uninstall-targets.js).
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
    }
    if (${env:ProgramFiles(x86)}) { $parts += (Join-Path ${env:ProgramFiles(x86)} 'Git\cmd') }
    $env:Path = ($parts | Where-Object { $_ }) -join ';'
}
Update-Path
$DRY = [bool]$env:HM_DRY_RUN
# HM_REPAIR — «1» (починить всё) или список id через запятую («ffmpeg,gh»): починка одного компонента
# не переставляет соседние.
$REPAIR = ($env:HM_REPAIR -eq '1') -or ((',' + [string]$env:HM_REPAIR + ',') -match ',ffmpeg,')

$ffVer    = '9.1'
$ffAsset  = "ffmpeg-$ffVer-essentials_build.zip"
$ffUrl    = "https://github.com/GyanD/codexffmpeg/releases/download/$ffVer/$ffAsset"
$ffSha256 = 'b9bbbb3acece000cbeec994f856649354e52c773807841e78908374b24d658fd'
$ffTools  = @('ffmpeg.exe', 'ffprobe.exe')

$userHome = Get-HmProfileRoot
if (-not $userHome) { $userHome = $env:USERPROFILE }
$binDir = Join-Path $userHome '.local\bin'
$ffDst  = Join-Path $binDir 'ffmpeg.exe'
$fpDst  = Join-Path $binDir 'ffprobe.exe'
$owned  = Join-Path $userHome '.ai-driverpack\owned\ffmpeg'

if ($DRY) {
    Write-Host "  [dry-run] WOULD: скачать $ffAsset (~114 МБ, релиз $ffVer), сверить SHA-256 ($ffSha256) ДО распаковки и положить ffmpeg.exe и ffprobe.exe в $binDir (если ffmpeg ещё нет)"
    exit 0
}

if (-not $REPAIR) {
    $have = Get-Command ffmpeg -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
    $ours = (Test-Path -LiteralPath $ffDst -PathType Leaf) -and (Test-Path -LiteralPath $fpDst -PathType Leaf)
    if ($ours -or $have) {
        $where = if ($ours) { $binDir } else { $have.Source }
        Write-Host "FFmpeg уже установлен ($where) — пропускаю."
        exit 120
    }
}

# Каталог в архиве, где лежит $Leaf («ffmpeg-<версия>-essentials_build/bin/»); $null — такой записи нет.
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

# Загрузка → SHA-256 → распаковка ffmpeg.exe и ffprobe.exe. Возвращает 0 или 1 (причина уже напечатана).
function Install-HmFfmpegFromZip {
    param([Parameter(Mandatory = $true)][string]$Stage)
    $zipFile = Join-Path $Stage $ffAsset
    try {
        try { [Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12 } catch { }
        $ProgressPreference = 'SilentlyContinue'
        Write-Host "Скачиваю FFmpeg $ffVer essentials (~114 МБ, $ffUrl)..."
        Invoke-WebRequest -Uri $ffUrl -OutFile $zipFile -UseBasicParsing -TimeoutSec 900 -ErrorAction Stop
    } catch {
        Write-Host "ОШИБКА: не удалось скачать FFmpeg ($($_.Exception.Message)). Проверь интернет и нажми «Повторить»."
        return 1
    }
    $actual = ''
    try { $actual = Get-HmFileSha256 -Path $zipFile } catch { $actual = '' }
    if ($actual -ne $ffSha256) {
        Write-Host "БЕЗОПАСНОСТЬ: НЕ СОВПАЛ SHA-256 архива $ffAsset — файл подменён или повреждён. Ничего не распаковано, установка остановлена."
        Write-Host "  ожидалось: $ffSha256"
        Write-Host "  получено:  $(if ($actual) { $actual } else { 'не удалось вычислить' })"
        return 1
    }
    Write-Host "  Целостность подтверждена (SHA-256): $ffAsset"
    try {
        $prefix = Get-HmZipLeafPrefix -Zip $zipFile -Leaf 'ffmpeg.exe'
        if ($null -eq $prefix) { throw 'в архиве нет ffmpeg.exe' }
        # ffprobe.exe обязан лежать рядом с ffmpeg.exe — иначе архив не тот, что ожидался.
        if ((Get-HmZipLeafPrefix -Zip $zipFile -Leaf 'ffprobe.exe') -ne $prefix) { throw 'в архиве нет ffprobe.exe рядом с ffmpeg.exe' }
        $written = @(Expand-HmZipSafe -Zip $zipFile -Dest $binDir -Anchor (Get-HmTrustAnchor -Path $binDir) -Prefix $prefix -Only $ffTools)
        if (-not $written.Count -or [int]$written[-1] -lt $ffTools.Count) { throw 'ffmpeg.exe и ffprobe.exe распаковались не оба' }
    } catch {
        Write-Host "ОШИБКА: не удалось разложить ffmpeg.exe и ffprobe.exe в $binDir ($($_.Exception.Message)). Если FFmpeg сейчас запущен — закрой его и нажми «Повторить»."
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
    Write-Host "ОШИБКА: не удалось создать защищённую папку для загрузки FFmpeg — установка не выполнена."
    exit 1
}

$rc = 1
try {
    $rc = @(Install-HmFfmpegFromZip -Stage $stage)[-1]
} catch {
    Write-Host "ОШИБКА установки FFmpeg: $($_.Exception.Message)"
    $rc = 1
} finally {
    if ($isElev) { Remove-HmSecureStagingDir -Path $stage } else { Remove-Item -LiteralPath $stage -Recurse -Force -ErrorAction SilentlyContinue }
}
if ($rc -ne 0) { exit 1 }

foreach ($must in @($ffDst, $fpDst)) {
    if (-not (Test-Path -LiteralPath $must -PathType Leaf)) {
        Write-Host "ОШИБКА: после распаковки нет $must — установка FFmpeg не подтверждена."
        exit 1
    }
}
try {
    [void](New-HmUserDir -Path (Split-Path -Parent $owned))
    Write-HmUserFile -Path $owned -Bytes ([System.Text.Encoding]::ASCII.GetBytes("ffmpeg $ffVer`n")) -ClearReadOnly
} catch {
    Write-Host "  [warn] маркер владения $owned не записан ($($_.Exception.Message)) — «Удалить» оставит ffmpeg.exe и ffprobe.exe на месте."
}
[void](Add-HmUserPath $binDir)
Write-Host "FFmpeg $ffVer установлен: $ffDst и $fpDst"
exit 0
