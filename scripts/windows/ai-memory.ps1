# AI Memory (5-Layer Persistent Store + Local System One Decision Model) — Windows
# Ставит рантайм ~/.ai-memory/ai-memory-runtime.mjs, команды ai-memory и ai-decide (как scripts/macos/ai-memory.sh:
# .cmd для cmd и PowerShell и POSIX-шим без расширения для Git Bash, через который Claude Code зовёт команды) и
# регистрирует MCP-сервер «ai-memory» в ~/.claude.json — аддитивно, с копией .claude.json.bak и атомарной записью,
# не трогая чужие ключи.
# Скрипт идёт под администратором: рантайм из профиля НЕ запускается (исполнение файла, который может
# править обычный пользователь, под админ-токеном), JSON правится здесь же, на PowerShell.
$ErrorActionPreference = 'Continue'
. (Join-Path $PSScriptRoot '_userpath.ps1')
. (Join-Path $PSScriptRoot '_linksafe.ps1')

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
# HM_REPAIR — список id через запятую («config,ai-memory»), а не флаг.
$REPAIR = ($env:HM_REPAIR -eq '1') -or ((',' + [string]$env:HM_REPAIR + ',') -match ',ai-memory,')

$userHome = Get-HmProfileRoot
if (-not $userHome) { $userHome = $env:USERPROFILE }
$memHome    = Join-Path $userHome '.ai-memory'
$binDir     = Join-Path $userHome '.local\bin'
$shimCmd    = Join-Path $binDir 'ai-decide.cmd'
$shimSh     = Join-Path $binDir 'ai-decide'
# Вторая команда — имя самого компонента (как в ai-memory.sh): тот же рантайм.
$shimMemCmd = Join-Path $binDir 'ai-memory.cmd'
$shimMemSh  = Join-Path $binDir 'ai-memory'
$runtimeDst = Join-Path $memHome 'ai-memory-runtime.mjs'
# Совместимый вход: одна строка import рантайма (старые записи MCP и проверка «установлено» смотрят сюда).
$compatDst  = Join-Path $memHome 'bin\ai-decide.mjs'
$appRoot = Split-Path -Parent (Split-Path -Parent $PSScriptRoot)
$runtimeSrc = Join-Path $appRoot 'ai-driverpack\runtimes\ai-memory-runtime.mjs'
if (-not (Test-Path -LiteralPath $runtimeSrc -PathType Leaf)) {
    $runtimeSrc = Join-Path $appRoot 'src\ai-driverpack\runtimes\ai-memory-runtime.mjs'
}

# ---- ~/.claude.json: строгий разбор и точечная вставка ------------------------------------------------------------
# ConvertFrom-Json в Windows PowerShell 5.1 падает на ключах, различающихся только регистром (в «projects»
# у Claude Code бывают «C:/…» и «c:/…»), а ConvertTo-Json переписал бы весь файл по-своему. Поэтому файл
# проверяется строгим сканером грамматики JSON (каждый знак текста — часть корректного токена, структура
# сходится), а запись «ai-memory» вставляется в текст точечно: остальные байты файла не меняются.

