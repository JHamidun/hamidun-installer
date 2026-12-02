# OpenClaw 2026.11.12 (openclaw/openclaw: CLI + Gateway, npm-пакет openclaw) + адаптированные скиллы Hermes — Windows
# 1. Уже есть openclaw (в npm-префиксе пользователя или в PATH) и починка (HM_REPAIR) не запрошена — сам пакет не
#    трогаем (exit 120); недостающие скиллы и настройки при этом досоздаются.
# 2. Нужен Node.js ">=24.16.0 <25 || >=26.1.0" (компонент Node.js LTS) — иначе понятная ошибка, exit 1.
# 3. Офлайн-набор (HM_REMOTE_CACHE или HM_VENDOR, папка openclaw-bundle: npm-cache.tar, skills, SHA256SUMS,
#    bundle-manifest.json). npm-кеш едет ОДНИМ файлом npm-cache.tar: имена блобов кеша — по 124 знака на шестом уровне
#    вложенности, и тысячи таких файлов под путём установщика не укладываются в 260 знаков Windows (MAX_PATH).
#    SHA-256 файла сверяется со списком SHA256SUMS (fail-closed: не совпал — exit 1), файл потоком копируется в
#    рабочую папку пользователя <профиль>\.ai-driverpack\openclaw\c-<8 знаков> (npm пишет в кеш даже офлайн, а
#    докачанный набор лежит в папке администратора), распаковывается системным tar.exe и ставится командой
#    npm install -g openclaw@2026.11.12 --offline --cache <распакованный кеш>. До запуска npm архив самого пакета в
#    распакованном кеше сверяется с закреплённой здесь суммой sha512 из реестра npm. Под администратором и tar, и
#    npm идут ДЕ-ЭЛЕВИРОВАННО, от имени пользователя (Invoke-HmAsShellUser); npm — строго через npm.cmd.
#    Набор с кешем каталогом (npm-cache\, сборка с --cache-layout dir) тоже принимается: там каждый файл сверяется
#    по SHA256SUMS. Набора нет или офлайн не вышло (нет tar.exe, путь слишком длинный) — онлайн-установка той же
#    закреплённой версии из реестра npm; подмена набора — не «нет сети»: exit 1 без онлайн-попытки.
# 4. Скиллы из набора (Hermes → формат OpenClaw, tools/convert-hermes-to-openclaw-skills.py) кладутся в
#    <профиль>\.openclaw\skills\<категория>\<имя> БЕЗ перезаписи: каталог скилла уже есть или скилл с таким именем уже
#    лежит где-то в skills — оставляем как есть. При починке обновляются только скиллы, которые ставил этот установщик
#    (список — <профиль>\.ai-driverpack\owned\openclaw-skills) и которые человек не менял.
# 5. <профиль>\.openclaw\openclaw.json создаётся, только если его нет: Gateway слушает только этот компьютер
#    (loopback). Существующий файл не читается и не правится.
# 6. Итог — по диску: openclaw.cmd и openclaw (Git Bash) в npm-префиксе, версия пакета 2026.11.12, префикс в PATH
#    пользователя (cmd, PowerShell и Git Bash берут его оттуда).
# Тест: HM_TEST_SANDBOX=1 — профиль берётся из USERPROFILE и только внутри HM_SANDBOX_DIR, PATH пользователя в реестре
# не трогается, в сеть скрипт не ходит, скрипты установки пакетов не исполняются (npm всегда с --ignore-scripts — как
# на сборочной машине). Только в песочнице: HM_OPENCLAW_MOCK_NPM=1 заменяет npm заглушкой команды,
# HM_OPENCLAW_TEST_SKIP_NODE_GATE=1 пропускает проверку версии Node.js.
$ErrorActionPreference = 'Continue'
$TEST = ($env:HM_TEST_SANDBOX -eq '1')
# Задач планировщика этот скрипт не создаёт (npm идёт токеном оболочки): уборку осиротевших задач не зовём.
$script:HmSkipOrphanSweep = $true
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
# HM_REPAIR — «1» (починить всё) или список id через запятую («openclaw,gh»): починка одного компонента
# не переставляет соседние.
$REPAIR = ($env:HM_REPAIR -eq '1') -or ((',' + [string]$env:HM_REPAIR + ',') -match ',openclaw,')

$clawVer = '2026.11.12'
$clawPkg = "openclaw@$clawVer"
# dist.integrity пакета openclaw@2026.11.12 в реестре npm (registry.npmjs.org) — архив openclaw-2026.11.12.tgz.
$clawIntegrity = 'sha512-YI/DYLQ3t59tMQoWcePggR0X56QUu7odOQf1wj4uNUURjPqdMuUktnxr+E/JKD3zM9NVlgOZwXNubyzGqv+3Hg=='

$userHome = Get-HmProfileRoot
if (-not $userHome) { $userHome = $env:USERPROFILE }
$appData = if ($env:APPDATA) { $env:APPDATA } else { Join-Path $userHome 'AppData\Roaming' }
if ($TEST) {
    $sbx = [string]$env:HM_SANDBOX_DIR
    if ($sbx -notmatch '^[a-z]:[\\/]' -or $env:USERPROFILE -notmatch '^[a-z]:[\\/]' -or
        (ConvertTo-HmFullDirPath $sbx) -eq [IO.Path]::GetPathRoot($sbx) -or
        -not (Test-HmPathInside -Path $env:USERPROFILE -Root $sbx) -or
        (Find-HmLinkOnPath -Path $env:USERPROFILE -Anchor ([IO.Path]::GetPathRoot($env:USERPROFILE)))) {
        Write-Host "ОШИБКА: тестовый режим (HM_TEST_SANDBOX=1) разрешён только с профилем внутри HM_SANDBOX_DIR — настоящий профиль не трогаю."
        exit 1
    }
    $userHome = $env:USERPROFILE
    $appData  = Join-Path $userHome 'AppData\Roaming'
}
$npmPrefix   = Join-Path $appData 'npm'
$clawCmd     = Join-Path $npmPrefix 'openclaw.cmd'
$clawSh      = Join-Path $npmPrefix 'openclaw'
$clawPkgJson = Join-Path $npmPrefix 'node_modules\openclaw\package.json'
$stateDir    = Join-Path $userHome '.openclaw'
$skillsDir   = Join-Path $stateDir 'skills'
$cfgFile     = Join-Path $stateDir 'openclaw.json'
$workRoot    = Join-Path $userHome '.ai-driverpack\openclaw'
$ownedSkills = Join-Path $userHome '.ai-driverpack\owned\openclaw-skills'
$MOCK = ($TEST -and ($env:HM_OPENCLAW_MOCK_NPM -eq '1'))

