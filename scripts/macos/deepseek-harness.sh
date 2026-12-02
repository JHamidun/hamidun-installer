#!/usr/bin/env bash
# DeepSeek Coding Harness (deepseek-code: deepseek-flash + thinking, streaming) — macOS
# Зеркало scripts/windows/deepseek-harness.ps1: вшитый рантайм deepseek-agent.mjs → ~/.ai-driverpack/deepseek,
# команда deepseek-code → ~/.local/bin (в PATH новых терминалов через ~/.zprofile и ~/.zshrc, без дублей).
# Модель по умолчанию — deepseek-flash (DeepSeek-V4.1-Flash, 1M); ключи рантайма: --pro (deepseek-v4-pro),
# --fast (без размышления), --think (с размышлением). SHA-256 установленного модуля сверяется с вшитым.
# Команда ведёт на разрешённый путь домашнего каталога (а не на $HOME окна, из которого её вызвали).
# config.json хранит API-ключ человека: существующий НЕ перезаписывается (и при починке тоже), права — 600.
# Уже стоит та же версия рантайма с текущей командой — exit 120; прежняя версия обновляется на месте (exit 0).
# Тест: HM_TEST_SANDBOX=1 — HOME обязан физически лежать внутри HM_SANDBOX_DIR.
set -euo pipefail
DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"; source "$DIR/_lib.sh"
DRY="${HM_DRY_RUN:-}"
# HM_REPAIR — «1» (починить всё) или список id через запятую («deepseek-harness,gh»): починка одного
# компонента не переставляет соседние.
REPAIR=""
case ",${HM_REPAIR:-}," in *,1,*|*,deepseek-harness,*) REPAIR=1 ;; esac

