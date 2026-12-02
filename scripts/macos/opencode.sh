#!/usr/bin/env bash
# OpenCode CLI 2.4.3 (anomalyco/opencode, один файл opencode, Node не нужен) — macOS (зеркало scripts/windows/opencode.ps1)
# 1. Уже есть opencode и починка (HM_REPAIR) не запрошена — пропуск, exit 120 (настройки при этом досоздаются).
# 2. Архив opencode-darwin-<arm64|x64>.zip берётся из докачанного или вшитого набора (HM_REMOTE_CACHE или HM_VENDOR,
#    папка opencode-bundle), иначе — с релиза GitHub v2.4.3. В ОБОИХ случаях SHA-256 архива сверяется с закреплённым
#    значением из официального SHA256SUMS релиза ДО распаковки (fail-closed: не совпал — ничего не распаковано,
#    exit 1), а SHA-256 самого файла opencode — после распаковки и ДО переноса на место. Версия и хэш закреплены,
#    поэтому Homebrew здесь не участвует.
# 3. Бинарь — в ~/.local/bin (в PATH новых терминалов через ~/.zprofile и ~/.zshrc, без дублей), маркер владения
#    ~/.ai-driverpack/owned/opencode — по нему «Удалить» отличает наш opencode от чужого.
# 4. Настройки ~/.config/opencode — только то, чего ещё нет: opencode.json (одна строка со схемой) и AGENTS.md из пака.
#    Скиллы не копируются: OpenCode 2.x сам читает ~/.claude/skills и AGENTS.md проекта.
# Временный каталог — mktemp -d с шаблоном, который КОНЧАЕТСЯ на XXXXXX (BSD mktemp на macOS).
# Тест: HM_TEST_SANDBOX=1 — HOME обязан физически лежать внутри HM_SANDBOX_DIR, в сеть скрипт не ходит.
set -euo pipefail
DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"; source "$DIR/_lib.sh"
DRY="${HM_DRY_RUN:-}"
# HM_REPAIR — «1» (починить всё) или список id через запятую («opencode,gh»): починка одного компонента
# не переставляет соседние.
REPAIR=""
case ",${HM_REPAIR:-}," in *,1,*|*,opencode,*) REPAIR=1 ;; esac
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

OC_VER="2.4.3"
# SHA256SUMS релиза v2.4.3 (архив) и сам файл opencode из этого архива (вычислено по архиву, сверенному с SHA256SUMS).
case "$(arch_tag)" in
  arm64) OC_ARCH="arm64"
         OC_SHA256="81a7abcf4587e2d48ff814206a41ae9ff3937efec155eb4e74d4ba034e678233"
         OC_BIN_SHA256="2e6df47d81d3e5783a4d559ae9d502efe6f62c0a29a9497daa931106366c10f8" ;;
  *)     OC_ARCH="x64"
         OC_SHA256="59b31589021b96f6817e04c6e4d0ca5ee929233a39e11aec35f1fb89b8277aac"
         OC_BIN_SHA256="524fac8caf2b0c5c07c80b865e48bbfa9c64fd34e5ad085fe6b76d86de348d63" ;;
esac
OC_ASSET="opencode-darwin-${OC_ARCH}.zip"
URL="https://github.com/anomalyco/opencode/releases/download/v${OC_VER}/${OC_ASSET}"
BIN_DIR="$HOME/.local/bin"
OC_DST="$BIN_DIR/opencode"
OWNED="$HOME/.ai-driverpack/owned/opencode"
CFG_DIR="$HOME/.config/opencode"
CFG_FILE="$CFG_DIR/opencode.json"
CFG_AGENTS="$CFG_DIR/AGENTS.md"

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
guard_profile_dirs "$HOME" "$HOME/.local" "$BIN_DIR" "$HOME/.config" "$CFG_DIR" "$HOME/.ai-driverpack" "$HOME/.ai-driverpack/owned"
guard_profile_files "$OWNED" "$HOME/.zprofile" "$HOME/.zshrc" "$HOME/.bash_profile"
export PATH="/usr/local/bin:/opt/homebrew/bin:$HOME/.local/bin:$PATH"

# ~/.local/bin в PATH новых терминалов. Общие помощники _lib.sh: строка с меткой HAMIDUN_LOCAL_BIN
# дописывается один раз (в ~/.zprofile — всегда, в ~/.zshrc — если её там ещё нет).
persist_bin_path() {
  guard_profile_files "$HOME/.zprofile" "$HOME/.zshrc" "$HOME/.bash_profile" || return 1
  persist_local_bin_zprofile
  persist_local_bin_path \
    || echo "  [warn] не удалось дописать ~/.local/bin в ~/.zshrc — добавь вручную: export PATH=\"\$HOME/.local/bin:\$PATH\""
}