if ($DRY) {
    Write-Host "  [dry-run] WOULD: проверить Node.js (>=24.16.0 <25 или >=26.1.0) и поставить $clawPkg в ${npmPrefix}: из офлайн-набора openclaw-bundle (HM_REMOTE_CACHE / HM_VENDOR; npm-cache.tar сверяется по SHA256SUMS, копируется в рабочую папку пользователя и распаковывается tar.exe, архив пакета — с закреплённой суммой sha512) командой npm install -g --offline --cache, иначе онлайн из реестра npm; под администратором tar и npm идут от имени пользователя"
    Write-Host "  [dry-run] WOULD: положить адаптированные скиллы Hermes в $skillsDir (существующие скиллы не перезаписываю), создать $cfgFile (Gateway только на этом компьютере), если его нет, и добавить $npmPrefix в PATH пользователя"
    exit 0
}

$utf8 = New-Object System.Text.UTF8Encoding($false)

# --- Набор: каталог с bundle-manifest.json ("component": "openclaw") и SHA256SUMS -----------------------------------
function Find-HmOpenclawBundle {
    foreach ($root in @($env:HM_REMOTE_CACHE, $env:HM_VENDOR)) {
        if (-not $root) { continue }
        $named = Join-Path $root 'openclaw-bundle'
        if ((Test-Path -LiteralPath $named) -or (Test-HmIsReparse $named)) { return [IO.Path]::GetFullPath($named) }
        $mf = Join-Path $root 'bundle-manifest.json'
        if ((Test-Path -LiteralPath $mf) -or (Test-HmIsReparse $mf) -or (Split-Path -Leaf $root) -eq 'openclaw-bundle') {
            return (ConvertTo-HmFullDirPath $root)
        }
    }
    return $null
}

# SHA256SUMS → таблица «путь через / → sha256». Строка: 64 hex, два пробела, относительный путь. Путь с «..»,
# абсолютный или с двоеточием — отказ (исключение): список набора не может вести за его пределы.
function Assert-HmBundleRelative([string]$Relative) {
    foreach ($part in $Relative.Split('/')) {
        if (-not $part -or $part -match '[\\:<>"|?*\x00-\x1f\x7f]|[. ]$|^(CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])(\.|$)') {
            throw "недопустимый относительный путь: $Relative"
        }
    }
}

function Confirm-HmOpenclawPins([string]$Dir, [string]$ManifestSha, [string]$IndexSha) {
    $pinned = $false
    if ($env:HM_OPENCLAW_MANIFEST_SHA256) {
        if (-not [string]::Equals($env:HM_OPENCLAW_MANIFEST_SHA256, $ManifestSha, [StringComparison]::OrdinalIgnoreCase)) {
            throw 'HM_OPENCLAW_MANIFEST_SHA256 mismatch'
        }
        $pinned = $true
    }
    $vendor = if ($env:HM_VENDOR_BUNDLED) { $env:HM_VENDOR_BUNDLED } elseif ($env:HM_VENDOR) { $env:HM_VENDOR }
              else { Join-Path $PSScriptRoot '..\..\vendor' }
    $vendor = ConvertTo-HmFullDirPath $vendor
    $dirs = @($vendor, $env:HM_VENDOR, (Split-Path -Parent $Dir), $Dir) | Where-Object { $_ } | Select-Object -Unique
    foreach ($pinDir in $dirs) {
        $pinDir = ConvertTo-HmFullDirPath $pinDir
        $pinFile = Join-Path $pinDir 'checksums.json'
        if (Find-HmLinkOnPath -Path $pinFile -Anchor ([IO.Path]::GetPathRoot($pinFile))) { throw "linked checksum index: $pinFile" }
        if (-not (Test-Path -LiteralPath $pinFile)) { continue }
        if (-not [IO.File]::Exists($pinFile)) { throw "invalid checksum index: $pinFile" }
        $pins = [IO.File]::ReadAllText($pinFile) | ConvertFrom-Json -ErrorAction Stop
        if ($pins -isnot [pscustomobject] -or ($pins.PSObject.Properties['files'] -and $pins.files -isnot [pscustomobject])) {
            throw "invalid checksum index: $pinFile"
        }
        foreach ($map in @($pins, $pins.files)) {
            if ($null -eq $map) { continue }
            foreach ($name in @('bundle-manifest.json', 'SHA256SUMS')) {
                $actual = if ($name -eq 'SHA256SUMS') { $IndexSha } else { $ManifestSha }
                foreach ($key in @("openclaw-bundle/$name", $name)) {
                    $entry = $map.PSObject.Properties[$key]
                    if ($null -eq $entry) { continue }
                    $digest = [string]$entry.Value.sha256
                    if ([string]::Equals($digest, $actual, [StringComparison]::OrdinalIgnoreCase)) {
                        if ($name -eq 'bundle-manifest.json' -and $pinDir -eq $vendor) {
                            $realVendor = Get-HmRealDirPath $pinDir
                            $realBundle = Get-HmRealDirPath $Dir
                            if ($realVendor -and $realBundle -and -not (Test-HmPathInside $realVendor $realBundle)) { $pinned = $true }
                        }
                        continue
                    }
                    # Legacy Hermes bundles pin their manifest under its basename in the shared vendor index.
                    if ($key -eq 'bundle-manifest.json' -and $pinDir -ne $Dir) {
                        $hermes = Join-Path $pinDir 'hermes-bundle\bundle-manifest.json'
                        if ([IO.File]::Exists($hermes)) {
                            $legacy = [IO.File]::ReadAllBytes($hermes)
                            if ((Get-HmBytesSha256 $legacy) -eq $digest -and
                                ($utf8.GetString($legacy) | ConvertFrom-Json -ErrorAction Stop).kind -ceq 'hermes-bundle') { continue }
                        }
                    }
                    throw "checksums.json SHA-256 mismatch: $key"
                }
            }
        }
    }
    if (-not $pinned -and -not ($TEST -and (Test-HmPathInside $Dir $sbx))) {
        throw 'OpenClaw bundle-manifest.json requires an independent SHA-256 pin'
    }
}

