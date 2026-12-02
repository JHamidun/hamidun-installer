#!/usr/bin/env bash
# Verify — финальная диагностика установки (macOS)
# Печатает строки вида "CHECK ok <ярлык>" / "CHECK fail <ярлык>" — их ловит рендерер
# и рисует чеклист на финальном экране. Диагностика НЕ проваливает установку: всегда exit 0.
set -uo pipefail
DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"; source "$DIR/_lib.sh"

export PATH="$HOME/.local/bin:/usr/local/bin:/opt/homebrew/bin:$PATH"

# Список выбранных компонентов (id через запятую, из HM_SELECTED). Снятые компоненты
# помечаем как "skip", а не "fail", чтобы на финальном экране не было ложных крестиков.
# Переменная не задана => старый вызов установщика: проверяем всё, как раньше.
is_selected() {
  [ -z "${HM_SELECTED:-}" ] && return 0
  case ",${HM_SELECTED}," in
    *",$1,"*) return 0 ;;
    *) return 1 ;;
  esac
}

# --- touch-ups: исправления «на каждый запуск» из отдельных файлов (зеркало verify.ps1) ---
# Рядом с этим скриптом лежат touchup-<имя>.sh: быстрые самостоятельные починки того, что УЖЕ
# стоит у человека (VS Code, скрепка, PATH, профиль). Скрипт компонента для такого человека не
# запускается вовсе — карточка на повторном запуске снята с галочки, — поэтому исправления живут
# в отдельных файлах, а этот шаг (скрытый, включён по умолчанию, идёт последним) зовёт их все.
# Каждый запускается отдельным процессом с ограничением по времени; сбой или таймаут одного —
# одна строка в журнале и не краснит прогон. Идёт ДО проверки ниже: чеклист видит уже
# исправленное. Контракт и защита — в начале _touchups.sh.
# На macOS этот вызов отсутствовал (находка M-4): verify.ps1 получил диспетчер, verify.sh — нет,
# и touchup-mascot/-vscode/-config/-claude-path/-vscode-owner здесь не запускались никогда.
# Диспетчер идёт в подоболочке: verify по контракту НЕ падает, и ошибка библиотеки (set -u, exit,
# синтаксис) не должна унести чеклист.
# СПИСОК ИМЁН в вызове — единственное, что решает, какие файлы запустятся (F19): каталог не перечисляется, лишний
# файл touchup-*.sh рядом с verify.sh не запускается никогда. Новый touch-up = новый файл И его имя здесь (порядок — как у
# сортировки по имени в локали C); тест в test/run-tests.js (раздел u10b) сверяет список с touchup-*.sh в репозитории.
if [ -n "${HM_DRY_RUN:-}" ]; then
  echo "  [dry-run] WOULD: прогнать быстрые исправления из touchup-*.sh (каждое отдельным процессом, до 30 с) — без галочек, на каждом запуске"
else
  ( . "$DIR/_touchups.sh" && hm_run_touchups "$DIR" 30 \
      touchup-claude-path touchup-config touchup-mascot touchup-vscode-owner touchup-vscode ) \
    || echo "Быстрые исправления пропущены — на установку это не влияет."
fi
# --- end touch-ups ---

echo "Финальная проверка установки..."

# --- Git ---
if ! is_selected git; then
  echo "CHECK skip Git"
else
  # ВАЖНО: не дёргаем /usr/bin/git-шим, пока CLT не стоит — иначе всплывает системный диалог.
  GIT_OK=0
  if [ -x /Library/Developer/CommandLineTools/usr/bin/git ] || xcode-select -p >/dev/null 2>&1; then
    if git --version >/dev/null 2>&1; then
      echo "  git: $(git --version 2>/dev/null)"
      GIT_OK=1
    fi
  elif have git && [ "$(command -v git)" != "/usr/bin/git" ]; then
    # git не из CLT-шима (например, Homebrew) — звать безопасно.
    if git --version >/dev/null 2>&1; then
      echo "  git: $(git --version 2>/dev/null)"
      GIT_OK=1
    fi
  fi
  if [ "$GIT_OK" -eq 1 ]; then echo "CHECK ok Git"; else echo "CHECK fail Git"; fi
