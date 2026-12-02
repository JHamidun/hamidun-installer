#!/usr/bin/env bash
set -uo pipefail
DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"; source "$DIR/_lib.sh"

EXT="${HM_CLAUDE_EXT_ID:-anthropic.claude-code}"

# Вшитый vsix (полный офлайн) — кладёт build-задача в HM_VENDOR/apps/claude-code.vsix.
# vsix исполняется как код внутри Cursor/VS Code -> сверяем целостность ДО установки (fail-closed).
VSIX=""
# Arch-специфичный vsix: claude-code-<arch>.vsix (arm64/x64) — внутри нативные бинари.
if [ -n "${HM_VENDOR:-}" ] && [ -f "$HM_VENDOR/apps/claude-code-$(arch_tag).vsix" ]; then
  VSIX="$HM_VENDOR/apps/claude-code-$(arch_tag).vsix"
  verify_artifact "$VSIX"
elif hm_arch_note_missing "${HM_VENDOR:-}/apps" "claude-code-" ".vsix" "Панель Claude Code"; then
  # Офлайн-копии под эту архитектуру нет — пойдём в Marketplace. Не молчим:
  # без этой строки человек без интернета видел просто «не подтвердилось».
  echo "Поставлю панель из интернет-магазина расширений — потребуется подключение."
fi

OK=0

# Предел одной установки расширения, с (зеркало extension.ps1 и vscode.sh): 20 минут. Раньше CLI
# редактора ждали без предела, и зависший запуск держал шаг вечно. Не уложился — hm_run_with_timeout
# (_lib.sh) снимает всё дерево команды (код 124).
EXT_TIMEOUT_SEC=1200
# Перед повтором открытый редактор просим закрыть и ждём до этого предела, с (сами не закрываем).
EXT_CLOSE_WAIT_SEC="${HM_EXT_CLOSE_WAIT_SEC:-180}"
case "$EXT_CLOSE_WAIT_SEC" in ''|*[!0-9]*) EXT_CLOSE_WAIT_SEC=180 ;; esac

# Открыт ли редактор: процесс главного бинаря бандла (Contents/MacOS/…). Помощники лежат в
# Contents/Frameworks и сюда не попадают. $1 — имя бандла.
hm_editor_running() { pgrep -f "$1/Contents/MacOS/" >/dev/null 2>&1; }

# Перед повтором: открытый Cursor обрывает установку ('aborted'), открытый VS Code её затягивает.
# Просим закрыть окно и ждём; сами не закрываем — несохранённая работа человека важнее шага.
# $1 — бандл, $2 — имя для человека, $3 — предел ожидания, с.
hm_wait_editor_closed() {
  local max="${3:-0}" waited=0
  [ "$max" -gt 0 ] 2>/dev/null || return 0
  hm_editor_running "$1" || return 0
  echo "  $2 сейчас открыт: закрой его окно (сохрани работу) — повтор начну, как только он закроется. Жду до $(( (max + 59) / 60 )) мин, сам не закрываю."
  while [ "$waited" -lt "$max" ]; do
    sleep 5; waited=$((waited + 5))
    if ! hm_editor_running "$1"; then echo "  $2 закрыт — повторяю установку."; return 0; fi
    if [ $((waited % 60)) -eq 0 ]; then echo "  …жду, пока закроется $2: прошло $((waited / 60)) мин"; fi
  done
  echo "  $2 так и не закрыли — повторяю при открытом окне."
  return 0
}

# Установка CLI редактора с пределом EXT_TIMEOUT_SEC; не уложилась — говорим прямо.
hm_ext_cli_install() {
  local rc=0
  hm_run_with_timeout "$EXT_TIMEOUT_SEC" "$@" || rc=$?
  if [ "$rc" -eq 124 ]; then
    echo "  установка расширения не уложилась в $((EXT_TIMEOUT_SEC / 60)) мин и остановлена; проверяю, что успело встать."
  fi
  return "$rc"
}

# Честный статус: расширение реально в списке, а не только exit code инсталлятора.
# Без grep -iF (падает на GNU grep 3.0): сравнение в lowercase через tr + точный -Fx.
ext_present() {
  # ретрай: --list-extensions лагает сразу после установки; список — тоже с пределом
  k=0
  while [ "$k" -lt 3 ]; do
    if hm_run_with_timeout 120 "$1" --list-extensions 2>/dev/null | tr '[:upper:]' '[:lower:]' \
        | grep -Fx "$(printf '%s' "$EXT" | tr '[:upper:]' '[:lower:]')" >/dev/null; then
      return 0
    fi
    k=$((k + 1)); sleep 1
  done
  return 1
}

