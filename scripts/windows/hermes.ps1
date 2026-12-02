# Hermes Agent 0.23.5 (NousResearch/hermes-agent@v0.23.5) — управляемая установка — Windows
#
# ЧТО СТАВИТСЯ. Настоящий Hermes апстрима, а не пакет hermes-agent с PyPI: тот заморожен на 0.19.0 (июль 2026), и
# собирать колесо из исходников апстрим запрещает. Поддерживаемая форма — дерево исходников закреплённого коммита,
# editable-установка в окружение Python 3.14 и install-stamp.json. Всё это лежит в <профиль>\.ai-driverpack\hermes:
#   hermes-agent\   исходники (без tests, evals, website, apps\desktop)
#   python\         свой Python 3.14 (python-build-standalone) — системный Python и хранилище uv не трогаются
#   venv\           окружение: зависимости ядра + anthropic, openai, mcp, google-genai, edge-tts — В ОДНОМ месте
#   config.yaml     отметка управляемой установки (версия, коммит, режим каталога Hermes)
#
# ОТКУДА. 1) Офлайн-бандл tools/build-hermes-bundle.py: %HM_REMOTE_CACHE%\hermes-bundle (докачан с Reg.ru S3 и уже
# сверен главным процессом) либо %HM_VENDOR%\hermes-bundle (вшит). Каждый взятый из него файл сверяется по SHA-256 с
# bundle-manifest.json, а сам манифест обязан быть закреплён независимо от бандла (checksums.json вшитого vendor или
# HM_HERMES_MANIFEST_SHA256; без закрепления — exit 1, см. Read-HmHermesBundle). Сети не нужно совсем.
# 2) Бандла нет или он не под эту версию — онлайн: архив ТОГО ЖЕ коммита с GitHub и зависимости по uv.lock апстрима.
#
# ЧЕГО НЕ ТРОГАЕМ. Настоящий Hermes человека. Он узнаётся ТОЛЬКО по программе (hermes-agent с исходниками Hermes,
# bin\hermes.exe, Hermes Desktop, hermes в PATH) — пустой каталог %LOCALAPPDATA%\hermes и каталог, куда прежняя версия
# установщика положила файлы Nomad, настоящим Hermes не считаются. Нашёлся — пропуск (exit 120), ни одного байта.
# Починка (HM_REPAIR=1 или «hermes» в списке) переставляет ТОЛЬКО нашу управляемую установку.
#
# КАТАЛОГ HERMES (HERMES_HOME) — обычный, %LOCALAPPDATA%\hermes: туда же пишут паки навыков и плагины, рассчитанные на
# Hermes. Если этот каталог занят живым Nomad старой раскладки — берётся <профиль>\.ai-driverpack\hermes\home.
# Файлы Nomad, оставленные там прежним установщиком (SOUL.md «ты Nomad», .no-bundled-skills, .skip_upstream_prompt),
# переносятся в .nomad-quarantine — иначе Hermes представлялся бы Nomad и остался бы без встроенных навыков.
#
# КОМАНДЫ в <профиль>\.local\bin: hermes-harness — всегда; hermes — если это имя не занято чужим настоящим Hermes
# (ярлык hermes, ведущий в Nomad, чужим Hermes не считается: он переносится в сторону). Пути в командах готовые,
# от профиля из токена, без %USERPROFILE%. Каталог дописывается в PATH пользователя и в ~/.bashrc для Git Bash.
#
# Под администратором uv, tar и python идут ДЕ-ЭЛЕВИРОВАННО (Invoke-HmDeElevatedSafe): то, что может подменить
# обычный процесс того же пользователя, под админ-токеном не исполняется, а файлы окружения принадлежат пользователю.
# Свои записи в профиль скрипт делает без хода по ссылкам (_linksafe.ps1).
# HM_DRY_RUN — только план. HM_TEST_SANDBOX=1 — профиль берётся из USERPROFILE и обязан лежать в HM_SANDBOX_DIR;
# реестр и чужие процессы в этом режиме не трогаются, осиротевшие задачи планировщика не убираются, PATH для поиска
# hermes даёт HM_TEST_FRESH_PATH, а uv — HM_TEST_UV (настоящий PATH и реестр песочница не читает). Де-элевацию
# песочница НЕ отменяет: под администратором uv, tar и python идут через неё и здесь — переменная окружения не снимает
# защиту от запуска подменяемой программы под админ-токеном.
# Коды: 0 — установлено; 121 — установлено, но часть настройки не легла; 120 — пропуск; 1 — ошибка.
$ErrorActionPreference = 'Continue'
$TEST = ($env:HM_TEST_SANDBOX -eq '1')
# Уборку осиротевших задач планировщика (_deelev.ps1 делает её при подключении) запускаем сами — после всех
# проверок «пропустить» и только вне песочницы: пропуск и dry-run не должны менять машину.
$script:HmSkipOrphanSweep = $true
. (Join-Path $PSScriptRoot '_userpath.ps1')
. (Join-Path $PSScriptRoot '_linksafe.ps1')
. (Join-Path $PSScriptRoot '_deelev.ps1')
. (Join-Path $PSScriptRoot '_verify.ps1')   # Get-HmFileSha256, Get-HmTreeSha256, Get-HmChecksumEntry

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
# HM_REPAIR — «1» (починить всё) или список id через запятую («hermes,gh»): починка одного компонента
# не переставляет соседние.
$REPAIR = ($env:HM_REPAIR -eq '1') -or ((',' + [string]$env:HM_REPAIR + ',') -match ',hermes,')

$HermesVer     = '0.23.5'
$HermesTag     = 'v0.23.5'
$HermesCommit  = 'a428f5344f777ccafe389c79d5b09384abef1437'
$HermesRepo    = 'NousResearch/hermes-agent'
$HermesCfgVer  = 54          # _config_version этой версии Hermes (в бандле — manifest.hermes.configVersion)
$PyRequest     = '3.14'
$HermesExtras  = @('all', 'anthropic', 'edge-tts')
$HermesExtraPk = @('google-genai==3.6.1', 'tenacity==9.1.4')
# Tier B — отобранные навыки из optional-skills апстрима. Тот же список, что TIER_B в tools/build-hermes-bundle.py:
# нужен здесь для онлайн-пути, когда бандла (и его оглавления навыков) нет.
$TierB = @('autonomous-ai-agents/opencode', 'autonomous-ai-agents/dynamic-workflow', 'creative/excalidraw',
           'creative/design-md', 'creative/concept-diagrams', 'devops/docker-management', 'finance/excel-author',
           'finance/pptx-author', 'mcp/fastmcp', 'mcp/mcporter', 'productivity/live-dashboard', 'research/rss-feeds',
           'research/llm-wiki', 'software-development/ast-grep', 'software-development/grill-me',
           'software-development/hermes-agent-skill-authoring', 'software-development/subagent-driven-development',
           'web-development/publish-site')
$ShimMark = 'hm-managed: hermes'

# --- Профиль ----------------------------------------------------------------------------------------------------
$userHome = Get-HmProfileRoot
if (-not $userHome) { $userHome = $env:USERPROFILE }
if ($TEST) {
    $sbx = [string]$env:HM_SANDBOX_DIR
    foreach ($name in @('USERPROFILE', 'LOCALAPPDATA', 'APPDATA')) {
        $val = [Environment]::GetEnvironmentVariable($name)
        if (-not $sbx -or -not $val -or -not (Test-HmPathInside -Path $val -Root $sbx)) {
            Write-Host "ОШИБКА: тестовый режим (HM_TEST_SANDBOX=1) разрешён только с $name внутри HM_SANDBOX_DIR — настоящий профиль не трогаю."
            exit 1
        }
    }
    $userHome = $env:USERPROFILE
    # Тот же шов, что в тестах библиотеки: опора проверки ссылок — песочный профиль, а не профиль из токена.
    function Get-HmProfileRoot { return $env:USERPROFILE }
}
$localApp = if ($env:LOCALAPPDATA) { $env:LOCALAPPDATA } else { Join-Path $userHome 'AppData\Local' }
if (-not (Test-HmPathInside -Path $localApp -Root $userHome)) { $localApp = Join-Path $userHome 'AppData\Local' }
$roaming  = if ($env:APPDATA -and (Test-HmPathInside -Path $env:APPDATA -Root $userHome)) { $env:APPDATA } else { Join-Path $userHome 'AppData\Roaming' }

$hpDir      = Join-Path $userHome '.ai-driverpack\hermes'
$venvDir    = Join-Path $hpDir 'venv'
$venvPy     = Join-Path $venvDir 'Scripts\python.exe'
$venvHermes = Join-Path $venvDir 'Scripts\hermes.exe'
$srcDir     = Join-Path $hpDir 'hermes-agent'
$pyDir      = Join-Path $hpDir 'python'
$stageDir   = Join-Path $hpDir '.stage'
$cfgFile    = Join-Path $hpDir 'config.yaml'
$binDir     = Join-Path $userHome '.local\bin'
$shimCmd    = Join-Path $binDir 'hermes-harness.cmd'
$shimSh     = Join-Path $binDir 'hermes-harness'
$hermesCmd  = Join-Path $binDir 'hermes.cmd'
$hermesSh   = Join-Path $binDir 'hermes'
$stdHome    = Join-Path $localApp 'hermes'
$isoHome    = Join-Path $hpDir 'home'
$nomadHome  = Join-Path $localApp 'nomad'
$sysRoot    = if ($env:SystemRoot) { $env:SystemRoot } else { 'C:\Windows' }
$tarExe     = Join-Path $sysRoot 'System32\tar.exe'
$curlExe    = Join-Path $sysRoot 'System32\curl.exe'
$utf8       = New-Object System.Text.UTF8Encoding($false)
$ascii      = [System.Text.Encoding]::ASCII
$warnings   = New-Object System.Collections.Generic.List[string]
$script:partial = $false   # ядро встало, но часть настройки не легла (итог 121)

function Add-HmWarn([string]$Text) { $script:warnings.Add($Text); Write-Host "  [warn] $Text" }

function Get-HmSha256Hex([byte[]]$Bytes) {
    $sha = [System.Security.Cryptography.SHA256]::Create()
    try { return ([BitConverter]::ToString($sha.ComputeHash($Bytes)) -replace '-', '').ToLower() } finally { $sha.Dispose() }
}

# Первые $Max байт файла как текст (UTF-8); '' — файла нет, это ссылка или он не прочитался.
function Get-HmFileHead([string]$Path, [int]$Max = 65536) {
    try {
        if (-not (Test-Path -LiteralPath $Path -PathType Leaf)) { return '' }
        if (Test-HmIsReparse $Path) { return '' }
        $fs = [IO.File]::Open($Path, [IO.FileMode]::Open, [IO.FileAccess]::Read, [IO.FileShare]::ReadWrite)
        try {
            $len = [int][Math]::Min([long]$Max, $fs.Length)
            $buf = New-Object byte[] $len
            [void]$fs.Read($buf, 0, $len)
            return [System.Text.Encoding]::UTF8.GetString($buf)
        } finally { $fs.Dispose() }
    } catch { return '' }
}

