#!/usr/bin/env bash
# ripgrep (rg) 16.0.0 — macOS
# Официальный архив ripgrep-16.0.0-<aarch64|x86_64>-apple-darwin.tar.gz скачивается во временный каталог, его
# SHA-256 сверяется с закреплённым значением ДО распаковки (fail-closed: не совпал — ничего не распаковано,
# exit 1). Версия и хэш закреплены, поэтому Homebrew здесь не участвует: brew поставил бы ту версию, что у него
# сегодня. Бинарь — в ~/.local/bin (в PATH новых терминалов через ~/.zprofile и ~/.zshrc, без дублей), маркер
# владения ~/.ai-driverpack/owned/ripgrep — по нему «Удалить» отличает наш rg от чужого (src/uninstall-targets.js).
# Временный каталог — mktemp -d с шаблоном, который КОНЧАЕТСЯ на XXXXXX: BSD mktemp на macOS не подставляет X,
# если за ними идёт суффикс, и второй запуск упал бы на уже существующем имени.
# Провал загрузки, проверки или распаковки — exit 1 (видно и можно повторить), а не «пропущено» 120.
set -euo pipefail
DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"; source "$DIR/_lib.sh"
export PATH="/usr/local/bin:/opt/homebrew/bin:$HOME/.local/bin:$PATH"
DRY="${HM_DRY_RUN:-}"
# HM_REPAIR — «1» (починить всё) или список id через запятую («ripgrep,gh»): починка одного компонента
# не переставляет соседние.
REPAIR=""
case ",${HM_REPAIR:-}," in *,1,*|*,ripgrep,*) REPAIR=1 ;; esac

RG_VER="16.0.0"
case "$(arch_tag)" in
  arm64) RG_TARGET="aarch64-apple-darwin"; RG_SHA256="5a145656d5067144001bfce6648767fd3254599aa736f1ffdb7fb907760b8ca1" ;;
  *)     RG_TARGET="x86_64-apple-darwin";  RG_SHA256="aa9183b0e0bfac03c5818895ad18b75001c402d230063898abfe5a58cd413caa" ;;
esac
RG_ASSET="ripgrep-${RG_VER}-${RG_TARGET}.tar.gz"
URL="https://github.com/BurntSushi/ripgrep/releases/download/${RG_VER}/${RG_ASSET}"
BIN_DIR="$HOME/.local/bin"
RG_DST="$BIN_DIR/rg"
OWNED="$HOME/.ai-driverpack/owned/ripgrep"

# ~/.local/bin в PATH новых терминалов. Общие помощники _lib.sh: строка с меткой HAMIDUN_LOCAL_BIN
# дописывается один раз (в ~/.zprofile — всегда, в ~/.zshrc — если её там ещё нет).
persist_bin_path() {
  persist_local_bin_zprofile
  persist_local_bin_path \
    || echo "  [warn] не удалось дописать ~/.local/bin в ~/.zshrc — добавь вручную: export PATH=\"\$HOME/.local/bin:\$PATH\""
}

if [ -n "$DRY" ]; then
  echo "  [dry-run] WOULD: скачать $RG_ASSET, сверить SHA-256 ($RG_SHA256) ДО распаковки и положить rg в $BIN_DIR (если rg ещё нет)"
  exit 0
fi

if [ -z "$REPAIR" ] && have rg; then
  echo "ripgrep (rg) уже установлен ($(command -v rg)) — пропускаю."
  exit 120
fi

TMP_DIR="$(mktemp -d "${TMPDIR:-/tmp}/hm-dl.XXXXXX")" || { echo "ОШИБКА: не удалось создать временный каталог для загрузки ripgrep."; exit 1; }
trap 'rm -rf "$TMP_DIR"' EXIT
TGZ="$TMP_DIR/$RG_ASSET"

echo "Скачиваю ripgrep $RG_VER ($URL)..."
if ! dl "$URL" "$TGZ"; then
  echo "ОШИБКА: не удалось скачать ripgrep — проверь интернет и нажми «Повторить»."
  exit 1
fi

ACTUAL="$(hm_sha256 "$TGZ" | tr 'A-Z' 'a-z')"
if [ "$ACTUAL" != "$RG_SHA256" ]; then
  echo "БЕЗОПАСНОСТЬ: НЕ СОВПАЛ SHA-256 архива $RG_ASSET — файл подменён или повреждён. Ничего не распаковано, установка остановлена."
  echo "  ожидалось: $RG_SHA256"
  echo "  получено:  ${ACTUAL:-не удалось вычислить}"
  exit 1
fi
echo "  Целостность подтверждена (SHA-256): $RG_ASSET"

mkdir -p "$TMP_DIR/x"
if ! tar -xzf "$TGZ" -C "$TMP_DIR/x"; then
  echo "ОШИБКА: архив $RG_ASSET не распаковался."
  exit 1
fi
FOUND_RG="$(find "$TMP_DIR/x" -type f -name rg | head -n 1 || true)"
if [ -z "$FOUND_RG" ]; then
  echo "ОШИБКА: в архиве $RG_ASSET нет бинаря rg."
  exit 1
fi

mkdir -p "$BIN_DIR"
rm -f "$RG_DST"
cp "$FOUND_RG" "$RG_DST"
chmod 755 "$RG_DST"
xattr -d com.apple.quarantine "$RG_DST" 2>/dev/null || true
if [ ! -x "$RG_DST" ]; then
  echo "ОШИБКА: после копирования нет $RG_DST — установка ripgrep не подтверждена."
  exit 1
fi

if mkdir -p "$(dirname "$OWNED")" && rm -f "$OWNED" && printf 'ripgrep %s\n' "$RG_VER" > "$OWNED"; then :; else
  echo "  [warn] маркер владения $OWNED не записан — «Удалить» оставит rg на месте."
fi
persist_bin_path
echo "ripgrep $RG_VER установлен: $RG_DST"
exit 0
