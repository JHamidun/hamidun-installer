# Локальная Decision-модель ONNX для Claude Code (компонент local-decision) — Windows
# Встраивается прямо в ~/.claude: к каждому запросу хук UserPromptSubmit подсказывает нужные скиллы и заметки памяти.
#   1. Хостовая защита: в ~/.claude уже работает личный роутер hooks\skill-router-hook.py — шаг пропускается целиком
#      (exit 120) ДО любой записи на диск.
#   2. HM_DRY_RUN — только план, ни одной записи. HM_REPAIR=1 или список «…,local-decision,…» — переустановка.
#   3. Окружение ~/.ai-driverpack\decision-venv: uv venv + uv pip install onnxruntime tokenizers numpy (только готовые
#      колёса; без uv — python из pydeps: -m venv и -m pip). Под администратором uv и python идут ДЕ-ЭЛЕВИРОВАННО
#      (Invoke-HmAsProfileUser → Invoke-HmDeElevatedSafe): файлы, которые может подменить обычный процесс того же
#      пользователя, не исполняются под админ-токеном.
#   4. Модель Xenova/paraphrase-multilingual-MiniLM-L12-v2 @ 2c4055b1, пять файлов: уже лежит с верным SHA-256 — не
#      качается; иначе скачивается в память (не в %TEMP%), размер и SHA-256 сверяются ДО записи (fail-closed: на диск не
#      попадает ни байта), файл ложится через Write-HmUserFile (без хода по ссылкам) в ~/.claude\memory-graph\onnx — там
#      же его ждёт memory_vec.py из конфига.
#   5. Роутер → ~/.claude\scripts\skill_decision_router.py, хук → ~/.claude\hooks\skill-decision-hook.mjs; memory_vec.py
#      со старым жёстким путём к памяти правится (копия memory_vec.py.bak при первой правке), если это обычный файл.
#   6. Хук UserPromptSubmit в ~/.claude\settings.json — один раз (повторный запуск дубля не даёт), копия settings.json.bak,
#      запись через Write-HmUserFile; все прочие ключи и хуки сохраняются. Хук, записанный прежней версией (timeout 2,
#      без timeout, другой путь), приводится к timeout 1 НА МЕСТЕ — без второй группы; копия settings.json.bak при этом
#      остаётся от первой правки (в ней оригинал владельца) и не перезаписывается.
#   7. Индекс скиллов и памяти (skill_decision_router.py build --require-onnx) — де-элевированно; не собрался — соберётся
#      сам (exit 121); собрался только лексически (ONNX не поднялся, код 2) — тоже ЧАСТИЧНО (exit 121), а не «готово».
#   8. Разрешение ~/.ai-driverpack\local-decision.json — ПОСЛЕДНИМ, после хука и индекса: в нём проверенная готовность
#      (hookRegistered, onnxReady, ready = оба, mock). Повторный запуск пропускает установку (exit 120), только если готово
#      всё — отметки разрешения, хук с timeout 1, пакеты окружения, модель; частичная установка ставится заново.
# ~/.ai-driverpack, ~/.ai-driverpack\owned, ~/.claude\memory-graph, его cache и ipc закрываются для чужих ДО первой записи в
# них: защищённый DACL (наследование от профиля отрезано), полный доступ только у SYSTEM, Администраторов и пользователя.
# DACL ставится самому каталогу (SetFileSecurityW): уже лежащие внутри файлы обходом не переписываются, так что двойник
# файла по жёсткой ссылке за пределами ~/.claude своих прав не меняет.
# Свои файлы (разрешение, decision-python.txt, маркер владения) и каждый файл кэша — приватные САМИ: одна жёсткая ссылка и
# свой защищённый DACL; прежний файл не правится на месте, а заменяется новым (Write-HmLdPrivateFile). Кэши первой версии
# в memory-graph: skills_router_* убираются, notes_vectors.* (их читает memory_vec.py) пересоздаются приватными байт в байт.
# «Уже установлено» (exit 120) — только при закрытых правах всего этого (Test-HmLdPrivacyReady).
# Хук регистрируется с timeout 1 (секунда): это внешний предел Claude Code поверх собственного предохранителя хука 900 мс.
# Тест: HM_TEST_SANDBOX=1 и HM_DECISION_MOCK_ONNX_DIR — модель копируется из папки-заглушки, сеть (PyPI, HuggingFace)
# и Python не трогаются; профиль берётся из USERPROFILE и только внутри HM_SANDBOX_DIR. Вне песочницы заглушка игнорируется.
$ErrorActionPreference = 'Continue'
$TEST = ($env:HM_TEST_SANDBOX -eq '1')
# Уборка осиротевших задач планировщика (_deelev.ps1 делает её при подключении) меняет машину, поэтому при
# подключении она выключена ВСЕГДА: личный роутер владельца (exit 120) и HM_DRY_RUN не должны трогать ничего.
# Её запускает этот скрипт сам — после всех проверок «пропустить», перед первой настоящей работой; песочница
# теста планировщик не трогает вовсе.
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
        $parts += (Join-Path $env:ProgramFiles 'nodejs')
    }
    $env:Path = ($parts | Where-Object { $_ }) -join ';'
}
Update-Path
$DRY = [bool]$env:HM_DRY_RUN
# HM_REPAIR — «1» (починить всё) или список id через запятую («local-decision,config»).
$REPAIR = ($env:HM_REPAIR -eq '1') -or ((',' + [string]$env:HM_REPAIR + ',') -match ',local-decision,')

$ModelRepo = 'Xenova/paraphrase-multilingual-MiniLM-L12-v2'
$ModelRev  = '2c4055b12046f11709e9df2c122e59ffbdc2f900'
$ModelBase = "https://huggingface.co/$ModelRepo/resolve/$ModelRev"
$ModelFiles = @(
    @{ Remote = 'onnx/model_quantized.onnx'; Name = 'model_quantized.onnx'; Bytes = 118308126; Sha = '66fc00f5f29afcaff34092e1bdd20008ca3918265a82fb9695a551e510cc4ebc' },
    @{ Remote = 'tokenizer.json'; Name = 'tokenizer.json'; Bytes = 17082913; Sha = 'b60b6b43406a48bf3638526314f3d232d97058bc93472ff2de930d43686fa441' },
    @{ Remote = 'config.json'; Name = 'config.json'; Bytes = 673; Sha = '05b570bff786faa5c4604152aa16f19f77ed6dfc31e47dd0f3dd987078693ac7' },
    @{ Remote = 'tokenizer_config.json'; Name = 'tokenizer_config.json'; Bytes = 496; Sha = '3f5961b9ac86288cccdb97f32fb848d6187c78e1603958c53f3ea1f296b7d8a2' },
    @{ Remote = 'special_tokens_map.json'; Name = 'special_tokens_map.json'; Bytes = 280; Sha = '06e405a36dfe4b9604f484f6a1e619af1a7f7d09e34a8555eb0b77b66318067f' }
)
# Диапазоны, а не точные версии: uv берёт самую новую версию с ГОТОВЫМ колесом под эту машину (--only-binary).
$PyPkgs = @('onnxruntime>=1.17,<2', 'tokenizers>=0.15,<1', 'numpy>=1.24,<3')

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
$claudeHome = Join-Path $userHome '.claude'
$hooksDir   = Join-Path $claudeHome 'hooks'
$scriptsDir = Join-Path $claudeHome 'scripts'
$graphDir   = Join-Path $claudeHome 'memory-graph'
$onnxDir    = Join-Path $graphDir 'onnx'
$cacheDir   = Join-Path $graphDir 'cache'
$ipcDir     = Join-Path $graphDir 'ipc'
$settings   = Join-Path $claudeHome 'settings.json'
$personal   = Join-Path $hooksDir 'skill-router-hook.py'
$routerDst  = Join-Path $scriptsDir 'skill_decision_router.py'
$hookDst    = Join-Path $hooksDir 'skill-decision-hook.mjs'
$memVec     = Join-Path $scriptsDir 'memory_vec.py'
$packDir    = Join-Path $userHome '.ai-driverpack'
$venvDir    = Join-Path $packDir 'decision-venv'
$venvPy     = Join-Path $venvDir 'Scripts\python.exe'
$venvReady  = Join-Path $venvDir '.hm-ready'
$pyTxt      = Join-Path $packDir 'decision-python.txt'
$permit     = Join-Path $packDir 'local-decision.json'
$owned      = Join-Path $packDir 'owned\local-decision'
$appRoot = Split-Path -Parent (Split-Path -Parent $PSScriptRoot)
$rtDir = Join-Path $appRoot 'ai-driverpack\runtimes'
if (-not (Test-Path -LiteralPath (Join-Path $rtDir 'claude-decision-router.py') -PathType Leaf)) {
    $rtDir = Join-Path $appRoot 'src\ai-driverpack\runtimes'
}
$routerSrc = Join-Path $rtDir 'claude-decision-router.py'
$hookSrc   = Join-Path $rtDir 'skill-decision-hook.mjs'
# Кэши первой версии роутера лежали прямо в memory-graph: свои (skills_router_*) убираются, а два файла, которые читает
# memory_vec.py (notes_vectors.*), остаются байт в байт, но пересоздаются приватными (одна ссылка, свой защищённый DACL).
$LdLegacyRetired = @('skills_router_vectors.npz', 'skills_router_meta.json', 'skills_router_server.json')
$LdLegacyShared  = @('notes_vectors.npz', 'notes_vectors.json')