fi

# --- Node ---
if ! is_selected node; then
  echo "CHECK skip Node"
else
  NODE_OK=0
  if have node && node -v >/dev/null 2>&1; then
    echo "  node: $(node -v 2>/dev/null)"
    NODE_OK=1
  fi
  if [ "$NODE_OK" -eq 1 ]; then echo "CHECK ok Node"; else echo "CHECK fail Node"; fi
fi

# --- Claude CLI (тот же поиск, что в claude.sh: PATH или ~/.local/bin) ---
if ! is_selected claude; then
  echo "CHECK skip Claude CLI"
else
  # ОДИН факт — ОДИН стандарт доказательства (зеркало verify.ps1:100-116). claude.sh
  # проверяет claude ЗАПУСКОМ и пишет вердикт в ~/.hamidun-setup/checks.json; здесь мы
  # его ПЕРЕНОСИМ. Наличие файла ничего не доказывает: обёртку оставляет и провалившаяся
  # установка, и «✓» по файлу давало зелёную галочку при неработающем claude. Git и Node
  # рядом проверяются запуском — исключения для claude быть не должно.
  CLAUDE_VERDICT=""
  CHECKS_FILE="$HOME/.hamidun-setup/checks.json"
  if [ -f "$CHECKS_FILE" ]; then
    # grep, а не парсер: нужен один ключ, а python3 на чистом маке — CLT-шим с GUI-диалогом.
    CLAUDE_VERDICT=$(grep -o '"claude"[^}]*"verdict"[[:space:]]*:[[:space:]]*"[a-z]*"' "$CHECKS_FILE" 2>/dev/null \
      | sed -e 's/.*"verdict"[[:space:]]*:[[:space:]]*"\([a-z]*\)".*/\1/' | tail -n1)
  fi
  CLAUDE_BIN=""
  if have claude; then CLAUDE_BIN="$(command -v claude)"
  elif [ -x "$HOME/.local/bin/claude" ]; then CLAUDE_BIN="$HOME/.local/bin/claude (появится в PATH после перезапуска терминала)"; fi
  [ -n "$CLAUDE_BIN" ] && echo "  claude: $CLAUDE_BIN"
  if [ "$CLAUDE_VERDICT" = "works" ]; then
    echo "CHECK ok Claude CLI"
  elif [ "$CLAUDE_VERDICT" = "broken" ]; then
    echo "CHECK fail Claude CLI"
  elif [ -n "$CLAUDE_BIN" ]; then
    # Вердикта нет (компонент ставили прошлой версией установщика, файл не создан) —
    # третье состояние, как на Windows: файл есть, но запуск НЕ подтверждён. Врать
    # зелёным нельзя, красным — тоже: claude может быть вполне рабочим.
    echo "CHECK skip Claude CLI (установлен, запуск не проверен)"
  else
    echo "CHECK fail Claude CLI"
  fi
fi

# --- Конфиг (~/.claude развёрнут?) ---
if ! is_selected config; then
  echo "CHECK skip Конфиг"
else
  # Зеркало verify.ps1: дизъюнкция зеленела на половине разложенного дерева.
  # Свидетелей теперь двое — содержимое (оба маркера) и квитанция установщика,
  # которая пишется ТОЛЬКО при успехе.
  HAS_SETTINGS=0; [ -f "$HOME/.claude/settings.json" ] && HAS_SETTINGS=1
  HAS_SKILLS=0;   [ -d "$HOME/.claude/skills" ] && HAS_SKILLS=1
  RECORDED=0
  RECEIPT="$HOME/.hamidun-setup/installed.json"
  if [ -f "$RECEIPT" ] && grep -q '"config"' "$RECEIPT" 2>/dev/null; then RECORDED=1; fi
  if [ "$HAS_SETTINGS" = "1" ] && [ "$HAS_SKILLS" = "1" ] && [ "$RECORDED" = "1" ]; then
    echo "CHECK ok Конфиг"
  else
    if [ "$HAS_SETTINGS" = "1" ] || [ "$HAS_SKILLS" = "1" ]; then
      MISS=""
      [ "$HAS_SETTINGS" = "1" ] || MISS="$MISS settings.json"
      [ "$HAS_SKILLS" = "1" ]   || MISS="$MISS skills"
      [ "$RECORDED" = "1" ]     || MISS="$MISS запись-об-успешной-установке"
      echo "  конфиг разложен НЕ полностью, отсутствует:$MISS"
    fi
    echo "CHECK fail Конфиг"
  fi
