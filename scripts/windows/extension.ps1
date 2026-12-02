# Claude Code extension (ТОЛЬКО Cursor) — Windows
# ВНИМАНИЕ: оба VS Code-расширения (anthropic.claude-code + openai.chatgpt) ставит
# vscode.ps1 (де-элевированно). Здесь — ТОЛЬКО Cursor (опциональный редактор), чтобы не
# было ДУБЛЯ установки в VS Code (P0-A: убран второй elevated-путь к user-writable code.cmd).
$ErrorActionPreference = 'Continue'
. (Join-Path $PSScriptRoot '_verify.ps1')  # Confirm-HmArtifact (fail-closed SHA-256)
. (Join-Path $PSScriptRoot '_deelev.ps1')  # Invoke-HmDeElevated / Invoke-HmDeElevatedSafe (укреплённая де-элевация, fail-closed)
. (Join-Path $PSScriptRoot '_linksafe.ps1')  # Write-HmUserFile: шрифт и стартовый settings.json Cursor пишутся без хода по ссылке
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

$extId = if ($env:HM_CLAUDE_EXT_ID) { $env:HM_CLAUDE_EXT_ID } else { 'anthropic.claude-code' }
$DRY = [bool]$env:HM_DRY_RUN
$installed = $false
# Лимит одной установки, с (как в vscode.ps1): 20 минут — vsix Claude Code большой, на слабой машине под антивирусом
# распаковка шла дольше прежних 10 минут. Действует на запасной путь (токен оболочки Explorer) и прямую установку при
# выключенном UAC; у задачи планировщика свой предел — 10 минут в самой задаче (_deelev.ps1).
$script:ExtTimeoutSec = 1200
# Итога нет (установка может ещё идти) — дожидаемся её по каталогу расширения до этого предела; второй запуск поверх нет.
$script:ExtPendingWaitSec = 600
if ("$env:HM_EXT_PENDING_WAIT_SEC" -match '^\d{1,4}$') { $script:ExtPendingWaitSec = [Math]::Min(1800, [int]$env:HM_EXT_PENDING_WAIT_SEC) }
# Перед повтором открытый Cursor просим закрыть и ждём до этого предела (сами не закрываем — несохранённая работа).
$script:ExtCloseWaitSec = 180
if ("$env:HM_EXT_CLOSE_WAIT_SEC" -match '^\d{1,3}$') { $script:ExtCloseWaitSec = [Math]::Min(900, [int]$env:HM_EXT_CLOSE_WAIT_SEC) }

# Вшитый vsix (полный офлайн) — кладёт build-задача в HM_VENDOR/apps/claude-code.vsix.
# vsix исполняется как код внутри Cursor/VS Code -> сверяем целостность ДО установки (fail-closed).
$vsix = ''
if ($env:HM_VENDOR) { $cand = Join-Path $env:HM_VENDOR 'apps\claude-code.vsix'; if (Test-Path $cand) { $vsix = $cand } }
if ($vsix -and -not $DRY) { Confirm-HmArtifact $vsix }

# Расширение ставится ДЕ-ЭЛЕВИРОВАННО (редакторный CLI запускается от пользователя), а в
# лёгком издании vsix лежит в СКАЧАННОМ паке, распакованном в admins-only каталог
# (%ProgramData%\HmDeElev-*\w\unpacked-*, DACL {SYSTEM, Administrators} без ACE
# пользователя). Medium-процесс такой файл ПРОЧИТАТЬ НЕ МОЖЕТ — установка расширения
# срывалась бы в офлайн-пути и молча уходила в Marketplace (а без интернета — никуда).
# Поэтому кладём ПРОВЕРЕННЫЙ vsix в читаемое пользователем место и ставим оттуда.
# Эскалации это не даёт: vsix и так исполняется редактором при MEDIUM integrity, а
# целостность подтверждена ВЫШЕ, под админом, до копирования.
# Копия vsix (до 80 МБ) не должна оставаться в %TEMP%. Объявлена ДО создания копии, а
# убирается — ОДНИМ механизмом, в finally вокруг всего остатка скрипта (см. try ниже):
# так уборку получает и каждый exit, и необработанное исключение, без перечисления путей.
function Remove-HmVsixTemp {
    if ($script:vsixTemp) {
        Remove-Item -LiteralPath $script:vsixTemp -Force -ErrorAction SilentlyContinue
        $script:vsixTemp = ''
    }
}