# --- 1. Хостовая защита: личный роутер владельца — ни одной записи ---------------------------------------------------
if ((Test-Path -LiteralPath $personal) -or (Test-HmIsReparse $personal)) {
    Write-Host "В ~/.claude уже работает личный роутер скиллов (hooks\skill-router-hook.py) — его не трогаю и Decision-модель не ставлю. Пропускаю."
    exit 120
}

if ($DRY) {
    Write-Host "  [dry-run] WOULD: создать окружение $venvDir (uv venv, Python 3.12) и поставить onnxruntime, tokenizers, numpy только готовыми колёсами; под администратором — от имени пользователя"
    Write-Host "  [dry-run] WOULD: проверить или скачать модель $ModelRepo@$($ModelRev.Substring(0, 8)) (5 файлов, ~135 МБ, SHA-256 сверяется до записи) в $onnxDir"
    Write-Host "  [dry-run] WOULD: закрыть для чужих $packDir, его owned, $graphDir, $cacheDir и ipc (защищённый DACL: SYSTEM, Администраторы, пользователь); убрать кэши первой версии skills_router_* из $graphDir, а notes_vectors.* и файлы кэша пересоздать приватными (одна жёсткая ссылка, свой DACL) байт в байт"
    Write-Host "  [dry-run] WOULD: положить роутер $routerDst и хук $hookDst, добавить хук UserPromptSubmit с timeout 1 в ~/.claude\settings.json (копия .bak, чужие ключи и хуки не трогаю; хук прежней версии привожу к timeout 1 на месте)"
    Write-Host "  [dry-run] WOULD: собрать индекс скиллов и памяти (skill_decision_router.py build) в $graphDir"
    Write-Host "  [dry-run] WOULD: последним записать разрешение $permit с отметками готовности (ready, onnxReady, hookRegistered)"
    exit 0
}

$MOCK = ''
if ($TEST -and $env:HM_DECISION_MOCK_ONNX_DIR) { $MOCK = [string]$env:HM_DECISION_MOCK_ONNX_DIR }
$utf8 = New-Object System.Text.UTF8Encoding($false)