fi

# --- Python-пакеты (pydeps доехал?) ---
# Зеркало verify.ps1. Весь класс молчаливых провалов pydeps раньше не всплывал нигде —
# на macOS вдобавок сам pydeps печатал «OK» поверх собственного предупреждения.
if ! is_selected pydeps; then
  echo "CHECK skip Python-пакеты"
else
  PYV=""
  for c in "$HOME/.hamidun-setup/python/bin/python3" /usr/local/bin/python3 /opt/homebrew/bin/python3 /usr/bin/python3; do
    [ -x "$c" ] && { PYV="$c"; break; }
  done
  if [ -z "$PYV" ]; then
    echo "  Python не найден — библиотеки ставить было некуда"
    echo "CHECK fail Python-пакеты"
  else
    IMP_OK=0; "$PYV" -c "import playwright" >/dev/null 2>&1 && IMP_OK=1
    BROWSER_OK=0
    if ls -d "$HOME/Library/Caches/ms-playwright/chromium"* >/dev/null 2>&1; then BROWSER_OK=1; fi
    if [ "$IMP_OK" = "1" ] && [ "$BROWSER_OK" = "1" ]; then
      echo "CHECK ok Python-пакеты"
    else
      [ "$IMP_OK" = "1" ]     || echo "  библиотека playwright не импортируется — часть навыков не заработает"
      [ "$BROWSER_OK" = "1" ] || echo "  браузер Playwright не распакован — скриншоты, экспорт и деки не заработают"
      echo "CHECK fail Python-пакеты"
    fi
  fi
fi

# --- Расширение Claude Code (через НАСТОЯЩИЕ CLI Cursor / VS Code, не шим) ---
if ! is_selected extension; then
  echo "CHECK skip Расширение"
else
  EXT="${HM_CLAUDE_EXT_ID:-anthropic.claude-code}"
  EXT_LC="$(printf '%s' "$EXT" | tr '[:upper:]' '[:lower:]')"
  EXT_OK=0
  # Редактор бывает и в ~/Applications (user-install без админа) — иначе «CHECK fail
  # Расширение» при реально установленном расширении. Порядок «сначала /Applications»
  # сохраняет прежнее поведение на обычных машинах.
  for CLI in "/Applications/Cursor.app/Contents/Resources/app/bin/cursor" \
             "$HOME/Applications/Cursor.app/Contents/Resources/app/bin/cursor" \
             "/Applications/Visual Studio Code.app/Contents/Resources/app/bin/code" \
             "$HOME/Applications/Visual Studio Code.app/Contents/Resources/app/bin/code"; do
    [ -x "$CLI" ] || continue
    if "$CLI" --list-extensions 2>/dev/null | tr '[:upper:]' '[:lower:]' | grep -Fx "$EXT_LC" >/dev/null; then
      echo "  расширение найдено через: $CLI"
      EXT_OK=1
      break
    fi
  done
  if [ "$EXT_OK" -eq 1 ]; then echo "CHECK ok Расширение"; else echo "CHECK fail Расширение"; fi
fi