# Песочница теста: HOME физически внутри HM_SANDBOX_DIR (сверка после cd -P / pwd -P), иначе — отказ до любой записи.
if [ "${HM_TEST_SANDBOX:-}" = "1" ]; then
  sb_h="$( CDPATH='' cd -P -- "$HOME" 2>/dev/null && pwd -P )" || sb_h=""
  sb_s=""
  if [ -n "${HM_SANDBOX_DIR:-}" ]; then sb_s="$( CDPATH='' cd -P -- "$HM_SANDBOX_DIR" 2>/dev/null && pwd -P )" || sb_s=""; fi
  if [ -n "$sb_h" ] && [ -n "$sb_s" ] && have cygpath; then sb_h="$(cygpath -m "$sb_h")"; sb_s="$(cygpath -m "$sb_s")"; fi
  sb_h="${sb_h//\\//}"; sb_s="${sb_s//\\//}"; sb_s="${sb_s%/}"
  case "$sb_s" in ""|?:) sb_s="" ;; esac
  case "$sb_h/" in
    "$sb_s"/*) [ -n "$sb_s" ] && [ -n "$sb_h" ] || { echo "Invalid sandbox root" >&2; exit 1; } ;;
    *) echo "ОШИБКА: тестовый режим (HM_TEST_SANDBOX=1) разрешён только с HOME физически внутри HM_SANDBOX_DIR — настоящий профиль не трогаю."; exit 1 ;;
  esac
  export TMPDIR="$sb_s"
fi

DP_DIR="$HOME/.ai-driverpack/deepseek"
BIN_DIR="$HOME/.local/bin"
SHIM="$BIN_DIR/deepseek-code"
RUNTIME_DST="$DP_DIR/deepseek-agent.mjs"
CFG="$DP_DIR/config.json"
APP_ROOT="$(cd "$DIR/../.." && pwd)"
# Вшитый рантайм: в собранном приложении — <Resources>/ai-driverpack/runtimes (package.json → extraResources),
# в дереве разработки — <репозиторий>/src/ai-driverpack/runtimes.
RUNTIME_SRC="$APP_ROOT/ai-driverpack/runtimes/deepseek-agent.mjs"
if [ ! -f "$RUNTIME_SRC" ]; then
  RUNTIME_SRC="$APP_ROOT/src/ai-driverpack/runtimes/deepseek-agent.mjs"
fi

# Inspect existing profile components before mkdir, shell startup file updates, or a skip.
guard_profile_dirs() {
  local dir
  for dir in "$@"; do
    if [ -L "$dir" ] || { [ -e "$dir" ] && { [ ! -d "$dir" ] || [ ! -x "$dir" ]; }; }; then
      echo "ОШИБКА: небезопасный каталог профиля: $dir" >&2; return 1
    fi
  done
}
guard_profile_files() {
  local file
  for file in "$@"; do
    if [ -L "$file" ] || { [ -e "$file" ] && [ "$(find "$file" -prune -type f -links 1 -print)" != "$file" ]; }; then
      echo "ОШИБКА: ожидался обычный файл с одной ссылкой: $file" >&2; return 1
    fi
  done
}
guard_profile_dirs "$HOME" "$HOME/.local" "$BIN_DIR" "$HOME/.ai-driverpack" "$DP_DIR"
guard_profile_files "$CFG" "$RUNTIME_DST" "$SHIM" "$HOME/.zprofile" "$HOME/.zshrc" "$HOME/.bash_profile"
export PATH="/usr/local/bin:/opt/homebrew/bin:$HOME/.local/bin:$PATH"

# mktemp creates the new inode exclusively. chmod and writes operate only on that inode.
install_harness_file() (
  set -e
  local target="$1" mode="$2" digest="${3:-}" operation="${4:-replace}" tmp leaf
  guard_profile_files "$target"
  local physical_home parent
  physical_home="$(cd -P -- "$HOME" && pwd -P)"
  parent="${target%/*}"
  cd -P -- "$parent"
  if [ "$(pwd -P)" != "$physical_home/${parent#"$HOME"/}" ]; then
    echo "ОШИБКА: каталог назначения изменился: $parent" >&2; return 1
  fi
  leaf="./${target##*/}"
  umask 077
  tmp="$(mktemp .harness.XXXXXX)"
  trap 'rm -f "$tmp"' EXIT
  cat > "$tmp"
  if [ -n "$digest" ] && [ "$(hm_sha256 "$tmp")" != "$digest" ]; then
    echo "ОШИБКА: SHA-256 копии рантайма не совпал с вшитым модулем" >&2; return 1
  fi
  [ "$mode" = 600 ] || chmod "$mode" "$tmp"
  guard_profile_files "$leaf"
  if [ "$operation" = create ]; then
    mv -n "$tmp" "$leaf"
    guard_profile_files "$leaf"
  else
    mv -f "$tmp" "$leaf"
  fi
)

# ~/.local/bin в PATH новых терминалов. Общие помощники _lib.sh: строка с меткой HAMIDUN_LOCAL_BIN
# дописывается один раз (в ~/.zprofile — всегда, в ~/.zshrc — если её там ещё нет).
persist_bin_path() {
  guard_profile_files "$HOME/.zprofile" "$HOME/.zshrc" "$HOME/.bash_profile" || return 1
  persist_local_bin_zprofile
  persist_local_bin_path \
    || echo "  [warn] не удалось дописать ~/.local/bin в ~/.zshrc — добавь вручную: export PATH=\"\$HOME/.local/bin:\$PATH\""
}

# Текст команды: путь к рантайму — готовый, в одинарных кавычках (в имени каталога бывают пробел и ').
shim_text() {
  printf '#!/usr/bin/env bash\n# DeepSeek Coding Harness (Hamidun Setup, AI DriverPack)\nexec node %s "$@"\n' "$(shell_quote_arg "$RUNTIME_DST")"
}