function ConvertFrom-HmJsonKeyToken([string]$Token) {
    if (-not $Token -or $Token.Length -lt 2) { return '' }
    $inner = $Token.Substring(1, $Token.Length - 2)
    if ($inner.IndexOf('\') -lt 0) { return $inner }
    return [regex]::Replace($inner, '\\(?:(["\\/bfnrt])|u([0-9a-fA-F]{4}))', {
        param($m)
        if ($m.Groups[2].Success) { return [string][char][Convert]::ToInt32($m.Groups[2].Value, 16) }
        switch ($m.Groups[1].Value) {
            '"' { '"' } '\' { '\' } '/' { '/' }
            'b' { [string][char]8 } 'f' { [string][char]12 }
            'n' { "`n" } 'r' { "`r" } 't' { "`t" }
            default { $m.Value }
        }
    })
}

# Возвращает $null, если текст — не JSON-объект; иначе сводку по корню.
function Get-HmJsonRootScan {
    param([Parameter(Mandatory = $true)][string]$Text)
    $rx = [regex]'[ \t\r\n]+|"(?:[^"\\\x00-\x1F]|\\["\\/bfnrt]|\\u[0-9a-fA-F]{4})*"|-?(?:0|[1-9][0-9]*)(?:\.[0-9]+)?(?:[eE][+-]?[0-9]+)?|true|false|null|[{}\[\]:,]|[\s\S]'
    $scan = [pscustomobject]@{ RootOpen = -1; RootEmpty = $false; RootKeys = 0; McpCount = 0; McpKind = ''
                               McpOpen = -1; McpEmpty = $false; HasEntry = $false }
    $stack = New-Object System.Collections.Generic.List[string]
    $expect = 'value'
    $pendingRootKey = $null
    $mcpDepth = -1
    $justOpened = $false
    foreach ($m in $rx.Matches($Text)) {
        $t = $m.Value
        $c = $t[0]
        if ($c -eq ' ' -or $c -eq "`t" -or $c -eq "`r" -or $c -eq "`n") { continue }
        $depth = $stack.Count
        $isStr = ($c -eq '"' -and $t.Length -ge 2)
        $isScalar = $isStr -or ($t -ceq 'true') -or ($t -ceq 'false') -or ($t -ceq 'null') -or ($t -match '^-?[0-9]')
        if ($justOpened) {
            if ($depth -eq 1 -and $scan.RootOpen -ge 0 -and $scan.RootKeys -eq 0 -and $t -eq '}') { $scan.RootEmpty = $true }
            if ($mcpDepth -ge 0 -and $depth -eq $mcpDepth -and $t -eq '}') { $scan.McpEmpty = $true }
            $justOpened = $false
        }
        switch ($expect) {
            { $_ -in 'value', 'value_or_close' } {
                if ($t -eq ']' -and $expect -eq 'value_or_close') {
                    $stack.RemoveAt($stack.Count - 1)
                    $expect = if ($stack.Count -eq 0) { 'end' } else { 'comma_or_close' }
                } elseif ($t -eq '{') {
                    if ($depth -eq 0) { $scan.RootOpen = $m.Index }
                    if ($depth -eq 1 -and $pendingRootKey -ceq 'mcpServers') { $scan.McpKind = 'object'; $scan.McpOpen = $m.Index; $mcpDepth = 2 }
                    $stack.Add('{'); $expect = 'key_or_close'; $justOpened = $true
                } elseif ($t -eq '[') {
                    if ($depth -eq 0) { return $null }
                    if ($depth -eq 1 -and $pendingRootKey -ceq 'mcpServers') { $scan.McpKind = 'other' }
                    $stack.Add('['); $expect = 'value_or_close'
                } elseif ($isScalar) {
                    if ($depth -eq 0) { return $null }
                    if ($depth -eq 1 -and $pendingRootKey -ceq 'mcpServers') { $scan.McpKind = 'other' }
                    $expect = 'comma_or_close'
                } else { return $null }
                if ($depth -eq 1) { $pendingRootKey = $null }
            }
            { $_ -in 'key', 'key_or_close' } {
                if ($t -eq '}' -and $expect -eq 'key_or_close') {
                    if ($mcpDepth -ge 0 -and $stack.Count -eq $mcpDepth) { $mcpDepth = -1 }
                    $stack.RemoveAt($stack.Count - 1)
                    $expect = if ($stack.Count -eq 0) { 'end' } else { 'comma_or_close' }
                } elseif ($isStr) {
                    $decodedKey = ConvertFrom-HmJsonKeyToken $t
                    if ($depth -eq 1) {
                        $scan.RootKeys++
                        $pendingRootKey = $decodedKey
                        if ($decodedKey -ceq 'mcpServers') { $scan.McpCount++ }
                    } elseif ($mcpDepth -ge 0 -and $depth -eq $mcpDepth -and $decodedKey -ceq 'ai-memory') { $scan.HasEntry = $true }
                    $expect = 'colon'
                } else { return $null }
            }
            'colon' { if ($t -eq ':') { $expect = 'value' } else { return $null } }
            'comma_or_close' {
                $top = $stack[$stack.Count - 1]
                if ($t -eq ',') { $expect = if ($top -eq '{') { 'key' } else { 'value' } }
                elseif (($t -eq '}' -and $top -eq '{') -or ($t -eq ']' -and $top -eq '[')) {
                    if ($t -eq '}' -and $mcpDepth -ge 0 -and $stack.Count -eq $mcpDepth) { $mcpDepth = -1 }
                    $stack.RemoveAt($stack.Count - 1)
                    $expect = if ($stack.Count -eq 0) { 'end' } else { 'comma_or_close' }
                } else { return $null }
            }
            default { return $null }   # 'end': после корня что-то ещё
        }
    }
    if ($expect -ne 'end' -or $scan.RootOpen -lt 0) { return $null }
    return $scan
}

function ConvertTo-HmAmJsonString([string]$s) {
    $e = $s.Replace('\', '\\').Replace('"', '\"')
    $e = [regex]::Replace($e, '[\x00-\x1F]', { param($m) '\u{0:x4}' -f [int][char]$m.Value })
    return '"' + $e + '"'
}

# Итог: Status = added | present | skipped | failed, Reason — для человека.
function Register-HmAiMemoryMcp {
    param([Parameter(Mandatory = $true)][string]$UserHome, [Parameter(Mandatory = $true)][string]$RuntimePath)
    $r = [pscustomobject]@{ Status = 'failed'; Reason = '' }
    $cj = Join-Path $UserHome '.claude.json'
    $configSelected = (",$($env:HM_SELECTED)," -like '*,config,*')
    $exists = Test-Path -LiteralPath $cj -PathType Leaf
    if ((Test-Path -LiteralPath $cj) -and -not $exists) { $r.Reason = '~/.claude.json — не файл'; return $r }
    if (-not $exists -and -not $configSelected) {
        $r.Status = 'skipped'; $r.Reason = 'Claude Code ещё не настроен (нет ~/.claude.json и конфиг не выбран)'; return $r
    }
    if ((Test-HmIsReparse $UserHome) -or ($exists -and (Test-HmIsReparse $cj))) {
        $r.Reason = '~/.claude.json или профиль — ссылка (symlink/junction), внешний файл не трогаю'; return $r
    }
    $bytes = New-Object byte[] 0
    $bom = $false
    $text = ''
    if ($exists) {
        try {
            $bytes = [IO.File]::ReadAllBytes($cj)
            $off = 0
            if ($bytes.Length -ge 3 -and $bytes[0] -eq 0xEF -and $bytes[1] -eq 0xBB -and $bytes[2] -eq 0xBF) { $off = 3; $bom = $true }
            $text = (New-Object System.Text.UTF8Encoding($false, $true)).GetString($bytes, $off, $bytes.Length - $off)
        } catch { $r.Reason = '~/.claude.json не читается как UTF-8 (' + $_.Exception.Message + ')'; return $r }
    }
    $nl = if ($text.Contains("`r`n")) { "`r`n" } else { "`n" }
    $pathJson = ConvertTo-HmAmJsonString $RuntimePath
    $entry = '"ai-memory": {' + $nl + '      "type": "stdio",' + $nl + '      "command": "node",' + $nl +
             '      "args": [' + $nl + '        ' + $pathJson + ',' + $nl + '        "mcp"' + $nl + '      ]' + $nl + '    }'
    $before = $null
    if (-not $text.Trim()) {
        $newText = '{' + $nl + '  "mcpServers": {' + $nl + '    ' + $entry + $nl + '  }' + $nl + '}' + $nl
    } else {
        $before = Get-HmJsonRootScan -Text $text
        if (-not $before) { $r.Reason = '~/.claude.json не разбирается как JSON-объект — файл не трогаю'; return $r }
        if ($before.McpCount -gt 1) { $r.Reason = 'в ~/.claude.json раздел mcpServers повторяется — файл не трогаю'; return $r }
        if ($before.McpCount -eq 1 -and $before.McpKind -ne 'object') { $r.Reason = 'mcpServers в ~/.claude.json — не объект, файл не трогаю'; return $r }
        if ($before.HasEntry) { $r.Status = 'present'; $r.Reason = 'сервер ai-memory уже записан в ~/.claude.json'; return $r }
        if ($before.McpCount -eq 1) {
            $ins = if ($before.McpEmpty) { $nl + '    ' + $entry + $nl + '  ' } else { $nl + '    ' + $entry + ',' }
            $newText = $text.Insert($before.McpOpen + 1, $ins)
        } else {
            $block = '"mcpServers": {' + $nl + '    ' + $entry + $nl + '  }'
            $ins = if ($before.RootEmpty) { $nl + '  ' + $block + $nl } else { $nl + '  ' + $block + ',' }
            $newText = $text.Insert($before.RootOpen + 1, $ins)
        }
    }
    # Самопроверка результата тем же сканером: JSON-объект, запись на месте, прежние ключи корня целы.
    $after = Get-HmJsonRootScan -Text $newText
    $wantKeys = if ($null -eq $before) { 1 } elseif ($before.McpCount -eq 1) { $before.RootKeys } else { $before.RootKeys + 1 }
    if (-not $after -or -not $after.HasEntry -or $after.McpCount -ne 1 -or $after.RootKeys -ne $wantKeys) {
        $r.Reason = 'самопроверка вставки не прошла — ~/.claude.json оставляю как есть'; return $r
    }
    try {
        if ($exists) { Write-HmUserFile -Path ($cj + '.bak') -Bytes $bytes -ClearReadOnly }
        $out = (New-Object System.Text.UTF8Encoding($false)).GetBytes($newText)
        if ($bom) { $out = [byte[]](@(0xEF, 0xBB, 0xBF) + $out) }
        Write-HmUserFile -Path $cj -Bytes $out
    } catch { $r.Reason = 'запись ~/.claude.json не удалась (' + $_.Exception.Message + ')'; return $r }
    $r.Status = 'added'
    $r.Reason = if ($exists) { 'копия до правки: ~/.claude.json.bak' } else { 'создан ~/.claude.json с разделом mcpServers' }
    return $r
}

# Команды ai-memory и ai-decide: .cmd для cmd и PowerShell, шим без расширения для Git Bash.
# Путь к рантайму в .cmd — %~dp0..\.. (папка самого шима <дом>\.local\bin, двумя уровнями выше — тот же дом,
# что разрешён выше через Get-HmProfileRoot), а НЕ %USERPROFILE%: переменная бывает переназначена или указывает
# не на тот профиль, в который ставили, а вписать сюда путь буквами нельзя — cmd читает .cmd в OEM-кодировке, и
# кириллица в имени пользователя превратилась бы в другие символы. Файл остаётся чистым ASCII.
function Write-HmAiMemoryShims {
    $ascii = [System.Text.Encoding]::ASCII
    $cmdBody = $ascii.GetBytes("@echo off`r`nnode `"%~dp0..\..\.ai-memory\ai-memory-runtime.mjs`" %*`r`n")
    $shBody  = $ascii.GetBytes("#!/usr/bin/env sh`nexec node `"`$HOME/.ai-memory/ai-memory-runtime.mjs`" `"`$@`"`n")
    [void](New-HmUserDir -Path $binDir)
    foreach ($p in @($shimCmd, $shimMemCmd)) { Write-HmUserFile -Path $p -Bytes $cmdBody -ClearReadOnly }
    foreach ($p in @($shimSh, $shimMemSh))   { Write-HmUserFile -Path $p -Bytes $shBody -ClearReadOnly }
}

if ($DRY) {
    Write-Host "  [dry-run] WOULD: развернуть 5-слойную систему памяти в $memHome (рантайм ai-memory-runtime.mjs) и команды ai-memory / ai-memory.cmd и ai-decide / ai-decide.cmd в $binDir"
    Write-Host "  [dry-run] WOULD: добавить $binDir в PATH пользователя и зарегистрировать MCP-сервер ai-memory в ~/.claude.json (копия .claude.json.bak, чужие ключи не трогаю)"
    exit 0
}

if ((-not $REPAIR) -and (Test-Path -LiteralPath $shimCmd -PathType Leaf) -and (Test-Path -LiteralPath $runtimeDst -PathType Leaf)) {
    # Заметки и граф не трогаем, а команды — наши файлы: прежние версии клали только ai-decide и путь через
    # %USERPROFILE%. Обновляем шимы до нынешних (и добавляем ai-memory); сбой здесь установку не ломает.
    try { Write-HmAiMemoryShims }
    catch { Write-Host "  [warn] команды ai-memory / ai-decide в $binDir не обновлены ($($_.Exception.Message)) — прежние остаются на месте." }
    [void](Add-HmUserPath $binDir)
    $existingMcp = Register-HmAiMemoryMcp -UserHome $userHome -RuntimePath $runtimeDst
    if ($existingMcp.Status -eq 'added') {
        Write-Host "MCP-сервер ai-memory зарегистрирован в ~/.claude.json ($($existingMcp.Reason)). Перезапусти Claude Code, чтобы он подхватил сервер."
        exit 0
    }
    if ($existingMcp.Status -eq 'failed') {
        Write-Host "Память и команда ai-decide уже установлены: $memHome"
        Write-Host "ЧАСТИЧНО: MCP-сервер ai-memory не зарегистрирован в ~/.claude.json — $($existingMcp.Reason). Добавь его вручную из ~/.ai-memory/mcp-config.json."
        exit 121
    }
    Write-Host "5-слойная система памяти (ai-decide) уже установлена — бережно сохраняю существующие заметки и граф. Пропускаю."
    exit 120
}

if (-not (Get-Command node -ErrorAction SilentlyContinue)) {
    Write-Host "ОШИБКА: Node.js не найден — сначала установи компонент Node.js LTS."
    exit 1
}

if (-not (Test-Path -LiteralPath $runtimeSrc -PathType Leaf)) {
    Write-Host "ОШИБКА: вшитый модуль памяти не найден ($runtimeSrc)."
    exit 1
}

$utf8 = New-Object System.Text.UTF8Encoding($false)
try {
    [void](New-HmUserDir -Path $memHome)
    [void](New-HmUserDir -Path (Join-Path $memHome 'bin'))
    [void](New-HmUserDir -Path (Join-Path $memHome 'notes'))
    [void](New-HmUserDir -Path $binDir)

    Write-HmUserFile -Path $runtimeDst -Bytes ([System.IO.File]::ReadAllBytes($runtimeSrc)) -ClearReadOnly
    Write-HmUserFile -Path $compatDst -Bytes ($utf8.GetBytes("// Compatibility entry point (Hamidun Setup, AI DriverPack): the runtime lives one level up.`nimport '../ai-memory-runtime.mjs';`n")) -ClearReadOnly

    # cmd/PowerShell — ai-memory.cmd и ai-decide.cmd; Git Bash (им Claude Code зовёт команды) — шимы без расширения.
    Write-HmAiMemoryShims

    # Слои L1..L5 — только если их ещё нет: заметки и граф человека не перезаписываем.
    $hotPath = Join-Path $memHome 'MEMORY.md'
    if (-not (Test-Path -LiteralPath $hotPath)) {
        $hotInit = "# AI Memory — Layer 1 Hot Index`n`n> Auto-maintained index of active rules, project decisions, and debugging trajectories.`n`n"
        Write-HmUserFile -Path $hotPath -Bytes ($utf8.GetBytes($hotInit))
    }
    $graphPath = Join-Path $memHome 'graph.json'
    if (-not (Test-Path -LiteralPath $graphPath)) {
        Write-HmUserFile -Path $graphPath -Bytes ($utf8.GetBytes("{`n  `"nodes`": {},`n  `"edges`": []`n}`n"))
    }
    foreach ($jf in @('trajectories.jsonl', 'sessions.jsonl')) {
        $jp = Join-Path $memHome $jf
        if (-not (Test-Path -LiteralPath $jp)) {
            Write-HmUserFile -Path $jp -Bytes ([byte[]]@())
        }
    }

    # Образец настроек MCP — для других клиентов (Cursor, Codex, Hermes) и для ручной правки.
    $mcpExample = '{' + "`n" + '  "mcpServers": {' + "`n" + '    "ai-memory": {' + "`n" + '      "type": "stdio",' + "`n" +
                  '      "command": "node",' + "`n" + '      "args": [' + "`n" + '        ' + (ConvertTo-HmAmJsonString $runtimeDst) + ',' + "`n" +
                  '        "mcp"' + "`n" + '      ]' + "`n" + '    }' + "`n" + '  }' + "`n" + '}' + "`n"
    Write-HmUserFile -Path (Join-Path $memHome 'mcp-config.json') -Bytes ($utf8.GetBytes($mcpExample)) -ClearReadOnly

    [void](Add-HmUserPath $binDir)
} catch {
    Write-Host "ОШИБКА развёртывания ai-memory: $($_.Exception.Message)"
    exit 1
}

foreach ($must in @($runtimeDst, $shimCmd, $shimSh, $shimMemCmd, $shimMemSh)) {
    if (-not (Test-Path -LiteralPath $must -PathType Leaf)) {
        Write-Host "ОШИБКА: после развёртывания нет файла $must — установка памяти не подтверждена."
        exit 1
    }
}

$reg = Register-HmAiMemoryMcp -UserHome $userHome -RuntimePath $runtimeDst
switch ($reg.Status) {
    'added'   { Write-Host "MCP-сервер ai-memory зарегистрирован в ~/.claude.json ($($reg.Reason)). Перезапусти Claude Code, чтобы он подхватил сервер." }
    'present' { Write-Host "MCP-сервер ai-memory: $($reg.Reason) — оставляю как есть." }
    'skipped' { Write-Host "MCP-сервер ai-memory не регистрирую: $($reg.Reason). Готовые настройки — $(Join-Path $memHome 'mcp-config.json')." }
    default {
        Write-Host "Память и команда ai-decide установлены: $memHome"
        Write-Host "ЧАСТИЧНО: MCP-сервер ai-memory не зарегистрирован в ~/.claude.json — $($reg.Reason). Добавь его вручную из ~/.ai-memory/mcp-config.json."
        exit 121
    }
}

Write-Host "5-слойная система памяти и локальная Decision-модель (ai-decide) установлены: $memHome"
exit 0