# --- AI DriverPack: восемь необязательных компонентов (по умолчанию сняты) ---
# Зеркало verify.ps1. Выбран в ЭТОМ прогоне (id есть в HM_SELECTED) — проверяем строго: встал — ok, нет — fail.
# Прежний код печатал «skip» и по выбранному, но не вставшему компоненту (W1-09), и провал прятался серой
# строкой «не выбрано». Осознанные пропуски (exit 120: уже стоял, найден хостовый Hermes) установщик сам
# убирает из HM_SELECTED перед verify. Не выбранные строк не получают: восемь серых «не выбрано» на каждом
# финише были бы шумом. Без HM_SELECTED (старый или ручной вызов) выбор неизвестен: стоящий компонент — ok,
# отсутствующий — skip, но не fail. Только проверка файлов и PATH — ничего не запускаем.
dp_mode() {
  if [ -z "${HM_SELECTED:-}" ]; then echo legacy; return 0; fi
  case ",${HM_SELECTED}," in
    *",$1,"*) echo selected ;;
    *) echo off ;;
  esac
}
# dp_report <режим> <1|0> <строка ok> <строка fail> <строка skip> [почему] — ярлыки передаются готовыми
# строками (их сверяет тест с картой ярлыков рендерера).
dp_report() {
  [ "$1" = "off" ] && return 0
  if [ "$2" = "1" ]; then echo "$3"; return 0; fi
  if [ "$1" = "selected" ]; then
    [ -n "${6:-}" ] && echo "  $6"
    echo "$4"
    return 0
  fi
  echo "$5"
}
DP_BIN="$HOME/.local/bin"
DP_OK=0; { have codex || [ -x "$DP_BIN/codex" ]; } && DP_OK=1
dp_report "$(dp_mode codex)" "$DP_OK" "CHECK ok Codex CLI" "CHECK fail Codex CLI" "CHECK skip Codex CLI" \
  "codex не найден ни в ~/.local/bin (npm-префикс ~/.local), ни в PATH"
DP_OK=0; [ -x "$DP_BIN/deepseek-code" ] && [ -f "$HOME/.ai-driverpack/deepseek/deepseek-agent.mjs" ] && DP_OK=1
dp_report "$(dp_mode deepseek-harness)" "$DP_OK" "CHECK ok DeepSeek Harness" "CHECK fail DeepSeek Harness" "CHECK skip DeepSeek Harness" \
  "нет команды ~/.local/bin/deepseek-code или рантайма ~/.ai-driverpack/deepseek/deepseek-agent.mjs"
DP_OK=0; [ -x "$DP_BIN/kimi-code" ] && [ -f "$HOME/.ai-driverpack/kimi/kimi-agent.mjs" ] && DP_OK=1
dp_report "$(dp_mode kimi-harness)" "$DP_OK" "CHECK ok Kimi Harness" "CHECK fail Kimi Harness" "CHECK skip Kimi Harness" \
  "нет команды ~/.local/bin/kimi-code или рантайма ~/.ai-driverpack/kimi/kimi-agent.mjs"
DP_OK=0
[ -x "$HOME/.ai-driverpack/hermes/venv/bin/hermes" ] && [ -f "$HOME/.ai-driverpack/hermes/config.yaml" ] \
  && [ -x "$DP_BIN/hermes-harness" ] && DP_OK=1
dp_report "$(dp_mode hermes)" "$DP_OK" "CHECK ok Hermes Harness" "CHECK fail Hermes Harness" "CHECK skip Hermes Harness" \
  "нет hermes в изолированном окружении ~/.ai-driverpack/hermes/venv, профиля config.yaml или команды hermes-harness"
# Nomad, OpenClaw, OpenCode — те же правила режима (зеркало verify.ps1). Nomad — Nomad Clean v0.23.6
# (~/Library/Application Support/Nomad/bin/nmd) или прежняя команда nmd (имя hermes он больше не занимает).
DP_OK=0
{ [ -x "$HOME/Library/Application Support/Nomad/bin/nmd" ] || [ -x "$DP_BIN/nmd" ] || [ -x "$HOME/.local/share/uv/tools/nomad-agent/bin/nmd" ] || have nmd; } && DP_OK=1
dp_report "$(dp_mode nomad)" "$DP_OK" "CHECK ok Nomad" "CHECK fail Nomad" "CHECK skip Nomad" \
  "Nomad не найден: нет ~/Library/Application Support/Nomad/bin/nmd и команды nmd"