ensure_private_config() {
  guard_profile_files "$CFG" || return 1
  if [ ! -e "$CFG" ]; then
    install_harness_file "$CFG" 600 "" create <<'EOF'
{
  "baseUrl": "https://api.deepseek.com/chat/completions",
  "model": "deepseek-flash",
  "thinking": true,
  "fallbackReasonerModel": "deepseek-reasoner",
  "fallbackChatModel": "deepseek-chat"
}
EOF
  elif [ "$(find "$CFG" -prune -perm 0600 -print)" != "$CFG" ]; then
    install_harness_file "$CFG" 600 < "$CFG"
  fi
}

if [ -n "$DRY" ]; then
  echo "  [dry-run] WOULD: проверить вшитый рантайм ($RUNTIME_SRC: deepseek-flash, --pro deepseek-v4-pro, --fast, --think) и развернуть DeepSeek Coding Harness в $DP_DIR"
  echo "  [dry-run] WOULD: записать команду deepseek-code в $SHIM (путь к рантайму — готовый, без переменных) и ~/.local/bin в PATH (~/.zprofile, ~/.zshrc)"
  exit 0
fi

if [ ! -f "$RUNTIME_SRC" ]; then
  echo "ОШИБКА: вшитый модуль DeepSeek Harness не найден ($RUNTIME_SRC)."
  exit 1
fi

RUNTIME_SHA="$(hm_sha256 "$RUNTIME_SRC")"
if [ -L "$RUNTIME_SRC" ] || [ "$RUNTIME_SHA" != "80e76487c010859618742ed236a1c2b8ff8765620680f52864d8757b581a74db" ]; then
  echo "ОШИБКА: SHA-256 вшитого модуля не совпал с закреплённым: $RUNTIME_SRC" >&2
  exit 1
fi

CURRENT=""
if [ -f "$RUNTIME_DST" ] && [ -x "$SHIM" ] && [ "$(hm_sha256 "$RUNTIME_DST")" = "$RUNTIME_SHA" ] && [ -f "$CFG" ] && [ "$(cat "$SHIM" 2>/dev/null)" = "$(shim_text)" ]; then
  CURRENT=1
fi
if [ -z "$REPAIR" ] && [ -n "$CURRENT" ]; then
  echo "DeepSeek Coding Harness уже установлен (рантайм и команда актуальны) — сохраняю существующий профиль. Пропускаю."
  ensure_private_config
  persist_bin_path
  exit 120
fi
WAS_INSTALLED=""
[ -f "$RUNTIME_DST" ] && WAS_INSTALLED=1

if ! have node; then
  echo "ОШИБКА: Node.js не найден — сначала установи компонент Node.js LTS."
  exit 1
fi

mkdir -p "$DP_DIR" "$BIN_DIR"
install_harness_file "$RUNTIME_DST" 755 "$RUNTIME_SHA" < "$RUNTIME_SRC"
if [ "$(hm_sha256 "$RUNTIME_DST")" != "$RUNTIME_SHA" ]; then
  echo "ОШИБКА: SHA-256 установленного рантайма не совпал с вшитым модулем" >&2; exit 1
fi

# Модель по умолчанию — deepseek-flash. Старый конфиг с deepseek-chat / deepseek-reasoner рантайм понимает сам:
# шлёт deepseek-flash и откатывается на старые имена, если сервер или прокси их ещё не знает.
ensure_private_config
shim_text | install_harness_file "$SHIM" 755

for must in "$RUNTIME_DST" "$CFG" "$SHIM"; do
  if [ ! -f "$must" ]; then
    echo "ОШИБКА: после установки нет файла $must — DeepSeek Harness не подтверждён."
    exit 1
  fi
done

persist_bin_path
VERB="установлен"; [ -n "$WAS_INSTALLED" ] && VERB="обновлён"
echo "DeepSeek Coding Harness $VERB: команда deepseek-code (модель deepseek-flash; --pro — deepseek-v4-pro, --fast — без размышления, --think — с размышлением; ключ: deepseek-code set-key <ключ> или deepseek-code set-key --stdin, либо переменная DEEPSEEK_API_KEY)"
exit 0