# Хвост файла как текст в однобайтовой кодировке: запускалка uv (.exe) хранит путь к своему python в конце файла.
function Get-HmFileTail([string]$Path, [int]$Max = 262144) {
    try {
        $fs = [IO.File]::Open($Path, [IO.FileMode]::Open, [IO.FileAccess]::Read, [IO.FileShare]::ReadWrite)
        try {
            $len = [int][Math]::Min([long]$Max, $fs.Length)
            [void]$fs.Seek(-$len, [IO.SeekOrigin]::End)
            $buf = New-Object byte[] $len
            [void]$fs.Read($buf, 0, $len)
            return [System.Text.Encoding]::GetEncoding(28591).GetString($buf)
        } finally { $fs.Dispose() }
    } catch { return '' }
}

# --- Чьё это «hermes» ---------------------------------------------------------------------------------------------
# 'ours' — наша команда (метка в тексте) или файл из нашего окружения; 'nomad' — ярлык, ведущий в Nomad (старые
# установки Nomad клали hermes рядом с nmd); 'foreign' — что-то другое, то есть настоящий Hermes человека.
function Get-HmHermesKind([string]$Path) {
    if (-not $Path) { return '' }
    try { $full = [IO.Path]::GetFullPath($Path) } catch { return 'foreign' }
    if (Test-HmPathInside -Path $full -Root $hpDir) { return 'ours' }
    if ($full -match '(?i)\\uv\\tools\\nomad-agent\\') { return 'nomad' }
    $ext = [IO.Path]::GetExtension($full).ToLower()
    $text = if ($ext -eq '.exe' -or $ext -eq '.com') { Get-HmFileTail $full } else { Get-HmFileHead $full }
    if ($text.Contains($ShimMark)) { return 'ours' }
    if ($text -match '(?i)nomad-agent|nomad_cli|[\\/]nmd(\.exe)?\b') { return 'nomad' }
    return 'foreign'
}

# PATH, который увидит новое окно терминала. В песочнице — только то, что дал тест (настоящий реестр не читаем).
function Get-HmHermesSearchPath {
    if ($TEST) { return [string]$env:HM_TEST_FRESH_PATH }
    return (Get-HmFreshShellPath)
}

# Признак программы — непустой файл: не каталог, не висячая ссылка и не пустышка от оборванной записи. Файл открывается
# только на чтение (ничего не исполняется); длина берётся по открытому файлу — у ссылки это длина её цели.
function Test-HmHermesRunnable([string]$Path) {
    try {
        if (-not $Path -or -not (Test-Path -LiteralPath $Path -PathType Leaf)) { return $false }
        $probe = [IO.File]::Open($Path, [IO.FileMode]::Open, [IO.FileAccess]::Read, ([IO.FileShare]::ReadWrite -bor [IO.FileShare]::Delete))
        try { return ($probe.Length -gt 0) } finally { $probe.Dispose() }
    } catch { return $false }
}

# Настоящий Hermes человека: описание находки или ''. Только программа, которая запускается, — не каталог данных.
# Раньше хватало пустого каталога hermes_cli или любого непустого файла в hermes_runtime\app\resources: такой остаток
# давал «Hermes уже стоит» (exit 120), и поставить Hermes было нечем. Теперь нужен запускаемый артефакт — тот же набор,
# что смотрит Electron (src/main.js, hasHermesInstallation).
function Find-HmRealHermes {
    foreach ($root in @((Join-Path $stdHome 'hermes-agent'), (Join-Path $userHome '.hermes\hermes-agent'))) {
        if (Test-Path -LiteralPath (Join-Path $root 'nomad_cli') -PathType Container) { continue }
        foreach ($venv in @('venv\Scripts', '.venv\Scripts')) {
            $scripts = Join-Path $root $venv
            $exe = Join-Path $scripts 'hermes.exe'
            if (Test-HmHermesRunnable $exe) { return $exe }
            if (Test-HmHermesRunnable (Join-Path $scripts 'python.exe')) {
                foreach ($module in @('hermes_cli\main.py', 'hermes_cli\__main__.py')) {
                    $entry = Join-Path $root $module
                    if (Test-HmHermesRunnable $entry) { return $entry }
                }
            }
        }
    }
    foreach ($f in @((Join-Path $stdHome 'bin\hermes.exe'), (Join-Path $stdHome 'bin\hermes.cmd'),
                     (Join-Path $userHome '.hermes\bin\hermes.exe'),
                     (Join-Path $stdHome 'Hermes.exe'),
                     (Join-Path $localApp 'hermes_runtime\app\Hermes.exe'),
                     (Join-Path $localApp 'Programs\Hermes\Hermes.exe'),
                     (Join-Path $localApp 'Programs\hermes-desktop\Hermes.exe'))) {
        if (Test-HmHermesRunnable $f) {
            if ((Get-HmHermesKind $f) -eq 'nomad') { continue }
            return $f
        }
    }
    if (-not $TEST -and $env:ProgramFiles) {
        $pf = Join-Path $env:ProgramFiles 'Hermes\Hermes.exe'
        if (Test-HmHermesRunnable $pf) { return $pf }
    }
    # У MSIX исполняемый файл лежит в InstallLocation зарегистрированного пакета.
    if (-not $TEST -and (Get-Command Get-AppxPackage -ErrorAction SilentlyContinue)) {
        foreach ($pkg in (Get-AppxPackage -Name '*hermes*' -ErrorAction SilentlyContinue)) {
            if (-not $pkg.InstallLocation) { continue }
            foreach ($rel in @('Hermes.exe', 'app\Hermes.exe')) {
                $exe = Join-Path $pkg.InstallLocation $rel
                if (Test-HmHermesRunnable $exe) { return $exe }
            }
        }
    }
    $onPath = Find-HmOnPath -Name 'hermes' -PathText (Get-HmHermesSearchPath)
    if ($onPath -and (Test-HmHermesRunnable $onPath) -and (Get-HmHermesKind $onPath) -eq 'foreign') { return $onPath }
    return ''
}

# Каталог %LOCALAPPDATA%\hermes занят живым Nomad старой раскладки (Nomad до 0.21.7 жил там, если рядом лежит его
# клон, а своего каталога %LOCALAPPDATA%\nomad нет) — делить один каталог с ним нельзя.
function Test-HmNomadLegacyHome {
    $fork = (Test-Path -LiteralPath (Join-Path $stdHome 'nomad-agent')) -or
            (Test-Path -LiteralPath (Join-Path $stdHome 'hermes-agent\nomad_cli') -PathType Container)
    return ($fork -and -not (Test-Path -LiteralPath $nomadHome))
}

function Get-HmMarkerValue([string]$Key) {
    $m = [regex]::Match((Get-HmFileHead $cfgFile 8192), '(?m)^' + [regex]::Escape($Key) + ':\s*"?([^"\r\n]+?)"?\s*$')
    if ($m.Success) { return $m.Groups[1].Value }
    return ''
}

function Test-HmOursComplete {
    return ((Test-Path -LiteralPath $venvHermes -PathType Leaf) -and -not (Test-HmIsReparse $venvHermes) -and
            ((Get-Item -LiteralPath $venvHermes).Length -gt 0) -and (Test-Path -LiteralPath $cfgFile -PathType Leaf) -and
            (Test-Path -LiteralPath (Join-Path $srcDir 'pyproject.toml') -PathType Leaf) -and
            (Test-Path -LiteralPath $shimCmd -PathType Leaf) -and (Test-Path -LiteralPath $shimSh -PathType Leaf) -and
            ((Get-HmMarkerValue 'version') -eq $HermesVer))
}

# --- Бандл ------------------------------------------------------------------------------------------------------
function Find-HmHermesBundle {
    $cands = New-Object System.Collections.Generic.List[string]
    if ($env:HM_REMOTE_CACHE)   { $cands.Add((Join-Path $env:HM_REMOTE_CACHE 'hermes-bundle')); $cands.Add($env:HM_REMOTE_CACHE) }
    if ($env:HM_VENDOR)         { $cands.Add((Join-Path $env:HM_VENDOR 'hermes-bundle')) }
    if ($env:HM_VENDOR_BUNDLED) { $cands.Add((Join-Path $env:HM_VENDOR_BUNDLED 'hermes-bundle')) }
    if (-not $TEST) {
        try { $cands.Add((Join-Path (Split-Path -Parent (Split-Path -Parent $PSScriptRoot)) 'vendor\hermes-bundle')) } catch { }
    }
    foreach ($c in $cands) {
        if ($c -and (Test-Path -LiteralPath (Join-Path $c 'bundle-manifest.json') -PathType Leaf)) { return $c }
    }
    return ''
}

function Stop-HmHermesManifestMismatch([string]$Source, [string]$Want, [string]$Got) {
    Write-Host "БЕЗОПАСНОСТЬ: НЕ СОВПАЛ SHA-256 манифеста бандла Hermes (bundle-manifest.json, сверка с $Source) — бандл подменён или повреждён. Установка Hermes остановлена."
    Write-Host "  ожидалось: $Want"
    Write-Host "  получено:  $Got"
    exit 1
}