# Настройки — только недостающее. Свои opencode.json и AGENTS.md человека не трогаем никогда. Запись — через
# временный файл и mv -n: ссылка или файл, появившиеся на месте цели, не перезаписываются.
install_opencode_config() {
  local tmp
  mkdir -p "$CFG_DIR" 2>/dev/null || { echo "  [warn] каталог $CFG_DIR не создан — на сам opencode это не влияет."; return 0; }
  if [ ! -e "$CFG_FILE" ] && [ ! -L "$CFG_FILE" ]; then
    tmp="$(mktemp "$CFG_DIR/.opencode-json.XXXXXX" 2>/dev/null)" || tmp=""
    if [ -n "$tmp" ] && printf '{\n  "$schema": "https://opencode.ai/config.json"\n}\n' > "$tmp" && mv -n "$tmp" "$CFG_FILE" 2>/dev/null; then
      echo "  Настройки OpenCode созданы: $CFG_FILE"
    fi
    [ -n "$tmp" ] && rm -f "$tmp" 2>/dev/null
  fi
  if [ -n "${HM_BUNDLED_CONFIG:-}" ] && [ -f "$HM_BUNDLED_CONFIG/AGENTS.md" ] && [ ! -e "$CFG_AGENTS" ] && [ ! -L "$CFG_AGENTS" ]; then
    tmp="$(mktemp "$CFG_DIR/.agents-md.XXXXXX" 2>/dev/null)" || tmp=""
    if [ -n "$tmp" ] && cp "$HM_BUNDLED_CONFIG/AGENTS.md" "$tmp" 2>/dev/null && chmod 644 "$tmp" && mv -n "$tmp" "$CFG_AGENTS" 2>/dev/null; then
      echo "  Карта пака для OpenCode: $CFG_AGENTS"
    fi
    [ -n "$tmp" ] && rm -f "$tmp" 2>/dev/null
  fi
  return 0
}

# opencode на месте и это ровно закреплённая сборка.
opencode_bin_current() {
  [ -f "$OC_DST" ] && [ ! -L "$OC_DST" ] || return 1
  [ "$(hm_sha256 "$OC_DST" | tr 'A-Z' 'a-z')" = "$OC_BIN_SHA256" ]
}

# Архив в докачанном или вшитом наборе: <корень>/opencode-bundle/<архив> либо <корень>/<архив>.
find_bundle_zip() {
  local root cand
  for root in "${HM_REMOTE_CACHE:-}" "${HM_VENDOR:-}"; do
    [ -n "$root" ] || continue
    for cand in "$root/opencode-bundle/$OC_ASSET" "$root/$OC_ASSET"; do
      if [ -f "$cand" ] && [ ! -L "$cand" ]; then printf '%s\n' "$cand"; return 0; fi
    done
  done
  return 0
}

if [ -n "$DRY" ]; then
  echo "  [dry-run] WOULD: взять $OC_ASSET из набора opencode-bundle (HM_REMOTE_CACHE / HM_VENDOR) или скачать с релиза GitHub v$OC_VER, сверить SHA-256 ($OC_SHA256) ДО распаковки и SHA-256 файла opencode ($OC_BIN_SHA256) после неё, положить opencode в $BIN_DIR (если opencode ещё нет)"
  echo "  [dry-run] WOULD: досоздать настройки $CFG_DIR (opencode.json и AGENTS.md пака — только если их нет; скиллы OpenCode сам читает из ~/.claude/skills) и прописать ~/.local/bin в ~/.zprofile и ~/.zshrc"
  exit 0
fi

if [ -z "$REPAIR" ] && have opencode; then
  echo "OpenCode уже установлен ($(command -v opencode)) — пропускаю."
  install_opencode_config
  exit 120
fi
# Чужой opencode на нашем месте (нет маркера владения и это не закреплённая сборка) не перезаписываем и при починке.
if { [ -e "$OC_DST" ] || [ -L "$OC_DST" ]; } && [ ! -f "$OWNED" ] && ! opencode_bin_current; then
  echo "В $BIN_DIR лежит opencode, поставленный не этим установщиком, — не перезаписываю. Пропускаю."
  install_opencode_config
  exit 120
fi

TMP_DIR="$(mktemp -d "${TMPDIR:-/tmp}/hm-dl.XXXXXX")" || { echo "ОШИБКА: не удалось создать временный каталог для OpenCode."; exit 1; }
trap 'rm -rf "$TMP_DIR"' EXIT