function ConvertTo-HmLdJsonString([string]$s) {
    $e = $s.Replace('\', '\\').Replace('"', '\"')
    $e = [regex]::Replace($e, '[\x00-\x1F]', { param($m) '\u{0:x4}' -f [int][char]$m.Value })
    return '"' + $e + '"'
}

function ConvertTo-HmLdJsonBool([bool]$Value) {
    if ($Value) { return 'true' }
    return 'false'
}

function Get-HmLdSha256([byte[]]$Bytes) {
    $sha = [System.Security.Cryptography.SHA256]::Create()
    try { return ([BitConverter]::ToString($sha.ComputeHash($Bytes)) -replace '-', '').ToLower() } finally { $sha.Dispose() }
}

# Файл модели на месте и совпадает с эталоном (в песочнице-заглушке достаточно непустого файла).
function Test-HmLdModelFile($Spec) {
    $p = Join-Path $onnxDir $Spec.Name
    if (-not (Test-Path -LiteralPath $p -PathType Leaf) -or (Test-HmIsReparse $p)) { return $false }
    $len = (Get-Item -LiteralPath $p -Force).Length
    if ($MOCK) { return ($len -gt 0) }
    if ($len -ne $Spec.Bytes) { return $false }
    try { return ((Get-HmFileSha256 -Path $p) -eq $Spec.Sha) } catch { return $false }
}

# Хук записан так, как его пишет этот установщик: settings.json — обычный файл (не ссылка), в hooks.UserPromptSubmit
# есть skill-decision-hook.mjs, и КАЖДАЯ такая запись — ровно наша команда с timeout 1. Хук прежней версии (timeout 2,
# без timeout, другой путь) — «не записан»: повторный запуск приведёт его к timeout 1, а не пропустит установку.
# JSON разбирает node, как в Register-HmLdHook: на вход — base64 файла, ответ — код выхода (0 — записан). В коде JS нет
# двойных кавычек (Windows PowerShell 5.1 портит их в аргументах внешних программ). Нет node — «не записан».
$HookCheckJs = @'
const fs = require('fs');
const raw = fs.readFileSync(0, 'utf8').trim();
const q = String.fromCharCode(34);
const cmd = 'node ' + q + process.argv[1] + q;
let text = raw ? Buffer.from(raw, 'base64').toString('utf8') : '';
if (text.charCodeAt(0) === 0xFEFF) { text = text.slice(1); }
let data = null;
try { data = JSON.parse(text); } catch (e) { process.exit(1); }
const hooks = (data && typeof data === 'object' && !Array.isArray(data)) ? data.hooks : null;
const ups = (hooks && typeof hooks === 'object' && !Array.isArray(hooks)) ? hooks.UserPromptSubmit : null;
const found = [];
for (const g of (Array.isArray(ups) ? ups : [])) { if (!!g && Array.isArray(g.hooks)) { for (const h of g.hooks) { if (!!h && typeof h.command === 'string' && h.command.indexOf('skill-decision-hook.mjs') !== -1) { found.push(h); } } } }
process.exit(found.length > 0 && found.every((h) => h.timeout === 1 && h.command === cmd) ? 0 : 1);
'@
$HookCheckJsLine = (($HookCheckJs -split "`r?`n") | Where-Object { $_.Trim() }) -join ' '

function Test-HmLdHookRegistered {
    if (-not (Test-Path -LiteralPath $settings -PathType Leaf) -or (Test-HmIsReparse $settings)) { return $false }
    $node = Get-Command node.exe -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
    if (-not $node -or -not $node.Source) { return $false }
    try {
        $b64 = [Convert]::ToBase64String([IO.File]::ReadAllBytes($settings))
        $env:NODE_OPTIONS = $null; $env:NODE_PATH = $null
        $b64 | & $node.Source -e $HookCheckJsLine ($hookDst.Replace('\', '/')) 2>$null | Out-Null
        return ($LASTEXITCODE -eq 0)
    } catch { return $false }
}

# Разрешение говорит «готово»: обычный файл (не ссылка, не больше 64 КБ), в котором "ready", "onnxReady" и
# "hookRegistered" — true; вне песочницы-заглушки ещё и "mock": false. Его пишет только конец установки (раздел 9).
function Test-HmLdPermitReady {
    if (-not (Test-Path -LiteralPath $permit -PathType Leaf) -or (Test-HmIsReparse $permit)) { return $false }
    try {
        if ((Get-Item -LiteralPath $permit -Force).Length -gt 65536) { return $false }
        $t = [IO.File]::ReadAllText($permit)
    } catch { return $false }
    foreach ($k in @('ready', 'onnxReady', 'hookRegistered')) {
        if ($t -cnotmatch ('(?m)^\s*"' + $k + '":\s*true,?\s*$')) { return $false }
    }
    if ((-not $MOCK) -and ($t -cnotmatch '(?m)^\s*"mock":\s*false,?\s*$')) { return $false }
    return $true
}

# В окружении стоят все три пакета (каталоги в Lib\site-packages), а не только python.exe и отметка .hm-ready.
function Test-HmLdVenvPackages {
    foreach ($p in @('onnxruntime', 'tokenizers', 'numpy')) {
        if (-not (Test-Path -LiteralPath (Join-Path $venvDir ('Lib\site-packages\' + $p)) -PathType Container)) { return $false }
    }
    return $true
}

# --- Права: каталоги и файлы компонента — только для своих ------------------------------------------------------------
# Свои — SYSTEM, Администраторы, текущий пользователь и, если это обычная учётная запись (S-1-5-21-…), владелец профиля
# $userHome. Повторы убраны.
function Get-HmLdPrivateSids {
    if ($script:HmLdSidsCache) { return ,$script:HmLdSidsCache }
    $sids = New-Object System.Collections.Generic.List[string]
    foreach ($s in @('S-1-5-18', 'S-1-5-32-544', [System.Security.Principal.WindowsIdentity]::GetCurrent().User.Value)) {
        if ($s -and -not $sids.Contains($s)) { $sids.Add($s) }
    }
    if ($userHome -and [System.IO.Directory]::Exists($userHome)) {
        $o = ''
        try { $o = [string][System.IO.Directory]::GetAccessControl($userHome).GetOwner([System.Security.Principal.SecurityIdentifier]).Value } catch { $o = '' }
        if ($o -match '^S-1-5-21-' -and -not $sids.Contains($o)) { $sids.Add($o) }
    }
    $script:HmLdSidsCache = $sids.ToArray()
    return ,$script:HmLdSidsCache
}

# Правила объекта (каталога или файла) заменяются своими: наследование отрезано без копирования унаследованного, явные
# записи сняты все (и чужие, и свои с иными правами), затем полный доступ каждому SID из $Sids; $Inherit — флаги
# наследования новых записей ('ContainerInherit, ObjectInherit' у каталога, 'None' у файла).
function Set-HmLdPrivateRules($Acl, [string[]]$Sids, [string]$Inherit) {
    $Acl.SetAccessRuleProtection($true, $false)
    foreach ($rule in @($Acl.GetAccessRules($true, $false, [System.Security.Principal.SecurityIdentifier]))) {
        $Acl.PurgeAccessRules($rule.IdentityReference)
    }
    foreach ($s in $Sids) {
        $Acl.AddAccessRule((New-Object System.Security.AccessControl.FileSystemAccessRule((New-Object System.Security.Principal.SecurityIdentifier($s)),
            [System.Security.AccessControl.FileSystemRights]::FullControl, [System.Security.AccessControl.InheritanceFlags]$Inherit,
            [System.Security.AccessControl.PropagationFlags]::None, [System.Security.AccessControl.AccessControlType]::Allow)))
    }
}

# Итог, перечитанный с диска: наследование отрезано, запись есть, и все записи — «разрешить» для своих SID. Иначе исключение.
function Assert-HmLdPrivateAcl($Acl, [string[]]$Sids, [string]$Path) {
    if (-not $Acl.AreAccessRulesProtected) { throw "наследование прав не отрезано: $Path" }
    $rules = @($Acl.GetAccessRules($true, $true, [System.Security.Principal.SecurityIdentifier]))
    if ($rules.Count -eq 0) { throw "в правах не осталось ни одной записи: $Path" }
    foreach ($r in $rules) {
        if ($r.AccessControlType -ne [System.Security.AccessControl.AccessControlType]::Allow -or $Sids -notcontains $r.IdentityReference.Value) {
            throw "в правах осталась чужая запись ($($r.IdentityReference.Value)): $Path"
        }
    }
}

# Каталог только для своих, с наследованием на всё внутри: файлы, созданные в нём после этого (разрешение, закреплённый
# python, маркер владения, кэш роутера), получают только эти права, а не права профиля или %TEMP%. Под администратором
# права меняются по пути, поэтому каталог на время правки закреплён (Open-HmPinnedDir: цепочка от опоры проверена на
# ссылки, подменить каталог ссылкой до конца правки нельзя). DACL ставится САМОМУ каталогу (SetFileSecurityW, без обхода
# содержимого): [IO.Directory]::SetAccessControl (SetNamedSecurityInfo) заново проставил бы унаследованные права КАЖДОМУ
# уже лежащему внутри файлу — а у файла-двойника по жёсткой ссылке дескриптор безопасности один на все имена, и обход
# переписал бы права чужого файла за пределами ~/.claude через наше имя. Уже лежащие свои файлы делаются приватными
# поштучно: Write-HmLdPrivateFile, Restrict-HmLdExistingFile, Clear-HmLdLegacyCaches, Protect-HmLdDirFiles. Сбой — исключение.
function Protect-HmLdDir([string]$Dir) {
    $pin = Open-HmPinnedDir -Dir $Dir -Anchor (Get-HmTrustAnchor -Path $Dir)
    try {
        $sids = Get-HmLdPrivateSids
        $acl = [System.IO.Directory]::GetAccessControl($Dir)
        Set-HmLdPrivateRules $acl $sids 'ContainerInherit, ObjectInherit'
        $N = Get-HmLdNative
        # DACL_SECURITY_INFORMATION | PROTECTED_DACL_SECURITY_INFORMATION (0x80000004): права одного объекта, наследование отрезано.
        if (-not $N::SetFileSecurityW($Dir, [uint32]2147483652, $acl.GetSecurityDescriptorBinaryForm())) {
            throw (New-Object System.ComponentModel.Win32Exception([System.Runtime.InteropServices.Marshal]::GetLastWin32Error()))
        }
        Assert-HmLdPrivateAcl ([System.IO.Directory]::GetAccessControl($Dir)) $sids $Dir
    } finally { $pin.Stream.Dispose() }
}

# --- Приватные файлы: одна жёсткая ссылка и свой защищённый DACL, без правки прав «на месте» ---------------------------
# Права прежнего файла НЕ меняются на месте (SetAccessControl): у файла с несколькими жёсткими ссылками один дескриптор
# безопасности на всех, и правка через наше имя переписала бы права чужого файла-двойника за пределами ~/.claude. Вместо
# этого рядом создаётся НОВЫЙ файл (CreateNew — одна ссылка) сразу с защищённым DACL, прежнее ИМЯ снимается
# (File.Delete убирает только запись в нашем каталоге, двойник со своими байтами и правами не тронут), новый файл ложится
# на это имя. Число ссылок читается GetFileInformationByHandle (nNumberOfLinks, смещение 40 в 52-байтной
# BY_HANDLE_FILE_INFORMATION); DACL каталога ставит SetFileSecurityW (только самому объекту, без обхода содержимого —
# Protect-HmLdDir). Системные вызовы — сборкой в памяти (Reflection.Emit), как Get-HmFsNative: ни компилятора, ни файла
# в %TEMP%.
function Get-HmLdNative {
    if ($script:HmLdNative) { return $script:HmLdNative }
    $an  = New-Object System.Reflection.AssemblyName('HmLdNative')
    $asm = [AppDomain]::CurrentDomain.DefineDynamicAssembly($an, [System.Reflection.Emit.AssemblyBuilderAccess]::Run)
    $mod = $asm.DefineDynamicModule('HmLdNative')
    $tb  = $mod.DefineType('HmLdNative.Native', [System.Reflection.TypeAttributes]'Public, Class, Abstract, Sealed')
    $dia = [System.Runtime.InteropServices.DllImportAttribute]
    $ctor   = $dia.GetConstructor([Type[]]@([string]))
    $fields = [System.Reflection.FieldInfo[]]@($dia.GetField('SetLastError'), $dia.GetField('CharSet'), $dia.GetField('ExactSpelling'))
    $values = [object[]]@($true, [System.Runtime.InteropServices.CharSet]::Unicode, $true)
    $sigs = @(
        @('kernel32.dll', 'GetFileInformationByHandle', [bool], [Type[]]@([IntPtr], [IntPtr])),
        @('advapi32.dll', 'SetFileSecurityW', [bool], [Type[]]@([string], [uint32], [byte[]])),
        # Атомарная замена имени (Write-HmLdPrivateFile): MOVEFILE_REPLACE_EXISTING | MOVEFILE_WRITE_THROUGH.
        @('kernel32.dll', 'MoveFileExW', [bool], [Type[]]@([string], [string], [uint32]))
    )
    foreach ($s in $sigs) {
        $mb = $tb.DefineMethod($s[1], [System.Reflection.MethodAttributes]'Public, Static, PinvokeImpl', $s[2], [Type[]]$s[3])
        $mb.SetCustomAttribute((New-Object System.Reflection.Emit.CustomAttributeBuilder($ctor, [object[]]@($s[0]), $fields, $values)))
    }
    $script:HmLdNative = $tb.CreateType()
    return $script:HmLdNative
}

# Число жёстких ссылок файла; -1 — не прочиталось (это «не приватный»). Открытие «только за атрибутами» общий доступ не
# проверяет и чужим дескрипторам не мешает; ссылку (reparse) вызывающий отсеивает раньше.
function Get-HmLdLinkCount([string]$Path) {
    $fs = $null
    $buf = [IntPtr]::Zero
    try {
        $fs = New-Object System.IO.FileStream($Path, [System.IO.FileMode]::Open, [System.Security.AccessControl.FileSystemRights]::ReadAttributes,
            [System.IO.FileShare]'ReadWrite, Delete', 1, [System.IO.FileOptions]::None)
        $buf = [System.Runtime.InteropServices.Marshal]::AllocHGlobal(52)
        $N = Get-HmLdNative
        if (-not $N::GetFileInformationByHandle($fs.SafeFileHandle.DangerousGetHandle(), $buf)) { return -1 }
        return [int][System.Runtime.InteropServices.Marshal]::ReadInt32($buf, 40)
    } catch { return -1 }
    finally {
        if ($buf -ne [IntPtr]::Zero) { [System.Runtime.InteropServices.Marshal]::FreeHGlobal($buf) }
        if ($fs) { $fs.Dispose() }
    }
}

# Запись каталога есть (файл, каталог или ссылка — в том числе висячая): атрибуты читаются у самой записи.
function Test-HmLdEntryExists([string]$Path) {
    try { [void][System.IO.File]::GetAttributes($Path); return $true } catch { return $false }
}

# Каталог только для своих: существует, не ссылка, DACL защищён и в нём лишь свои SID (Assert-HmLdPrivateAcl).
function Test-HmLdPrivateDir([string]$Path) {
    try {
        if (-not [System.IO.Directory]::Exists($Path) -or (Test-HmIsReparse $Path)) { return $false }
        Assert-HmLdPrivateAcl ([System.IO.Directory]::GetAccessControl($Path)) (Get-HmLdPrivateSids) $Path
        return $true
    } catch { return $false }
}

# Файл только для своих: обычный файл (не ссылка, не каталог), РОВНО одна жёсткая ссылка и свой защищённый DACL.
function Test-HmLdPrivateFile([string]$Path) {
    try {
        if (-not [System.IO.File]::Exists($Path) -or (Test-HmIsReparse $Path)) { return $false }
        if ((Get-HmLdLinkCount $Path) -ne 1) { return $false }
        Assert-HmLdPrivateAcl ([System.IO.File]::GetAccessControl($Path)) (Get-HmLdPrivateSids) $Path
        return $true
    } catch { return $false }
}

# Приватный файл $Path с содержимым $Bytes. Под закрепкой родителя: ссылка или каталог на месте файла — отказ; новый
# временный файл (CreateNew, одна ссылка) рождается СРАЗУ с защищённым DACL своих SID (без окна с наследованными правами),
# его права и число ссылок сверяются по дескриптору; затем ОДИН вызов MoveFileExW(MOVEFILE_REPLACE_EXISTING |
# MOVEFILE_WRITE_THROUGH) отдаёт имя временному файлу — атомарно, с его inode (одна ссылка) и его DACL. Прежний файл не
# удаляется заранее, не открывается на запись и его права не меняются никогда: двойник по жёсткой ссылке сохраняет байты,
# DACL и атрибуты, а при сбое переноса прежний файл остаётся на месте целиком (окна «файла нет» не бывает). Цель с
# атрибутом «только чтение» — отказ сразу (без повторов), при любом числе ссылок: атрибут принадлежит ФАЙЛУ, снятый через
# наше имя он снялся бы и у двойника по жёсткой ссылке, а число ссылок, прочитанное раньше, ничего не говорит о том, во что
# имя разрешится в миг правки. Атрибут здесь не меняется никогда: его снимает владелец, следующий запуск файл заменит.
# До восьми попыток переноса (антивирус, индексатор), перед каждой — снова проверка на ссылку и на «только чтение». Итог
# перепроверяется (Test-HmLdPrivateFile). Сбой — исключение с причиной.
function Write-HmLdPrivateFile {
    param([Parameter(Mandatory = $true)][string]$Path, [Parameter(Mandatory = $true)][AllowEmptyCollection()][byte[]]$Bytes)
    $full = [System.IO.Path]::GetFullPath($Path)
    $dir = [System.IO.Path]::GetDirectoryName($full)
    $N = Get-HmLdNative
    $pin = Open-HmPinnedDir -Dir $dir -Anchor (Get-HmTrustAnchor -Path $dir)
    $tmpName = '.hm-ld-' + [guid]::NewGuid().ToString('N') + '.tmp'
    $tmp = Join-Path $dir $tmpName
    $created = $false
    $fs = $null
    try {
        if ((Test-HmIsReparse $full) -or [System.IO.Directory]::Exists($full)) { throw "на месте файла ссылка или каталог: $full" }
        $sids = Get-HmLdPrivateSids
        $sec = New-Object System.Security.AccessControl.FileSecurity
        Set-HmLdPrivateRules $sec $sids 'None'
        $fs = New-Object System.IO.FileStream($tmp, [System.IO.FileMode]::CreateNew,
            [System.Security.AccessControl.FileSystemRights]'Write, ReadPermissions, ReadAttributes', [System.IO.FileShare]::None, 4096,
            [System.IO.FileOptions]::None, $sec)
        $created = $true
        $got = [string](Get-HmHandlePath ($fs.SafeFileHandle.DangerousGetHandle()))
        if (-not [string]::Equals($got, $pin.Real + '\' + $tmpName, [System.StringComparison]::OrdinalIgnoreCase)) {
            throw "временный файл лёг не в ту папку (её подменили): $full"
        }
        $fs.Write($Bytes, 0, $Bytes.Length)
        $fs.Flush()
        Assert-HmLdPrivateAcl ($fs.GetAccessControl()) $sids $tmp
        $fs.Dispose(); $fs = $null
        if ((Get-HmLdLinkCount $tmp) -ne 1) { throw "у временного файла не одна жёсткая ссылка: $tmp" }
        $placed = $false
        for ($try = 1; -not $placed; $try++) {
            if ((Test-HmIsReparse $full) -or [System.IO.Directory]::Exists($full)) { throw "на месте файла появилась ссылка или каталог: $full" }
            if ([System.IO.File]::Exists($full) -and ([int][System.IO.File]::GetAttributes($full) -band [int][System.IO.FileAttributes]::ReadOnly)) {
                throw (New-Object System.InvalidOperationException("отказ: на целевом файле стоит атрибут «только чтение» — чужие метаданные не меняю: $full"))
            }
            try {
                if (-not $N::MoveFileExW($tmp, $full, [uint32]9)) {
                    throw (New-Object System.ComponentModel.Win32Exception([System.Runtime.InteropServices.Marshal]::GetLastWin32Error()))
                }
                $placed = $true
            } catch [System.IO.IOException], [System.UnauthorizedAccessException], [System.ComponentModel.Win32Exception] {
                if ($try -ge 8) { throw }
                Start-Sleep -Milliseconds (150 * $try)
            }
        }
        $created = $false
        if (-not (Test-HmLdPrivateFile $full)) { throw "файл после записи не приватный (права или число ссылок): $full" }
    } finally {
        if ($fs) { $fs.Dispose() }
        if ($created) { try { [System.IO.File]::Delete($tmp) } catch { } }
        $pin.Stream.Dispose()
    }
}

# Уже лежащий файл — приватным, байт в байт: нет файла — ничего; ссылка или каталог на его месте — отказ; уже приватный
# (одна ссылка, свой защищённый DACL) — ничего. Иначе содержимое читается через дескриптор, сверенный с настоящим путём
# под закрепкой родителя (не больше $MaxBytes), и ложится НОВЫМ файлом через Write-HmLdPrivateFile.
function Restrict-HmLdExistingFile {
    param([Parameter(Mandatory = $true)][string]$Path, [long]$MaxBytes = 67108864)
    $full = [System.IO.Path]::GetFullPath($Path)
    if (-not (Test-HmLdEntryExists $full)) { return }
    $dir = [System.IO.Path]::GetDirectoryName($full)
    $bytes = $null
    $pin = Open-HmPinnedDir -Dir $dir -Anchor (Get-HmTrustAnchor -Path $dir)
    $fs = $null
    try {
        if ((Test-HmIsReparse $full) -or [System.IO.Directory]::Exists($full)) { throw "на месте файла ссылка или каталог: $full" }
        if (Test-HmLdPrivateFile $full) { return }
        $fs = New-Object System.IO.FileStream($full, [System.IO.FileMode]::Open, [System.IO.FileAccess]::Read, [System.IO.FileShare]'ReadWrite, Delete')
        $got = [string](Get-HmHandlePath ($fs.SafeFileHandle.DangerousGetHandle()))
        if (-not [string]::Equals($got, $pin.Real + '\' + [System.IO.Path]::GetFileName($full), [System.StringComparison]::OrdinalIgnoreCase)) {
            throw "файл не там, где проверяли (на пути ссылка или файл подменили): $full"
        }
        if ($fs.Length -gt $MaxBytes) { throw "файл больше $MaxBytes байт — не переписываю: $full" }
        $bytes = New-Object byte[] ([int]$fs.Length)
        $off = 0
        while ($off -lt $bytes.Length) {
            $n = $fs.Read($bytes, $off, $bytes.Length - $off)
            if ($n -le 0) { throw "файл укоротился во время чтения: $full" }
            $off += $n
        }
    } finally {
        if ($fs) { $fs.Dispose() }
        $pin.Stream.Dispose()
    }
    if ($null -ne $bytes) { Write-HmLdPrivateFile -Path $full -Bytes $bytes }
}

# Временный файл записи: роутера ("<имя>.tmp-<pid>-<16 hex>") или свой (".hm-ld-<guid>.tmp"). Свежий — чужая запись в
# работе (не трогаем), старше пяти минут — остаток сбоя.
function Test-HmLdTempName([string]$Name) {
    return ($Name -match '\.tmp-\d+-[0-9a-f]{16}$' -or $Name -match '^\.hm-ld-[0-9a-f]{32}\.tmp$')
}

# Кэши первой версии: в закреплённом memory-graph свои файлы роутера (skills_router_*) снимаются — сама запись, будь то
# файл или ссылка (цель не читается и не трогается), каталог на их месте — отказ; notes_vectors.* — приватными байт в байт.
function Clear-HmLdLegacyCaches {
    $pin = Open-HmPinnedDir -Dir $graphDir -Anchor (Get-HmTrustAnchor -Path $graphDir)
    try {
        foreach ($n in $LdLegacyRetired) {
            $p = Join-Path $graphDir $n
            if (-not (Test-HmLdEntryExists $p)) { continue }
            $a = [System.IO.File]::GetAttributes($p)
            $isDir = [bool]([int]$a -band [int][System.IO.FileAttributes]::Directory)
            $isLink = [bool]([int]$a -band [int][System.IO.FileAttributes]::ReparsePoint)
            if ($isDir -and -not $isLink) { throw "на месте устаревшего кэша роутера каталог: $p" }
            Remove-HmEntryOnce -Path $p -IsDir $isDir
        }
    } finally { $pin.Stream.Dispose() }
    foreach ($n in $LdLegacyShared) { Restrict-HmLdExistingFile -Path (Join-Path $graphDir $n) }
}

# Каждый файл приватного каталога ($cacheDir, $ipcDir) — приватный САМ: явная чужая запись в правах файла и жёсткая
# ссылка наружу заменяются новым файлом с одной ссылкой. Ссылка или каталог внутри — отказ; файл больше 64 МБ (наш кэш
# таким не бывает) и старый временный файл — убираются; свежий временный файл и закрепки (.hm-pin-*) не трогаются.
function Protect-HmLdDirFiles([string]$Dir) {
    if (-not [System.IO.Directory]::Exists($Dir)) { return }
    $pin = Open-HmPinnedDir -Dir $Dir -Anchor (Get-HmTrustAnchor -Path $Dir)
    $todo = New-Object System.Collections.Generic.List[string]
    try {
        foreach ($e in (New-Object System.IO.DirectoryInfo($Dir)).GetFileSystemInfos()) {
            if ($e.Name -eq $pin.Name -or $e.Name -match '^\.hm-pin-[0-9a-f]{32}$') { continue }
            $a = [int]$e.Attributes
            if ($a -band [int][System.IO.FileAttributes]::ReparsePoint) { throw "в приватном каталоге ссылка (symlink/junction): $($e.FullName)" }
            if ($a -band [int][System.IO.FileAttributes]::Directory) { throw "в приватном каталоге посторонний каталог: $($e.FullName)" }
            $old = ([DateTime]::UtcNow - $e.LastWriteTimeUtc).TotalSeconds -gt 300
            if ((Test-HmLdTempName $e.Name) -or ([System.IO.FileInfo]$e).Length -gt 67108864) {
                if ((Test-HmLdTempName $e.Name) -and -not $old) { continue }
                Remove-HmEntryOnce -Path $e.FullName -IsDir $false
                continue
            }
            $todo.Add($e.FullName)
        }
    } finally { $pin.Stream.Dispose() }
    foreach ($f in $todo) { Restrict-HmLdExistingFile -Path $f }
}

# Приватность готова — без неё повторный запуск НЕ пропускает установку (exit 120): каталоги memory-graph, cache,
# ~/.ai-driverpack, owned и (если есть) ipc — только для своих; разрешение, закреплённый python (вне заглушки) и маркер
# владения (если есть) — приватные файлы; устаревших skills_router_* нет; notes_vectors.* (если есть) и каждый файл в cache
# и ipc — приватные файлы с одной ссылкой.
function Test-HmLdPrivacyReady {
    foreach ($d in @($graphDir, $cacheDir, $packDir, (Split-Path -Parent $owned))) { if (-not (Test-HmLdPrivateDir $d)) { return $false } }
    $hasIpc = Test-HmLdEntryExists $ipcDir
    if ($hasIpc -and -not (Test-HmLdPrivateDir $ipcDir)) { return $false }
    if (-not (Test-HmLdPrivateFile $permit)) { return $false }
    if ((-not $MOCK) -and -not (Test-HmLdPrivateFile $pyTxt)) { return $false }
    if ((Test-HmLdEntryExists $owned) -and -not (Test-HmLdPrivateFile $owned)) { return $false }
    foreach ($n in $LdLegacyRetired) { if (Test-HmLdEntryExists (Join-Path $graphDir $n)) { return $false } }
    foreach ($n in $LdLegacyShared) {
        $p = Join-Path $graphDir $n
        if ((Test-HmLdEntryExists $p) -and -not (Test-HmLdPrivateFile $p)) { return $false }
    }
    foreach ($d in @($cacheDir, $ipcDir)) {
        if (-not [System.IO.Directory]::Exists($d)) { continue }
        try { $entries = (New-Object System.IO.DirectoryInfo($d)).GetFileSystemInfos() } catch { return $false }
        foreach ($e in $entries) {
            if ($e.Name -match '^\.hm-pin-[0-9a-f]{32}$') { continue }
            if (-not (Test-HmLdPrivateFile $e.FullName)) { return $false }
        }
    }
    return $true
}

# Внешняя программа от имени пользователя: под администратором — де-элевированно (задача планировщика, запасной путь —
# токен оболочки Explorer), без прав — напрямую. $true — программа отработала от имени пользователя и вернула 0.
# $script:HmLdLastCode — её код выхода ($null — запуск от имени пользователя не состоялся): build различает по нему
# «индекс не собран» и «ONNX не поднялся» (--require-onnx, код 2).
$isElev = (Test-HmAdmin)
$script:HmLdLastCode = $null
function Invoke-HmAsProfileUser {
    param([Parameter(Mandatory = $true)][string]$Exe, [string[]]$Arguments = @(),
          [Parameter(Mandatory = $true)][string]$Label, [int]$TimeoutSec = 900)
    $script:HmLdLastCode = $null
    if ($isElev) {
        $r = Invoke-HmDeElevatedSafe -Exe $Exe -Arguments $Arguments -Label $Label -TimeoutSec $TimeoutSec
        if ($null -ne $r -and $r.Gate -eq 'medium') { $script:HmLdLastCode = $r.Code }
        if ($null -ne $r -and $r.Gate -eq 'medium' -and $r.Code -eq 0) { return $true }
        $why = if ($null -eq $r) { 'де-элевация не вернула результата' }
               elseif ($r.Gate -eq 'medium') { "код выхода $($r.Code)" }
               else { "запуск от имени пользователя не удался (Gate=$($r.Gate)$(if ($r.ShellReason) { ': ' + $r.ShellReason }))" }
        Write-Host "  ${Label}: $why"
        return $false
    }
    & $Exe @Arguments 2>&1 | ForEach-Object { Write-Host ('  ' + [string]$_) }
    $code = $LASTEXITCODE
    $script:HmLdLastCode = $code
    if ($code -eq 0) { return $true }
    Write-Host "  ${Label}: код выхода $code"
    return $false
}

function Find-HmUvExe {
    $la = if ($env:LOCALAPPDATA) { $env:LOCALAPPDATA } else { Join-Path $userHome 'AppData\Local' }
    foreach ($c in @((Join-Path $la 'Programs\uv\uv.exe'), (Join-Path $userHome '.local\bin\uv.exe'))) {
        if (Test-Path -LiteralPath $c -PathType Leaf) { return $c }
    }
    $cmd = Get-Command uv.exe -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
    if ($cmd -and $cmd.Source) { return $cmd.Source }
    return $null
}

function Get-HmLdBytes([string]$Url) {
    try { [Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12 } catch { }
    $wc = New-Object System.Net.WebClient
    $wc.Headers['User-Agent'] = 'hamidun-setup'
    try { return ,$wc.DownloadData($Url) } finally { $wc.Dispose() }
}

# Пять файлов модели: на месте и верны — не трогаю; иначе скачиваю в память, сверяю размер и SHA-256 и только потом
# пишу. Чужую несовпавшую модель не затираю молча: она переименовывается в <имя>.bak.
function Install-HmLdModel {
    foreach ($f in $ModelFiles) {
        $dst = Join-Path $onnxDir $f.Name
        if (Test-HmLdModelFile $f) { Write-Host "  модель: $($f.Name) уже на месте и совпадает с эталоном — не качаю"; continue }
        if ($MOCK) {
            $src = Join-Path $MOCK $f.Name
            if (-not (Test-Path -LiteralPath $src -PathType Leaf) -or (Get-Item -LiteralPath $src -Force).Length -le 0) {
                Write-Host "ОШИБКА: в папке-заглушке модели нет файла $($f.Name) ($MOCK)."
                return $false
            }
            $bytes = [IO.File]::ReadAllBytes($src)
        } else {
            Write-Host "Скачиваю $($f.Name) ($([math]::Round($f.Bytes / 1MB, 1)) МБ) с HuggingFace..."
            try { $bytes = Get-HmLdBytes "$ModelBase/$($f.Remote)" }
            catch {
                Write-Host "ОШИБКА: не удалось скачать $($f.Name) ($($_.Exception.Message)). Проверь интернет и нажми «Повторить»."
                return $false
            }
            $actual = Get-HmLdSha256 $bytes
            if ($bytes.Length -ne $f.Bytes -or $actual -ne $f.Sha) {
                Write-Host "БЕЗОПАСНОСТЬ: НЕ СОВПАЛ SHA-256 файла модели $($f.Name) — файл подменён или повреждён. На диск ничего не записано, установка остановлена."
                Write-Host "  ожидалось: $($f.Sha) ($($f.Bytes) байт)"
                Write-Host "  получено:  $actual ($($bytes.Length) байт)"
                return $false
            }
        }
        # Копия чужой модели и запись новой — под ОДНОЙ закрепкой каталога onnx: цепочка от опоры проверена на
        # ссылки, каталог держится открытым и подменить его (или предка) между переименованием и записью нельзя.
        # Прежний [IO.File]::Move стоял вне закрепки: junction, подложенный за время скачивания, уводил
        # переименование за пределы ~/.claude. Ссылка на месте файла или копии — копию не делаем вовсе.
        $pin = $null
        try {
            $pin = Open-HmPinnedDir -Dir $onnxDir -Anchor (Get-HmTrustAnchor -Path $onnxDir)
            $bak = $dst + '.bak'
            if ((Test-Path -LiteralPath $dst -PathType Leaf) -and -not (Test-HmIsReparse $dst) -and -not $script:OwnedBefore -and
                -not (Test-Path -LiteralPath $bak) -and -not (Test-HmIsReparse $bak)) {
                [IO.File]::Move($dst, $bak)
                Write-Host "  прежний $($f.Name) не совпал с эталоном — сохранён как $($f.Name).bak"
            }
            # «Только чтение» не снимается никогда (атрибут общий у всех жёстких ссылок файла): на такой цели File.Replace
            # откажет, и файл останется как был.
            Write-HmFileSafe -Path $dst -Bytes $bytes
        } catch {
            Write-Host "ОШИБКА: не удалось записать $dst ($($_.Exception.Message))."
            return $false
        } finally {
            if ($pin) { $pin.Stream.Dispose() }
        }
        $script:ModelPlaced = $true
        Write-Host "  модель: $($f.Name) записан$(if (-not $MOCK) { ', целостность подтверждена (SHA-256)' })"
    }
    return $true
}

# Окружение ~/.ai-driverpack\decision-venv. Готово (.hm-ready) и не починка — переиспользуется.
function Install-HmLdVenv {
    if ((-not $REPAIR) -and (Test-Path -LiteralPath $venvPy -PathType Leaf) -and (Test-Path -LiteralPath $venvReady -PathType Leaf)) {
        Write-Host "Окружение $venvDir уже готово — не пересоздаю."
        return $true
    }
    if (Test-Path -LiteralPath $venvDir) {
        Write-Host "Убираю прежнее окружение $venvDir — строю заново..."
        try { Remove-HmTreeNoFollow -Path $venvDir -Anchor (Get-HmTrustAnchor -Path $packDir) }
        catch {
            Write-Host "ОШИБКА: не удалось убрать прежнее окружение $venvDir ($($_.Exception.Message)). Закрой Claude Code и нажми «Повторить»."
            return $false
        }
    }
    $uv = Find-HmUvExe
    if ($uv) {
        Write-Host "Создаю окружение Python 3.12 через uv ($uv): $venvDir"
        if (-not (Invoke-HmAsProfileUser -Exe $uv -Arguments @('venv', '--python', '3.12', $venvDir) -Label 'local-decision-uv-venv')) {
            Write-Host "ОШИБКА: uv не создал окружение $venvDir. Проверь интернет (uv может докачать Python 3.12) и нажми «Повторить»."
            return $false
        }
        Write-Host "Ставлю onnxruntime, tokenizers, numpy (PyPI, только готовые колёса)..."
        if (-not (Invoke-HmAsProfileUser -Exe $uv -Arguments (@('pip', 'install', '--python', $venvPy, '--only-binary', ':all:') + $PyPkgs) -Label 'local-decision-uv-pip')) {
            Write-Host "ОШИБКА: uv не поставил onnxruntime, tokenizers, numpy в $venvDir. Проверь интернет и нажми «Повторить»."
            return $false
        }
    } else {
        $py = Find-HmKnownPython
        if (-not $py) {
            Write-Host "ОШИБКА: не найден ни uv, ни Python (pydeps) — сначала установи компонент «uv», затем нажми «Повторить»."
            return $false
        }
        Write-Host "uv не найден — окружение создаю через $py"
        if (-not (Invoke-HmAsProfileUser -Exe $py -Arguments @('-I', '-m', 'venv', $venvDir) -Label 'local-decision-venv')) {
            Write-Host "ОШИБКА: python -m venv не создал $venvDir."
            return $false
        }
        if (-not (Invoke-HmAsProfileUser -Exe $venvPy -Arguments (@('-I', '-m', 'pip', 'install', '--only-binary', ':all:') + $PyPkgs) -Label 'local-decision-pip')) {
            Write-Host "ОШИБКА: pip не поставил onnxruntime, tokenizers, numpy в $venvDir. Проверь интернет и нажми «Повторить»."
            return $false
        }
    }
    if (-not (Test-Path -LiteralPath $venvPy -PathType Leaf)) {
        Write-Host "ОШИБКА: после установки нет $venvPy — окружение не подтверждено."
        return $false
    }
    try { Write-HmUserFile -Path $venvReady -Bytes ($utf8.GetBytes("onnxruntime tokenizers numpy`n")) } catch { }
    return $true
}

# memory_vec.py из старых паков читал память из жёстко прописанной папки проекта. Правим только обычный файл
# (не ссылку), копия до правки — memory_vec.py.bak (один раз).
function Repair-HmLdMemoryVec {
    if (-not (Test-Path -LiteralPath $memVec -PathType Leaf)) { return 'нет файла' }
    if (Test-HmIsReparse $memVec) { return 'ссылка — не трогаю' }
    $bytes = [IO.File]::ReadAllBytes($memVec)
    $text = $utf8.GetString($bytes)
    $re = New-Object System.Text.RegularExpressions.Regex('MEM\s*=\s*Path\.home\(\)\s*/\s*"\.claude"\s*/\s*"projects"\s*/\s*"[^"/\\]+"\s*/\s*"memory"')
    if (-not $re.IsMatch($text)) { return 'правка не нужна' }
    $fix = 'MEM = Path(__import__("os").environ.get("CLAUDE_MEMORY_DIR") or next((p.parent for p in sorted((Path.home() / ".claude" / "projects").glob("*/memory/MEMORY.md"), key=lambda q: q.stat().st_mtime, reverse=True)), Path.home() / ".claude" / "memory"))  # local-decision: no fixed project folder'
    $new = $re.Replace($text, $fix, 1)
    try {
        if (-not (Test-Path -LiteralPath ($memVec + '.bak'))) { Write-HmUserFile -Path ($memVec + '.bak') -Bytes $bytes }
        Write-HmUserFile -Path $memVec -Bytes ($utf8.GetBytes($new))
    } catch { return 'не записан (' + $_.Exception.Message + ')' }
    return 'исправлен (копия memory_vec.py.bak)'
}

# Хук UserPromptSubmit в ~/.claude\settings.json. Файл читает и пишет PowerShell (Write-HmUserFile, без хода по ссылкам);
# node только пересобирает JSON: на вход — base64 исходного текста, на выход — base64 нового. В коде JS нет двойных
# кавычек: Windows PowerShell 5.1 портит их в аргументах внешних программ. Коды: 0 — готов новый текст (хук добавлен
# новой группой), 10 — запись уже есть и она ровно наша (команда, timeout 1), 11 — готов новый текст: наши записи
# прежней версии (timeout 2, без timeout, другой путь) приведены к команде и timeout 1 НА МЕСТЕ, без новой группы,
# 12 — не JSON-объект, 13 — hooks не объект, 14 — UserPromptSubmit не массив, 15 — самопроверка не прошла.
$HookJs = @'
const fs = require('fs');
const raw = fs.readFileSync(0, 'utf8').trim();
const q = String.fromCharCode(34);
const cmd = 'node ' + q + process.argv[1] + q;
const stop = (code, out) => { if (out) { process.stdout.write(out); } process.exit(code); };
let text = raw ? Buffer.from(raw, 'base64').toString('utf8') : '';
if (text.charCodeAt(0) === 0xFEFF) { text = text.slice(1); }
let data = {};
if (text.trim()) { try { data = JSON.parse(text); } catch (e) { stop(12); } }
if (!data || typeof data !== 'object' || Array.isArray(data)) { stop(12); }
const hooks = data.hooks;
if (hooks !== undefined && (!hooks || typeof hooks !== 'object' || Array.isArray(hooks))) { stop(13); }
const ups = hooks ? hooks.UserPromptSubmit : undefined;
if (ups !== undefined && !Array.isArray(ups)) { stop(14); }
const ours = (h) => !!h && typeof h.command === 'string' && h.command.indexOf('skill-decision-hook.mjs') !== -1;
const oursIn = (list) => { const found = []; for (const g of (list || [])) { if (!!g && Array.isArray(g.hooks)) { for (const h of g.hooks) { if (ours(h)) { found.push(h); } } } } return found; };
const keysBefore = Object.keys(data).length;
const groupsBefore = (ups || []).length;
const mine = oursIn(ups);
if (mine.length && mine.every((h) => h.timeout === 1 && h.command === cmd)) { stop(10); }
if (mine.length) {
  for (const h of mine) { h.type = 'command'; h.command = cmd; h.timeout = 1; }
  const fixed = JSON.stringify(data, null, 2) + '\n';
  const check = JSON.parse(fixed);
  const again = oursIn(check.hooks.UserPromptSubmit);
  if (Object.keys(check).length !== keysBefore || check.hooks.UserPromptSubmit.length !== groupsBefore) { stop(15); }
  if (again.length !== mine.length || !again.every((h) => h.type === 'command' && h.command === cmd && h.timeout === 1)) { stop(15); }
  stop(11, Buffer.from(fixed, 'utf8').toString('base64'));
}
data.hooks = Object.assign({}, hooks || {});
data.hooks.UserPromptSubmit = (ups || []).concat([{ hooks: [{ type: 'command', command: cmd, timeout: 1 }] }]);
const out = JSON.stringify(data, null, 2) + '\n';
const back = JSON.parse(out);
if (Object.keys(back).length !== keysBefore + (hooks === undefined ? 1 : 0)) { stop(15); }
if (back.hooks.UserPromptSubmit.length !== groupsBefore + 1) { stop(15); }
stop(0, Buffer.from(out, 'utf8').toString('base64'));
'@
$HookJsLine = (($HookJs -split "`r?`n") | Where-Object { $_.Trim() }) -join ' '

function Register-HmLdHook([string]$NodeExe) {
    $r = [pscustomobject]@{ Status = 'failed'; Reason = '' }
    if ((Test-HmIsReparse $claudeHome) -or (Test-HmIsReparse $settings)) { $r.Reason = '~/.claude или settings.json — ссылка (symlink/junction), не трогаю'; return $r }
    $exists = Test-Path -LiteralPath $settings -PathType Leaf
    if ((Test-Path -LiteralPath $settings) -and -not $exists) { $r.Reason = 'settings.json — не файл'; return $r }
    $bytes = New-Object byte[] 0
    if ($exists) { try { $bytes = [IO.File]::ReadAllBytes($settings) } catch { $r.Reason = 'settings.json не читается (' + $_.Exception.Message + ')'; return $r } }
    $env:NODE_OPTIONS = $null; $env:NODE_PATH = $null
    $out = [Convert]::ToBase64String($bytes) | & $NodeExe -e $HookJsLine ($hookDst.Replace('\', '/')) 2>$null
    $code = $LASTEXITCODE
    switch ($code) {
        0 { }
        10 { $r.Status = 'present'; $r.Reason = 'хук уже записан в settings.json'; return $r }
        11 { }
        12 { $r.Reason = 'settings.json не разбирается как JSON-объект — файл не трогаю'; return $r }
        13 { $r.Reason = 'раздел hooks в settings.json — не объект, файл не трогаю'; return $r }
        14 { $r.Reason = 'hooks.UserPromptSubmit в settings.json — не массив, файл не трогаю'; return $r }
        default { $r.Reason = "пересборка JSON не прошла (node, код $code) — settings.json оставляю как есть"; return $r }
    }
    $bak = $settings + '.bak'
    try {
        $newBytes = [Convert]::FromBase64String((@($out) -join '').Trim())
        if ($code -eq 11) {
            # Приведение уже записанного хука к timeout 1: копия settings.json.bak — от ПЕРВОЙ правки, в ней оригинал
            # владельца, и она не перезаписывается; копии нет (и на её имени не ссылка) — делается сейчас.
            if (-not (Test-Path -LiteralPath $bak) -and -not (Test-HmIsReparse $bak)) { Write-HmUserFile -Path $bak -Bytes $bytes }
        } elseif ($exists) { Write-HmUserFile -Path $bak -Bytes $bytes }
        Write-HmUserFile -Path $settings -Bytes $newBytes
    } catch { $r.Reason = 'запись settings.json не удалась (' + $_.Exception.Message + ')'; return $r }
    if ($code -eq 11) {
        $r.Status = 'normalized'
        $r.Reason = 'timeout хука приведён к 1 (копия settings.json.bak — от первой правки)'
        return $r
    }
    $r.Status = 'added'
    $r.Reason = if ($exists) { 'копия до правки: settings.json.bak' } else { 'создан settings.json с хуком' }
    return $r
}

# --- 2. Уже установлено целиком — повторно не ставим (переустановка — «Переустановить», HM_REPAIR) -------------------
# «Целиком» — это проверенная готовность, а не наличие файлов: роутер и хук на месте, разрешение с отметками "ready",
# "onnxReady", "hookRegistered" (его пишет только конец установки), хук в settings.json с timeout 1, вне песочницы —
# окружение с пакетами onnxruntime, tokenizers, numpy, и все файлы модели. Частичная установка ("ready": false, exit 121)
# и хук прежней версии (timeout 2) ставятся заново, а не пропускаются.
$haveAll = (Test-Path -LiteralPath $routerDst -PathType Leaf) -and (Test-Path -LiteralPath $hookDst -PathType Leaf) -and
           (Test-HmLdPermitReady) -and (Test-HmLdHookRegistered) -and
           ([bool]$MOCK -or ((Test-Path -LiteralPath $venvPy -PathType Leaf) -and (Test-Path -LiteralPath $venvReady -PathType Leaf) -and
                             (Test-HmLdVenvPackages)))
if ($haveAll) { foreach ($f in $ModelFiles) { if (-not (Test-HmLdModelFile $f)) { $haveAll = $false; break } } }
# Готовность — это ещё и закрытые права: файл кэша с явной чужой записью, жёсткая ссылка на разрешение или кэш, устаревший
# кэш первой версии в memory-graph — повод довести установку, а не пропустить её.
if ((-not $REPAIR) -and $haveAll -and -not (Test-HmLdPrivacyReady)) {
    Write-Host "Локальная Decision-модель стоит, но права её служебных файлов и кэшей не закрыты (или остались кэши первой версии) — довожу."
    $haveAll = $false
}
if ((-not $REPAIR) -and $haveAll) {
    Write-Host "Локальная Decision-модель уже установлена ($routerDst, модель в $onnxDir) — пропускаю."
    exit 120
}

# Все проверки «пропустить» пройдены (личный роутер — 120, HM_DRY_RUN — 0, уже стоит — 120): только теперь, перед первой
# настоящей работой, — уборка осиротевших задач де-элевации от прерванных прошлых установок (подключение _deelev.ps1 её
# не делает: флаг выше). Сбой уборки установке не мешает.
if (-not $TEST) {
    try {
        $hmOrphanTags = @(Remove-HmOrphanTasks)
        if ($hmOrphanTags.Count -gt 0) {
            Write-Host ("Планировщик: убраны осиротевшие задачи прерванных установок (" + $hmOrphanTags.Count + "): " + ($hmOrphanTags -join ', '))
        }
    } catch { }
}

# --- 3. Предусловия --------------------------------------------------------------------------------------------------
$nodeCmd = Get-Command node.exe -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
if (-not $nodeCmd) {
    Write-Host "ОШИБКА: Node.js не найден — сначала установи компонент Node.js LTS (хук Claude Code работает на node)."
    exit 1
}
foreach ($src in @($routerSrc, $hookSrc)) {
    if (-not (Test-Path -LiteralPath $src -PathType Leaf)) {
        Write-Host "ОШИБКА: вшитый файл компонента не найден ($src)."
        exit 1
    }
}
foreach ($d in @($userHome, $claudeHome, $hooksDir, $scriptsDir, $graphDir, $onnxDir, $cacheDir, $ipcDir, $packDir, (Split-Path -Parent $owned), $venvDir,
                 $routerDst, $hookDst, $permit, $pyTxt, $owned)) {
    if (Test-HmIsReparse $d) {
        Write-Host "ОШИБКА: $d — ссылка (symlink/junction). Писать сквозь ссылку не буду — убери её и нажми «Повторить»."
        exit 1
    }
}
try {
    foreach ($d in @($claudeHome, $hooksDir, $scriptsDir, $graphDir, $onnxDir, $cacheDir, $packDir, (Split-Path -Parent $owned))) { [void](New-HmUserDir -Path $d) }
} catch {
    Write-Host "ОШИБКА: не удалось подготовить каталоги ($($_.Exception.Message))."
    exit 1
}
# Служебные каталоги закрываются для чужих ДО первой записи в них: разрешение local-decision.json, закреплённый python
# (decision-python.txt), маркер владения и кэш роутера наследуют защищённый DACL (SYSTEM, Администраторы, пользователь),
# а не права профиля (или %TEMP% песочницы). Закрытие каталога не трогает ЯВНЫЕ права уже лежащих в нём файлов, поэтому
# затем: устаревшие кэши первой версии в memory-graph убираются (skills_router_*) или пересоздаются приватными байт в байт
# (notes_vectors.*), и каждый файл в cache и ipc — приватный сам (одна ссылка, свой DACL), а не только его каталог.
try {
    Protect-HmLdDir $packDir
    Protect-HmLdDir (Split-Path -Parent $owned)
    Protect-HmLdDir $graphDir
    Protect-HmLdDir $cacheDir
    if ([System.IO.Directory]::Exists($ipcDir)) { Protect-HmLdDir $ipcDir }
    Clear-HmLdLegacyCaches
    Protect-HmLdDirFiles $cacheDir
    Protect-HmLdDirFiles $ipcDir
} catch {
    Write-Host "ОШИБКА: не удалось закрыть служебные каталоги и кэши для чужих ($($_.Exception.Message)). Нажми «Повторить»."
    exit 1
}

# --- 4. Окружение Python --------------------------------------------------------------------------------------------
if ($MOCK) { Write-Host "Песочница теста: окружение Python и сеть пропускаю, модель беру из $MOCK" }
elseif (-not (Install-HmLdVenv)) { exit 1 }

# --- 5. Модель ------------------------------------------------------------------------------------------------------
$script:OwnedBefore = Test-Path -LiteralPath $owned -PathType Leaf
$hadModel = Test-Path -LiteralPath (Join-Path $onnxDir 'model_quantized.onnx') -PathType Leaf
$script:ModelPlaced = $false
if (-not (Install-HmLdModel)) { exit 1 }

# --- 6. Роутер, хук, memory_vec.py и маркеры (разрешение — в разделе 9, после хука и индекса) --------------------------
# decision-python.txt и маркер владения — новыми приватными файлами (Write-HmLdPrivateFile): Write-HmUserFile поверх
# прежнего файла сохранил бы его права (File.Replace), а правка прав на месте задела бы файл-двойник по жёсткой ссылке.
try {
    Write-HmUserFile -Path $routerDst -Bytes ([IO.File]::ReadAllBytes($routerSrc))
    Write-HmUserFile -Path $hookDst -Bytes ([IO.File]::ReadAllBytes($hookSrc))
    if (-not $MOCK) {
        Write-HmLdPrivateFile -Path $pyTxt -Bytes ($utf8.GetBytes($venvPy + "`n"))
    }
    if ($script:OwnedBefore -or -not $hadModel) {
        Write-HmLdPrivateFile -Path $owned -Bytes ([System.Text.Encoding]::ASCII.GetBytes("local-decision model $ModelRev`n"))
    } elseif (Test-HmLdEntryExists $owned) {
        Restrict-HmLdExistingFile -Path $owned
    }
} catch {
    Write-Host "ОШИБКА: не удалось разложить роутер, хук или маркеры ($($_.Exception.Message))."
    exit 1
}
Write-Host "memory_vec.py: $(Repair-HmLdMemoryVec)"

# --- 7. Хук в settings.json -------------------------------------------------------------------------------------------
$partial = @()
$reg = Register-HmLdHook -NodeExe $nodeCmd.Source
switch ($reg.Status) {
    'added'      { Write-Host "Хук UserPromptSubmit добавлен в ~/.claude\settings.json ($($reg.Reason))." }
    'normalized' { Write-Host "Хук UserPromptSubmit был записан прежней версией — $($reg.Reason)." }
    'present'    { Write-Host "Хук UserPromptSubmit: $($reg.Reason) — оставляю как есть." }
    default      { $partial += "хук не записан в settings.json — $($reg.Reason). Добавь вручную в hooks.UserPromptSubmit команду: node `"$($hookDst.Replace('\', '/'))`" с timeout 1" }
}

# --- 8. Индекс скиллов и памяти ---------------------------------------------------------------------------------------
$buildOk = $false
if (-not $MOCK) {
    Write-Host "Собираю индекс скиллов и памяти (skill_decision_router.py build --require-onnx)..."
    # --require-onnx: индекс, собранный лексически из-за сломанного колеса onnxruntime или модели, — не успех ONNX (код 2).
    if (Invoke-HmAsProfileUser -Exe $venvPy -Arguments @('-I', $routerDst, 'build', '--require-onnx') -Label 'local-decision-build' -TimeoutSec 900) {
        $buildOk = $true
    } elseif ($script:HmLdLastCode -eq 2) {
        $partial += 'ONNX-движок не поднялся (onnxruntime, tokenizers или модель) — подсказки работают лексически (BM25); нажми «Переустановить»'
    } else {
        $partial += 'индекс скиллов не собран — роутер соберёт его сам при первом запросе'
    }
}

# --- 9. Разрешение компонента — последним, с проверенной готовностью ------------------------------------------------
# local-decision.json пишется только теперь, после хука и индекса, и хранит то, что проверено: hookRegistered — хук
# записан (добавлен, приведён к timeout 1 или уже был ровно нашим), onnxReady — build --require-onnx вернул 0 (в
# песочнице-заглушке ONNX не собирается), ready — оба. Его читают раздел 2 (повторный запуск), main.js и verify:
# "ready": false — установка частичная. Пишется новым приватным файлом (одна ссылка, свой DACL): права прежнего файла и
# его возможного двойника по жёсткой ссылке не наследуются и не меняются.
$hookOk = $reg.Status -in @('added', 'normalized', 'present')
$onnxOk = [bool]$MOCK -or $buildOk
$ready = $hookOk -and $onnxOk
$permitJson = '{' + "`n" +
              '  "component": "local-decision",' + "`n" +
              '  "version": "1.0.0",' + "`n" +
              '  "model": ' + (ConvertTo-HmLdJsonString "$ModelRepo@$ModelRev") + ',' + "`n" +
              '  "python": ' + (ConvertTo-HmLdJsonString $(if ($MOCK) { '' } else { $venvPy })) + ',' + "`n" +
              '  "ready": ' + (ConvertTo-HmLdJsonBool $ready) + ',' + "`n" +
              '  "onnxReady": ' + (ConvertTo-HmLdJsonBool $onnxOk) + ',' + "`n" +
              '  "hookRegistered": ' + (ConvertTo-HmLdJsonBool $hookOk) + ',' + "`n" +
              '  "mock": ' + (ConvertTo-HmLdJsonBool ([bool]$MOCK)) + ',' + "`n" +
              '  "installedAt": ' + (ConvertTo-HmLdJsonString ((Get-Date).ToUniversalTime().ToString('yyyy-MM-ddTHH:mm:ssZ'))) + "`n" +
              '}' + "`n"
try {
    Write-HmLdPrivateFile -Path $permit -Bytes ($utf8.GetBytes($permitJson))
} catch {
    Write-Host "ОШИБКА: не удалось записать разрешение компонента $permit ($($_.Exception.Message))."
    exit 1
}

# --- 10. Итог -------------------------------------------------------------------------------------------------------
foreach ($must in @($routerDst, $hookDst, $permit)) {
    if (-not (Test-Path -LiteralPath $must -PathType Leaf)) {
        Write-Host "ОШИБКА: после установки нет файла $must — установка не подтверждена."
        exit 1
    }
}
Write-Host "HM-RECEIPT path $routerDst"
Write-Host "HM-RECEIPT path $hookDst"
Write-Host "HM-RECEIPT path $permit"
if (-not $MOCK) { Write-Host "HM-RECEIPT path $venvDir" }
if (Test-Path -LiteralPath $owned -PathType Leaf) { Write-Host "HM-RECEIPT path $owned" }
if ($partial.Count) {
    Write-Host "Локальная Decision-модель установлена: $routerDst"
    Write-Host ("ЧАСТИЧНО: " + ($partial -join '; '))
    exit 121
}
Write-Host "Локальная Decision-модель установлена: роутер $routerDst, хук UserPromptSubmit, модель $ModelRepo в $onnxDir. Перезапусти Claude Code, чтобы он подхватил хук."
exit 0