# Прочитать и принять манифест бандла. Возвращает объект { Dir; Manifest; Files; Platform; Offline; Why } или $null
# (бандла нет). Несовпадение манифеста с закреплением — остановка (exit 1): подменённому бандлу замену в сети не ищем.
# Манифест обязан быть закреплён НЕЗАВИСИМО от самого бандла — тот же порядок, что read_bundle в scripts/macos/hermes.sh:
# SHA-256 в checksums.json вшитого vendor (HM_VENDOR_BUNDLED, иначе HM_VENDOR — в lite главный процесс кладёт туда копию
# вшитого checksums.json) под ключом hermes-bundle/bundle-manifest.json или прежним bundle-manifest.json (его пишет
# tools/build-hermes-bundle.py --update-checksums) и/или переменная HM_HERMES_MANIFEST_SHA256. Любое закрепление,
# которое есть, обязано совпасть; checksums.json внутри самого бандла закреплением не считается (бандл подтверждал бы
# сам себя). Незакреплённый манифест — остановка (exit 1), как у OpenClaw: раньше бандл, который подтверждает сам себя,
# принимался, и подменённый целиком бандл (манифест вместе с файлами) проходил сверку. Исключение — только песочница
# теста (HM_TEST_SANDBOX=1, профиль уже проверен внутри HM_SANDBOX_DIR): бандл внутри HM_SANDBOX_DIR или явное
# HM_HERMES_ALLOW_UNPINNED=1.
function Read-HmHermesBundle {
    $dir = Find-HmHermesBundle
    if (-not $dir) { return $null }
    $mpath = Join-Path $dir 'bundle-manifest.json'
    $got = ''
    try {
        if (Find-HmLinkOnPath -Path $mpath -Anchor ([IO.Path]::GetPathRoot($mpath))) { throw "linked bundle manifest: $mpath" }
        $manifestBytes = [IO.File]::ReadAllBytes($mpath)
        $got = Get-HmSha256Hex $manifestBytes
    } catch { $got = '' }
    if (-not $got) {
        Write-Host "БЕЗОПАСНОСТЬ: не удалось прочитать манифест бандла Hermes ($mpath). Установка Hermes остановлена."
        exit 1
    }
    $pinned = $false
    $envPin = ([string]$env:HM_HERMES_MANIFEST_SHA256).Trim().ToLower()
    if ($envPin) {
        if ($envPin -ne $got) { Stop-HmHermesManifestMismatch 'HM_HERMES_MANIFEST_SHA256' $envPin $got }
        $pinned = $true
    }
    $auth = if ($env:HM_VENDOR_BUNDLED) { [string]$env:HM_VENDOR_BUNDLED } else { [string]$env:HM_VENDOR }
    foreach ($chkDir in @([string]$env:HM_VENDOR_BUNDLED, [string]$env:HM_VENDOR)) {
        if (-not $chkDir) { continue }
        $chk = Join-Path $chkDir 'checksums.json'
        if ((Test-HmIsReparse $chk) -or (Find-HmLinkOnPath -Path $chk -Anchor ([IO.Path]::GetPathRoot($chk)))) {
            throw "Hermes: linked checksum index: $chk"
        }
        if (-not (Test-Path -LiteralPath $chk -PathType Leaf)) { continue }
        foreach ($key in @('hermes-bundle/bundle-manifest.json', 'bundle-manifest.json')) {
            $entry = Get-HmChecksumEntry -ChkPath $chk -Name $key
            if (-not $entry) { continue }
            if ($entry.sha256 -ne $got) {
                # Прежний ключ без каталога могли занять манифестом OpenClaw — такой чужой записью не считается подменой.
                $oc = Join-Path $chkDir 'openclaw-bundle\bundle-manifest.json'
                $ocSha = ''
                if ($key -eq 'bundle-manifest.json' -and (Test-Path -LiteralPath $oc -PathType Leaf) -and -not (Test-HmIsReparse $oc)) {
                    try { $ocSha = Get-HmFileSha256 -Path $oc } catch { $ocSha = '' }
                }
                if ($ocSha -and $ocSha -eq $entry.sha256) { continue }
                Stop-HmHermesManifestMismatch $chk $entry.sha256 $got
            }
            if ($chkDir -ne $auth) { continue }
            if (-not (Test-HmPathInside -Path $chkDir -Root $dir)) { $pinned = $true }
        }
    }
    if ($pinned) {
        Write-Host "  Целостность подтверждена (SHA-256, независимое закрепление): bundle-manifest.json"
    } elseif ($TEST -and (($env:HM_HERMES_ALLOW_UNPINNED -eq '1') -or ($sbx -and (Test-HmPathInside -Path $dir -Root $sbx)))) {
        Write-Host "  [песочница] манифест бандла Hermes не закреплён — принимаю его только в тестовой песочнице (HM_TEST_SANDBOX): файлы бандла сверяю с самим манифестом."
    } else {
        Write-Host "БЕЗОПАСНОСТЬ: манифест офлайн-бандла Hermes ($mpath) не закреплён независимой суммой SHA-256 (нет записи hermes-bundle/bundle-manifest.json в checksums.json вшитого vendor и нет HM_HERMES_MANIFEST_SHA256) — бандлу, который подтверждает сам себя, не доверяю. Установка Hermes остановлена."
        Write-Host "  Что делать: скачай установщик заново; если повторится — пришли журнал установки в бота поддержки."
        exit 1
    }
    $m = $null
    try { $m = $utf8.GetString($manifestBytes).TrimStart([char]0xFEFF) | ConvertFrom-Json -ErrorAction Stop } catch { $m = $null }
    $res = [pscustomobject]@{ Dir = $dir; Manifest = $m; Files = @{}; Platform = $null; Offline = $false; Why = '' }
    if (-not $m -or $m.kind -ne 'hermes-bundle' -or [int]$m.schema -ne 1) { $res.Why = 'манифест не читается или другого формата'; return $res }
    if ([string]$m.hermes.version -ne $HermesVer -or [string]$m.hermes.commit -ne $HermesCommit) {
        $res.Why = "бандл собран под Hermes $($m.hermes.version) ($([string]$m.hermes.commit)), а скрипт ставит $HermesVer"
        $res.Manifest = $null
        return $res
    }
    foreach ($p in $m.files.PSObject.Properties) { $res.Files[$p.Name] = $p.Value }
    $plat = $m.platforms.win32
    $res.Platform = $plat
    if (-not $plat) { $res.Why = 'в бандле нет набора под Windows' }
    elseif (-not $plat.complete -or -not $m.source) { $res.Why = 'бандл собран без исходников или без колёс (режим --skills-only / --skip-wheels)' }
    else { $res.Offline = $true }
    return $res
}

