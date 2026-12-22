#!/usr/bin/env bash
# Kimi Coding Harness (kimi-code: Moonshot Kimi K3.1 Pro, контекст 1M, streaming) + официальный Kimi Code CLI — macOS
# Зеркало scripts/windows/kimi-harness.ps1.
# 1. Вшитый рантайм kimi-agent.mjs → ~/.ai-driverpack/kimi, команда kimi-code → ~/.local/bin (в PATH новых терминалов
#    через ~/.zprofile и ~/.zshrc, без дублей). Модель по умолчанию — kimi-k3.1-pro; --fast / --highspeed —
#    kimi-k3.1-pro-highspeed; запасная — kimi-k3. config.json хранит API-ключ человека: существующий НЕ
#    перезаписывается (и при починке тоже), права — 600.
# 2. Официальный Kimi Code CLI 2.10.2 (MoonshotAI/kimi-code, один файл kimi, Node не нужен) → ~/.local/bin/kimi.
#    Архив kimi-code-darwin-<arm64|x64>.tar.gz берётся из докачанного или вшитого набора (HM_REMOTE_CACHE или
#    HM_VENDOR, папка kimi-bundle), иначе — с релиза GitHub. В обоих случаях SHA-256 архива сверяется с закреплённым
#    значением ДО распаковки, а SHA-256 самого kimi — с контрольной суммой из официального manifest.json релиза ПОСЛЕ
#    неё (fail-closed: не совпало — exit 1). Чужой kimi (без нашего маркера ~/.ai-driverpack/owned/kimi) не
#    перезаписывается. Нет набора и нет сети — команда kimi-code всё равно ставится, про kimi сказано словами
#    (exit 121). HM_KIMI_NO_BINARY=1 — не ставить kimi вовсе.
# Уже стоит всё текущей версии — exit 120; рантайм или команда прежней версии обновляются на месте (exit 0).
# Тест: HM_TEST_SANDBOX=1 — HOME обязан физически лежать внутри HM_SANDBOX_DIR, в сеть скрипт не ходит.
set -euo pipefail
DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"; source "$DIR/_lib.sh"
DRY="${HM_DRY_RUN:-}"
# HM_REPAIR — «1» (починить всё) или список id через запятую («kimi-harness,gh»): починка одного
# компонента не переставляет соседние.
REPAIR=""
case ",${HM_REPAIR:-}," in *,1,*|*,kimi-harness,*) REPAIR=1 ;; esac
TEST=""
[ "${HM_TEST_SANDBOX:-}" = "1" ] && TEST=1

# Песочница теста: HOME физически внутри HM_SANDBOX_DIR (сверка после cd -P / pwd -P), иначе — отказ до любой записи.
if [ -n "$TEST" ]; then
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

KIMI_MODEL="kimi-k3.1-pro"
KIMI_VER="2.10.2"
# <архив>.sha256 релиза @moonshot-ai/kimi-code@2.10.2 и platforms.<арх>.checksum из его manifest.json (сам файл kimi).
case "$(arch_tag)" in
  arm64) KIMI_ARCH="arm64"
         KIMI_SHA256="4dd93fc378c358e1f166b3b81e364999255fd48bb3ece71b584b81b06e562221"
         KIMI_BIN_SHA256="a4943f39c3502e64d07c891dfe975d1123755b7c3ca8919d62ed84744b2fe177" ;;
  *)     KIMI_ARCH="x64"
         KIMI_SHA256="2d4adf96e199a3f8c685228733fb7c9569f95fc3a953f8da50a89e9cc1aa4c59"
         KIMI_BIN_SHA256="be052422dca746bc7547906d00a5b7cd914a3f771c29b3c274f37e092459c9b1" ;;
esac
KIMI_ASSET="kimi-code-darwin-${KIMI_ARCH}.tar.gz"
KIMI_URL="https://github.com/MoonshotAI/kimi-code/releases/download/%40moonshot-ai/kimi-code%40${KIMI_VER}/${KIMI_ASSET}"