# OpenClaw — npm-пакет в префиксе ~/.local (openclaw.sh): команда ~/.local/bin/openclaw и сам пакет.
DP_OK=0
{ { [ -x "$DP_BIN/openclaw" ] && [ -f "$HOME/.local/lib/node_modules/openclaw/package.json" ]; } || have openclaw; } && DP_OK=1
dp_report "$(dp_mode openclaw)" "$DP_OK" "CHECK ok OpenClaw" "CHECK fail OpenClaw" "CHECK skip OpenClaw" \
  "OpenClaw не найден: нет ~/.local/bin/openclaw и пакета ~/.local/lib/node_modules/openclaw"
# OpenCode — один бинарь в ~/.local/bin (opencode.sh); штатный установщик OpenCode кладёт его в ~/.opencode/bin.
DP_OK=0
{ [ -x "$DP_BIN/opencode" ] || [ -x "$HOME/.opencode/bin/opencode" ] || have opencode; } && DP_OK=1
dp_report "$(dp_mode opencode)" "$DP_OK" "CHECK ok OpenCode" "CHECK fail OpenCode" "CHECK skip OpenCode" \
  "OpenCode не найден: нет opencode ни в ~/.local/bin, ни в ~/.opencode/bin"
DP_OK=0
[ -f "$HOME/.ai-memory/ai-memory-runtime.mjs" ] && [ -x "$DP_BIN/ai-memory" ] && [ -x "$DP_BIN/ai-decide" ] && DP_OK=1
dp_report "$(dp_mode ai-memory)" "$DP_OK" "CHECK ok Память ИИ" "CHECK fail Память ИИ" "CHECK skip Память ИИ" \
  "нет рантайма ~/.ai-memory/ai-memory-runtime.mjs или команд ai-memory / ai-decide в ~/.local/bin"
DP_OK=0; have gh && DP_OK=1
dp_report "$(dp_mode gh)" "$DP_OK" "CHECK ok GitHub CLI" "CHECK fail GitHub CLI" "CHECK skip GitHub CLI" \
  "gh не найден ни в ~/.local/bin, ни в PATH"
DP_OK=0; have rg && DP_OK=1
dp_report "$(dp_mode ripgrep)" "$DP_OK" "CHECK ok ripgrep" "CHECK fail ripgrep" "CHECK skip ripgrep" \
  "rg не найден ни в ~/.local/bin, ни в PATH"
DP_OK=0; have ffmpeg && DP_OK=1
dp_report "$(dp_mode ffmpeg)" "$DP_OK" "CHECK ok FFmpeg" "CHECK fail FFmpeg" "CHECK skip FFmpeg" \
  "ffmpeg не найден ни в Homebrew (/opt/homebrew/bin, /usr/local/bin), ни в PATH"