function Read-HmSha256Sums([string]$Dir) {
    $index = Join-Path $Dir 'SHA256SUMS'
    $manifest = Join-Path $Dir 'bundle-manifest.json'
    foreach ($file in @($manifest, $index)) {
        if (Find-HmLinkOnPath -Path $file -Anchor ([IO.Path]::GetPathRoot($file))) { throw "linked bundle path: $file" }
    }
    $metaBytes = [IO.File]::ReadAllBytes($manifest)
    $data = [IO.File]::ReadAllBytes($index)
    $digest = Get-HmBytesSha256 $data
    Confirm-HmOpenclawPins $Dir (Get-HmBytesSha256 $metaBytes) $digest
    $meta = $utf8.GetString($metaBytes) | ConvertFrom-Json -ErrorAction Stop
    if ($meta.component -cne 'openclaw' -or $meta.version -cne $clawVer -or $meta.sha256sums.file -cne 'SHA256SUMS' -or
        $meta.sha256sums.sha256 -cne $digest) { throw 'bundle-manifest.json / SHA256SUMS mismatch' }
    $table = New-Object 'System.Collections.Generic.Dictionary[string,string]' ([System.StringComparer]::Ordinal)
    $unique = New-Object 'System.Collections.Generic.HashSet[string]' ([System.StringComparer]::OrdinalIgnoreCase)
    foreach ($line in ($utf8.GetString($data) -split '\r?\n')) {
        if ($line -ceq '') { continue }
        $m = [regex]::Match($line, '^([0-9a-f]{64})  (skills/[a-z0-9-]+/[a-z0-9-]+/.+|npm-cache/.+|npm-cache\.tar)$')
        if (-not $m.Success) { throw "SHA256SUMS: строка не разобрана: $line" }
        $rel = $m.Groups[2].Value
        Assert-HmBundleRelative $rel
        if (-not $unique.Add($rel.Normalize())) { throw "duplicate SHA256SUMS path: $rel" }
        $table.Add($rel, $m.Groups[1].Value)
    }
    if (-not $table.Count -or $meta.sha256sums.entries -ne $table.Count) { throw 'SHA256SUMS entry count mismatch' }
    foreach ($prefix in @('skills', 'npm-cache', 'npm-cache.tar')) {
        $part = Join-Path $Dir $prefix
        if (Test-HmIsReparse $part) { throw "linked bundle component: $part" }
        $isTar = $prefix -eq 'npm-cache.tar'
        $listed = if ($isTar) { $table.ContainsKey($prefix) } else { [bool]($table.Keys -clike "$prefix/*") }
        $present = if ($isTar) { [IO.File]::Exists($part) } else { [IO.Directory]::Exists($part) }
        if ($listed -ne $present -or ((Test-Path -LiteralPath $part) -and -not $present)) { throw "invalid bundle layout: $prefix" }
    }
    if ($table.ContainsKey('npm-cache.tar') -and [IO.Directory]::Exists((Join-Path $Dir 'npm-cache'))) { throw 'mixed npm cache layouts' }
    return ,$table
}