KP_DIR="$HOME/.ai-driverpack/kimi"
BIN_DIR="$HOME/.local/bin"
SHIM="$BIN_DIR/kimi-code"
RUNTIME_DST="$KP_DIR/kimi-agent.mjs"
CFG="$KP_DIR/config.json"
KIMI_DST="$BIN_DIR/kimi"
OWNED="$HOME/.ai-driverpack/owned/kimi"
APP_ROOT="$(cd "$DIR/../.." && pwd)"
# Вшитый рантайм: в собранном приложении — <Resources>/ai-driverpack/runtimes (package.json → extraResources),
# в дереве разработки — <репозиторий>/src/ai-driverpack/runtimes.
RUNTIME_SRC="$APP_ROOT/ai-driverpack/runtimes/kimi-agent.mjs"
if [ ! -f "$RUNTIME_SRC" ]; then
  RUNTIME_SRC="$APP_ROOT/src/ai-driverpack/runtimes/kimi-agent.mjs"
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
guard_profile_dirs "$HOME" "$HOME/.local" "$BIN_DIR" "$HOME/.ai-driverpack" "$KP_DIR" "$HOME/.ai-driverpack/owned"
guard_profile_files "$CFG" "$RUNTIME_DST" "$SHIM" "$OWNED" "$HOME/.zprofile" "$HOME/.zshrc" "$HOME/.bash_profile"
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
  printf '#!/usr/bin/env bash\n# Kimi Coding Harness (Hamidun Setup, AI DriverPack)\nexec node %s "$@"\n' "$(shell_quote_arg "$RUNTIME_DST")"
}

# Архив официального CLI в докачанном или вшитом наборе: <корень>/kimi-bundle/<архив> либо <корень>/<архив>.
find_bundle_tgz() {
  local root cand
  for root in "${HM_REMOTE_CACHE:-}" "${HM_VENDOR:-}"; do
    [ -n "$root" ] || continue
    for cand in "$root/kimi-bundle/$KIMI_ASSET" "$root/$KIMI_ASSET"; do
      if [ -f "$cand" ] && [ ! -L "$cand" ]; then printf '%s\n' "$cand"; return 0; fi
    done
  done
  return 0
}

# kimi на месте и это ровно закреплённая сборка.
kimi_bin_current() {
  [ -f "$KIMI_DST" ] && [ ! -L "$KIMI_DST" ] || return 1
  [ "$(hm_sha256 "$KIMI_DST" | tr 'A-Z' 'a-z')" = "$KIMI_BIN_SHA256" ]
}

# SHA-256 архива → распаковка одного файла kimi → SHA-256 файла → перенос на место → маркер владения.
# 0 — стоит; 1 — отказ (причина напечатана).
install_kimi_from_tgz() {
  local tgz="$1" from="$2" actual x got tmp
  actual="$(hm_sha256 "$tgz" | tr 'A-Z' 'a-z')"
  if [ "$actual" != "$KIMI_SHA256" ]; then
    echo "БЕЗОПАСНОСТЬ: НЕ СОВПАЛ SHA-256 архива $KIMI_ASSET ($from) — файл подменён или повреждён. Ничего не распаковано, установка остановлена."
    echo "  ожидалось: $KIMI_SHA256"
    echo "  получено:  ${actual:-не удалось вычислить}"
    return 1
  fi
  echo "  Целостность подтверждена (SHA-256): $KIMI_ASSET ($from)"
  x="$TMP_DIR/x"
  mkdir -p "$x"
  if ! tar -xzf "$tgz" -C "$x" kimi; then
    echo "ОШИБКА: архив $KIMI_ASSET не распаковался (в нём нет файла kimi)."
    return 1
  fi
  if [ ! -f "$x/kimi" ] || [ -L "$x/kimi" ]; then
    echo "ОШИБКА: в архиве $KIMI_ASSET kimi — не обычный файл."
    return 1
  fi
  got="$(hm_sha256 "$x/kimi" | tr 'A-Z' 'a-z')"
  if [ "$got" != "$KIMI_BIN_SHA256" ]; then
    echo "БЕЗОПАСНОСТЬ: SHA-256 распакованного kimi не совпал с контрольной суммой релиза — файл не установлен."
    echo "  ожидалось: $KIMI_BIN_SHA256"
    echo "  получено:  ${got:-не удалось вычислить}"
    return 1
  fi
  guard_profile_dirs "$HOME/.local" "$BIN_DIR" || return 1
  guard_profile_files "$KIMI_DST" || return 1
  mkdir -p "$BIN_DIR"
  # Временный файл рядом с целью и mv: ссылка на месте цели заменяется, а не пишется насквозь.
  tmp="$(mktemp "$BIN_DIR/.kimi.XXXXXX")" || { echo "ОШИБКА: не удалось создать временный файл в $BIN_DIR."; return 1; }
  if ! cp "$x/kimi" "$tmp" || ! chmod 755 "$tmp" || ! mv -f "$tmp" "$KIMI_DST"; then
    rm -f "$tmp" 2>/dev/null || true
    echo "ОШИБКА: не удалось положить kimi в $BIN_DIR — если kimi сейчас запущен, закрой его и нажми «Повторить»."
    return 1
  fi
  xattr -d com.apple.quarantine "$KIMI_DST" 2>/dev/null || true
  if mkdir -p "$(dirname "$OWNED")" && rm -f "$OWNED" && printf 'kimi %s\n' "$KIMI_VER" > "$OWNED"; then :; else
    echo "  [warn] маркер владения $OWNED не записан — «Удалить» оставит kimi на месте."
  fi
  return 0
}