# local-decision (аудит P2-05): зеркало verify.ps1 и проверки готовности в main.js — «ok» только у ГОТОВОГО компонента,
# а не «файлы на месте». Только чтение файлов: из профиля не запускается ничего (verify может идти от root). Внешние
# команды — только системные, по абсолютному пути и с файлом на stdin: /usr/bin/wc (размер) и /usr/bin/shasum, иначе
# /usr/bin/sha256sum (SHA-256) — через /usr/bin/env -i: shasum — perl-скрипт, PERL5OPT/PERL5LIB из окружения исполнили бы
# чужой код. Готов, если: роутер и хук в ~/.claude — обычные непустые файлы, не ссылки; settings.json похож на
# JSON-объект и в его массиве UserPromptSubmit есть skill-decision-hook.mjs; разрешение ~/.ai-driverpack/local-decision.json
# (его снимает «Удалить») записало проверенную установщиком готовность — строки "ready": true, "onnxReady": true,
# "hookRegistered": true. Кроме mock-установки внутри тестовой песочницы ("mock": true и HM_TEST_SANDBOX=1) ещё: ВСЕ пять
# файлов модели memory-graph/onnx точного размера (без токенизатора и конфигов модель не поднимется) и SHA-256 четырёх
# малых, decision-venv с bin/python, маркером .hm-ready и пакетами onnxruntime, tokenizers, numpy в
# lib/python3*/site-packages, кэш роутера memory-graph/cache/skills_router_meta_<хранилище>.json. Личный роутер владельца
# hooks/skill-router-hook.py — осознанный пропуск установщика (exit 120), а не поломка: красной строки по нему нет.
LD_WS=$' \t\r\n'; LD_NL=$'\n'; LD_BOM=$'\xef\xbb\xbf'
LD_TEXT=""; LD_SIZE=""; LD_SHA=""; LD_WHY=""
LD_F_ready=""; LD_F_onnxReady=""; LD_F_hookRegistered=""; LD_F_mock=""
# Пункт в список недостающего LD_WHY (через «; »).
ld_miss() { LD_WHY="${LD_WHY:+$LD_WHY; }$1"; }
# Размер файла в байтах — в LD_SIZE; нет /usr/bin/wc или сбой — код 1.
ld_size() {
  LD_SIZE=""
  [ -x /usr/bin/wc ] || return 1
  LD_SIZE=$(/usr/bin/wc -c < "$1" 2>/dev/null) || { LD_SIZE=""; return 1; }
  LD_SIZE=${LD_SIZE//[!0-9]/}
  [ -n "$LD_SIZE" ]
}
# Обычный файл, не ссылка; со вторым аргументом — ровно столько байт, без него — непустой.
ld_file() {
  { [ -f "$1" ] && [ ! -L "$1" ]; } || return 1
  if [ -n "${2:-}" ]; then ld_size "$1" && [ "$LD_SIZE" = "$2" ]; else [ -s "$1" ]; fi
}
# SHA-256 файла — в LD_SHA; нет ни /usr/bin/shasum, ни /usr/bin/sha256sum — пусто, и сверка проваливается.
ld_sha256() {
  LD_SHA=""
  if [ -x /usr/bin/shasum ]; then LD_SHA=$(/usr/bin/env -i /usr/bin/shasum -a 256 < "$1" 2>/dev/null) || LD_SHA=""
  elif [ -x /usr/bin/sha256sum ]; then LD_SHA=$(/usr/bin/env -i /usr/bin/sha256sum < "$1" 2>/dev/null) || LD_SHA=""
  fi
  LD_SHA=${LD_SHA%% *}; LD_SHA=${LD_SHA#\\}
}
# Текст обычного файла не больше $2 байт, похожий на JSON-объект (первый значимый символ «{», последний «}»), — в LD_TEXT.
ld_read_object() {
  local LC_ALL=C
  local t=""
  LD_TEXT=""
  { ld_file "$1" && ld_size "$1" && [ "$LD_SIZE" -le "$2" ]; } || return 1
  { t=$(< "$1"); } 2>/dev/null || return 1
  t=${t#"$LD_BOM"}
  t=${t#"${t%%[!$LD_WS]*}"}
  t=${t%"${t##*[!$LD_WS]}"}
  case $t in '{'*'}') LD_TEXT=$t; return 0 ;; esac
  return 1
}
# В массиве UserPromptSubmit (у любого вхождения ключа) есть skill-decision-hook.mjs. Скобки считаются вне JSON-строк, с
# учётом «\»-экранирования: в командах соседних хуков бывают и «[», и «{», и кавычки. Побайтно (LC_ALL=C) и кусками по
# 1024 байта: ${s:i:1} стоит в bash длины всей строки. Массив длиннее 256 КБ — не найден.
ld_hook_listed() {
  local LC_ALL=C
  local rest="$1" key='"UserPromptSubmit"' pre="" seg="" chunk="" c="" depth=0 instr=0 esc=0 off=0 n=0 j=0 m=0
  while :; do
    pre=${rest%%"$key"*}
    [ "${#pre}" -lt "${#rest}" ] || return 1
    rest=${rest:$((${#pre} + ${#key}))}
    pre=${rest%%[!$LD_WS]*}; rest=${rest:${#pre}}
    case $rest in :*) rest=${rest:1} ;; *) continue ;; esac
    pre=${rest%%[!$LD_WS]*}; rest=${rest:${#pre}}
    case $rest in '['*) ;; *) continue ;; esac
    seg=${rest:0:262144}; n=${#seg}; depth=0; instr=0; esc=0; off=0
    while [ "$off" -lt "$n" ]; do
      chunk=${seg:off:1024}; m=${#chunk}; j=0
      while [ "$j" -lt "$m" ]; do
        c=${chunk:j:1}
        if [ "$esc" = 1 ]; then
          esc=0
        elif [ "$instr" = 1 ]; then
          case $c in '\') esc=1 ;; '"') instr=0 ;; esac
        else
          case $c in
            '"') instr=1 ;;
            '['|'{') depth=$((depth + 1)) ;;
            ']'|'}')
              depth=$((depth - 1))
              if [ "$depth" -eq 0 ]; then
                seg=${seg:0:$((off + j + 1))}
                case $seg in *skill-decision-hook.mjs*) return 0 ;; esac
                break 2
              fi ;;
          esac
        fi
        j=$((j + 1))
      done
      off=$((off + 1024))
    done
  done
}
# Значения "ready", "onnxReady", "hookRegistered", "mock" из строк "<ключ>": <значение> текста разрешения — в LD_F_<ключ>
# (из повторов, как и JSON.parse, решает последний).
ld_permit_flags() {
  local LC_ALL=C
  local rest="$1" line="" re='^[[:space:]]*"(ready|onnxReady|hookRegistered|mock)"[[:space:]]*:[[:space:]]*([^[:space:],]+)[[:space:]]*,?[[:space:]]*$'
  LD_F_ready=""; LD_F_onnxReady=""; LD_F_hookRegistered=""; LD_F_mock=""
  while [ -n "$rest" ]; do
    line=${rest%%"$LD_NL"*}
    if [ "${#line}" -lt "${#rest}" ]; then rest=${rest:$((${#line} + 1))}; else rest=""; fi
    [[ $line =~ $re ]] || continue
    case ${BASH_REMATCH[1]} in
      ready) LD_F_ready=${BASH_REMATCH[2]} ;;
      onnxReady) LD_F_onnxReady=${BASH_REMATCH[2]} ;;
      hookRegistered) LD_F_hookRegistered=${BASH_REMATCH[2]} ;;
      mock) LD_F_mock=${BASH_REMATCH[2]} ;;
    esac
  done
}
# Чего не хватает до готовности — в LD_WHY, пункты через «; » (пусто — готов).
ld_check() {
  local ch="$HOME/.claude" pack="$HOME/.ai-driverpack" mock=0 spec="" name="" want="" sha="" rest="" pkg="" site=""
  local hit=0 f="" id="" missing=""
  local permit="$pack/local-decision.json" onnx="$ch/memory-graph/onnx" venv="$pack/decision-venv" cache="$ch/memory-graph/cache"
  LD_WHY=""
  if [ ! -e "$permit" ] && [ ! -L "$permit" ]; then
    ld_miss "нет разрешения ~/.ai-driverpack/local-decision.json: компонент не установлен или удалён"
    return 0
  fi
  ld_file "$ch/scripts/skill_decision_router.py" || ld_miss "нет роутера ~/.claude/scripts/skill_decision_router.py"
  ld_file "$ch/hooks/skill-decision-hook.mjs" || ld_miss "нет хука ~/.claude/hooks/skill-decision-hook.mjs"
  if ! { ld_read_object "$ch/settings.json" 4194304 && ld_hook_listed "$LD_TEXT"; }; then
    ld_miss "хук skill-decision-hook.mjs не прописан в UserPromptSubmit файла ~/.claude/settings.json"
  fi
  if ld_read_object "$permit" 65536; then
    ld_permit_flags "$LD_TEXT"
    if [ "$LD_F_ready" != "true" ] || [ "$LD_F_onnxReady" != "true" ] || [ "$LD_F_hookRegistered" != "true" ]; then
      ld_miss "разрешение ~/.ai-driverpack/local-decision.json не подтверждает готовность (нужны \"ready\": true, \"onnxReady\": true, \"hookRegistered\": true)"
    fi
    [ "$LD_F_mock" = "true" ] && [ "${HM_TEST_SANDBOX:-}" = "1" ] && mock=1
  else
    ld_miss "разрешение ~/.ai-driverpack/local-decision.json не читается как JSON-объект"
  fi
  [ "$mock" = "1" ] && return 0
  for spec in model_quantized.onnx:118308126: \
    tokenizer.json:17082913:b60b6b43406a48bf3638526314f3d232d97058bc93472ff2de930d43686fa441 \
    config.json:673:05b570bff786faa5c4604152aa16f19f77ed6dfc31e47dd0f3dd987078693ac7 \
    tokenizer_config.json:496:3f5961b9ac86288cccdb97f32fb848d6187c78e1603958c53f3ea1f296b7d8a2 \
    special_tokens_map.json:280:06e405a36dfe4b9604f484f6a1e619af1a7f7d09e34a8555eb0b77b66318067f; do
    name=${spec%%:*}; rest=${spec#*:}; want=${rest%%:*}; sha=${rest#*:}
    if ! ld_file "$onnx/$name" "$want"; then
      ld_miss "нет файла модели ~/.claude/memory-graph/onnx/$name размером $want байт"
    elif [ -n "$sha" ]; then
      ld_sha256 "$onnx/$name"
      [ "$LD_SHA" = "$sha" ] || ld_miss "файл модели ~/.claude/memory-graph/onnx/$name не совпадает по SHA-256 — повреждён или подменён"
    fi
  done
  [ -f "$venv/bin/python" ] || ld_miss "нет интерпретатора ~/.ai-driverpack/decision-venv/bin/python"
  ld_file "$venv/.hm-ready" || ld_miss "нет маркера готовности ~/.ai-driverpack/decision-venv/.hm-ready"
  for pkg in onnxruntime tokenizers numpy; do
    hit=0
    for site in "$venv"/lib/python3*/site-packages; do
      if [ -d "$site/$pkg" ] && [ ! -L "$site/$pkg" ]; then hit=1; break; fi
    done
    [ "$hit" = "1" ] || missing="${missing:+$missing, }$pkg"
  done
  [ -z "$missing" ] || ld_miss "нет пакетов $missing в ~/.ai-driverpack/decision-venv/lib/python3*/site-packages"
  hit=0
  if [ -d "$cache" ] && [ ! -L "$cache" ]; then
    for f in "$cache"/skills_router_meta_*.json; do
      id=${f##*/}; id=${id#skills_router_meta_}; id=${id%.json}
      case $id in ????????????????) ;; *) continue ;; esac
      case $id in *[!0123456789abcdef]*) continue ;; esac
      if ld_file "$f"; then hit=1; break; fi
    done
  fi
  [ "$hit" = "1" ] || ld_miss "нет кэша роутера ~/.claude/memory-graph/cache/skills_router_meta_*.json"
  return 0
}
DP_OK=0
DP_WHY=""
if [ -e "$HOME/.claude/hooks/skill-router-hook.py" ] || [ -L "$HOME/.claude/hooks/skill-router-hook.py" ]; then
  DP_OK=1
  [ "$(dp_mode local-decision)" = "off" ] || echo "  личный роутер владельца (hooks/skill-router-hook.py): Decision-модель намеренно не ставилась"
elif [ "$(dp_mode local-decision)" != "off" ]; then
  ld_check
  if [ -z "$LD_WHY" ]; then DP_OK=1; else DP_WHY=$LD_WHY; fi
fi
dp_report "$(dp_mode local-decision)" "$DP_OK" "CHECK ok Decision-модель ONNX" "CHECK fail Decision-модель ONNX" "CHECK skip Decision-модель ONNX" \
  "$DP_WHY"
# Диагностика — не провал: всегда зелёный выход.
exit 0
