#!/usr/bin/env bash
# GitHub CLI (gh) 2.106.0 — macOS
# Официальный архив gh_2.106.0_macOS_<arm64|amd64>.zip скачивается во временный каталог, его SHA-256 сверяется с
# закреплённым значением ДО распаковки (fail-closed: не совпал — ничего не распаковано, exit 1). Версия и хэш
# закреплены, поэтому Homebrew здесь не участвует: brew поставил бы ту версию, что у него сегодня.
# Бинарь — в ~/.local/bin (в PATH новых терминалов через ~/.zprofile и ~/.zshrc, без дублей), маркер владения
# ~/.ai-driverpack/owned/gh — по нему «Удалить» отличает наш gh от чужого (src/uninstall-targets.js).
# Временный каталог — mktemp -d с шаблоном, который КОНЧАЕТСЯ на XXXXXX: BSD mktemp на macOS не подставляет X,
# если за ними идёт суффикс, и второй запуск упал бы на уже существующем имени.
# Провал загрузки, проверки или распаковки — exit 1 (видно и можно повторить), а не «пропущено» 120.
set -euo pipefail
DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"; source "$DIR/_lib.sh"
export PATH="/usr/local/bin:/opt/homebrew/bin:$HOME/.local/bin:$PATH"
DRY="${HM_DRY_RUN:-}"
# HM_REPAIR — «1» (починить всё) или список id через запятую («gh,ffmpeg»): починка одного компонента
# не переставляет соседние.
REPAIR=""
case ",${HM_REPAIR:-}," in *,1,*|*,gh,*) REPAIR=1 ;; esac

GH_VER="2.106.0"
case "$(arch_tag)" in
  arm64) GH_ARCH="arm64"; GH_SHA256="22b2b723dfbc69b6022b1b08604ff51c0db5aa8b6774b4ced1a47b8413a995d6" ;;
  *)     GH_ARCH="amd64"; GH_SHA256="f43a04a5ffe0717e2e39d7591cbc50db24c6c38d09d0ea4998be27cd197758e3" ;;
esac
GH_ASSET="gh_${GH_VER}_macOS_${GH_ARCH}.zip"
URL="https://github.com/cli/cli/releases/download/v${GH_VER}/${GH_ASSET}"
BIN_DIR="$HOME/.local/bin"
GH_DST="$BIN_DIR/gh"
OWNED="$HOME/.ai-driverpack/owned/gh"

# ~/.local/bin в PATH новых терминалов. Общие помощники _lib.sh: строка с меткой HAMIDUN_LOCAL_BIN
# дописывается один раз (в ~/.zprofile — всегда, в ~/.zshrc — если её там ещё нет).
persist_bin_path() {
  persist_local_bin_zprofile
  persist_local_bin_path \
    || echo "  [warn] не удалось дописать ~/.local/bin в ~/.zshrc — добавь вручную: export PATH=\"\$HOME/.local/bin:\$PATH\""
}

if [ -n "$DRY" ]; then
  echo "  [dry-run] WOULD: скачать $GH_ASSET, сверить SHA-256 ($GH_SHA256) ДО распаковки и положить gh в $BIN_DIR (если gh ещё нет)"
  exit 0
fi

if [ -z "$REPAIR" ] && have gh; then
  echo "GitHub CLI (gh) уже установлен ($(command -v gh)) — пропускаю."
  exit 120
fi

TMP_DIR="$(mktemp -d "${TMPDIR:-/tmp}/hm-dl.XXXXXX")" || { echo "ОШИБКА: не удалось создать временный каталог для загрузки GitHub CLI."; exit 1; }
trap 'rm -rf "$TMP_DIR"' EXIT
ZIP="$TMP_DIR/$GH_ASSET"

echo "Скачиваю GitHub CLI $GH_VER ($URL)..."
if ! dl "$URL" "$ZIP"; then
  echo "ОШИБКА: не удалось скачать GitHub CLI — проверь интернет и нажми «Повторить»."
  exit 1
fi

ACTUAL="$(hm_sha256 "$ZIP" | tr 'A-Z' 'a-z')"
if [ "$ACTUAL" != "$GH_SHA256" ]; then
  echo "БЕЗОПАСНОСТЬ: НЕ СОВПАЛ SHA-256 архива $GH_ASSET — файл подменён или повреждён. Ничего не распаковано, установка остановлена."
  echo "  ожидалось: $GH_SHA256"
  echo "  получено:  ${ACTUAL:-не удалось вычислить}"
  exit 1
fi
echo "  Целостность подтверждена (SHA-256): $GH_ASSET"

mkdir -p "$TMP_DIR/x"
if ! unzip -q "$ZIP" -d "$TMP_DIR/x"; then
  echo "ОШИБКА: архив $GH_ASSET не распаковался."
  exit 1
fi
FOUND_GH="$(find "$TMP_DIR/x" -type f -path '*/bin/gh' | head -n 1 || true)"
if [ -z "$FOUND_GH" ]; then
  echo "ОШИБКА: в архиве $GH_ASSET нет bin/gh."
  exit 1
fi

mkdir -p "$BIN_DIR"
rm -f "$GH_DST"
cp "$FOUND_GH" "$GH_DST"
chmod 755 "$GH_DST"
xattr -d com.apple.quarantine "$GH_DST" 2>/dev/null || true
if [ ! -x "$GH_DST" ]; then
  echo "ОШИБКА: после копирования нет $GH_DST — установка GitHub CLI не подтверждена."
  exit 1
fi

if mkdir -p "$(dirname "$OWNED")" && rm -f "$OWNED" && printf 'gh %s\n' "$GH_VER" > "$OWNED"; then :; else
  echo "  [warn] маркер владения $OWNED не записан — «Удалить» оставит gh на месте."
fi
persist_bin_path
echo "GitHub CLI $GH_VER установлен: $GH_DST"
exit 0
