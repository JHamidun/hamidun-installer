# OpenAI Codex CLI Harness — Windows
# Версия приколота (@openai/codex@0.172.0 = src/versions.json → runtimes.codexCli): «@latest» менял бы
# состав установки от прогона к прогону. Под администратором npm идёт де-элевированно, от имени
# пользователя (Invoke-HmAsShellUser), и строго через npm.cmd: npm.ps1, переданный в CreateProcess,
# открылся бы в редакторе вместо запуска.
$ErrorActionPreference = 'Continue'
. (Join-Path $PSScriptRoot '_userpath.ps1')
. (Join-Path $PSScriptRoot '_linksafe.ps1')
. (Join-Path $PSScriptRoot '_deelev.ps1')
. (Join-Path $PSScriptRoot '_cfgmigrate.ps1')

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
$REPAIR = ($env:HM_REPAIR -eq '1') -or ((',' + [string]$env:HM_REPAIR + ',') -match ',codex,')
$CodexPkg = '@openai/codex@0.172.0'

$userHome = Get-HmProfileRoot
if (-not $userHome) { $userHome = $env:USERPROFILE }
$appData = if ($env:APPDATA) { $env:APPDATA } else { Join-Path $userHome 'AppData\Roaming' }
$npmPrefix = Join-Path $appData 'npm'
$codexCmd = Join-Path $npmPrefix 'codex.cmd'

# AGENTS.md пака в ~/.codex. Install-HmCodexAgents кладёт его, только если Codex «есть» (каталог ~/.codex
# или панель Codex в редакторе): сразу после npm каталога ещё нет — создаём его заранее, иначе AGENTS.md
# подключился бы только на следующем запуске установщика.
function Install-HmCodexPack {
    if (-not $env:HM_BUNDLED_CONFIG) { return }
    try { [void](New-HmUserDir -Path (Join-Path $userHome '.codex')) }
    catch { Write-Host "Codex: каталог ~/.codex создать не удалось ($($_.Exception.Message)) — AGENTS.md пака не кладу."; return }
    [void](Install-HmCodexAgents -Source (Join-Path $env:HM_BUNDLED_CONFIG 'AGENTS.md') -UserHome $userHome)
}

if ($DRY) {
    Write-Host "  [dry-run] WOULD: установить $CodexPkg в $npmPrefix (npm.cmd, от имени пользователя) и подключить AGENTS.md пака в ~/.codex"
    exit 0
}

$existingCodex = @(
    $codexCmd,
    (Join-Path $userHome '.local\bin\codex.cmd'),
    (Join-Path $userHome '.local\bin\codex.exe')
) | Where-Object { Test-Path -LiteralPath $_ -PathType Leaf }

if ((-not $REPAIR) -and $existingCodex) {
    Write-Host "OpenAI Codex CLI уже установлен ($($existingCodex | Select-Object -First 1)) — сохраняю существующую установку. Пропускаю."
    Install-HmCodexPack
    exit 120
}

# Только npm.cmd: Get-Command npm в PowerShell находит и npm.ps1, а его CreateProcess не исполняет.
$npmCmd = $null
$found = Get-Command npm.cmd -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
if ($found -and $found.Source -and ($found.Source -match '\.cmd$')) { $npmCmd = $found.Source }
if (-not $npmCmd -and $env:ProgramFiles) {
    $cand = Join-Path $env:ProgramFiles 'nodejs\npm.cmd'
    if (Test-Path -LiteralPath $cand -PathType Leaf) { $npmCmd = $cand }
}
if (-not $npmCmd) {
    Write-Host "ОШИБКА: npm.cmd не найден — сначала установи компонент Node.js LTS."
    exit 1
}

try {
    $tcp = New-Object Net.Sockets.TcpClient
    $iar = $tcp.BeginConnect('registry.npmjs.org', 443, $null, $null)
    $ok  = $iar.AsyncWaitHandle.WaitOne(4000, $false)
    $connected = ($ok -and $tcp.Connected)
    $tcp.Close()
    if (-not $connected) {
        Write-Host "OpenAI Codex CLI ставится из npm (онлайн), а сеть недоступна — пропускаю."
        exit 120
    }
} catch {
    Write-Host "OpenAI Codex CLI ставится из npm (онлайн), а сеть недоступна — пропускаю."
    exit 120
}

[void](New-HmUserDir -Path $npmPrefix)
Write-Host "Устанавливаю OpenAI Codex CLI ($CodexPkg)..."
if (Test-HmAdmin) {
    $shRes = Invoke-HmAsShellUser -Exe $npmCmd -Arguments @('install', '-g', '--prefix', $npmPrefix, $CodexPkg) -Label 'codex-npm'
    if (-not ($shRes.Gate -eq 'medium' -and $shRes.Code -eq 0)) {
        $why = if ($shRes.Reason) { $shRes.Reason } else { "npm завершился с кодом $($shRes.Code)" }
        Write-Host "ОШИБКА: не удалось установить $CodexPkg от имени пользователя ($why)."
        exit 1
    }
} else {
    & $npmCmd install -g --prefix $npmPrefix $CodexPkg
    if ($LASTEXITCODE -ne 0) {
        Write-Host "ОШИБКА: npm завершился с кодом $LASTEXITCODE — $CodexPkg не установлен."
        exit 1
    }
}

if (-not (Test-Path -LiteralPath $codexCmd -PathType Leaf)) {
    Write-Host "ОШИБКА: npm отчитался об успехе, но $codexCmd не появился — установка Codex не подтверждена."
    exit 1
}

[void](Add-HmUserPath $npmPrefix)
Install-HmCodexPack
Write-Host "OpenAI Codex CLI установлен: $codexCmd"
exit 0