ensure_private_config() {
  guard_profile_files "$CFG" || return 1
  if [ ! -e "$CFG" ]; then
    install_harness_file "$CFG" 600 "" create <<EOF
{
  "baseUrl": "https://api.moonshot.ai/v1/chat/completions",
  "model": "$KIMI_MODEL"
}
EOF
  elif [ "$(find "$CFG" -prune -perm 0600 -print)" != "$CFG" ]; then
    install_harness_file "$CFG" 600 < "$CFG"
  fi
}

if [ -n "$DRY" ]; then
  echo "  [dry-run] WOULD: развернуть Kimi Coding Harness ($KIMI_MODEL, 1M; --fast — kimi-k3.1-pro-highspeed) в $KP_DIR (рантайм $RUNTIME_SRC), команду kimi-code в $SHIM и ~/.local/bin в PATH (~/.zprofile, ~/.zshrc)"
  echo "  [dry-run] WOULD: поставить официальный Kimi Code CLI $KIMI_VER (kimi) в $BIN_DIR из набора kimi-bundle или с релиза GitHub — SHA-256 архива ($KIMI_SHA256) сверяется ДО распаковки, SHA-256 файла kimi ($KIMI_BIN_SHA256) — после; чужой kimi не перезаписывается"
  exit 0
fi

if [ ! -f "$RUNTIME_SRC" ]; then
  echo "ОШИБКА: вшитый модуль Kimi Harness не найден ($RUNTIME_SRC)."
  exit 1
fi
RUNTIME_SHA="$(hm_sha256 "$RUNTIME_SRC")"
if [ -L "$RUNTIME_SRC" ] || [ "$RUNTIME_SHA" != "5aa617af96e3ddd27a9ea151ee219f6e80a0ec22138c4bfe815b5ed4d75921bb" ]; then
  echo "ОШИБКА: SHA-256 вшитого модуля не совпал с закреплённым: $RUNTIME_SRC" >&2
  exit 1
fi

# --- Что с официальным kimi: наш и текущий / чужой / нет ------------------------------------------------------------
WANT_BINARY=1
[ "${HM_KIMI_NO_BINARY:-}" = "1" ] && WANT_BINARY=""
EXE_CURRENT=""; FOREIGN=""; OTHER_KIMI=""
if [ -e "$KIMI_DST" ] || [ -L "$KIMI_DST" ]; then
  if kimi_bin_current; then EXE_CURRENT=1
  elif [ ! -f "$OWNED" ]; then FOREIGN=1; fi
else
  # PATH без ~/.local/bin: ищем kimi, поставленный человеком в другом месте.
  OTHER_KIMI="$(PATH="/usr/local/bin:/opt/homebrew/bin:/usr/bin:/bin" command -v kimi 2>/dev/null || true)"
fi
BUNDLE_TGZ=""
[ -n "$WANT_BINARY" ] && BUNDLE_TGZ="$(find_bundle_tgz)"
BINARY_TODO=""
if [ -n "$WANT_BINARY" ] && [ -z "$FOREIGN" ] && [ -z "$OTHER_KIMI" ]; then
  if [ -z "$EXE_CURRENT" ] || { [ -n "$REPAIR" ] && [ -n "$BUNDLE_TGZ" ]; }; then BINARY_TODO=1; fi
fi

HARNESS_CURRENT=""
if [ -f "$RUNTIME_DST" ] && [ -x "$SHIM" ] && [ "$(hm_sha256 "$RUNTIME_DST")" = "$RUNTIME_SHA" ] && [ -f "$CFG" ] && [ "$(cat "$SHIM" 2>/dev/null)" = "$(shim_text)" ]; then
  HARNESS_CURRENT=1