ZIP="$(find_bundle_zip)"
FROM="набор установщика"
if [ -n "$ZIP" ]; then
  echo "Ставлю OpenCode $OC_VER из набора ($ZIP)..."
elif [ -n "$TEST" ]; then
  echo "ОШИБКА: [sandbox] набора opencode-bundle нет (HM_REMOTE_CACHE / HM_VENDOR), а в сеть тестовый режим не ходит — OpenCode не установлен."
  exit 1
else
  ZIP="$TMP_DIR/$OC_ASSET"
  FROM="релиз GitHub"
  echo "Скачиваю OpenCode $OC_VER (~110 МБ, $URL)..."
  if ! dl "$URL" "$ZIP"; then
    echo "ОШИБКА: не удалось скачать OpenCode — проверь интернет и нажми «Повторить»."
    exit 1
  fi
fi

ACTUAL="$(hm_sha256 "$ZIP" | tr 'A-Z' 'a-z')"
if [ "$ACTUAL" != "$OC_SHA256" ]; then
  echo "БЕЗОПАСНОСТЬ: НЕ СОВПАЛ SHA-256 архива $OC_ASSET ($FROM) — файл подменён или повреждён. Ничего не распаковано, установка остановлена."
  echo "  ожидалось: $OC_SHA256"
  echo "  получено:  ${ACTUAL:-не удалось вычислить}"
  exit 1
fi
echo "  Целостность подтверждена (SHA-256): $OC_ASSET ($FROM)"

mkdir -p "$TMP_DIR/x"
if ! unzip -q "$ZIP" opencode -d "$TMP_DIR/x"; then
  echo "ОШИБКА: архив $OC_ASSET не распаковался (в нём нет файла opencode)."
  exit 1
fi
if [ ! -f "$TMP_DIR/x/opencode" ] || [ -L "$TMP_DIR/x/opencode" ]; then
  echo "ОШИБКА: в архиве $OC_ASSET opencode — не обычный файл."
  exit 1
fi
GOT="$(hm_sha256 "$TMP_DIR/x/opencode" | tr 'A-Z' 'a-z')"
if [ "$GOT" != "$OC_BIN_SHA256" ]; then
  echo "БЕЗОПАСНОСТЬ: SHA-256 распакованного opencode не совпал с закреплённым — файл не установлен."
  echo "  ожидалось: $OC_BIN_SHA256"
  echo "  получено:  ${GOT:-не удалось вычислить}"
  exit 1
fi

guard_profile_dirs "$HOME/.local" "$BIN_DIR"
guard_profile_files "$OC_DST"
mkdir -p "$BIN_DIR"
# Временный файл рядом с целью и mv: ссылка на месте цели заменяется, а не пишется насквозь.
TMP_BIN="$(mktemp "$BIN_DIR/.opencode.XXXXXX")" || { echo "ОШИБКА: не удалось создать временный файл в $BIN_DIR."; exit 1; }
if ! cp "$TMP_DIR/x/opencode" "$TMP_BIN" || ! chmod 755 "$TMP_BIN" || ! mv -f "$TMP_BIN" "$OC_DST"; then
  rm -f "$TMP_BIN" 2>/dev/null || true
  echo "ОШИБКА: не удалось положить opencode в $BIN_DIR — если opencode сейчас запущен, закрой его и нажми «Повторить»."
  exit 1
fi
xattr -d com.apple.quarantine "$OC_DST" 2>/dev/null || true
# Доказательство установки — SHA-256 файла на месте. Право на запуск проверяется только на macOS: Git Bash на
# Windows (в нём идут тесты) считает исполняемыми лишь PE-файлы и сценарии с #!, и Mach-O там всегда «не -x».
if ! opencode_bin_current; then
  echo "ОШИБКА: после копирования $OC_DST отсутствует или его SHA-256 не совпал с закреплённым — установка OpenCode не подтверждена."
  exit 1
fi
case "${OSTYPE:-}" in
  darwin*) if [ ! -x "$OC_DST" ]; then echo "ОШИБКА: $OC_DST не получил права на запуск — установка OpenCode не подтверждена."; exit 1; fi ;;
esac

if mkdir -p "$(dirname "$OWNED")" && rm -f "$OWNED" && printf 'opencode %s\n' "$OC_VER" > "$OWNED"; then :; else
  echo "  [warn] маркер владения $OWNED не записан — «Удалить» оставит opencode на месте."
fi
install_opencode_config
persist_bin_path
echo "OpenCode $OC_VER установлен: $OC_DST (команда opencode в новом окне Терминала; скиллы из ~/.claude/skills и AGENTS.md проекта OpenCode читает сам)"
exit 0