$vsixTemp = ''
if ($vsix -and -not $DRY) {
    try {
        $userTmp = [System.IO.Path]::GetTempPath()
        $vsixTemp = Join-Path $userTmp ('hm-claude-code-' + [guid]::NewGuid().ToString('N') + '.vsix')
        Copy-Item -LiteralPath $vsix -Destination $vsixTemp -Force -ErrorAction Stop
        # Убеждаемся, что копия действительно читается: если нет — лучше честно уйти в
        # Marketplace, чем ставить из файла, к которому у пользователя нет доступа.
        $null = [System.IO.File]::OpenRead($vsixTemp).Close()
        $vsix = $vsixTemp
    } catch {
        Write-Host "  Не удалось подготовить читаемую копию vsix ($($_.Exception.Message)) — попробую Marketplace."
        if ($vsixTemp) { Remove-Item -LiteralPath $vsixTemp -Force -ErrorAction SilentlyContinue; $vsixTemp = '' }
        $vsix = ''
    }
}

# С этого места в %TEMP% может лежать копия vsix — ЛЮБОЙ выход (exit 0/1, исключение)
# обязан пройти через finally с уборкой. Тело блока намеренно НЕ переиндентировано:
# PowerShell к отступам безразличен, а here-string settings.json обязан держать '@ в
# нулевой колонке.
try {

# Cursor должен быть ЗАКРЫТ, иначе --install-extension падает с 'aborted' (баг с теста).
# НО не убиваем силой Cursor, открытый ПОЛЬЗОВАТЕЛЕМ — это потеря несохранённой работы.
# Наш собственный авто-запуск (если такой будет) помечается HM_CURSOR_AUTOSTARTED — его гасить безопасно.
# В штатном флоу cursor.ps1 уже закрыл свой авто-запуск, поэтому любой живой Cursor здесь = пользовательский.
$userCursorSpared = $false
if (-not $DRY) {
    $cursorProc = Get-Process Cursor -ErrorAction SilentlyContinue
    if ($cursorProc) {
        $ourAutoStart = ($env:HM_CURSOR_AUTOSTARTED -and $env:HM_CURSOR_AUTOSTARTED -ne '0')
        if ($ourAutoStart) {
            # Мы сами запустили Cursor ради установки — закрыть безопасно.
            $cursorProc | Stop-Process -Force -ErrorAction SilentlyContinue
            Start-Sleep -Milliseconds 600
        } else {
            Write-Host "ВНИМАНИЕ: Cursor сейчас запущен. Закрой Cursor и сохрани работу — установка расширения может прерваться при открытом Cursor."
            Write-Host "  Жду до 20 секунд, пока ты закроешь Cursor (принудительно НЕ закрываю)..."
            for ($w = 0; $w -lt 20 -and (Get-Process Cursor -ErrorAction SilentlyContinue); $w++) { Start-Sleep -Seconds 1 }
            if (Get-Process Cursor -ErrorAction SilentlyContinue) {
                $userCursorSpared = $true
                Write-Host "  Cursor всё ещё открыт — пробую установить расширение без принудительного закрытия."
            }
        }
    }
}

$script:DeElevFailed = $false

# P0-A (privesc): этот скрипт исполняется ELEVATED (установщик requireAdministrator).
# Прямой запуск user-writable cursor.cmd/Cursor.exe под АДМИНОМ выполнил бы то, что
# medium-integrity малварь ТОГО ЖЕ юзера могла заранее подложить на его место. Поэтому
# установка Cursor CLI идёт ЧЕРЕЗ единый де-элевированный примитив (Invoke-HmDeElevatedSafe,
# _deelev.ps1: задача планировщика, а если доказано, что она ничего не запустила, — токен
# оболочки Explorer; на выходе строка диагностики с Gate и «Last Result»). Ни один путь не
# отработал -> fail-closed: под админом НЕ запускаем. Аттестация — ПРЯМОЙ проверкой каталога
# расширений Cursor (Test-HmExtInstalled), а НЕ через вывод editor CLI бинаря.

function Get-CursorExtDirs { @((Join-Path $env:USERPROFILE '.cursor\extensions')) }

function Test-ExtPresent {
    # каталог расширения появляется чуть позже install — ретраим (без запуска бинаря).
    for ($k = 0; $k -lt 6; $k++) {
        if (Test-HmExtInstalled -ExtId $extId -Dirs (Get-CursorExtDirs)) { return $true }
        Start-Sleep -Milliseconds 1000
    }
    return $false
}

# Открыт ли редактор в ЭТОМ сеансе Windows (окна других пользователей компьютера не в счёт).
function Test-HmEditorRunning([string]$ProcName) {
    $sid = -1
    try { $sid = [System.Diagnostics.Process]::GetCurrentProcess().SessionId } catch { $sid = -1 }
    foreach ($p in @(Get-Process -Name $ProcName -ErrorAction SilentlyContinue)) {
        if ($sid -lt 0 -or $p.SessionId -eq $sid) { return $true }
    }
    return $false
}

# Перед повтором: открытый Cursor обрывает установку расширения ('aborted'). Просим закрыть его и ждём, сами не
# закрываем: несохранённая работа человека важнее шага. Цикл ограничен ЧИСЛОМ проверок, а не часами — он конечен при
# любом поведении Start-Sleep. Возвращает, сколько секунд ждали.
function Wait-HmEditorClosed([string]$ProcName, [string]$Title, [int]$MaxSec) {
    if ($MaxSec -le 0 -or -not (Test-HmEditorRunning $ProcName)) { return 0 }
    Write-Host "  $Title сейчас открыт: закрой его окно (сохрани работу) — повтор начну, как только он закроется. Жду до $([int][Math]::Ceiling($MaxSec / 60)) мин, сам не закрываю."
    $waited = 0
    $steps = [int][Math]::Ceiling($MaxSec / 5)
    for ($i = 1; $i -le $steps; $i++) {
        Start-Sleep -Seconds 5
        $waited += 5
        if (-not (Test-HmEditorRunning $ProcName)) { Write-Host "  $Title закрыт — повторяю установку."; return $waited }
        if ($i % 12 -eq 0) { Write-Host "  …жду, пока закроется ${Title}: прошло $([int]($waited / 60)) мин" }
    }
    Write-Host "  $Title так и не закрыли — повторяю при открытом окне."
    return $waited
}

# Итога нет (задача планировщика не дождалась, запасной путь не уложился в лимит): установка может ещё идти. Второй
# запуск поверх неё запрещён (два редактора писали бы в один ~/.cursor/extensions), но дождаться её можно — каталог
# расширения проверяется раз в 10 с. Ограничено числом проверок.
function Wait-HmExtPending([int]$MaxSec) {
    if ($MaxSec -le 0) { return $false }
    Write-Host "  ${extId}: установка может ещё идти — жду её окончания до $([int][Math]::Ceiling($MaxSec / 60)) мин, второй запуск поверх не делаю."
    $steps = [int][Math]::Ceiling($MaxSec / 10)
    for ($i = 1; $i -le $steps; $i++) {
        Start-Sleep -Seconds 10
        if (Test-HmExtInstalled -ExtId $extId -Dirs (Get-CursorExtDirs)) { Write-Host "  ${extId}: установка дошла до конца — на месте."; return $true }
        if ($i % 6 -eq 0) { Write-Host "  …жду окончания установки ${extId}: прошло $([int]($i / 6)) мин" }
    }
    return $false
}

# --- Прямая установка при ДОКАЗАННО выключенном UAC (зеркало vscode.ps1) ------------------------------------------
# Де-элевация отказывает по политике (Gate 'refused'), когда у учётной записи НЕТ обычного уровня прав: UAC выключен
# (EnableLUA = 0) или вход встроенной учётной записью «Администратор» (RID 500) без режима одобрения администратором
# (FilterAdministratorToken не включён). Тогда ВСЕ программы этой учётной записи — и любая, что могла подложить
# cursor.cmd, — уже работают с полными правами, и запуск CLI редактора из-под администратора границу уровней не
# пересекает. Поэтому прямой запуск разрешён ТОЛЬКО по доказательству из двух частей: (1) оболочка Explorer ЭТОЙ ЖЕ
# учётной записи на высоком уровне (S-1-16-12288); (2) политика машины: EnableLUA = 0, либо текущая учётная запись —
# встроенный «Администратор» (SID на -500) и FilterAdministratorToken не равен 1. Одной оболочки мало (повышенный
# Explorer бывает и при включённом UAC), одной политики тоже (за компьютером может сидеть другая учётная запись).
# Не доказана любая часть — прежний fail-closed: под администратором НЕ запускаем.
function Get-HmUacOffProof {
    $p = [pscustomobject]@{ Proven = $false; Why = ''; Basis = '' }
    $me = ''
    try { $me = [System.Security.Principal.WindowsIdentity]::GetCurrent().User.Value } catch { $me = '' }
    if (-not $me) { $p.Why = 'учётная запись установщика не определена'; return $p }
    $shell = $null
    try { $shell = Get-HmShellTokenInfo } catch { $shell = $null }
    if ($null -eq $shell -or -not $shell.UserSid -or -not $shell.IntegritySid) {
        $p.Why = 'уровень оболочки Windows не определён' + $(if ($null -ne $shell -and $shell.Reason) { ' (' + $shell.Reason + ')' } else { '' })
        return $p
    }
    if ($shell.UserSid -ne $me) { $p.Why = 'оболочка Windows принадлежит другой учётной записи'; return $p }
    if ($shell.IntegritySid -ne 'S-1-16-12288') { $p.Why = 'оболочка Windows работает на обычном уровне, контроль учётных записей (UAC) включён'; return $p }
    $lua = $null; $fat = $null
    try {
        $view = if ([Environment]::Is64BitOperatingSystem) { [Microsoft.Win32.RegistryView]::Registry64 } else { [Microsoft.Win32.RegistryView]::Default }
        $base = [Microsoft.Win32.RegistryKey]::OpenBaseKey([Microsoft.Win32.RegistryHive]::LocalMachine, $view)
        try {
            $k = $base.OpenSubKey('SOFTWARE\Microsoft\Windows\CurrentVersion\Policies\System')
            if ($k) { try { $lua = $k.GetValue('EnableLUA', $null); $fat = $k.GetValue('FilterAdministratorToken', $null) } finally { $k.Close() } }
        } finally { $base.Close() }
    } catch { $p.Why = 'политика UAC в реестре машины не читается (' + $_.Exception.Message + ')'; return $p }
    if (($lua -is [int]) -and $lua -eq 0) { $p.Proven = $true; $p.Basis = 'EnableLUA = 0'; return $p }
    if (($me -match '^S-1-5-21-\d+-\d+-\d+-500$') -and -not (($fat -is [int]) -and $fat -eq 1)) {
        $p.Proven = $true; $p.Basis = 'встроенная учётная запись «Администратор», FilterAdministratorToken не включён'; return $p
    }
    $p.Why = 'оболочка Windows повышена, но политика машины выключенный UAC не подтверждает (EnableLUA не 0, вход не встроенным «Администратором»)'
    return $p
}

# Прямой запуск CLI редактора — ТОЛЬКО после Get-HmUacOffProof. Командная строка — строители запасного пути _deelev.ps1
# (кавычка, «%» или перевод строки — отказ); .cmd — через cmd.exe /d. Не завершился за лимит — «ещё идёт», не убиваем.
function Invoke-HmEditorCliDirect {
    param([string]$Cli, [string[]]$Arguments = @(), [string]$Label = '', [int]$TimeoutSec = 1200)
    $res = [pscustomobject]@{ Ran = $false; Finished = $false; Code = -1; Reason = '' }
    $sysRoot = if ($env:SystemRoot) { $env:SystemRoot } else { 'C:\Windows' }
    $cmdExe = [System.IO.Path]::Combine($sysRoot, 'System32', 'cmd.exe')
    if (([string]$Cli).TrimEnd([char[]]' .') -match '\.(cmd|bat)$') {
        $app = $cmdExe; $line = New-HmShellCmdLine -CmdExe $cmdExe -Exe $Cli -Arguments $Arguments
    } else {
        $app = $Cli; $line = New-HmWinCommandLine -Exe $Cli -Arguments $Arguments
    }
    $head = (ConvertTo-HmWinArg $app) + ' '
    if (-not $line -or -not $line.StartsWith($head, [StringComparison]::Ordinal)) {
        $res.Reason = 'путь или аргумент нельзя передать однозначно (кавычка, «%» или перевод строки)'; return $res
    }
    if (-not (Test-Path -LiteralPath $app -PathType Leaf)) { $res.Reason = 'нет файла ' + $app; return $res }
    $psi = New-Object System.Diagnostics.ProcessStartInfo
    $psi.FileName = $app
    $psi.Arguments = $line.Substring($head.Length)
    $psi.UseShellExecute = $false
    $psi.CreateNoWindow = $true
    $psi.RedirectStandardOutput = $true
    $psi.RedirectStandardError = $true
    $psi.StandardOutputEncoding = [System.Text.Encoding]::UTF8
    $psi.StandardErrorEncoding = [System.Text.Encoding]::UTF8
    $wd = Get-HmUserProfileDir
    if ($wd -and (Test-Path -LiteralPath $wd -PathType Container)) { $psi.WorkingDirectory = $wd }
    $proc = $null
    try {
        $proc = [System.Diagnostics.Process]::Start($psi)
        $res.Ran = $true
        $outTask = $proc.StandardOutput.ReadToEndAsync()
        $errTask = $proc.StandardError.ReadToEndAsync()
        for ($s = 1; $s -le $TimeoutSec; $s++) {
            if ($proc.WaitForExit(1000)) { $res.Finished = $true; break }
            if ($s % 60 -eq 0) { Write-Host "  …прямая установка ($Label) выполняется, прошло $([int]($s / 60)) мин (лимит $([int]($TimeoutSec / 60)) мин)" }
        }
        if (-not $res.Finished) { $res.Reason = 'процесс не завершился за ' + $TimeoutSec + ' с, второй запуск поверх не делаю'; return $res }
        $proc.WaitForExit()
        $res.Code = $proc.ExitCode
        $text = (([string]$outTask.Result) + "`n" + ([string]$errTask.Result)).Trim()
        foreach ($l in @($text -split "`r?`n" | Where-Object { $_.Trim() } | Select-Object -Last 8)) { Write-Host ('    | ' + $l) }
        return $res
    } catch {
        $res.Reason = 'прямой запуск не удался: ' + $_.Exception.Message
        return $res
    } finally {
        if ($proc -and $res.Finished) { $proc.Dispose() }
    }
}

# Расширение в Cursor напрямую — только при доказанно выключенном UAC. $null — доказательства нет (причина в журнале,
# дальше прежний fail-closed); иначе { Ok; Pending }. vsix (если вшит), затем Marketplace; итог — по каталогу .cursor.
function Install-HmExtDirectIfUacOff($cli, $label) {
    $proof = Get-HmUacOffProof
    if (-not $proof.Proven) { Write-Host "  ${label}: прямую установку без де-элевации не делаю: $($proof.Why)."; return $null }
    Write-Host ("  ВНИМАНИЕ: UAC выключен ($($proof.Basis)). Обычного уровня прав у этой учётной записи нет, все её программы и так " +
        "идут с правами администратора, поэтому ставлю $extId в $label напрямую, без де-элевации.")
    $targets = @()
    if ($vsix) { $targets += $vsix }
    $targets += $extId
    foreach ($t in $targets) {
        $d = Invoke-HmEditorCliDirect -Cli $cli -Arguments @('--install-extension', $t, '--force') -Label "cursor-$extId" -TimeoutSec $script:ExtTimeoutSec
        if (Test-ExtPresent) { Write-Host "  ${label}: расширение на месте (прямая установка)."; return [pscustomobject]@{ Ok = $true; Pending = $false } }
        if ($d.Ran -and -not $d.Finished) { Write-Host "  ${label}: $($d.Reason)"; return [pscustomobject]@{ Ok = $false; Pending = $true } }
        if (-not $d.Ran) { Write-Host "  ${label}: прямой запуск не состоялся: $($d.Reason)"; break }
        if ($t -ne $extId) { Write-Host "  ${label}: vsix напрямую не встал (код $($d.Code)), пробую Marketplace." }
    }
    return [pscustomobject]@{ Ok = $false; Pending = $false }
}

function Install-Into($cli, $label) {
    if (-not $cli) { return $false }
    Write-Host "Ставлю расширение в $label (от имени пользователя, без прав администратора)..."
    if ($DRY) {
        if ($vsix) { Write-Host "  [dry-run] WOULD (de-elevated): $cli --install-extension $vsix --force" }
        else { Write-Host "  [dry-run] WOULD (de-elevated): $cli --install-extension $extId --force" }
        return $true
    }
    if (Test-HmExtInstalled -ExtId $extId -Dirs (Get-CursorExtDirs)) { Write-Host "  ${label}: уже на месте."; return $true }
    $target = if ($vsix) { $vsix } else { $extId }
    if ($vsix) { Write-Host "  из вшитого vsix (офлайн): $vsix" }
    $r = Invoke-HmDeElevatedSafe $cli @('--install-extension', $target, '--force') -Label "cursor-$extId" -TimeoutSec $script:ExtTimeoutSec
    # Ни один путь программу НЕ запустил (а не «запустил, и она не справилась»), и ничто из
    # запущенного уже не идёт — fail-closed. Gate 'unknown' (итога нет, возможно, ещё идёт) —
    # не провал де-элевации: итог смотрим по каталогу ниже. Исключение одно — отказ по политике
    # при ДОКАЗАННО выключенном UAC: тогда ставим напрямую (Install-HmExtDirectIfUacOff).
    if ($null -eq $r -or ($r.Gate -ne 'medium' -and $r.Finished)) {
        if ($null -ne $r -and (Test-HmDeElevRefused -Attempts @($r))) {
            $d = Install-HmExtDirectIfUacOff $cli $label
            if ($null -ne $d) {
                if ($d.Ok) { return $true }
                if ($d.Pending -and (Wait-HmExtPending $script:ExtPendingWaitSec)) { return $true }
                if ($d.Pending) { Write-Host "  ${label}: установка пока не отчиталась (возможно, ещё идёт в фоне) — второй запуск НЕ делаю." }
                else { Write-Host "  ${label}: расширение не подтвердилось." }
                return $false
            }
        }
        Write-Host "  ${label}: не удалось безопасно (от имени пользователя) установить — пропускаю (fail-closed, под администратором НЕ запускаю)."
        $script:DeElevFailed = $true
        return $false
    }
    if (Test-ExtPresent) { Write-Host "  ${label}: расширение на месте."; return $true }
    # Итога нет — установка может ещё идти: дожидаемся её по каталогу, второй запуск поверх не делаем.
    if (-not $r.Finished) {
        if (Wait-HmExtPending $script:ExtPendingWaitSec) { Write-Host "  ${label}: расширение на месте."; return $true }
        Write-Host "  ${label}: установка пока не отчиталась (возможно, ещё идёт в фоне) — второй запуск НЕ делаю."
        return $false
    }
    # Второй запуск (Marketplace) — только если первый ДОКАЗАННО отработал: при 'unknown' он мог
    # ещё идти, и два редактора писали бы в один ~/.cursor/extensions.
    if ($vsix -and $r.Gate -eq 'medium') {
        Write-Host "  ${label}: vsix не подтвердился — пробую Marketplace ($extId)..."
        # Открытый Cursor обрывает установку ('aborted'): перед повтором просим закрыть окно и ждём.
        [void](Wait-HmEditorClosed 'Cursor' 'Cursor' $script:ExtCloseWaitSec)
        $r2 = Invoke-HmDeElevatedSafe $cli @('--install-extension', $extId, '--force') -Label "cursor-$extId" -TimeoutSec $script:ExtTimeoutSec
        if ($null -eq $r2 -or ($r2.Gate -ne 'medium' -and $r2.Finished)) { $script:DeElevFailed = $true; return $false }
        if (Test-ExtPresent) { Write-Host "  ${label}: расширение на месте (Marketplace)."; return $true }
        if (-not $r2.Finished -and (Wait-HmExtPending $script:ExtPendingWaitSec)) { Write-Host "  ${label}: расширение на месте (Marketplace)."; return $true }
    }
    Write-Host "  ${label}: расширение не подтвердилось."; return $false
}

# Cursor CLI — перебор кандидатов (на свежей установке путь варьируется).
$cursorCli = $null
$cursorCands = @(
    (Join-Path $env:LOCALAPPDATA 'Programs\cursor\resources\app\bin\cursor.cmd'),
    (Join-Path $env:LOCALAPPDATA 'Programs\cursor\bin\cursor.cmd'),
    (Join-Path $env:LOCALAPPDATA 'Programs\cursor\cursor.cmd'),
    (Join-Path $env:LOCALAPPDATA 'Programs\cursor\Cursor.exe')
)
foreach ($p in $cursorCands) { if (Test-Path $p) { $cursorCli = $p; break } }
if (-not $cursorCli) { $g = Get-Command cursor -ErrorAction SilentlyContinue; if ($g) { $cursorCli = $g.Source } }
if (Install-Into $cursorCli 'Cursor') { $installed = $true } elseif (-not $cursorCli) { Write-Host "Cursor не установлен — пропускаю (панель Claude Code в VS Code ставит компонент vscode)." }

# ПРИМЕЧАНИЕ: установку в VS Code здесь УБРАЛИ (P0-A) — оба VS Code-расширения ставит
# vscode.ps1 (де-элевированно). Дубль под elevated к user-writable code.cmd исключён.

# --- вшитый шрифт JetBrains Mono (пер-юзерно, БЕЗ админа) ---
$fontSrc = ''
if ($env:HM_VENDOR) { $f = Join-Path $env:HM_VENDOR 'apps\JetBrainsMono-Regular.ttf'; if (Test-Path $f) { $fontSrc = $f } }
if ($fontSrc) {
    if ($DRY) { Write-Host "  [dry-run] WOULD: установить шрифт JetBrains Mono (пер-юзерно) из $fontSrc" }
    elseif (-not (Test-HmArtifact $fontSrc)) {
        # Шрифт не критичен — при несовпадении SHA-256 просто НЕ ставим его (парсинг ttf — потенц. вектор).
        Write-Host "Шрифт JetBrains Mono не прошёл проверку целостности — пропускаю (не критично)."
    }
    else {
        try {
            $fontDir = Join-Path $env:LOCALAPPDATA 'Microsoft\Windows\Fonts'
            $fontDst = Join-Path $fontDir 'JetBrainsMono-Regular.ttf'
            # Запись под администратором в профиль: junction на Fonts (или выше по пути) уводил New-Item и Copy-Item в чужую
            # папку, file-symlink на имя шрифта — запись в её цель. Каталог создаётся и проверяется по цепочке от профиля,
            # файл ложится переносом по имени (Write-HmUserFile); шрифт — наш файл, «только чтение» с него снимается.
            Write-HmUserFile -Path $fontDst -Bytes ([System.IO.File]::ReadAllBytes($fontSrc)) -ClearReadOnly
            $regKey = 'HKCU:\Software\Microsoft\Windows NT\CurrentVersion\Fonts'
            if (-not (Test-Path $regKey)) { New-Item -Path $regKey -Force | Out-Null }
            New-ItemProperty -Path $regKey -Name 'JetBrains Mono Regular (TrueType)' -Value $fontDst -PropertyType String -Force | Out-Null
            Write-Host "Шрифт JetBrains Mono установлен (пер-юзерно)."
        } catch { Write-Host "Шрифт не установился: $($_.Exception.Message)" }
    }
}

# --- сид settings.json Cursor (ТОЛЬКО если файла нет; существующий НЕ трогаем) ---
$cursorSettings = Join-Path $env:APPDATA 'Cursor\User\settings.json'
if (Test-Path $cursorSettings) {
    Write-Host "settings.json Cursor уже существует — не трогаю."
} else {
    if ($DRY) { Write-Host "  [dry-run] WOULD: создать $cursorSettings (autoSave + JetBrains Mono)" }
    else {
        try {
            $seed = @'
{
  "files.autoSave": "afterDelay",
  "editor.fontFamily": "JetBrains Mono",
  "terminal.integrated.fontFamily": "JetBrains Mono"
}
'@
            # Те же байты, что давал Set-Content -Encoding UTF8 (UTF-8 с BOM и перевод строки в конце), но переносом по имени
            # и с проверкой цепочки от профиля: junction на %APPDATA%\Cursor (или выше) и symlink на settings.json уводили
            # Set-Content в чужое место под администратором. Файл человека, которого ещё нет: «только чтение» снимать не с чего.
            Write-HmUserFile -Path $cursorSettings -Bytes (ConvertTo-HmBomLineBytes $seed)
            Write-Host "Создал стартовый settings.json Cursor (autoSave + JetBrains Mono)."
        } catch { Write-Host "settings.json Cursor не создался: $($_.Exception.Message)" }
    }
}

# Крайняя мера: расширение не встало, а пользовательский Cursor так и остался открытым
# (частая причина 'aborted'). Честно предупреждаем и закрываем — иначе установка не завершится.
if (-not $installed -and -not $DRY -and $userCursorSpared -and (Get-Process Cursor -ErrorAction SilentlyContinue)) {
    # Просим ЗАКРЫТЬСЯ, а не убиваем. Прежний `Stop-Process -Force` уносил несохранённую
    # работу человека без спроса — редактор, который он открыл сам, с его файлами. Это
    # не «крайняя мера установщика», это потеря чужих данных ради нашего шага, который
    # и так не обязателен: панель Claude уже стоит в VS Code, а в Cursor её можно
    # доставить одним кликом вручную.
    #
    # CloseMainWindow() шлёт окну обычный запрос на закрытие. Есть несохранённое —
    # Cursor покажет свой диалог и НЕ закроется; тогда мы отступаем и говорим человеку,
    # что делать. Нечего сохранять — закроется сам за пару секунд, и мы доставим
    # расширение, как и хотели.
    Write-Host "Расширение не установилось при открытом Cursor. Прошу Cursor закрыться (несохранённое он предложит сохранить)..."
    $cursorProcs = @(Get-Process Cursor -ErrorAction SilentlyContinue)
    foreach ($p in $cursorProcs) { try { [void]$p.CloseMainWindow() } catch { } }
    $closed = $false
    for ($w = 0; $w -lt 20; $w++) {          # до 10 секунд
        Start-Sleep -Milliseconds 500
        if (-not (Get-Process Cursor -ErrorAction SilentlyContinue)) { $closed = $true; break }
    }
    if ($closed) {
        if (Install-Into $cursorCli 'Cursor') { $installed = $true }
    } else {
        Write-Host "Cursor не закрылся — похоже, в нём есть несохранённые файлы. НЕ закрываю его принудительно: твоя работа важнее этого шага."
        Write-Host "Сохрани файлы, закрой Cursor и нажми «Повторить неустановленное». Либо поставь панель вручную: Cursor -> расширения -> '$extId' -> Install."
    }
}

if ($installed) { Write-Host "OK: панель Claude Code установлена в Cursor."; exit 0 }
# Cursor нет вообще — делать нечего (панель Claude в VS Code ставит компонент vscode). Не провал.
if (-not $cursorCli) {
    Write-Host "Cursor не установлен — пропускаю. Панель Claude Code уже в VS Code (компонент vscode)."
    exit 0
}
# Cursor есть, но расширение не встало.
if ($script:DeElevFailed) {
    Write-Host "Не удалось безопасно (де-элевированно) поставить расширение в Cursor. Открой Cursor -> панель расширений -> найди '$extId' -> Install."
} else {
    Write-Host "Расширение в Cursor не установилось автоматически. В Cursor: панель расширений -> найди '$extId' -> Install. Claude Code также работает в терминале командой 'claude'."
}
exit 1
} finally {
    # Уборка копии vsix на ЛЮБОМ выходе из блока выше (exit 0/1, необработанное исключение).
    Remove-HmVsixTemp
}