fi
if [ -z "$REPAIR" ] && [ -n "$HARNESS_CURRENT" ] && { [ -z "$BINARY_TODO" ] || { [ -z "$BUNDLE_TGZ" ] && [ -n "$TEST" ]; }; }; then
  echo "Kimi Coding Harness уже установлен (рантайм и команда актуальны) — сохраняю существующий профиль. Пропускаю."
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

# --- 1. Рантайм kimi-code и команда ---------------------------------------------------------------------------------
mkdir -p "$KP_DIR" "$BIN_DIR"
install_harness_file "$RUNTIME_DST" 755 "$RUNTIME_SHA" < "$RUNTIME_SRC"
if [ "$(hm_sha256 "$RUNTIME_DST")" != "$RUNTIME_SHA" ]; then
  echo "ОШИБКА: SHA-256 установленного рантайма не совпал с вшитым модулем" >&2; exit 1
fi

# Модель по умолчанию — kimi-k3.1-pro (контекст 1M берёт рантайм). Прежнюю kimi-k2-0905-preview рантайм сам переводит
# на модель по умолчанию; kimi-k3 в старом конфиге остаётся как есть (модель действующая).
ensure_private_config
shim_text | install_harness_file "$SHIM" 755

for must in "$RUNTIME_DST" "$CFG" "$SHIM"; do
  if [ ! -f "$must" ]; then
    echo "ОШИБКА: после установки нет файла $must — Kimi Harness не подтверждён."
    exit 1
  fi
done
persist_bin_path
VERB="установлен"; [ -n "$WAS_INSTALLED" ] && VERB="обновлён"
HARNESS_LINE="Kimi Coding Harness $VERB: команда kimi-code (модель $KIMI_MODEL, контекст 1M; --fast — kimi-k3.1-pro-highspeed; ключ: kimi-code set-key <ключ> или kimi-code set-key --stdin, либо переменная KIMI_API_KEY / MOONSHOT_API_KEY)"

# --- 2. Официальный Kimi Code CLI (kimi) ---------------------------------------------------------------------------
PARTIAL=""
if [ -z "$WANT_BINARY" ]; then
  echo "Официальный Kimi Code CLI не ставлю (HM_KIMI_NO_BINARY=1)."
elif [ -n "$FOREIGN" ]; then
  echo "В $BIN_DIR уже лежит kimi, поставленный не этим установщиком, — не перезаписываю."
elif [ -n "$OTHER_KIMI" ]; then
  echo "Kimi Code CLI уже установлен ($OTHER_KIMI) — не перезаписываю."
elif [ -z "$BINARY_TODO" ]; then
  echo "Официальный Kimi Code CLI $KIMI_VER уже на месте ($KIMI_DST)."
else
  TMP_DIR="$(mktemp -d "${TMPDIR:-/tmp}/hm-dl.XXXXXX")" || { echo "ОШИБКА: не удалось создать временный каталог для Kimi Code CLI."; echo "$HARNESS_LINE"; exit 1; }
  trap 'rm -rf "$TMP_DIR"' EXIT
  if [ -n "$BUNDLE_TGZ" ]; then
    echo "Ставлю официальный Kimi Code CLI $KIMI_VER из набора ($BUNDLE_TGZ)..."
    if ! install_kimi_from_tgz "$BUNDLE_TGZ" "набор установщика"; then echo "$HARNESS_LINE"; exit 1; fi
  elif [ -n "$TEST" ]; then
    echo "  [sandbox] набора kimi-bundle нет, в сеть не хожу — kimi не ставлю."
  else
    echo "Скачиваю официальный Kimi Code CLI $KIMI_VER (~60 МБ, $KIMI_URL)..."
    if dl "$KIMI_URL" "$TMP_DIR/$KIMI_ASSET"; then
      if ! install_kimi_from_tgz "$TMP_DIR/$KIMI_ASSET" "релиз GitHub"; then echo "$HARNESS_LINE"; exit 1; fi
    else
      PARTIAL="архив с GitHub не скачался"
    fi
  fi
  if [ -z "$PARTIAL" ] && [ -f "$KIMI_DST" ] && kimi_bin_current; then
    echo "Официальный Kimi Code CLI $KIMI_VER установлен: $KIMI_DST (команда kimi)"
  fi
fi

echo "$HARNESS_LINE"
if [ -n "$PARTIAL" ]; then
  echo "ЧАСТИЧНО: команда kimi-code установлена, а официальный Kimi Code CLI (kimi) — нет: $PARTIAL. Проверь интернет и нажми «Повторить»"
  exit 121
fi
exit 0