install_into() {
  cli="$1"; label="$2"; bundle="${3:-}"
  echo "Ставлю расширение в $label..."
  if [ -n "$VSIX" ]; then
    echo "  из вшитого vsix (офлайн): $VSIX"
    hm_ext_cli_install "$cli" --install-extension "$VSIX" --force
    if ext_present "$cli"; then echo "  $label: расширение на месте."; return 0; fi
    echo "  $label: vsix не подтвердился — пробую Marketplace ($EXT)..."
    # Повтор — после закрытия окна этого редактора (если оно открыто): сами его не закрываем.
    [ -n "$bundle" ] && hm_wait_editor_closed "$bundle" "$label" "$EXT_CLOSE_WAIT_SEC"
  fi
  hm_ext_cli_install "$cli" --install-extension "$EXT" --force
  if ext_present "$cli"; then echo "  $label: расширение на месте."; return 0; fi
  echo "  $label: расширение не подтвердилось."
  return 1
}

# P1: редактор может стоять в /Applications (обычная установка) ИЛИ ~/Applications
# (user-install без прав администратора) — vscode.sh уже детектит оба. Ищем CLI там же,
# иначе на user-install мы бы не нашли ни Cursor, ни VS Code и упали exit 1 (ложный
# красный) при УЖЕ установленном расширении.
hm_cli() {  # $1=имя бандла, $2=имя бинаря CLI
  for base in "/Applications" "$HOME/Applications"; do
    c="$base/$1/Contents/Resources/app/bin/$2"
    [ -x "$c" ] && { printf '%s' "$c"; return 0; }
  done
  return 1
}

CURSOR_CLI="$(hm_cli 'Cursor.app' cursor)" || CURSOR_CLI=""
if [ -n "$CURSOR_CLI" ]; then
  install_into "$CURSOR_CLI" "Cursor" "Cursor.app" && OK=1
else
  echo "Cursor CLI не найден — пропускаю Cursor."
fi

CODE_CLI="$(hm_cli 'Visual Studio Code.app' code)" || CODE_CLI=""
if [ -n "$CODE_CLI" ]; then
  install_into "$CODE_CLI" "VS Code" "Visual Studio Code.app" && OK=1
fi

# --- вшитый шрифт JetBrains Mono (пер-юзерно, БЕЗ админа) ---
if [ -n "${HM_VENDOR:-}" ] && [ -f "$HM_VENDOR/apps/JetBrainsMono-Regular.ttf" ]; then
  if ! verify_artifact_soft "$HM_VENDOR/apps/JetBrainsMono-Regular.ttf"; then
    # Шрифт не критичен — при несовпадении SHA-256 просто НЕ ставим (парсинг ttf — потенц. вектор).
    echo "Шрифт JetBrains Mono не прошёл проверку целостности — пропускаю (не критично)."
  else
    mkdir -p "$HOME/Library/Fonts"
    if cp -f "$HM_VENDOR/apps/JetBrainsMono-Regular.ttf" "$HOME/Library/Fonts/JetBrainsMono-Regular.ttf" 2>/dev/null; then
      echo "Шрифт JetBrains Mono установлен (пер-юзерно)."
    else
      echo "Шрифт не скопировался — пропускаю."
    fi
  fi
fi

# --- сид settings.json Cursor (ТОЛЬКО если файла нет; существующий НЕ трогаем) ---
CURSOR_SETTINGS="$HOME/Library/Application Support/Cursor/User/settings.json"
if [ -f "$CURSOR_SETTINGS" ]; then
  echo "settings.json Cursor уже существует — не трогаю."
else
  mkdir -p "$(dirname "$CURSOR_SETTINGS")" 2>/dev/null || true
  if cat > "$CURSOR_SETTINGS" <<'EOF'
{
  "files.autoSave": "afterDelay",
  "editor.fontFamily": "JetBrains Mono",
  "terminal.integrated.fontFamily": "JetBrains Mono"
}
EOF
  then
    echo "Создал стартовый settings.json Cursor (autoSave + JetBrains Mono)."
  else
    echo "settings.json Cursor не создался — пропускаю."
  fi
fi

[ "$OK" -eq 1 ] && { echo "OK: расширение установлено."; exit 0; }
echo "Не удалось установить расширение через CLI. Установите вручную из Marketplace ($EXT)."; exit 1