function Get-HmSkillTarget([string]$Relative) {
    Assert-HmBundleRelative $Relative
    $base = ConvertTo-HmFullDirPath $skillsDir
    $full = [IO.Path]::GetFullPath([IO.Path]::Combine($base, $Relative.Replace('/', '\')))
    if (-not $full.StartsWith($base + '\', [StringComparison]::OrdinalIgnoreCase) -or
        (Find-HmLinkOnPath -Path $full -Anchor $userHome)) { throw "unsafe skill destination: $Relative" }
    # The pinned writer checks the directory handles again when creating missing parents.
    if ([IO.Directory]::Exists($base)) {
        $realBase = Get-HmRealDirPath $base
        $parent = [IO.Path]::GetDirectoryName($full)
        while ($parent -ne $base -and -not [IO.Directory]::Exists($parent)) {
            $parent = [IO.Path]::GetDirectoryName($parent)
        }
        $realParent = Get-HmRealDirPath $parent
        if (-not $realBase -or -not $realParent -or -not (Test-HmPathInside $realParent $realBase)) {
            throw "skill parent outside destination: $Relative"
        }
    }
    return $full
}

function Get-HmBytesSha256([byte[]]$Bytes) {
    $sha = [System.Security.Cryptography.SHA256]::Create()
    try { return ([BitConverter]::ToString($sha.ComputeHash($Bytes)) -replace '-', '').ToLower() } finally { $sha.Dispose() }
}

# Все файлы набора под $Prefix: путь через «/» от корня набора → полный путь. Ссылка внутри набора — отказ.
function Get-HmBundleFiles([string]$BundleRoot, [string]$Prefix) {
    $map = New-Object 'System.Collections.Generic.SortedDictionary[string,string]' ([System.StringComparer]::Ordinal)
    $start = Join-Path $BundleRoot $Prefix
    if (Find-HmLinkOnPath -Path $start -Anchor ([IO.Path]::GetPathRoot($start))) { throw "linked bundle component: $start" }
    if (-not (Test-Path -LiteralPath $start -PathType Container)) { return ,$map }
    $stack = New-Object System.Collections.Stack
    $stack.Push($start)
    while ($stack.Count) {
        $cur = [string]$stack.Pop()
        foreach ($e in [System.IO.Directory]::GetFileSystemEntries($cur)) {
            $attr = [System.IO.File]::GetAttributes($e)
            if ([int]$attr -band [int][System.IO.FileAttributes]::ReparsePoint) { throw "в наборе есть ссылка (junction/symlink): $e" }
            if ([int]$attr -band [int][System.IO.FileAttributes]::Directory) { $stack.Push($e); continue }
            $rel = $e.Substring($BundleRoot.Length).TrimStart('\').Replace('\', '/')
            $map[$rel] = $e
        }
    }
    return ,$map
}

# Сверка части набора со списком: каждый файл на диске есть в списке с тем же SHA-256, каждый файл списка под $Prefix
# есть на диске. -CopyTo: проверенные байты (те самые, что хэшировались) кладутся в каталог пользователя через
# Write-HmUserFile — без хода по ссылкам. Возвращает число файлов; расхождение — исключение.
function Confirm-HmBundlePart {
    param([Parameter(Mandatory = $true)][string]$BundleRoot, [Parameter(Mandatory = $true)][string]$Prefix,
          [Parameter(Mandatory = $true)]$Sums, [string]$CopyTo = '')
    $files = Get-HmBundleFiles -BundleRoot $BundleRoot -Prefix $Prefix
    $n = 0
    foreach ($rel in $files.Keys) {
        if (-not $Sums.ContainsKey($rel)) { throw "файла нет в SHA256SUMS (лишний файл в наборе): $rel" }
        $bytes = [System.IO.File]::ReadAllBytes($files[$rel])
        $got = Get-HmBytesSha256 $bytes
        if ($got -ne $Sums[$rel]) { throw "НЕ СОВПАЛ SHA-256: $rel (ожидалось $($Sums[$rel]), получено $got)" }
        if ($CopyTo) {
            $dst = Join-Path $CopyTo ($rel.Substring($Prefix.Length).TrimStart('/').Replace('/', '\'))
            Write-HmUserFile -Path $dst -Bytes $bytes -Anchor $CopyTo -ClearReadOnly
        }
        $n++
    }
    foreach ($rel in $Sums.Keys) {
        if ($rel.StartsWith($Prefix + '/', [System.StringComparison]::Ordinal) -and -not $files.ContainsKey($rel)) {
            throw "в наборе нет файла из SHA256SUMS: $rel"
        }
    }
    return $n
}

# Путь с префиксом \\?\ — Windows открывает такой файл при любой длине пути (для путей вида «C:\…»).
function ConvertTo-HmLongPath([string]$Path) {
    if ($Path -match '^[A-Za-z]:\\') { return ('\\?\' + $Path) }
    return $Path
}

# Архив самого пакета в кеше — ровно тот, что в реестре npm: блоб content-v2/sha512/<hex> с закреплённой суммой.
function Confirm-HmOpenclawRootTarball([string]$CacheDir) {
    $raw = [Convert]::FromBase64String($clawIntegrity.Substring(7))
    $hex = ([BitConverter]::ToString($raw) -replace '-', '').ToLower()
    $blob = ConvertTo-HmLongPath (Join-Path $CacheDir ("_cacache\content-v2\sha512\{0}\{1}\{2}" -f $hex.Substring(0, 2), $hex.Substring(2, 2), $hex.Substring(4)))
    if (-not [System.IO.File]::Exists($blob)) { throw "в кеше набора нет архива $clawPkg с закреплённой суммой sha512" }
    $sha = [System.Security.Cryptography.SHA512]::Create()
    try {
        $fs = [System.IO.File]::OpenRead($blob)
        try { $got = [Convert]::ToBase64String($sha.ComputeHash($fs)) } finally { $fs.Dispose() }
    } finally { $sha.Dispose() }
    if (('sha512-' + $got) -ne $clawIntegrity) { throw "архив $clawPkg в кеше набора не совпал с закреплённой суммой sha512 из реестра npm" }
}

# --- Скиллы: только новое, чужое и изменённое не трогаем ------------------------------------------------------------
function Get-HmOwnedSkillSet {
    $set = New-Object 'System.Collections.Generic.HashSet[string]' ([System.StringComparer]::OrdinalIgnoreCase)
    if ((Test-Path -LiteralPath $ownedSkills -PathType Leaf) -and -not (Test-HmIsReparse $ownedSkills)) {
        foreach ($l in [System.IO.File]::ReadAllLines($ownedSkills, [System.Text.Encoding]::UTF8)) {
            $m = [regex]::Match($l, '^([a-z0-9-]+/[a-z0-9-]+)\t([0-9a-f]{64})$')
            if ($m.Success) { [void]$set.Add($l) }
        }
    }
    return ,$set
}

# Имена скиллов, уже лежащих в ~/.openclaw\skills (каталоги с SKILL.md, до 6 уровней), → относительный путь каталога.
function Get-HmExistingSkillNames {
    $names = New-Object 'System.Collections.Generic.Dictionary[string,string]' ([System.StringComparer]::OrdinalIgnoreCase)
    if (-not (Test-Path -LiteralPath $skillsDir -PathType Container)) { return ,$names }
    $stack = New-Object System.Collections.Stack
    $stack.Push(@($skillsDir, 0))
    while ($stack.Count) {
        $item = $stack.Pop(); $cur = [string]$item[0]; $depth = [int]$item[1]
        try {
            if (Test-Path -LiteralPath (Join-Path $cur 'SKILL.md')) {
                if ($depth -gt 0) { $names[[System.IO.Path]::GetFileName($cur)] = $cur.Substring($skillsDir.Length).TrimStart('\').Replace('\', '/') }
                continue
            }
            if ($depth -ge 6) { continue }
            foreach ($d in [System.IO.Directory]::GetDirectories($cur)) {
                if ([int][System.IO.File]::GetAttributes($d) -band [int][System.IO.FileAttributes]::ReparsePoint) { continue }
                $stack.Push(@($d, ($depth + 1)))
            }
        } catch { }
    }
    return ,$names
}

# Сводный SHA-256 скилла: строки «путь:sha256» его файлов по порядку. По нему видно, менял ли человек наш скилл.
function Get-HmSkillDigest([string]$Dir) {
    $lines = New-Object System.Collections.Generic.List[string]
    $stack = New-Object System.Collections.Stack
    $stack.Push($Dir)
    while ($stack.Count) {
        $cur = [string]$stack.Pop()
        foreach ($e in [System.IO.Directory]::GetFileSystemEntries($cur)) {
            $attr = [System.IO.File]::GetAttributes($e)
            if ([int]$attr -band [int][System.IO.FileAttributes]::ReparsePoint) { return '' }
            if ([int]$attr -band [int][System.IO.FileAttributes]::Directory) { $stack.Push($e); continue }
            $lines.Add($e.Substring($Dir.Length).TrimStart('\').Replace('\', '/') + ':' + (Get-HmFileSha256 -Path $e))
        }
    }
    $arr = $lines.ToArray()
    [System.Array]::Sort($arr, [System.StringComparer]::Ordinal)
    return (Get-HmBytesSha256 ([System.Text.Encoding]::UTF8.GetBytes(($arr -join "`n") + "`n")))
}

# Возвращает строку-итог. $Sums уже сверен с диском (Confirm-HmBundlePart 'skills') — байты читаются и сверяются ещё раз
# при копировании каждого файла.
function Install-HmOpenclawSkills {
    param([Parameter(Mandatory = $true)][string]$BundleRoot, [Parameter(Mandatory = $true)]$Sums)
    $files = Get-HmBundleFiles -BundleRoot $BundleRoot -Prefix 'skills'
    $bySkill = New-Object 'System.Collections.Generic.SortedDictionary[string,System.Collections.Generic.List[string]]' ([System.StringComparer]::Ordinal)
    foreach ($rel in $files.Keys) {
        $seg = $rel.Split('/')                       # skills/<категория>/<имя>/...
        if ($seg.Length -lt 4) { throw "invalid skill path: $rel" }
        [void](Get-HmSkillTarget $rel.Substring(7))
        if ($seg[1] -notmatch '^[a-z0-9-]+$' -or $seg[2] -notmatch '^[a-z0-9-]+$') { throw "недопустимое имя скилла в наборе: $rel" }
        $key = $seg[1] + '/' + $seg[2]
        if (-not $bySkill.ContainsKey($key)) { $bySkill[$key] = New-Object System.Collections.Generic.List[string] }
        $bySkill[$key].Add($rel)
    }
    [void](New-HmUserDir -Path $skillsDir)
    $existing = Get-HmExistingSkillNames
    $owned = Get-HmOwnedSkillSet
    $ownedNow = New-Object System.Collections.Generic.List[string]
    $added = 0; $updated = 0; $kept = 0
    foreach ($key in $bySkill.Keys) {
        $name = $key.Split('/')[1]
        $dst = Get-HmSkillTarget $key
        $there = (Test-Path -LiteralPath $dst) -or (Test-HmIsReparse $dst)
        $mode = 'add'
        if ($there) {
            # Наш и не менялся — при починке обновляем; иначе оставляем как есть.
            $digest = if (Test-HmIsReparse $dst) { '' } else { Get-HmSkillDigest $dst }
            $ours = ($digest -and $owned.Contains($key + "`t" + $digest))
            if ($ours -and $REPAIR) { $mode = 'update' } else { $mode = 'keep'; if ($ours) { $ownedNow.Add($key + "`t" + $digest) } }
        } elseif ($existing.ContainsKey($name)) {
            $mode = 'keep'                           # скилл с таким именем уже лежит в другом каталоге
        }
        if ($mode -eq 'keep') { $kept++; continue }
        foreach ($rel in $bySkill[$key]) {
            $bytes = [System.IO.File]::ReadAllBytes($files[$rel])
            if ((Get-HmBytesSha256 $bytes) -ne $Sums[$rel]) { throw "НЕ СОВПАЛ SHA-256: $rel" }
            $target = Get-HmSkillTarget $rel.Substring(7)
            Write-HmUserFile -Path $target -Bytes $bytes -Anchor $userHome
        }
        $ownedNow.Add($key + "`t" + (Get-HmSkillDigest $dst))
        if ($mode -eq 'update') { $updated++ } else { $added++ }
    }
    try {
        [void](New-HmUserDir -Path (Split-Path -Parent $ownedSkills))
        Write-HmUserFile -Path $ownedSkills -Bytes ($utf8.GetBytes((($ownedNow.ToArray()) -join "`n") + "`n")) -ClearReadOnly
    } catch { Write-Host "  [warn] список своих скиллов $ownedSkills не записан ($($_.Exception.Message))." }
    return "скиллы OpenClaw в ${skillsDir}: добавлено $added, обновлено $updated, оставлено без изменений $kept"
}

function Install-HmOpenclawConfig {
    try {
        [void](New-HmUserDir -Path $stateDir)
        if ((Test-Path -LiteralPath $cfgFile) -or (Test-HmIsReparse $cfgFile)) {
            Write-Host "  Настройки $cfgFile уже есть — оставляю как есть."
            return
        }
        # Только безопасный минимум: локальный режим, Gateway слушает один этот компьютер. Остальное задаёт openclaw onboard.
        $json = "{`n  `"gateway`": {`n    `"mode`": `"local`",`n    `"bind`": `"loopback`"`n  }`n}`n"
        Write-HmUserFile -Path $cfgFile -Bytes ([System.Text.Encoding]::ASCII.GetBytes($json))
        Write-Host "  Настройки OpenClaw созданы: $cfgFile (Gateway только на этом компьютере)"
    } catch {
        Write-Host "  [warn] настройки $cfgFile не созданы ($($_.Exception.Message)) — openclaw создаст их сам при первом запуске (openclaw onboard)."
    }
}

function Add-HmOpenclawPath {
    if ($TEST) { Write-Host "  [sandbox] PATH пользователя в реестре не трогаю ($npmPrefix)."; return }
    [void](Add-HmUserPath $npmPrefix)
}

# Скиллы и настройки — общий хвост для «уже установлен» и для свежей установки. $true — без отказов по целостности.
function Install-HmOpenclawExtras([string]$BundleRoot, $Sums) {
    $ok = $true
    if ($BundleRoot -and $Sums) {
        try {
            [void](Confirm-HmBundlePart -BundleRoot $BundleRoot -Prefix 'skills' -Sums $Sums)
            Write-Host ('  ' + (Install-HmOpenclawSkills -BundleRoot $BundleRoot -Sums $Sums))
        } catch {
            Write-Host "БЕЗОПАСНОСТЬ: скиллы из набора не установлены — $($_.Exception.Message)"
            $ok = $false
        }
    } else {
        Write-Host "  Набора openclaw-bundle нет — адаптированные скиллы Hermes не ставлю (сам OpenClaw несёт свои встроенные)."
    }
    Install-HmOpenclawConfig
    return $ok
}

$bundle = Find-HmOpenclawBundle
$sums = $null
if ($bundle) {
    try { $sums = Read-HmSha256Sums $bundle }
    catch {
        Write-Host "БЕЗОПАСНОСТЬ: список SHA256SUMS набора $bundle не читается ($($_.Exception.Message)) — набор не использую. Установка остановлена."
        exit 1
    }
}

# --- 1. Уже установлен ---------------------------------------------------------------------------------------------
$existing = @($clawCmd) | Where-Object { Test-Path -LiteralPath $_ -PathType Leaf } | Select-Object -First 1
if (-not $existing) {
    $cmd = Get-Command openclaw -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
    if ($cmd -and $cmd.Source) { $existing = $cmd.Source }
}
if ((-not $REPAIR) -and $existing) {
    Write-Host "OpenClaw уже установлен ($existing) — сохраняю существующую установку. Пропускаю."
    if (-not (Install-HmOpenclawExtras $bundle $sums)) { exit 1 }
    if (Test-Path -LiteralPath $clawCmd -PathType Leaf) { Add-HmOpenclawPath }
    exit 120
}

# --- 2. Node.js и npm.cmd ------------------------------------------------------------------------------------------
$npmCmd = $null
$nodeExe = $null
if (-not $MOCK) {
    # Только npm.cmd: Get-Command npm в PowerShell находит и npm.ps1, а его CreateProcess не исполняет.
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
    $nodeExe = Join-Path (Split-Path -Parent $npmCmd) 'node.exe'
    $nodeVer = ''
    if (Test-Path -LiteralPath $nodeExe -PathType Leaf) { try { $nodeVer = [string](& $nodeExe --version 2>$null | Select-Object -First 1) } catch { $nodeVer = '' } }
    $vm = [regex]::Match($nodeVer, '^v(\d+)\.(\d+)\.(\d+)')
    $nodeOk = $false
    if ($vm.Success) {
        $maj = [int]$vm.Groups[1].Value; $min = [int]$vm.Groups[2].Value
        $nodeOk = (($maj -eq 24 -and $min -ge 16) -or ($maj -eq 26 -and $min -ge 1) -or ($maj -gt 26))
    }
    if (-not $nodeOk -and $TEST -and ($env:HM_OPENCLAW_TEST_SKIP_NODE_GATE -eq '1')) {
        Write-Host "  [sandbox] HM_OPENCLAW_TEST_SKIP_NODE_GATE=1 — Node.js $nodeVer ниже требуемого, проверку версии пропускаю (только в тесте)."
        $nodeOk = $true
    }
    if (-not $nodeOk) {
        Write-Host "ОШИБКА: OpenClaw $clawVer нужен Node.js 24.16+ (или 26.1+), а найден $(if ($nodeVer) { $nodeVer } else { 'неизвестной версии' }) ($nodeExe). Обнови компонент Node.js LTS и нажми «Повторить»."
        exit 1
    }
}

# Один запуск программы от имени пользователя: под администратором — токеном оболочки (Invoke-HmAsShellUser), без
# прав — напрямую. $true — программа отработала и вернула 0.
function Invoke-HmOpenclawTool([string]$Exe, [string[]]$ToolArgs, [string]$Label, [int]$TimeoutSec = 1800) {
    $name = [System.IO.Path]::GetFileNameWithoutExtension($Exe)
    if (Test-HmAdmin) {
        $r = Invoke-HmAsShellUser -Exe $Exe -Arguments $ToolArgs -Label $Label -TimeoutSec $TimeoutSec
        if ($r.Gate -eq 'medium' -and $r.Code -eq 0) { return $true }
        $why = if ($r.Reason) { $r.Reason } else { "$name завершился с кодом $($r.Code)" }
        Write-Host "  $name ($Label): $why"
        return $false
    }
    & $Exe @ToolArgs 2>&1 | ForEach-Object { Write-Host ('  ' + [string]$_) }
    if ($LASTEXITCODE -eq 0) { return $true }
    Write-Host "  $name ($Label): завершился с кодом $LASTEXITCODE"
    return $false
}

function Test-HmOpenclawInstalled {
    if (-not (Test-Path -LiteralPath $clawCmd -PathType Leaf)) { return $false }
    if ($MOCK) { return $true }
    try {
        $txt = [System.IO.File]::ReadAllText($clawPkgJson)
        return ([regex]::Match($txt, '"version"\s*:\s*"([^"]+)"').Groups[1].Value -eq $clawVer)
    } catch { return $false }
}

# npm install из готового каталога кеша: со скриптами установки, а если не вышло — без них (сам пакет и зависимости
# те же). В песочнице теста скрипты установки пакетов не исполняются никогда: --ignore-scripts сразу.
function Install-HmOpenclawFromCache([string]$CacheDir) {
    $base = @('install', '-g', '--prefix', $npmPrefix, $clawPkg, '--offline', '--cache', $CacheDir, '--no-audit', '--no-fund')
    if ($TEST) {
        return ((Invoke-HmOpenclawTool $npmCmd ($base + '--ignore-scripts') 'openclaw-npm-offline') -and (Test-HmOpenclawInstalled))
    }
    if ((Invoke-HmOpenclawTool $npmCmd $base 'openclaw-npm-offline') -and (Test-HmOpenclawInstalled)) { return $true }
    # Скрипт установки пакета мог попросить сеть: тот же кеш, но без скриптов.
    Write-Host "  Офлайн-установка не подтвердилась — повторяю без скриптов установки (--ignore-scripts)."
    return ((Invoke-HmOpenclawTool $npmCmd ($base + '--ignore-scripts') 'openclaw-npm-offline-noscripts') -and (Test-HmOpenclawInstalled))
}

# Один файл — потоком в папку пользователя: каталог закреплён (Open-HmPinnedDir), запись — в новый временный файл рядом
# (CreateNew) и перенос по имени; SHA-256 записанного сверяется ДО переноса (не совпал — SecurityException, на месте
# цели ни байта). Ссылка на пути — отказ.
function Copy-HmFileToUserDir {
    param([Parameter(Mandatory = $true)][string]$Source, [Parameter(Mandatory = $true)][string]$Dest,
          [Parameter(Mandatory = $true)][string]$Sha256)
    $dir = Split-Path -Parent $Dest
    $pin = Open-HmPinnedDir -Dir $dir -Anchor (Get-HmTrustAnchor -Path $dir)
    $tmp = $Dest + '.part-' + [guid]::NewGuid().ToString('N').Substring(0, 8)
    $in = $null; $out = $null; $created = $false
    try {
        if ((Test-HmIsReparse $dir) -or (Test-HmIsReparse $Dest)) { throw "каталог или файл — ссылка (symlink/junction): $Dest" }
        $in = New-Object System.IO.FileStream($Source, [System.IO.FileMode]::Open, [System.IO.FileAccess]::Read, [System.IO.FileShare]::Read)
        $out = [System.IO.File]::Open($tmp, [System.IO.FileMode]::CreateNew, [System.IO.FileAccess]::Write, [System.IO.FileShare]::None)
        $created = $true
        $in.CopyTo($out, 1048576)
        $out.Dispose(); $out = $null
        $in.Dispose(); $in = $null
        $got = Get-HmFileSha256 -Path $tmp
        if ($got -ne $Sha256) { throw (New-Object System.Security.SecurityException("SHA-256 рабочей копии ($got) не совпал с ожидаемым ($Sha256)")) }
        if ((Test-HmIsReparse $dir) -or (Test-HmIsReparse $Dest)) { throw "каталог или файл стал ссылкой (symlink/junction) во время записи: $Dest" }
        [System.IO.File]::Move($tmp, $Dest)
        $created = $false
    } finally {
        if ($out) { $out.Dispose() }
        if ($in) { $in.Dispose() }
        if ($created) { Remove-Item -LiteralPath $tmp -Force -ErrorAction SilentlyContinue }
        $pin.Stream.Dispose()
    }
}

# Убрать рабочую папку кеша. Сначала — снос без хода по ссылкам; если что-то осталось (путь длиннее 260 знаков .NET
# открыть не может) — тем же node от имени пользователя: он длинные пути открывает сам.
function Remove-HmOpenclawWork([string]$Dir) {
    if (-not $Dir) { return }
    try { Remove-HmTreeNoFollow -Path $Dir -Anchor (Get-HmTrustAnchor -Path $workRoot) } catch { }
    if ((Test-Path -LiteralPath $Dir) -and $nodeExe -and (Test-Path -LiteralPath $nodeExe -PathType Leaf)) {
        [void](Invoke-HmOpenclawTool $nodeExe @('-e', "require('fs').rmSync(process.argv[1],{recursive:true,force:true})", $Dir) 'openclaw-cleanup' 300)
    }
    if (Test-Path -LiteralPath $Dir) { Write-Host "  [warn] рабочая папка $Dir не убрана — её можно удалить вручную." }
}

try { [void](New-HmUserDir -Path $npmPrefix) }
catch { Write-Host "ОШИБКА: не удалось подготовить каталог $npmPrefix ($($_.Exception.Message))."; exit 1 }

# --- 3. Установка: офлайн-набор → онлайн ---------------------------------------------------------------------------
$installed = $false
$work = ''
$sysRoot = if ($env:SystemRoot) { $env:SystemRoot } else { 'C:\Windows' }
$tarExe  = Join-Path (Join-Path $sysRoot 'System32') 'tar.exe'
$bundleTar      = if ($bundle) { Join-Path $bundle 'npm-cache.tar' } else { '' }
$bundleCacheDir = if ($bundle) { Join-Path $bundle 'npm-cache' } else { '' }

# Отказ ПО ЦЕЛОСТНОСТИ: набор подменён или повреждён — дальше не идём, и онлайн тоже (это не «нет сети»).
function Stop-HmOpenclawIntegrity([string]$Why) {
    Write-Host "БЕЗОПАСНОСТЬ: офлайн-набор OpenClaw не прошёл проверку — $Why. Установка остановлена."
    Remove-HmOpenclawWork $work
    exit 1
}

if ($MOCK) {
    Write-Host "  [sandbox] HM_OPENCLAW_MOCK_NPM=1 — npm не запускаю, кладу заглушку команды openclaw."
    Write-HmUserFile -Path $clawCmd -Bytes ([System.Text.Encoding]::ASCII.GetBytes("@echo off`r`necho openclaw $clawVer (sandbox mock)`r`n")) -ClearReadOnly
    Write-HmUserFile -Path $clawSh -Bytes ([System.Text.Encoding]::ASCII.GetBytes("#!/usr/bin/env sh`necho `"openclaw $clawVer (sandbox mock)`"`n")) -ClearReadOnly
    $installed = $true
} elseif ($bundleTar -and (Test-Path -LiteralPath $bundleTar -PathType Leaf) -and -not (Test-HmIsReparse $bundleTar)) {
    # --- набор с кешем одним файлом (npm-cache.tar) -----------------------------------------------------------------
    Write-Host "Ставлю OpenClaw $clawVer из офлайн-набора ($bundle)..."
    $want = ''
    if ($sums.ContainsKey('npm-cache.tar')) { $want = [string]$sums['npm-cache.tar'] }
    $got = ''
    try { $got = Get-HmFileSha256 -Path $bundleTar } catch { $got = '' }
    if (-not $want -or $got -ne $want) {
        Stop-HmOpenclawIntegrity "НЕ СОВПАЛ SHA-256 файла npm-cache.tar (ожидалось: $(if ($want) { $want } else { 'записи в SHA256SUMS нет' }); получено: $(if ($got) { $got } else { 'не удалось вычислить' }))"
    }
    Write-Host "  Целостность подтверждена (SHA-256): npm-cache.tar"
    $why = ''
    $cacheDir = ''
    $tarCopy = ''
    try {
        [void](New-HmUserDir -Path $workRoot)
        $work = Join-Path $workRoot ('c-' + [guid]::NewGuid().ToString('N').Substring(0, 8))
        [void](New-HmUserDir -Path $work)
        $tarCopy = Join-Path $work 'npm-cache.tar'
        Copy-HmFileToUserDir -Source $bundleTar -Dest $tarCopy -Sha256 $want
        $cacheDir = Join-Path $work 'cache'
        [void](New-HmUserDir -Path $cacheDir)
    } catch [System.Security.SecurityException] {
        Stop-HmOpenclawIntegrity $_.Exception.Message
    } catch {
        $why = "не удалось подготовить рабочую копию кеша ($($_.Exception.Message))"
    }
    if (-not $why) {
        if (-not (Test-Path -LiteralPath $tarExe -PathType Leaf)) {
            $why = "нет системной программы tar ($tarExe; она есть в Windows 10 версии 1803 и новее)"
        } elseif (-not (Invoke-HmOpenclawTool $tarExe @('-xf', $tarCopy, '-C', $cacheDir) 'openclaw-untar' 900)) {
            $why = 'архив кеша не распаковался'
        }
    }
    if (-not $why) {
        try { Confirm-HmOpenclawRootTarball $cacheDir } catch { Stop-HmOpenclawIntegrity $_.Exception.Message }
        Write-Host "  Архив пакета в кеше совпал с закреплённой суммой sha512 из реестра npm."
        $installed = Install-HmOpenclawFromCache $cacheDir
    } else {
        Write-Host "  Офлайн-набор использовать не удалось: $why."
    }
    Remove-HmOpenclawWork $work
    if (-not $installed) { Write-Host "Офлайн-установка OpenClaw не удалась — пробую онлайн из реестра npm." }
} elseif ($bundleCacheDir -and (Test-Path -LiteralPath (Join-Path $bundleCacheDir '_cacache') -PathType Container)) {
    # --- набор с кешем каталогом (сборка с --cache-layout dir) ------------------------------------------------------
    Write-Host "Ставлю OpenClaw $clawVer из офлайн-набора ($bundle, кеш каталогом)..."
    $why = ''
    try {
        Confirm-HmOpenclawRootTarball $bundleCacheDir
        [void](New-HmUserDir -Path $workRoot)
        $work = Join-Path $workRoot ('c-' + [guid]::NewGuid().ToString('N').Substring(0, 8))
        [void](New-HmUserDir -Path $work)
        $n = Confirm-HmBundlePart -BundleRoot $bundle -Prefix 'npm-cache' -Sums $sums -CopyTo $work
        Write-Host "  Целостность подтверждена (SHA-256, файлов: $n): npm-кеш набора"
    } catch [System.IO.IOException], [System.UnauthorizedAccessException] {
        # Не подмена, а среда: чаще всего путь к файлу кеша длиннее 260 знаков (имена блобов — по 124 знака).
        $why = "файлы кеша не читаются или не копируются ($($_.Exception.Message))"
    } catch {
        Stop-HmOpenclawIntegrity $_.Exception.Message
    }
    if (-not $why) { $installed = Install-HmOpenclawFromCache $work }
    else { Write-Host "  Офлайн-набор использовать не удалось: $why." }
    Remove-HmOpenclawWork $work
    if (-not $installed) { Write-Host "Офлайн-установка OpenClaw не удалась — пробую онлайн из реестра npm." }
}

if (-not $installed) {
    if ($TEST) {
        Write-Host "ОШИБКА: [sandbox] офлайн-набор не дал openclaw, а в сеть тестовый режим не ходит — OpenClaw не установлен."
        exit 1
    }
    $connected = $false
    try {
        $tcp = New-Object Net.Sockets.TcpClient
        $iar = $tcp.BeginConnect('registry.npmjs.org', 443, $null, $null)
        $connected = ($iar.AsyncWaitHandle.WaitOne(4000, $false) -and $tcp.Connected)
        $tcp.Close()
    } catch { $connected = $false }
    if (-not $connected) {
        Write-Host "ОШИБКА: OpenClaw не установлен — офлайн-набора нет (или он не подошёл), а реестр npm недоступен. Проверь интернет и нажми «Повторить»."
        exit 1
    }
    Write-Host "Устанавливаю OpenClaw ($clawPkg) из реестра npm..."
    $installed = (Invoke-HmOpenclawTool $npmCmd @('install', '-g', '--prefix', $npmPrefix, $clawPkg, '--no-audit', '--no-fund') 'openclaw-npm') -and (Test-HmOpenclawInstalled)
    if (-not $installed) {
        Write-Host "ОШИБКА: не удалось установить $clawPkg — npm не оставил $clawCmd версии $clawVer."
        exit 1
    }
}

# --- 4. Скиллы, настройки, PATH -------------------------------------------------------------------------------------
$extrasOk = Install-HmOpenclawExtras $bundle $sums
Add-HmOpenclawPath

# --- 5. Итог — по диску ---------------------------------------------------------------------------------------------
foreach ($must in @($clawCmd, $clawSh)) {
    if (-not (Test-Path -LiteralPath $must -PathType Leaf)) {
        Write-Host "ОШИБКА: после установки нет файла $must — OpenClaw не подтверждён (openclaw.cmd — для cmd и PowerShell, openclaw — для Git Bash)."
        exit 1
    }
}
if (-not $extrasOk) { exit 1 }
if (-not $TEST) {
    $found = Find-HmOnPath -Name 'openclaw' -PathText (Get-HmFreshShellPath)
    if (-not $found) {
        Write-Host "OpenClaw $clawVer установлен: $clawCmd"
        Write-Host "ЧАСТИЧНО: openclaw установлен, но $npmPrefix не попал в PATH пользователя — добавь его вручную (Параметры → Система → О системе → Дополнительные параметры системы → Переменные среды) и открой новое окно терминала"
        exit 121
    }
}
Write-Host "OpenClaw $clawVer установлен: $clawCmd (команда openclaw в новом окне терминала; первый запуск — openclaw onboard, панель управления — http://127.0.0.1:18789)"
exit 0