# Байты файла бандла, сверенные с манифестом. Несовпадение — исключение с понятным текстом.
function Get-HmBundleBytes($Bundle, [string]$Rel) {
    $want = $Bundle.Files[$Rel]
    if (-not $want) { throw "файла нет в манифесте бандла: $Rel" }
    $bytes = [IO.File]::ReadAllBytes((Join-Path $Bundle.Dir ($Rel -replace '/', '\')))
    if ((Get-HmSha256Hex $bytes) -ne [string]$want.sha256) { throw "БЕЗОПАСНОСТЬ: не совпал SHA-256 файла бандла: $Rel" }
    return ,$bytes
}

# --- Запуск программ от имени пользователя ------------------------------------------------------------------------
$isElev = (Test-HmAdmin)
# Под администратором — ВСЕГДА де-элевированно (задача планировщика, запасной путь — токен оболочки; вывод программы в
# журнале ~/.hamidun-setup\deelev\<метка>.log, путь печатает строка «[де-элевация]»), в песочнице тоже: HM_TEST_SANDBOX
# и HM_TEST_UV задаёт окружение, и обход по ним запустил бы выбранную ими программу под админ-токеном. Без прав — напрямую.
function Invoke-HmUserStep {
    param([Parameter(Mandatory = $true)][string]$Exe, [Parameter(Mandatory = $true)][string[]]$Arguments,
          [Parameter(Mandatory = $true)][string]$Label, [int]$TimeoutSec = 900)
    if ($isElev) {
        $r = Invoke-HmDeElevatedSafe -Exe $Exe -Arguments $Arguments -Label $Label -TimeoutSec $TimeoutSec
        if ($null -ne $r -and $r.Gate -eq 'medium' -and $r.Code -eq 0) { return $true }
        $why = if ($null -eq $r) { 'де-элевация не вернула результата' }
               elseif ($r.Gate -eq 'medium') { "завершился с кодом $($r.Code)" }
               else { "запуск от имени пользователя не удался (Gate=$($r.Gate)$(if ($r.ShellReason) { ': ' + $r.ShellReason }))" }
        Write-Host "  ${Label}: $why"
        return $false
    }
    & $Exe @Arguments 2>&1 | ForEach-Object { Write-Host ('  ' + [string]$_) }
    $code = $LASTEXITCODE
    if ($code -eq 0) { return $true }
    Write-Host "  ${Label}: завершился с кодом $code"
    return $false
}

function Find-HmUvExe {
    foreach ($c in @((Join-Path $localApp 'Programs\uv\uv.exe'), (Join-Path $userHome '.local\bin\uv.exe'))) {
        if (Test-Path -LiteralPath $c -PathType Leaf) { return $c }
    }
    if ($TEST -and $env:HM_TEST_UV -and (Test-Path -LiteralPath $env:HM_TEST_UV -PathType Leaf)) { return $env:HM_TEST_UV }
    if (-not $TEST) {
        $cmd = Get-Command uv.exe -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
        if ($cmd -and $cmd.Source) { return $cmd.Source }
    }
    return $null
}

function Test-HmHermesNetwork {
    foreach ($timeoutMs in @(3000, 6000)) {
        foreach ($h in @('github.com', 'pypi.org')) {
            try {
                $tcp = New-Object Net.Sockets.TcpClient
                $iar = $tcp.BeginConnect($h, 443, $null, $null)
                $ok  = $iar.AsyncWaitHandle.WaitOne($timeoutMs, $false)
                if ($ok -and $tcp.Connected) { $tcp.Close(); return $true }
                $tcp.Close()
            } catch { }
        }
    }
    return $false
}

# --- Запись в профиль без хода по ссылкам -------------------------------------------------------------------------
# Каталог закрепляется один раз, файлы кладутся переносом по имени. $Files — список @{ Name; Bytes }.
function Write-HmFilesInDir([string]$Dir, $Files) {
    $pin = Open-HmPinnedDir -Dir $Dir -Anchor (Get-HmTrustAnchor -Path $Dir)
    try {
        foreach ($f in $Files) { Write-HmFileSafe -Path (Join-Path $Dir $f.Name) -Bytes $f.Bytes -ClearReadOnly }
    } finally { $pin.Stream.Dispose() }
}

function Remove-HmOwnTree([string]$Path) {
    if (-not (Test-Path -LiteralPath $Path) -and -not (Test-HmIsReparse $Path)) { return }
    Remove-HmTreeNoFollow -Path $Path -Anchor (Get-HmTrustAnchor -Path $hpDir)
}

# --- Процессы и реестр запусков -----------------------------------------------------------------------------------
function Get-HmProcessesUnder([string]$Root) {
    $out = New-Object System.Collections.Generic.List[object]
    try {
        $rootFull = [IO.Path]::GetFullPath($Root).TrimEnd('\') + '\'
        foreach ($p in (Get-CimInstance -ClassName Win32_Process -ErrorAction Stop)) {
            $exe = [string]$p.ExecutablePath
            if ($exe -and $exe.StartsWith($rootFull, [StringComparison]::OrdinalIgnoreCase)) { $out.Add($p) }
        }
    } catch { }
    return ,$out.ToArray()
}

# Остановить процессы НАШЕЙ управляемой установки (окружение и свой Python в .ai-driverpack\hermes): пока жив хоть
# один, Windows не даёт заменить hermes.exe («[WinError 5] Отказано в доступе») и переустановка срывается.
# Чужие процессы (настоящий Hermes, Nomad) сюда не попадают — отбор идёт по пути программы. $true — никого не осталось.
function Stop-HmOwnHermesProcesses {
    $procs = Get-HmProcessesUnder $hpDir
    if ($procs.Count -eq 0) { return $true }
    $list = ($procs | ForEach-Object { "$($_.Name) (PID $($_.ProcessId))" }) -join ', '
    Write-Host "Останавливаю работающий Hermes этой установки, иначе его файлы не заменить: $list"
    foreach ($p in $procs) { try { Stop-Process -Id ([int]$p.ProcessId) -Force -ErrorAction Stop } catch { } }
    for ($i = 0; $i -lt 20; $i++) {
        Start-Sleep -Milliseconds 500
        if ((Get-HmProcessesUnder $hpDir).Count -eq 0) { return $true }
    }
    return $false
}

# Жив ли процесс из записи реестра запусков: тот же PID и то же время старта (иначе PID уже у другой программы).
function Test-HmLedgerEntryAlive($Entry) {
    $procId = 0
    try { $procId = [int]$Entry.pid } catch { return $false }
    if ($procId -le 0) { return $false }
    $proc = Get-Process -Id $procId -ErrorAction SilentlyContinue
    if (-not $proc) { return $false }
    try {
        if ($null -ne $Entry.create_time) {
            $born = ($proc.StartTime.ToUniversalTime() - [DateTime]'1970-01-01').TotalSeconds
            return ([Math]::Abs($born - [double]$Entry.create_time) -lt 3)
        }
    } catch { }
    return $true
}

# spawn-ledger.json — список фоновых процессов Hermes (PID, время старта, порт). После аварийного завершения в нём
# остаются мёртвые PID, и Hermes Desktop 45 секунд стучится в порт, который никто не слушает («Timed out connecting to
# Hermes backend»). Убираем файл, только если ни один процесс из него не жив.
function Clear-HmStaleSpawnLedger([string]$HomeDir) {
    $ledger = Join-Path $HomeDir 'spawn-ledger.json'
    if (-not (Test-Path -LiteralPath $ledger -PathType Leaf)) { return }
    if (Test-HmIsReparse $ledger) { Write-Host "  Реестр запусков Hermes ($ledger) — ссылка, не трогаю."; return }
    $entries = $null
    try {
        $text = [IO.File]::ReadAllText($ledger, [System.Text.Encoding]::UTF8)
        if ($text.Trim()) { $entries = @($text | ConvertFrom-Json) } else { $entries = @() }
    } catch { Write-Host "  Реестр запусков Hermes не читается — оставляю как есть (Hermes сам отложит его в сторону)."; return }
    $alive = @($entries | Where-Object { Test-HmLedgerEntryAlive $_ })
    if ($alive.Count -gt 0) {
        Write-Host "  В реестре запусков Hermes есть живые процессы ($($alive.Count)) — реестр оставляю."
        return
    }
    try {
        $anchor = Get-HmTrustAnchor -Path $HomeDir
        Remove-HmTreeNoFollow -Path $ledger -Anchor $anchor
        $lock = $ledger + '.lock'
        if (Test-Path -LiteralPath $lock -PathType Leaf) { Remove-HmTreeNoFollow -Path $lock -Anchor $anchor }
        Write-Host "  Убран устаревший реестр запусков Hermes (spawn-ledger.json): записанных в нём процессов уже нет."
    } catch { Add-HmWarn "устаревший реестр запусков Hermes не убран: $($_.Exception.Message)" }
}

# --- Файлы Nomad в каталоге Hermes --------------------------------------------------------------------------------
# Прежняя версия установщика раскладывала Nomad в %LOCALAPPDATA%\hermes, хотя сам Nomad читает %LOCALAPPDATA%\nomad.
# Hermes эти файлы читает всерьёз: SOUL.md велит называться Nomad, .no-bundled-skills выключает встроенные навыки,
# .skip_upstream_prompt — системный промпт. Переносим в сторону (не удаляем) только то, что опознано как файлы Nomad.
function Move-HmNomadPollutionAside([string]$HomeDir) {
    if (-not (Test-Path -LiteralPath $HomeDir -PathType Container)) { return }
    $found = New-Object System.Collections.Generic.List[string]
    $soul = Get-HmFileHead (Join-Path $HomeDir 'SOUL.md')
    if ($soul -match 'Nomad by NomadNet|Never identify as "Hermes"') { $found.Add('SOUL.md') }
    $cfg = Get-HmFileHead (Join-Path $HomeDir 'config.yaml')
    if ($cfg -match '# >>> nomad-cloud|hamidun-billing|cp\.nomadnet\.ai|(?m)^\s*provider:\s*hamidun\s*$') { $found.Add('config.yaml') }
    if ((Get-HmFileHead (Join-Path $HomeDir 'distribution.yaml')) -match '(?i)nomad') { $found.Add('distribution.yaml') }
    foreach ($rel in @('skins\nomad.yaml', 'profiles\nomad', 'desktop-plugins\nomad', 'plugins\nomad')) {
        if (Test-Path -LiteralPath (Join-Path $HomeDir $rel)) { $found.Add($rel) }
    }
    if ($found.Count -eq 0) { return }
    # Отметки-выключатели сами по себе ни о чём не говорят; рядом с файлами Nomad — это его отметки.
    foreach ($rel in @('.no-bundled-skills', '.skip_upstream_prompt')) {
        if (Test-Path -LiteralPath (Join-Path $HomeDir $rel) -PathType Leaf) { $found.Add($rel) }
    }
    $stamp = (Get-Date).ToString('yyyyMMdd-HHmmss')
    $qRoot = Join-Path $HomeDir ('.nomad-quarantine\' + $stamp)
    $moved = New-Object System.Collections.Generic.List[string]
    $pin = $null
    try {
        $pin = Open-HmPinnedDir -Dir $HomeDir -Anchor (Get-HmTrustAnchor -Path $HomeDir)
        foreach ($rel in $found) {
            $from = Join-Path $HomeDir $rel
            if (Test-HmIsReparse $from) { Add-HmWarn "файл Nomad в каталоге Hermes — ссылка, не трогаю: $rel"; continue }
            $to = Join-Path $qRoot $rel
            try {
                [void](New-HmUserDir -Path (Split-Path -Parent $to))
                if (Test-Path -LiteralPath $from -PathType Container) { [IO.Directory]::Move($from, $to) } else { [IO.File]::Move($from, $to) }
                $moved.Add($rel)
            } catch { Add-HmWarn "файл Nomad в каталоге Hermes не перенесён ($rel): $($_.Exception.Message)" }
        }
    } catch { Add-HmWarn "каталог Hermes не прошёл проверку на ссылки, файлы Nomad в нём не трогаю: $($_.Exception.Message)" }
    finally { if ($pin) { $pin.Stream.Dispose() } }
    if ($moved.Count -gt 0) {
        Write-Host "В каталоге Hermes лежали файлы Nomad от прежней версии установщика: $($moved -join ', ')."
        Write-Host "  Они перенесены в $qRoot — с ними Hermes представлялся бы Nomad и работал бы без встроенных навыков."
        Write-Host "  Сам Nomad читает свой каталог ($nomadHome); если ключ Nomad Cloud был записан в перенесённый config.yaml — впиши его заново на экране готовности."
    }
}

# --- Навыки -------------------------------------------------------------------------------------------------------
# Список навыков к раскладке: @{ Path; Sha; Tier; Files = @(@{ Rel; Bytes }) }. Из бандла (каждый файл сверен с манифестом)
# либо из установленного дерева исходников (онлайн-путь): Tier A — весь каталог skills, Tier B — список $TierB.
function Get-HmSkillPlan($Bundle) {
    $plan = New-Object System.Collections.Generic.List[object]
    if ($Bundle -and $Bundle.Manifest -and $Bundle.Manifest.skills) {
        foreach ($it in $Bundle.Manifest.skills.items) {
            $prefix = 'skills/' + [string]$it.path + '/'
            $files = New-Object System.Collections.Generic.List[object]
            foreach ($rel in $Bundle.Files.Keys) {
                if ($rel.StartsWith($prefix, [StringComparison]::Ordinal)) {
                    $files.Add(@{ Rel = $rel.Substring($prefix.Length); Bytes = (Get-HmBundleBytes $Bundle $rel) })
                }
            }
            if ($files.Count -ne [int]$it.files) { throw "навык $($it.path): в бандле $($files.Count) файлов, а в оглавлении $($it.files)" }
            $plan.Add(@{ Path = [string]$it.path; Sha = [string]$it.sha256; Tier = [string]$it.tier; Files = $files.ToArray() })
        }
        return ,$plan.ToArray()
    }
    $roots = New-Object System.Collections.Generic.List[object]
    $bundled = Join-Path $srcDir 'skills'
    if (Test-Path -LiteralPath $bundled -PathType Container) {
        foreach ($md in (Get-ChildItem -LiteralPath $bundled -Recurse -File -Filter 'SKILL.md' -Force)) {
            $dir = $md.Directory.FullName
            $roots.Add(@{ Dir = $dir; Path = $dir.Substring($bundled.Length).TrimStart('\').Replace('\', '/'); Tier = 'A' })
        }
    }
    foreach ($rel in $TierB) {
        $dir = Join-Path $srcDir ('optional-skills\' + ($rel -replace '/', '\'))
        if (Test-Path -LiteralPath (Join-Path $dir 'SKILL.md') -PathType Leaf) { $roots.Add(@{ Dir = $dir; Path = $rel; Tier = 'B' }) }
    }
    foreach ($r in $roots) {
        $files = New-Object System.Collections.Generic.List[object]
        foreach ($f in (Get-ChildItem -LiteralPath $r.Dir -Recurse -File -Force)) {
            $files.Add(@{ Rel = $f.FullName.Substring($r.Dir.Length).TrimStart('\').Replace('\', '/'); Bytes = [IO.File]::ReadAllBytes($f.FullName) })
        }
        $plan.Add(@{ Path = $r.Path; Sha = (Get-HmTreeSha256 $r.Dir); Tier = $r.Tier; Files = $files.ToArray() })
    }
    return ,$plan.ToArray()
}

function Write-HmSkillTree([string]$Dest, $Files) {
    $byDir = @{}
    foreach ($f in $Files) {
        $rel = [string]$f.Rel
        $sub = ''
        $name = $rel
        $cut = $rel.LastIndexOf('/')
        if ($cut -ge 0) { $sub = $rel.Substring(0, $cut); $name = $rel.Substring($cut + 1) }
        if (-not $byDir.ContainsKey($sub)) { $byDir[$sub] = New-Object System.Collections.Generic.List[object] }
        $byDir[$sub].Add(@{ Name = $name; Bytes = $f.Bytes })
    }
    foreach ($sub in ($byDir.Keys | Sort-Object)) {
        $dir = if ($sub) { Join-Path $Dest ($sub -replace '/', '\') } else { $Dest }
        Write-HmFilesInDir $dir $byDir[$sub]
    }
}

# Путь навыка, файла навыка или описания категории (из оглавления бандла либо из дерева исходников) — только «имя/имя…»
# через прямую косую черту. Отказ: пусто, абсолютный путь, буква диска или поток NTFS (двоеточие), обратная косая черта,
# управляющие символы, звенья «..», «.» и пустые (a//b, «/» на конце). Тот же список, что skill_rel_ok в hermes.sh, плюс
# правило Windows: звено с точкой или пробелом на конце (Windows их отбрасывает, и «.. » стало бы «..»).
function Test-HmSkillRelPath([string]$Rel) {
    if (-not $Rel -or $Rel.StartsWith('/') -or $Rel.Contains('\') -or $Rel.Contains(':')) { return $false }
    foreach ($ch in $Rel.ToCharArray()) { if ([char]::IsControl($ch)) { return $false } }
    foreach ($part in $Rel.Split('/')) {
        if (-not $part -or $part -eq '.' -or $part -eq '..') { return $false }
        $last = $part[$part.Length - 1]
        if ($last -eq [char]'.' -or [char]::IsWhiteSpace($last)) { return $false }
    }
    return $true
}

# $Path лежит строго внутри $Root (с ним не совпадает) — по полному пути, после разбора «..» и «.» (Test-HmPathInside).
function Test-HmPathStrictlyInside([string]$Path, [string]$Root) {
    return ((Test-HmPathInside -Path $Path -Root $Root) -and -not (Test-HmPathInside -Path $Root -Root $Path))
}

# Каталог навыка из плана — строго внутри каталога навыков, и каждый его файл — строго внутри каталога навыка.
# '' — путь годен; иначе — первый недопустимый путь (его покажем человеку).
function Get-HmSkillPathProblem([string]$SkillsDir, $Skill) {
    $p = [string]$Skill.Path
    if (-not (Test-HmSkillRelPath $p)) { return $p }
    $dest = Join-Path $SkillsDir ($p -replace '/', '\')
    if (-not (Test-HmPathStrictlyInside -Path $dest -Root $SkillsDir)) { return $p }
    foreach ($f in $Skill.Files) {
        $rel = [string]$f.Rel
        if (-not (Test-HmSkillRelPath $rel)) { return "$p/$rel" }
        if (-not (Test-HmPathStrictlyInside -Path (Join-Path $dest ($rel -replace '/', '\')) -Root $dest)) { return "$p/$rel" }
    }
    return ''
}

# Разложить навыки в $HomeDir\skills, ничего чужого не перезаписывая:
#   нет навыка            — кладём;
#   лежит такой же        — ничего;
#   лежит наш нетронутый  — обновляем (в .hamidun-skills.json записан хеш того, что мы клали, и он совпал);
#   лежит другой          — оставляем: его правил человек или поставил сам Hermes;
#   мы клали, человек удалил — не возвращаем (кроме починки).
# Навык, который уже есть в ~/.claude\skills, не дублируем: Hermes берёт его оттуда через skills.external_dirs.
function Install-HmHermesSkills($Bundle, [string]$HomeDir) {
    $skillsDir = Join-Path $HomeDir 'skills'
    $recFile = Join-Path $skillsDir '.hamidun-skills.json'
    $claudeSkills = Join-Path $userHome '.claude\skills'
    $rec = @{}
    try {
        $recText = Get-HmFileHead $recFile 1048576
        if ($recText) { foreach ($p in ($recText | ConvertFrom-Json).skills.PSObject.Properties) { $rec[$p.Name] = [string]$p.Value } }
    } catch { $rec = @{} }
    $plan = Get-HmSkillPlan $Bundle
    if ($plan.Count -eq 0) { Add-HmWarn 'навыки не найдены ни в бандле, ни в исходниках — раскладывать нечего'; return }
    [void](New-HmUserDir -Path $skillsDir)
    $n = @{ new = 0; same = 0; upd = 0; kept = 0; ext = 0; gone = 0; fail = 0 }
    foreach ($s in $plan) {
        try {
            # Путь навыка и каждого его файла — только внутри каталога навыков: «..», абсолютный путь, буква диска или
            # обратная косая черта (оглавление подменённого бандла) увели бы запись в чужие папки профиля.
            $bad = Get-HmSkillPathProblem $skillsDir $s
            if ($bad) { $n.fail++; Add-HmWarn "навык с недопустимым путём «$bad» — не раскладываю"; continue }
            $dest = Join-Path $skillsDir (([string]$s.Path) -replace '/', '\')
            $leaf = (([string]$s.Path) -split '/')[-1]
            if (Test-Path -LiteralPath (Join-Path (Join-Path $claudeSkills $leaf) 'SKILL.md') -PathType Leaf) { $n.ext++; continue }
            # Навык-ссылка или навык за ссылкой (папка категории — junction): это твоё устройство, сквозь ссылку не пишу.
            if ((Test-HmIsReparse $dest) -or (Find-HmLinkOnPath -Path $dest -Anchor $skillsDir)) { $n.kept++; continue }
            if (-not (Test-Path -LiteralPath $dest)) {
                if ($rec.ContainsKey($s.Path) -and -not $REPAIR) { $n.gone++; continue }
                Write-HmSkillTree $dest $s.Files
                $rec[$s.Path] = $s.Sha; $n.new++
                continue
            }
            $cur = Get-HmTreeSha256 $dest
            if ($cur -eq $s.Sha) { $rec[$s.Path] = $s.Sha; $n.same++; continue }
            if ($rec.ContainsKey($s.Path) -and $rec[$s.Path] -eq $cur) {
                Remove-HmTreeNoFollow -Path $dest -Anchor (Get-HmTrustAnchor -Path $skillsDir)
                Write-HmSkillTree $dest $s.Files
                $rec[$s.Path] = $s.Sha; $n.upd++
                continue
            }
            $n.kept++
        } catch { $n.fail++; Add-HmWarn "навык $($s.Path) не разложен: $($_.Exception.Message)" }
    }
    # Описания категорий (DESCRIPTION.md): только если такого файла ещё нет. Пути — те же правила, что у навыков.
    if ($Bundle -and $Bundle.Manifest -and $Bundle.Manifest.skills) {
        foreach ($rel in $Bundle.Manifest.skills.categoryFiles) {
            $to = if (Test-HmSkillRelPath ([string]$rel)) { Join-Path $skillsDir (([string]$rel) -replace '/', '\') } else { '' }
            if (-not $to -or -not (Test-HmPathStrictlyInside -Path $to -Root $skillsDir)) {
                Add-HmWarn "описание категории навыков с недопустимым путём «$rel» — не кладу"
                continue
            }
            if (-not (Test-Path -LiteralPath $to)) {
                try { Write-HmUserFile -Path $to -Bytes (Get-HmBundleBytes $Bundle ('skills/' + [string]$rel)) } catch { }
            }
        }
    }
    $lines = ($rec.Keys | Sort-Object | ForEach-Object { '    "' + $_ + '": "' + $rec[$_] + '"' }) -join ",`n"
    $json = "{`n  `"version`": 1,`n  `"hermes`": `"$HermesVer`",`n  `"skills`": {`n$lines`n  }`n}`n"
    try { Write-HmUserFile -Path $recFile -Bytes ($utf8.GetBytes($json)) -ClearReadOnly } catch { Add-HmWarn "список разложенных навыков не записан: $($_.Exception.Message)" }
    Write-Host "Навыки Hermes ($($plan.Count): Tier A + Tier B) → ${skillsDir}: новых $($n.new), обновлено $($n.upd), уже на месте $($n.same), оставлено твоих $($n.kept), берётся из ~/.claude\skills $($n.ext), удалённых тобой не возвращаю $($n.gone)$(if ($n.fail) { ", не легло $($n.fail)" })."
    if ($n.fail) { $script:partial = $true }
}

# --- Настройки ----------------------------------------------------------------------------------------------------
function Get-HmHermesConfigText([int]$CfgVer, [bool]$WithClaudeSkills) {
    $l = New-Object System.Collections.Generic.List[string]
    $l.Add("# Hermes Agent config - seeded by Hamidun Setup (AI DriverPack) for Hermes $HermesVer.")
    $l.Add('# This file is yours: the installer writes it only when it does not exist and never overwrites it.')
    $l.Add('# Change a value:   hermes config set <section.key> <value>      Full reference: cli-config.yaml.example')
    $l.Add("_config_version: $CfgVer")
    $l.Add('')
    $l.Add('model:')
    $l.Add('  # DeepSeek answers from Russia without a VPN. Get a key at https://platform.deepseek.com/ and put it')
    $l.Add('  # into the .env file next to this config:    DEEPSEEK_API_KEY=sk-...')
    $l.Add('  # The stock first-run choice, Nous Portal, is behind Cloudflare and returns HTTP 403 on many RU networks.')
    $l.Add('  # Other providers: "openrouter", "anthropic", "gemini", "kimi-coding", "custom" (any OpenAI-compatible URL).')
    $l.Add('  # Switch any time:   hermes model')
    $l.Add('  provider: "deepseek"')
    $l.Add('  default: "deepseek-flash"')
    $l.Add('')
    $l.Add('tts:')
    $l.Add('  # Free Microsoft Edge voices, no key. Russian: ru-RU-SvetlanaNeural (female), ru-RU-DmitryNeural (male).')
    $l.Add('  provider: "edge"')
    $l.Add('  edge:')
    $l.Add('    voice: "ru-RU-SvetlanaNeural"')
    $l.Add('')
    if ($WithClaudeSkills) {
        $l.Add('skills:')
        $l.Add('  # Read-only extra skill folders: Claude Code skills are visible to Hermes without copying them.')
        $l.Add('  external_dirs:')
        $l.Add('    - ~/.claude/skills')
        $l.Add('')
    }
    $l.Add('# Local ports of THIS agent - Hermes defaults. Nomad, when installed by Hamidun Setup, is moved to')
    $l.Add('# 9120 / 8652, so both agents can run side by side.')
    $l.Add('#   dashboard:   hermes dashboard   ->  http://127.0.0.1:9119      (other port: hermes dashboard --port N)')
    $l.Add('#   API server:  the key below      ->  http://127.0.0.1:8642/v1')
    $l.Add('platforms:')
    $l.Add('  api_server:')
    $l.Add('    extra:')
    $l.Add('      port: 8642')
    return (($l -join "`n") + "`n")
}

# В существующий config.yaml человека дописывается ТОЛЬКО блок навыков Claude Code — и только когда в файле нет ни
# упоминания ~/.claude/skills, ни ключа skills: верхнего уровня (вклеить список в чужой блок текстом надёжно нельзя).
function Add-HmClaudeSkillsToConfig([string]$CfgPath) {
    if (Test-HmIsReparse $CfgPath) { Add-HmWarn 'config.yaml Hermes — ссылка: общие навыки Claude Code в него не вписаны'; return }
    $bytes = [IO.File]::ReadAllBytes($CfgPath)
    $text = $utf8.GetString($bytes)
    if ($text -match '\.claude[\\/]skills') { return }
    if ($text -match '(?m)^skills:') {
        Write-Host "  В твоём config.yaml Hermes уже есть раздел skills: — чтобы Hermes видел навыки Claude Code, добавь в него строку:  external_dirs: [~/.claude/skills]"
        return
    }
    $nl = if ($text.Contains("`r`n")) { "`r`n" } else { "`n" }
    $block = $nl + '# >>> hamidun-setup: Claude Code skills shared with Hermes (read-only) >>>' + $nl +
             'skills:' + $nl + '  external_dirs:' + $nl + '    - ~/.claude/skills' + $nl + '# <<< hamidun-setup <<<' + $nl
    if ($text.Length -gt 0 -and -not $text.EndsWith("`n")) { $block = $nl + $block }
    Write-HmUserFile -Path $CfgPath -Bytes ($utf8.GetBytes($text + $block))
    Write-Host "  В config.yaml Hermes дописан блок skills.external_dirs: навыки из ~/.claude\skills теперь видны Hermes."
}

function Set-HmHermesConfig([string]$HomeDir, [int]$CfgVer) {
    $cfg = Join-Path $HomeDir 'config.yaml'
    $hasClaude = Test-Path -LiteralPath (Join-Path $userHome '.claude\skills') -PathType Container
    try {
        if (-not (Test-Path -LiteralPath $cfg) -and -not (Test-HmIsReparse $cfg)) {
            Write-HmUserFile -Path $cfg -Bytes ($ascii.GetBytes((Get-HmHermesConfigText $CfgVer $hasClaude)))
            Write-Host "Настройки Hermes: $cfg (провайдер DeepSeek, русский голос Edge ru-RU-SvetlanaNeural, порты 9119 / 8642$(if ($hasClaude) { ', навыки Claude Code подключены' }))."
        } else {
            Write-Host "Настройки Hermes ($cfg) уже есть — оставляю как есть."
            if ($hasClaude) { Add-HmClaudeSkillsToConfig $cfg }
        }
        $envFile = Join-Path $HomeDir '.env'
        if (-not (Test-Path -LiteralPath $envFile) -and -not (Test-HmIsReparse $envFile)) {
            $envText = "# Hermes Agent secrets (API keys): one KEY=value per line. Seeded by Hamidun Setup, never overwritten.`n" +
                       "# DeepSeek works from Russia without a VPN - get a key at https://platform.deepseek.com/`n" +
                       "# DEEPSEEK_API_KEY=`n"
            Write-HmUserFile -Path $envFile -Bytes ($ascii.GetBytes($envText))
        }
    } catch { $script:partial = $true; Add-HmWarn "настройки Hermes не записаны: $($_.Exception.Message)" }
}

# --- Команды ------------------------------------------------------------------------------------------------------
function ConvertTo-HmShQuoted([string]$Text) { return "'" + $Text.Replace('\', '/').Replace("'", "'\''") + "'" }

# Текст .cmd. Путь профиля бывает с кириллицей: cmd читает файл в кодовой странице консоли, поэтому при не-ASCII
# пути файл пишется в UTF-8, а команда на время своей работы переключает страницу на 65001 и возвращает прежнюю.
function Get-HmCmdShimBytes([string]$HomeDir, [string]$Exe) {
    $h = $HomeDir.Replace('%', '%%')
    $e = $Exe.Replace('%', '%%')
    $plain = -not (($h + $e) -match '[^\x20-\x7E]')
    $l = New-Object System.Collections.Generic.List[string]
    $l.Add('@echo off')
    $l.Add("rem Hermes Agent $HermesVer (Hamidun Setup, AI DriverPack). $ShimMark")
    $l.Add('setlocal')
    if (-not $plain) {
        $l.Add('for /f "tokens=2 delims=:" %%c in (''"%SystemRoot%\System32\chcp.com"'') do set "HM_CP=%%c"')
        $l.Add('set "HM_CP=%HM_CP: =%"')
        $l.Add('set "HM_CP=%HM_CP:.=%"')
        $l.Add('"%SystemRoot%\System32\chcp.com" 65001 >nul')
    }
    $l.Add("set `"HERMES_HOME=$h`"")
    $l.Add("`"$e`" %*")
    if ($plain) {
        $l.Add('exit /b %ERRORLEVEL%')
        return ,$ascii.GetBytes((($l -join "`r`n") + "`r`n"))
    }
    $l.Add('set "HM_RC=%ERRORLEVEL%"')
    $l.Add('if defined HM_CP "%SystemRoot%\System32\chcp.com" %HM_CP% >nul')
    $l.Add('exit /b %HM_RC%')
    return ,$utf8.GetBytes((($l -join "`r`n") + "`r`n"))
}

# Git Bash: путь готовый, вида C:/Users/... — MSYS не переписывает его ни в переменной окружения, ни в пути запуска.
function Get-HmShShimBytes([string]$HomeDir, [string]$Exe) {
    $t = "#!/usr/bin/env sh`n" +
         "# Hermes Agent $HermesVer (Hamidun Setup, AI DriverPack). $ShimMark`n" +
         "HERMES_HOME=$(ConvertTo-HmShQuoted $HomeDir)`n" +
         "export HERMES_HOME`n" +
         "exec $(ConvertTo-HmShQuoted $Exe) `"`$@`"`n"
    return ,$utf8.GetBytes($t)
}

# Можно ли занять имя hermes. Возвращает @{ Ok; Why }. Чужой настоящий Hermes в PATH — нельзя. Ярлык hermes рядом с
# нашими командами, ведущий в Nomad, чужим Hermes не является: переносится в сторону под другим именем.
function Resolve-HmHermesName {
    $onPath = Find-HmOnPath -Name 'hermes' -PathText (Get-HmHermesSearchPath)
    if ($onPath -and (Get-HmHermesKind $onPath) -eq 'foreign') {
        return @{ Ok = $false; Why = "команда hermes уже ведёт в другой Hermes ($onPath)" }
    }
    $stamp = (Get-Date).ToString('yyyyMMdd-HHmmss')
    foreach ($name in @('hermes.exe', 'hermes.com', 'hermes.bat', 'hermes.cmd', 'hermes')) {
        $p = Join-Path $binDir $name
        if (-not (Test-Path -LiteralPath $p) -and -not (Test-HmIsReparse $p)) { continue }
        # Ссылка (symlink) на этом имени: цель читать незачем — по записи о ссылке видно, куда она ведёт.
        $kind = 'foreign'
        if (Test-HmIsReparse $p) {
            try { $t = [string](Get-Item -LiteralPath $p -Force).Target; if ($t -match '(?i)nomad-agent|[\\/]nmd(\.exe)?$') { $kind = 'nomad' } } catch { }
        } else { $kind = Get-HmHermesKind $p }
        if ($kind -eq 'ours') { continue }
        if ($kind -eq 'nomad') {
            try {
                $pin = Open-HmPinnedDir -Dir $binDir -Anchor (Get-HmTrustAnchor -Path $binDir)
                try { [IO.File]::Move($p, (Join-Path $binDir ("$name.nomad-alias-$stamp.bak"))) } finally { $pin.Stream.Dispose() }
                Write-Host "  Ярлык $name в $binDir вёл в Nomad, а не в Hermes — переименован в $name.nomad-alias-$stamp.bak. Nomad запускается командой nmd."
            } catch { return @{ Ok = $false; Why = "ярлык $name, ведущий в Nomad, не удалось перенести ($($_.Exception.Message))" } }
            continue
        }
        return @{ Ok = $false; Why = "в $binDir уже лежит чужой файл $name" }
    }
    return @{ Ok = $true; Why = '' }
}

# ~/.bashrc для Git Bash: строка PATH с той же меткой, что на macOS (её знает и удаление). Git Bash — оболочка входа:
# читает ~/.bash_profile (или ~/.bash_login, ~/.profile), а ~/.bashrc — только если тот его подключает.
function Add-HmGitBashPath {
    $line = 'export PATH="$HOME/.local/bin:$PATH"'
    $mark = '# HAMIDUN_LOCAL_BIN'
    $addTo = {
        param([string]$Path, [string]$Prefix)
        if (Test-HmIsReparse $Path) { Write-Host "  $Path — ссылка: строку PATH в него не дописываю. Добавь сам: $line"; return }
        $text = ''
        if (Test-Path -LiteralPath $Path -PathType Leaf) { $text = $utf8.GetString([IO.File]::ReadAllBytes($Path)) }
        if ($text.Contains('HAMIDUN_LOCAL_BIN')) { return }
        if ($text.Length -gt 0 -and -not $text.EndsWith("`n")) { $text += "`n" }
        $text += $Prefix + "`n$mark - Hamidun Setup commands (hermes, nmd, claude) in PATH`n$line`n"
        Write-HmUserFile -Path $Path -Bytes ($utf8.GetBytes($text))
    }
    try {
        $rc = Join-Path $userHome '.bashrc'
        & $addTo $rc ''
        $login = @('.bash_profile', '.bash_login', '.profile') | ForEach-Object { Join-Path $userHome $_ } |
            Where-Object { Test-Path -LiteralPath $_ -PathType Leaf } | Select-Object -First 1
        if ($login) { & $addTo $login '' }
        else {
            # Файла входа нет: создаём ~/.bash_profile, который подключает ~/.bashrc (то же сделал бы сам Git Bash, но с предупреждением).
            $bp = Join-Path $userHome '.bash_profile'
            if (-not (Test-HmIsReparse $bp)) {
                Write-HmUserFile -Path $bp -Bytes ($utf8.GetBytes("# Created by Hamidun Setup: Git Bash is a login shell and reads this file, not ~/.bashrc.`ntest -f ~/.bashrc && . ~/.bashrc`n"))
            }
        }
    } catch { Add-HmWarn "строка PATH для Git Bash не дописана: $($_.Exception.Message)" }
}

function Add-HmHermesUserPath {
    if ($TEST) { Write-Host "  [песочница] PATH пользователя в реестре не трогаю (HM_TEST_SANDBOX)."; return }
    [void](Add-HmUserPath $binDir)
}

# ==================================================================================================================
# 1. Что уже стоит
# ==================================================================================================================
$realHermes   = Find-HmRealHermes
$oursPresent  = (Test-Path -LiteralPath $venvDir) -or (Test-Path -LiteralPath $srcDir)
$oursComplete = Test-HmOursComplete
$homeMode     = if (Test-HmNomadLegacyHome) { 'isolated' } else { 'standard' }
$hermesHome   = if ($homeMode -eq 'isolated') { $isoHome } else { $stdHome }

if ($DRY) {
    $b = Read-HmHermesBundle
    $src = if ($b -and $b.Offline) { "офлайн-бандл $($b.Dir)" } elseif ($b) { "онлайн ($($b.Why))" } else { 'онлайн (бандла нет)' }
    if ($realHermes -and -not $oursPresent) {
        Write-Host "  [dry-run] На компьютере уже стоит Hermes ($realHermes) — установка была бы пропущена, он остался бы без изменений."
    } elseif ($oursComplete -and -not $REPAIR) {
        Write-Host "  [dry-run] Hermes $HermesVer этой установки уже развёрнут в $hpDir — повторно не ставился бы (починка — HM_REPAIR)."
    } else {
        Write-Host "  [dry-run] WOULD: поставить Hermes $HermesVer ($HermesRepo@$HermesTag) в $hpDir (исходники hermes-agent, свой Python $PyRequest, окружение venv); источник — $src"
        Write-Host "  [dry-run] WOULD: каталог Hermes (HERMES_HOME) — $hermesHome$(if ($homeMode -eq 'isolated') { ' (обычный каталог занят Nomad старой раскладки)' }); настройки config.yaml — только если их ещё нет: DeepSeek, голос ru-RU-SvetlanaNeural, порты 9119 / 8642"
        Write-Host "  [dry-run] WOULD: разложить навыки Tier A (44) + Tier B (18) в $hermesHome\skills, не перезаписывая изменённые тобой; подключить ~/.claude\skills, если он есть"
        Write-Host "  [dry-run] WOULD: команды hermes-harness.cmd / hermes-harness$(if (-not $realHermes) { ' и hermes.cmd / hermes' }) в $binDir, каталог — в PATH пользователя и в ~/.bashrc (Git Bash)"
    }
    exit 0
}

if ($realHermes -and -not $oursPresent) {
    Write-Host "Hermes уже установлен на этом компьютере ($realHermes) — существующая установка сохранена без изменений. Пропускаю."
    exit 120
}
if ($oursComplete -and -not $REPAIR) {
    Add-HmHermesUserPath
    Write-Host "Hermes $HermesVer уже развёрнут в $hpDir — пропускаю (переустановка — кнопкой «Переустановить»)."
    exit 120
}
if ($oursPresent -and (Get-HmMarkerValue 'version') -and (Get-HmMarkerValue 'version') -ne $HermesVer) {
    Write-Host "В $hpDir стоит Hermes $(Get-HmMarkerValue 'version') — обновляю до $HermesVer."
}

# 32-разрядная Windows: готовых сборок Python 3.14 и зависимостей под неё нет ни в бандле, ни у апстрима.
$cpu = if ($env:PROCESSOR_ARCHITEW6432) { $env:PROCESSOR_ARCHITEW6432 } else { [string]$env:PROCESSOR_ARCHITECTURE }
if ($cpu -eq 'x86') {
    Write-Host "Hermes не ставится на 32-разрядную Windows: под неё нет готовых сборок Python $PyRequest и библиотек. Пропускаю."
    exit 120
}
if ($cpu -eq 'ARM64') { Write-Host "  Windows на ARM: Hermes ставится в x64-сборке, она работает через встроенную эмуляцию." }

# ==================================================================================================================
# 2. Источник и инструменты
# ==================================================================================================================
$bundle = Read-HmHermesBundle
$offline = [bool]($bundle -and $bundle.Offline)
if ($bundle -and -not $offline) { Write-Host "Офлайн-бандл Hermes ($($bundle.Dir)) для установки не годится: $($bundle.Why). Ставлю из сети." }
if (-not $bundle) { Write-Host "Офлайн-бандла Hermes в этой сборке нет — ставлю из сети." }
$cfgVer = if ($bundle -and $bundle.Manifest) { [int]$bundle.Manifest.hermes.configVersion } else { $HermesCfgVer }

$uvExe = Find-HmUvExe
if (-not $uvExe) {
    Write-Host "ОШИБКА: uv не найден (%LOCALAPPDATA%\Programs\uv, ~/.local\bin, PATH) — сначала установи компонент «uv», затем нажми «Повторить»."
    exit 1
}
Write-Host "uv: $uvExe"
if (-not (Test-Path -LiteralPath $tarExe -PathType Leaf)) {
    Write-Host "ОШИБКА: в системе нет tar.exe ($tarExe) — он есть в Windows 10 версии 1803 и новее. Обнови Windows и нажми «Повторить»."
    exit 1
}
if (-not $offline -and -not (Test-HmHermesNetwork)) {
    Write-Host "Hermes ставится из интернета (исходники и библиотеки, ~250 МБ), а сеть недоступна. Поставь позже при подключении к интернету. Пропускаю."
    exit 120
}

if (-not $TEST) {
    try {
        $orphans = @(Remove-HmOrphanTasks)
        if ($orphans.Count -gt 0) { Write-Host ("Планировщик: убраны осиротевшие задачи прерванных установок (" + $orphans.Count + ")") }
    } catch { }
}

# ==================================================================================================================
# 3. Освободить место: процессы, реестр запусков, прежнее окружение
# ==================================================================================================================
try {
    [void](New-HmUserDir -Path $hpDir)
    [void](New-HmUserDir -Path $binDir)
} catch {
    Write-Host "ОШИБКА: не удалось подготовить каталоги Hermes ($($_.Exception.Message))."
    exit 1
}
if (-not (Stop-HmOwnHermesProcesses)) {
    Write-Host "ОШИБКА: Hermes этой установки всё ещё работает и держит свои файлы — закрой окна с Hermes (или перезагрузи компьютер) и нажми «Повторить»."
    exit 1
}
Clear-HmStaleSpawnLedger $hermesHome
foreach ($old in @($venvDir, $srcDir, $pyDir, $stageDir)) {
    if (-not (Test-Path -LiteralPath $old) -and -not (Test-HmIsReparse $old)) { continue }
    Write-Host "Убираю прежнее: $old"
    $gone = $false
    for ($try = 1; $try -le 2 -and -not $gone; $try++) {
        try { Remove-HmOwnTree $old; $gone = $true }
        catch {
            if ($try -eq 2) {
                Write-Host "ОШИБКА: не удалось убрать $old ($($_.Exception.Message)). Файл занят: закрой программы, которые используют Hermes (терминалы, редактор), или перезагрузи компьютер — и нажми «Повторить»."
                exit 1
            }
            Start-Sleep -Seconds 2
        }
    }
}

# ==================================================================================================================
# 4. Исходники, Python, окружение
# ==================================================================================================================
$srcTar = Join-Path $stageDir 'src.tar.gz'
$pyTar  = Join-Path $stageDir 'python.tar.gz'
$reqTxt = Join-Path $stageDir 'requirements.txt'
$whlDir = Join-Path $stageDir 'wheels'
$havePy = $false
try { [void](New-HmUserDir -Path $stageDir) } catch { Write-Host "ОШИБКА: не удалось создать рабочий каталог $stageDir ($($_.Exception.Message))."; exit 1 }

if ($offline) {
    # Файлы бандла перекладываются в профиль: кэш докачки закрыт для обычных процессов, а uv и tar идут от имени
    # пользователя. Каждый файл сверяется с манифестом в момент чтения.
    Write-Host "Ставлю Hermes $HermesVer из офлайн-бандла: $($bundle.Dir)"
    try {
        $plat = $bundle.Platform
        $stage = New-Object System.Collections.Generic.List[object]
        $stage.Add(@{ Name = 'src.tar.gz'; Bytes = (Get-HmBundleBytes $bundle ([string]$bundle.Manifest.source.archive)) })
        $stage.Add(@{ Name = 'requirements.txt'; Bytes = (Get-HmBundleBytes $bundle ([string]$plat.requirements)) })
        if ($plat.python) { $stage.Add(@{ Name = 'python.tar.gz'; Bytes = (Get-HmBundleBytes $bundle ([string]$plat.python.archive)) }); $havePy = $true }
        Write-HmFilesInDir $stageDir $stage
        $stage = $null
        Write-Host "  Проверяю и перекладываю колёса ($([int]$plat.wheelCount))..."
        $pin = Open-HmPinnedDir -Dir $whlDir -Anchor (Get-HmTrustAnchor -Path $whlDir)
        try {
            foreach ($w in $plat.wheels) {
                $rel = [string]$w.file
                Write-HmFileSafe -Path (Join-Path $whlDir ([IO.Path]::GetFileName($rel))) -Bytes (Get-HmBundleBytes $bundle $rel) -ClearReadOnly
            }
        } finally { $pin.Stream.Dispose() }
    } catch {
        Write-Host "ОШИБКА: офлайн-бандл Hermes не прошёл проверку или не скопировался ($($_.Exception.Message)). Установка Hermes остановлена."
        Write-Host "  Что делать: нажми «Повторить»; если повторится — скачай установщик заново."
        exit 1
    }
} else {
    $url = "https://github.com/$HermesRepo/archive/$HermesCommit.tar.gz"
    Write-Host "Скачиваю исходники Hermes $HermesVer (коммит $($HermesCommit.Substring(0, 12)), ~100 МБ)..."
    if (-not (Test-Path -LiteralPath $curlExe -PathType Leaf)) {
        Write-Host "ОШИБКА: в системе нет curl.exe ($curlExe) — он есть в Windows 10 версии 1803 и новее."
        exit 1
    }
    if (-not (Invoke-HmUserStep -Exe $curlExe -Arguments @('-fL', '--retry', '3', '--connect-timeout', '20', '--max-time', '900', '-o', $srcTar, $url) -Label 'hermes-src-download')) {
        Write-Host "ОШИБКА: исходники Hermes не скачались с GitHub. Проверь интернет и нажми «Повторить»."
        exit 1
    }
}

Write-Host "Распаковываю исходники в $srcDir"
if ($offline) {
    $tarArgs = @('-xzf', $srcTar, '-C', $hpDir)
} else {
    # Архив GitHub: корень hermes-agent-<коммит>, внутри лишнее (тесты, сайт, исходники настольного приложения).
    try { [void](New-HmUserDir -Path $srcDir) } catch { Write-Host "ОШИБКА: не удалось создать $srcDir ($($_.Exception.Message))."; exit 1 }
    $ghRoot = "hermes-agent-$HermesCommit"
    $tarArgs = @('-xzf', $srcTar, '-C', $srcDir, '--strip-components=1', "--exclude=$ghRoot/tests", "--exclude=$ghRoot/evals",
                 "--exclude=$ghRoot/website", "--exclude=$ghRoot/apps/desktop")
}
if (-not (Invoke-HmUserStep -Exe $tarExe -Arguments $tarArgs -Label 'hermes-src-unpack')) {
    Write-Host "ОШИБКА: исходники Hermes не распаковались. Проверь свободное место на диске и нажми «Повторить»."
    exit 1
}
foreach ($must in @('pyproject.toml', 'hermes_cli\main.py', 'skills')) {
    if (-not (Test-Path -LiteralPath (Join-Path $srcDir $must))) {
        Write-Host "ОШИБКА: после распаковки в исходниках Hermes нет $must — архив неполный. Нажми «Повторить»."
        exit 1
    }
}
if (-not $offline) {
    # Дерево без .git Hermes считает запечатанным и версию берёт из install-stamp.json (в бандле он уже внутри архива).
    $stampJson = "{`n  `"schemaVersion`": 2,`n  `"commit`": `"$HermesCommit`",`n  `"commitDate`": null,`n  `"branch`": null,`n" +
                 "  `"builtAt`": `"$((Get-Date).ToUniversalTime().ToString('yyyy-MM-ddTHH:mm:ss+00:00'))`",`n  `"dirty`": false,`n  `"source`": `"build`",`n" +
                 "  `"distribution`": `"hamidun-setup`",`n  `"updateMechanism`": `"external`",`n  `"baseVersion`": `"$HermesVer`",`n" +
                 "  `"displayVersion`": `"$HermesVer`",`n  `"distance`": 0,`n  `"payload`": `"bootstrap`",`n  `"tag`": null`n}`n"
    try { Write-HmUserFile -Path (Join-Path $srcDir 'install-stamp.json') -Bytes ($ascii.GetBytes($stampJson)) -ClearReadOnly }
    catch { Write-Host "ОШИБКА: не записан install-stamp.json ($($_.Exception.Message))."; exit 1 }
}

$pyExe = ''
if ($havePy) {
    Write-Host "Распаковываю свой Python $PyRequest в $pyDir"
    if (-not (Invoke-HmUserStep -Exe $tarExe -Arguments @('-xzf', $pyTar, '-C', $hpDir) -Label 'hermes-python-unpack')) {
        Write-Host "ОШИБКА: Python из бандла не распаковался. Проверь свободное место на диске и нажми «Повторить»."
        exit 1
    }
    $pyExe = Join-Path $hpDir (([string]$bundle.Platform.python.exe) -replace '/', '\')
    if (-not (Test-Path -LiteralPath $pyExe -PathType Leaf)) {
        Write-Host "ОШИБКА: после распаковки нет $pyExe — Python из бандла неполный."
        exit 1
    }
}

Write-Host "Создаю окружение Python ${PyRequest}: $venvDir"
$venvArgs = @('venv', '--no-config', '--no-project', '--python', $(if ($pyExe) { $pyExe } else { $PyRequest }), $venvDir)
if (-not (Invoke-HmUserStep -Exe $uvExe -Arguments $venvArgs -Label 'hermes-uv-venv')) {
    Write-Host "ОШИБКА: uv не создал окружение $venvDir — Hermes не установлен.$(if (-not $pyExe) { ' uv докачивает Python ' + $PyRequest + ' из интернета: проверь сеть.' }) Нажми «Повторить»."
    exit 1
}

if ($offline) {
    Write-Host "Устанавливаю библиотеки из бандла (без сети, с проверкой SHA-256 каждого колеса)..."
    $depArgs = @('pip', 'install', '--python', $venvPy, '--no-config', '--no-cache', '--offline', '--no-index', '--no-deps',
                 '--require-hashes', '--find-links', $whlDir, '-r', $reqTxt)
    if (-not (Invoke-HmUserStep -Exe $uvExe -Arguments $depArgs -Label 'hermes-uv-deps')) {
        Write-Host "ОШИБКА: uv не установил библиотеки Hermes из бандла. Нажми «Повторить»; если повторится — пришли журнал установки в бота поддержки."
        exit 1
    }
    $edArgs = @('pip', 'install', '--python', $venvPy, '--no-config', '--no-cache', '--offline', '--no-index', '--no-deps',
                '--no-build-isolation', '-e', $srcDir)
} else {
    # Тот же набор, что проверил апстрим: зависимости берутся из его uv.lock (версии и SHA-256), а не «что свежее на PyPI».
    Write-Host "Устанавливаю библиотеки по uv.lock апстрима (PyPI, нужен интернет)..."
    $expArgs = @('export', '--no-config', '--project', $srcDir, '--frozen', '--no-dev', '--no-emit-project', '--format', 'requirements-txt', '-o', $reqTxt)
    foreach ($x in $HermesExtras) { $expArgs += @('--extra', $x) }
    if (-not (Invoke-HmUserStep -Exe $uvExe -Arguments $expArgs -Label 'hermes-uv-export')) {
        Write-Host "ОШИБКА: не удалось прочитать uv.lock из исходников Hermes. Нажми «Повторить»."
        exit 1
    }
    # --no-deps обязателен: список из uv.lock уже полный, а без флага uv решает зависимости заново и упирается в
    # отступление самого апстрима (browser-harness просит pillow 12.3.0, lock закрепляет 13.0.0) — «No solution found».
    if (-not (Invoke-HmUserStep -Exe $uvExe -Arguments @('pip', 'install', '--python', $venvPy, '--no-config', '--only-binary', ':all:', '--no-deps', '--require-hashes', '-r', $reqTxt) -Label 'hermes-uv-deps')) {
        Write-Host "ОШИБКА: uv не установил библиотеки Hermes. Проверь интернет и нажми «Повторить»."
        exit 1
    }
    if (-not (Invoke-HmUserStep -Exe $uvExe -Arguments (@('pip', 'install', '--python', $venvPy, '--no-config', '--only-binary', ':all:') + $HermesExtraPk) -Label 'hermes-uv-extra')) {
        Add-HmWarn "дополнительные библиотеки ($($HermesExtraPk -join ', ')) не установились — Hermes работает и без них"
        $script:partial = $true
    }
    $edArgs = @('pip', 'install', '--python', $venvPy, '--no-config', '--no-deps', '-e', $srcDir)
}
Write-Host "Подключаю исходники Hermes к окружению (editable)..."
if (-not (Invoke-HmUserStep -Exe $uvExe -Arguments $edArgs -Label 'hermes-uv-editable')) {
    Write-Host "ОШИБКА: uv не подключил исходники Hermes к окружению. Нажми «Повторить»; если повторится — пришли журнал установки в бота поддержки."
    exit 1
}
if (-not (Test-HmHermesRunnable $venvHermes)) {
    Write-Host "ОШИБКА: uv отчитался об успехе, но $venvHermes не появился — установка Hermes не подтверждена."
    exit 1
}
# Проверка делом: провайдеры лежат в ТОМ ЖЕ окружении, из которого запускается hermes. Раньше пакет anthropic попадал
# в соседнее окружение, и Hermes отвечал «The 'anthropic' package is required for the Anthropic provider».
if (-not (Invoke-HmUserStep -Exe $venvPy -Arguments @('-I', '-c', 'import hermes_cli, openai, anthropic, mcp, edge_tts') -Label 'hermes-import-check' -TimeoutSec 180)) {
    Write-Host "ОШИБКА: в окружении Hermes не импортируются его библиотеки (hermes_cli, openai, anthropic, mcp, edge_tts) — установка не подтверждена. Нажми «Повторить»."
    exit 1
}
Write-Host "  Окружение проверено: hermes_cli, openai, anthropic, mcp, edge_tts импортируются из $venvDir"
try { Remove-HmOwnTree $stageDir } catch { Add-HmWarn "рабочий каталог $stageDir не убран: $($_.Exception.Message)" }

# ==================================================================================================================
# 5. Каталог Hermes: файлы Nomad в сторону, навыки, настройки
# ==================================================================================================================
try { [void](New-HmUserDir -Path $hermesHome) }
catch {
    Write-Host "ОШИБКА: каталог Hermes ($hermesHome) не прошёл проверку на ссылки ($($_.Exception.Message)). Убери ссылку (junction) на этом пути и нажми «Повторить»."
    exit 1
}
if ($homeMode -eq 'isolated') {
    Write-Host "Обычный каталог Hermes ($stdHome) занят Nomad старой раскладки — Hermes получает свой каталог: $hermesHome"
} else {
    Move-HmNomadPollutionAside $hermesHome
}
try { Install-HmHermesSkills $bundle $hermesHome } catch { $script:partial = $true; Add-HmWarn "навыки Hermes не разложены: $($_.Exception.Message)" }
Set-HmHermesConfig $hermesHome $cfgVer

# ==================================================================================================================
# 6. Отметка установки и команды
# ==================================================================================================================
try {
    # Прежняя версия держала в этом файле профиль Hermes 0.19 — там могли остаться настройки человека: сохраняем копию.
    if ((Test-Path -LiteralPath $cfgFile -PathType Leaf) -and -not (Test-HmIsReparse $cfgFile)) {
        $oldCfg = Get-HmFileHead $cfgFile 1048576
        $bak = $cfgFile + '.legacy.bak'
        if ($oldCfg -and ($oldCfg -notmatch 'managed install marker') -and -not (Test-Path -LiteralPath $bak)) {
            Write-HmUserFile -Path $bak -Bytes ([IO.File]::ReadAllBytes($cfgFile))
        }
    }
    $marker = "# Hermes Agent (Hamidun Setup, AI DriverPack) - managed install marker. Rewritten by the installer.`n" +
              "# Hermes itself reads its config from HERMES_HOME (see hermes_home_mode), not from this file.`n" +
              "profile: managed-driverpack`n" +
              "version: `"$HermesVer`"`n" +
              "commit: `"$HermesCommit`"`n" +
              "source: `"$(if ($offline) { 'bundle' } else { 'online' })`"`n" +
              "python: `"$PyRequest`"`n" +
              "hermes_home_mode: `"$homeMode`"`n"
    Write-HmUserFile -Path $cfgFile -Bytes ($ascii.GetBytes($marker)) -ClearReadOnly
    Write-HmUserFile -Path $shimCmd -Bytes (Get-HmCmdShimBytes $hermesHome $venvHermes) -ClearReadOnly
    Write-HmUserFile -Path $shimSh -Bytes (Get-HmShShimBytes $hermesHome $venvHermes) -ClearReadOnly
} catch {
    Write-Host "ОШИБКА: не удалось записать отметку установки или команду hermes-harness ($($_.Exception.Message))."
    exit 1
}
$exposed = 'hermes-harness'
$nameCheck = if ($realHermes) { @{ Ok = $false; Why = "на компьютере стоит другой Hermes ($realHermes)" } } else { Resolve-HmHermesName }
if ($nameCheck.Ok) {
    try {
        Write-HmUserFile -Path $hermesCmd -Bytes (Get-HmCmdShimBytes $hermesHome $venvHermes) -ClearReadOnly
        Write-HmUserFile -Path $hermesSh -Bytes (Get-HmShShimBytes $hermesHome $venvHermes) -ClearReadOnly
        $exposed = 'hermes и hermes-harness'
    } catch { $script:partial = $true; Add-HmWarn "команда hermes не записана: $($_.Exception.Message) (hermes-harness работает)" }
} else {
    Write-Host "  Имя hermes не занимаю: $($nameCheck.Why). Этот Hermes запускается командой hermes-harness."
}
Add-HmHermesUserPath
Add-HmGitBashPath

# ==================================================================================================================
# 7. Итог — по диску
# ==================================================================================================================
if (-not (Test-HmHermesRunnable $venvHermes)) {
    Write-Host "ОШИБКА: файл команды Hermes отсутствует или пуст: $venvHermes"
    exit 1
}
foreach ($must in @($cfgFile, $shimCmd, $shimSh, (Join-Path $srcDir 'pyproject.toml'))) {
    if (-not (Test-Path -LiteralPath $must -PathType Leaf)) {
        Write-Host "ОШИБКА: после установки нет файла $must — установка Hermes не подтверждена."
        exit 1
    }
}
Write-Host "Hermes $HermesVer установлен: команды $exposed (окружение $venvDir, каталог Hermes $hermesHome). Открой НОВОЕ окно терминала."
Write-Host "  Дальше: впиши ключ DeepSeek в $hermesHome\.env (DEEPSEEK_API_KEY=...) или выбери другую нейросеть командой: hermes model"
if ($script:partial -or $warnings.Count -gt 0) {
    Write-Host "Hermes установлен, но часть настройки не легла: $($warnings -join '; ')"
    exit 121
}
exit 0
