#!/usr/bin/env bash
# Hermes Agent 0.23.5 (NousResearch/hermes-agent@v0.23.5) — управляемая установка — macOS
# (зеркало scripts/windows/hermes.ps1; Apple Silicon и Intel)
#
# ЧТО СТАВИТСЯ. Настоящий Hermes апстрима, а не пакет hermes-agent с PyPI: тот заморожен на 0.19.0 (июль 2026), и
# собирать колесо из исходников апстрим запрещает. Поддерживаемая форма — дерево исходников закреплённого коммита,
# editable-установка в окружение Python 3.14 и install-stamp.json. Всё это лежит в ~/.ai-driverpack/hermes:
#   hermes-agent/   исходники (без tests, evals, website, apps/desktop)
#   python/         свой Python 3.14 (python-build-standalone) — системный Python и хранилище uv не трогаются
#   venv/           окружение: зависимости ядра + anthropic, openai, mcp, google-genai, edge-tts — В ОДНОМ месте
#   config.yaml     отметка управляемой установки (версия, коммит, режим каталога Hermes)
#
# ОТКУДА. 1) Офлайн-бандл tools/build-hermes-bundle.py: $HM_REMOTE_CACHE/hermes-bundle (докачан с Reg.ru S3 и уже
# сверен главным процессом) либо $HM_VENDOR/hermes-bundle (вшит). Манифест обязан быть закреплён независимо от бандла
# (checksums.json вшитого vendor или HM_HERMES_MANIFEST_SHA256; без закрепления — exit 1, см. read_bundle); оглавление,
# архивы и список зависимостей — с манифестом; каждое колесо — с хешем из списка (uv --require-hashes).
# 2) Бандла нет, он не под эту версию, не под эту архитектуру или требует macOS новее — онлайн: архив ТОГО ЖЕ коммита
# с GitHub и зависимости по uv.lock апстрима.
#
# АРХИТЕКТУРА. Набор колёс и Python выбираются под этот Mac: darwin-arm64 или darwin-x64. На Intel апстрим закрепил
# cryptography 50.x, у которой нет готовой сборки под macOS x86_64, — ставится 48.x (последняя с готовой сборкой);
# без этого Hermes на Intel-Mac не ставится вовсе. Оболочка под Rosetta на Apple Silicon получает родную arm64-сборку.
#
# ЧЕГО НЕ ТРОГАЕМ. Настоящий Hermes человека. Он узнаётся ТОЛЬКО по программе (Hermes.app, ~/.hermes/hermes-agent с
# исходниками Hermes, ~/.hermes/bin/hermes, hermes в PATH) — пустой ~/.hermes и каталог, куда прежняя версия установщика
# положила файлы Nomad, настоящим Hermes не считаются. Нашёлся — пропуск (exit 120), ни одного байта.
# Починка (HM_REPAIR=1 или «hermes» в списке) переставляет ТОЛЬКО нашу управляемую установку.
#
# КАТАЛОГ HERMES (HERMES_HOME) — обычный, ~/.hermes: туда же пишут паки навыков и плагины, рассчитанные на Hermes.
# Если он занят живым Nomad старой раскладки — берётся ~/.ai-driverpack/hermes/home. Файлы Nomad, оставленные там
# прежним установщиком (SOUL.md «ты Nomad», .no-bundled-skills, .skip_upstream_prompt), переносятся в
# .nomad-quarantine — иначе Hermes представлялся бы Nomad и остался бы без встроенных навыков. Каталог Hermes, каталог
# установки ~/.ai-driverpack/hermes или любое звено пути от $HOME до них — ссылка: отказ (exit 1) до первой записи и
# уборки; сквозь ссылку ничего не пишется и не удаляется — ни навыки, ни настройки, ни перенос файлов Nomad, ни прежнее
# окружение. Список разложенных навыков пишется новым файлом и переносом на место (не сквозь ссылку на его месте).
#
# КОМАНДЫ в ~/.local/bin: hermes-harness — всегда; hermes — если это имя не занято чужим настоящим Hermes (ярлык
# hermes, ведущий в Nomad, чужим Hermes не считается: он переносится в сторону). Пути в командах готовые, полные.
# HM_DRY_RUN — только план. HM_TEST_SANDBOX=1 — HOME обязан лежать внутри HM_SANDBOX_DIR; PATH для поиска hermes даёт
# HM_TEST_FRESH_PATH, uv — HM_TEST_UV, архитектуру и версию macOS можно задать HM_TEST_ARCH / HM_TEST_MACOS.
# Коды: 0 — установлено; 121 — установлено, но часть настройки не легла; 120 — пропуск; 1 — ошибка.
set -euo pipefail
DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"; source "$DIR/_lib.sh"
export PATH="$HOME/.local/bin:/opt/homebrew/bin:/usr/local/bin:$PATH"
DRY="${HM_DRY_RUN:-}"
# HM_REPAIR — «1» (починить всё) или список id через запятую («hermes,gh»): починка одного компонента
# не переставляет соседние.
REPAIR=""
case ",${HM_REPAIR:-}," in *,1,*|*,hermes,*) REPAIR=1 ;; esac
TEST=""
if [ "${HM_TEST_SANDBOX:-}" = "1" ]; then
  TEST=1
  # Сверка по физическим путям (cd -P / pwd -P): «<песочница>/../чужое» и разная запись одного пути не пройдут.
  SBX_REAL=""; HOME_REAL=""
  if [ -n "${HM_SANDBOX_DIR:-}" ]; then SBX_REAL="$(cd "$HM_SANDBOX_DIR" 2>/dev/null && pwd -P || true)"; fi
  HOME_REAL="$(cd "$HOME" 2>/dev/null && pwd -P || true)"
  case "$HOME_REAL/" in
    "${SBX_REAL:-/nonexistent-hm-sandbox}"/*) : ;;
    *) echo "ОШИБКА: тестовый режим (HM_TEST_SANDBOX=1) разрешён только с HOME внутри HM_SANDBOX_DIR — настоящий профиль не трогаю."; exit 1 ;;
  esac
fi

HERMES_VER="0.23.5"
HERMES_TAG="v0.23.5"
HERMES_COMMIT="a428f5344f777ccafe389c79d5b09384abef1437"
HERMES_REPO="NousResearch/hermes-agent"
HERMES_CFG_VER=54        # _config_version этой версии Hermes (в бандле — hermes.configVersion)
PY_REQUEST="3.14"
HERMES_EXTRA_PK="google-genai==3.6.1 tenacity==9.1.4"
# Tier B — отобранные навыки из optional-skills апстрима. Тот же список, что TIER_B в tools/build-hermes-bundle.py:
# нужен здесь для онлайн-пути, когда бандла (и его оглавления навыков) нет.
TIER_B="autonomous-ai-agents/opencode autonomous-ai-agents/dynamic-workflow creative/excalidraw creative/design-md creative/concept-diagrams devops/docker-management finance/excel-author finance/pptx-author mcp/fastmcp mcp/mcporter productivity/live-dashboard research/rss-feeds research/llm-wiki software-development/ast-grep software-development/grill-me software-development/hermes-agent-skill-authoring software-development/subagent-driven-development web-development/publish-site"
SHIM_MARK="hm-managed: hermes"

# Архитектура: набор под ЭТОТ Mac. Оболочка под Rosetta на Apple Silicon сообщает x86_64 — ставим родную arm64-сборку.
ARCH="$(arch_tag)"
if [ "$ARCH" = "x64" ] && [ "$(hm_rosetta_flag)" = "1" ]; then ARCH="arm64"; fi
if [ -n "$TEST" ] && [ -n "${HM_TEST_ARCH:-}" ]; then ARCH="$HM_TEST_ARCH"; fi
PLAT="darwin-$ARCH"

HP_DIR="$HOME/.ai-driverpack/hermes"
VENV="$HP_DIR/venv"
VENV_PY="$VENV/bin/python"
VENV_HERMES="$VENV/bin/hermes"
SRC_DIR="$HP_DIR/hermes-agent"
PY_DIR="$HP_DIR/python"
STAGE="$HP_DIR/.stage"
CFG="$HP_DIR/config.yaml"
BIN_DIR="$HOME/.local/bin"
SHIM="$BIN_DIR/hermes-harness"
HERMES_SHIM="$BIN_DIR/hermes"
STD_HOME="$HOME/.hermes"
ISO_HOME="$HP_DIR/home"
NOMAD_DIR="$HOME/.nomad"
WARNINGS=""
PARTIAL=""

warn() {
  if [ -n "$WARNINGS" ]; then WARNINGS="$WARNINGS; $1"; else WARNINGS="$1"; fi
  echo "  [warn] $1"
}

# ~/.local/bin в PATH новых терминалов. Общие помощники _lib.sh: строка с меткой HAMIDUN_LOCAL_BIN
# дописывается один раз (в ~/.zprofile — всегда, в ~/.zshrc и ~/.bash_profile — если её там ещё нет).
persist_bin_path() {
  persist_local_bin_zprofile
  persist_local_bin_path \
    || echo "  [warn] не удалось дописать ~/.local/bin в ~/.zshrc — добавь вручную: export PATH=\"\$HOME/.local/bin:\$PATH\""
}

# Первые 4 КБ файла как текст (без NUL): по ним узнаём, чей это файл.
file_head() {
  if [ -f "$1" ] && [ ! -L "$1" ]; then head -c 4096 "$1" 2>/dev/null | LC_ALL=C tr -d '\000' || true; fi
}

# SHA-256 дерева каталога тем же рецептом, что в tools/build-hermes-bundle.py (tree_sha256) и Get-HmTreeSha256 на
# Windows: строки «относительный/путь:sha256», сортировка по байтам, перевод строки после каждой. Общий hm_tree_sha256
# из _lib.sh считает ИНАЧЕ (вывод shasum по списку файлов) — с оглавлением бандла он не сходится.
hermes_tree_sha() {
  ( cd "$1" 2>/dev/null && find . -type f | sed 's|^\./||' | while IFS= read -r hm_f; do
      printf '%s:%s\n' "$hm_f" "$(hm_sha256 "$hm_f")"
    done | LC_ALL=C sort ) | shasum -a 256 | awk '{print $1}'
}

# --- Ссылки на пути и пути навыков --------------------------------------------------------------------------------
# Первое звено-ссылка на пути от опоры $1 (сама опора не проверяется) до $2 включительно: нашлось — код 0 и путь звена
# в LINK_HIT; ссылок нет — код 1. Несуществующее звено — не ссылка (его создадим сами), висячая ссылка — ссылка.
# Путь вне опоры и звенья «.» / «..» считаются ссылкой: отказать безопаснее, чем поверить. Без подоболочек — зовётся
# на каждый навык.
LINK_HIT=""
link_on_path() {
  local base="${1%/}" rest="" part="" cur=""
  LINK_HIT=""
  if [ "$2" = "$base" ]; then return 1; fi
  case "$2" in
    "$base"/*) rest="${2#"$base"/}" ;;
    *) LINK_HIT="$2"; return 0 ;;
  esac
  cur="$base"
  while [ -n "$rest" ]; do
    part="${rest%%/*}"
    if [ "$part" = "$rest" ]; then rest=""; else rest="${rest#*/}"; fi
    if [ -z "$part" ]; then continue; fi
    cur="$cur/$part"
    case "$part" in .|..) LINK_HIT="$cur"; return 0 ;; esac
    if [ -L "$cur" ]; then LINK_HIT="$cur"; return 0; fi
  done
  return 1
}

# Каталог $2 лежит строго внутри каталога $1 по настоящим путям (cd -P раскрывает все ссылки).
inside_dir() {
  local root="" p=""
  root="$(cd -P "$1" 2>/dev/null && pwd -P)" || return 1
  p="$(cd -P "$2" 2>/dev/null && pwd -P)" || return 1
  case "$p" in "$root"/?*) return 0 ;; esac
  return 1
}

# Путь навыка (или описания категории) из оглавления бандла либо из дерева исходников — только «имя/имя…» внутри
# каталога навыков. Отказ: пусто, абсолютный путь, буква диска или поток NTFS (двоеточие), обратная косая черта,
# управляющие символы, звенья «..», «.» и пустые (a//b, «/» на конце). Тот же список, что Test-HmSkillRelPath в hermes.ps1.
skill_rel_ok() {
  case "$1" in ""|/*|*\\*|*:*|*//*|*/|*[[:cntrl:]]*) return 1 ;; esac
  case "/$1/" in */../*|*/./*) return 1 ;; esac
  return 0
}

# Отказ (exit 1), если каталог установки ($HP_DIR: окружение, исходники, Python, временные файлы — их установщик сносит
# и пишет заново), каталог Hermes или любое звено от $HOME до них — ссылка: через неё уборка прежнего окружения, навыки,
# настройки, перенос файлов Nomad и уборка реестра запусков ушли бы в чужое место (облачная папка, общий диск, каталог
# другой программы). Раньше проверялся только каталог Hermes, а в обычном режиме он (~/.hermes) не лежит в $HP_DIR:
# ссылка на ~/.ai-driverpack уводила rm -rf прежнего окружения в чужой каталог. Зовётся до первой записи (раздел 1),
# перед уборкой (раздел 3), перед раскладкой в каталог Hermes (раздел 5) и перед отметкой установки (раздел 6):
# установка идёт минутами.
refuse_linked_home() {
  local what="" where=""
  if link_on_path "$HOME" "$HP_DIR"; then
    what="каталог установки Hermes"; where="$HP_DIR"
  elif link_on_path "$HOME" "$HERMES_HOME_DIR"; then
    what="каталог Hermes"; where="$HERMES_HOME_DIR"
  fi
  if [ -n "$what" ]; then
    echo "ОШИБКА: $what ($where) идёт через ссылку: $LINK_HIT. Через ссылку уборка, навыки и настройки Hermes ушли бы в чужое место — ничего не пишу и не удаляю."
    echo "  Что делать: замени ссылку обычной папкой (перенеси в неё нужные файлы) и нажми «Повторить»."
    exit 1
  fi
  return 0
}

# Список разложенных навыков (.hamidun-skills.json) — НОВЫМ файлом рядом (mktemp: создаётся заново, на занятом имени —
# отказ) и переносом на место, а не записью «> файл»: та прошла бы сквозь ссылку (или жёсткую ссылку) на месте списка и
# переписала бы чужой файл. Прежний список — ссылка, не файл или файл с несколькими именами (жёсткая ссылка): не пишу.
write_skills_receipt() {
  local rec="$1" dir="" tmp=""
  dir="$(dirname "$rec")"
  if [ -L "$rec" ] || { [ -e "$rec" ] && [ ! -f "$rec" ]; }; then
    warn "список разложенных навыков не записан: $rec — ссылка или не файл, сквозь неё не пишу"; return 1
  fi
  if [ -f "$rec" ] && [ -n "$(find "$rec" -prune -links +1 2>/dev/null)" ]; then
    warn "список разложенных навыков не записан: у $rec несколько имён (жёсткая ссылка), поверх неё не пишу"; return 1
  fi
  tmp="$(mktemp "$dir/.hamidun-skills.json.XXXXXX" 2>/dev/null)" || tmp=""
  if [ -z "$tmp" ]; then warn "список разложенных навыков не записан: не удалось создать файл в $dir"; return 1; fi
  if ! {
    printf '{\n  "version": 1,\n  "hermes": "%s",\n  "skills": {\n' "$HERMES_VER"
    LC_ALL=C sort "$REC_TSV" | awk -F'\t' '{ printf "%s    \"%s\": \"%s\"", (NR > 1 ? ",\n" : ""), $1, $2 } END { if (NR > 0) printf "\n" }'
    printf '  }\n}\n'
  } > "$tmp" 2>/dev/null; then
    rm -f "$tmp" 2>/dev/null || true
    warn "список разложенных навыков не записан ($tmp)"; return 1
  fi
  # Перед переносом — ещё раз: на месте списка не появились ссылка или каталог (mv положил бы файл ВНУТРЬ каталога).
  if [ -L "$rec" ] || [ -d "$rec" ] || ! mv -f "$tmp" "$rec" 2>/dev/null; then
    rm -f "$tmp" 2>/dev/null || true
    warn "список разложенных навыков не записан ($rec)"; return 1
  fi
  return 0
}

# --- Чьё это «hermes» ---------------------------------------------------------------------------------------------
# ours — наша команда (метка в тексте) или файл из нашего окружения; nomad — ярлык, ведущий в Nomad (старые
# установки Nomad клали hermes рядом с nmd); foreign — что-то другое, то есть настоящий Hermes человека.
hermes_kind() {
  local p="$1" t=""
  case "$p" in "$HP_DIR"/*) echo ours; return 0 ;; esac
  if [ -L "$p" ]; then
    t="$(readlink "$p" 2>/dev/null || true)"
    case "$t" in
      "$HP_DIR"/*) echo ours; return 0 ;;
      *nomad-agent*|*/nmd|nmd) echo nomad; return 0 ;;
    esac
  fi
  t="$(file_head "$p")"
  case "$t" in
    *"$SHIM_MARK"*) echo ours ;;
    *nomad-agent*|*nomad_cli*) echo nomad ;;
    *) echo foreign ;;
  esac
  return 0
}

# Первый исполняемый файл с этим именем по списку каталогов «a:b:c» (как искала бы оболочка).
find_on_path() {
  local name="$1" list="$2" d="" old_ifs="$IFS"
  IFS=":"
  for d in $list; do
    if [ -n "$d" ] && [ -f "$d/$name" ] && [ -x "$d/$name" ]; then IFS="$old_ifs"; printf '%s' "$d/$name"; return 0; fi
  done
  IFS="$old_ifs"
  return 0
}

# Где человек нашёл бы hermes в новом терминале. В песочнице — только то, что дал тест.
hermes_search_path() {
  if [ -n "$TEST" ]; then printf '%s' "${HM_TEST_FRESH_PATH:-}"; else printf '%s' "$PATH"; fi
}

# Признак программы — непустой исполняемый файл (у ссылки — её цели): каталог, висячая ссылка и пустой файл (0 байт) —
# огрызки, а не установка.
hermes_runnable() { [ -f "$1" ] && [ -s "$1" ] && [ -x "$1" ]; }

# Исходники Hermes, которые запускаются: непустой модуль запуска hermes_cli (main.py — его зовёт команда hermes,
# __main__.py, __init__.py) либо непустая исполняемая команда hermes в окружении рядом. Пустой каталог hermes_cli —
# остаток, а не установка: раньше он один давал «Hermes уже стоит» и пропуск, и поставить Hermes было нечем.
hermes_tree_runnable() {
  local f=""
  for f in "$1/hermes_cli/main.py" "$1/hermes_cli/__main__.py" "$1/hermes_cli/__init__.py"; do
    if [ -f "$f" ] && [ -s "$f" ]; then return 0; fi
  done
  if hermes_runnable "$1/venv/bin/hermes" || hermes_runnable "$1/.venv/bin/hermes"; then return 0; fi
  return 1
}

# Hermes.app, который запускается: в Contents/MacOS есть непустой исполняемый файл (так же смотрит Electron, src/main.js).
hermes_app_runnable() {
  local f=""
  for f in "$1/Contents/MacOS/"*; do
    if hermes_runnable "$f"; then return 0; fi
  done
  return 1
}

# Настоящий Hermes человека: описание находки или пусто. Только программа, которая запускается, — не каталог данных,
# не пустой каталог hermes_cli и не пустой файл.
find_real_hermes() {
  local root="" f="" hit=""
  for root in "$STD_HOME/hermes-agent"; do
    if hermes_tree_runnable "$root" && [ ! -d "$root/nomad_cli" ]; then
      # hermes-agent с nomad_cli внутри — это клон Nomad старой раскладки, а не Hermes.
      printf '%s' "$root"; return 0
    fi
  done
  f="$STD_HOME/bin/hermes"
  if hermes_runnable "$f" && [ "$(hermes_kind "$f")" != "nomad" ]; then printf '%s' "$f"; return 0; fi
  if hermes_app_runnable "$HOME/Applications/Hermes.app"; then printf '%s' "$HOME/Applications/Hermes.app"; return 0; fi
  if [ -z "$TEST" ] && hermes_app_runnable "/Applications/Hermes.app"; then printf '%s' "/Applications/Hermes.app"; return 0; fi
  hit="$(find_on_path hermes "$(hermes_search_path)")"
  if [ -n "$hit" ] && hermes_runnable "$hit" && [ "$(hermes_kind "$hit")" = "foreign" ]; then printf '%s' "$hit"; fi
  return 0
}

# ~/.hermes занят живым Nomad старой раскладки (Nomad до 0.21.7 жил там, если рядом лежит его клон, а своего
# каталога ~/.nomad нет) — делить один каталог с ним нельзя.
nomad_legacy_home() {
  if { [ -e "$STD_HOME/nomad-agent" ] || [ -d "$STD_HOME/hermes-agent/nomad_cli" ]; } && [ ! -e "$NOMAD_DIR" ]; then return 0; fi
  return 1
}

marker_value() {
  if [ -f "$CFG" ] && [ ! -L "$CFG" ]; then
    sed -n "s/^$1:[[:space:]]*\"\{0,1\}\([^\"]*\)\"\{0,1\}[[:space:]]*\$/\1/p" "$CFG" 2>/dev/null | head -n 1 || true
  fi
}

ours_complete() {
  if [ -x "$VENV_HERMES" ] && [ -f "$CFG" ] && [ -f "$SRC_DIR/pyproject.toml" ] && [ -x "$SHIM" ] \
     && [ "$(marker_value version)" = "$HERMES_VER" ]; then return 0; fi
  return 1
}

# have >= need по первым двум числам версии («13.5» и «11.0»).
ver_ge() {
  local h1="${1%%.*}" n1="${2%%.*}" h2="0" n2="0" rest=""
  rest="${1#*.}"; if [ "$rest" != "$1" ]; then h2="${rest%%.*}"; fi
  rest="${2#*.}"; if [ "$rest" != "$2" ]; then n2="${rest%%.*}"; fi
  case "$h1$h2$n1$n2" in *[!0-9]*|"") return 1 ;; esac
  if [ "$h1" -gt "$n1" ]; then return 0; fi
  if [ "$h1" -eq "$n1" ] && [ "$h2" -ge "$n2" ]; then return 0; fi
  return 1
}

macos_version() {
  if [ -n "$TEST" ] && [ -n "${HM_TEST_MACOS:-}" ]; then printf '%s' "$HM_TEST_MACOS"; return 0; fi
  sw_vers -productVersion 2>/dev/null || true
}

# --- Бандл --------------------------------------------------------------------------------------------------------
BUNDLE=""
OFFLINE=""
BUNDLE_WHY=""
BUNDLE_SKILLS=""
CFG_VER="$HERMES_CFG_VER"

find_bundle() {
  local c=""
  for c in "${HM_REMOTE_CACHE:+$HM_REMOTE_CACHE/hermes-bundle}" "${HM_REMOTE_CACHE:-}" \
           "${HM_VENDOR:+$HM_VENDOR/hermes-bundle}" "${HM_VENDOR_BUNDLED:+$HM_VENDOR_BUNDLED/hermes-bundle}"; do
    if [ -n "$c" ] && [ -f "$c/bundle-manifest.json" ]; then printf '%s' "$c"; return 0; fi
  done
  if [ -z "$TEST" ] && [ -f "$DIR/../../vendor/hermes-bundle/bundle-manifest.json" ]; then
    printf '%s' "$(cd "$DIR/../../vendor/hermes-bundle" && pwd)"
  fi
  return 0
}

# Таблица «путь<TAB>SHA-256» строится один раз из проверенных байтов манифеста.
BUNDLE_SUMS=""
BUNDLE_INDEX=""
bundle_sha() {
  awk -F'\t' -v rel="$1" '$1 == rel { print $2; exit }' <<< "$BUNDLE_SUMS"
}

# Файл бандла на месте и совпал с манифестом. Не совпал — код 1 (вызывающий останавливает установку).
bundle_verify() {
  local want="" got=""
  want="$(bundle_sha "$1")"
  if [ -z "$want" ] || [ ! -f "$BUNDLE/$1" ]; then return 1; fi
  got="$(hm_sha256 "$BUNDLE/$1" | tr 'A-Z' 'a-z')"
  if [ "$got" != "$want" ]; then return 1; fi
  return 0
}

# Значение из плоского оглавления бандла (bundle.index: «ключ<TAB>значение»).
idx() {
  awk -F'\t' -v k="$1" '$1 == k { print $2; exit }' <<< "$BUNDLE_INDEX"
}

# Perl из системы: бинарный ввод сохраняет все байты, включая завершающие переводы строк.
hermes_manifest_sums() {
  /usr/bin/perl - "$BUNDLE" "$TEST" "${SBX_REAL:-}" "${HM_VENDOR_BUNDLED:-}" "${HM_VENDOR:-}" <<'PERL'
use strict;
use warnings;
use Cwd qw(realpath);
use Fcntl qw(O_RDONLY O_NOFOLLOW);
use Digest::SHA qw(sha256_hex);
use JSON::PP qw(decode_json);

sub read_bytes {
    my ($path) = @_;
    sysopen(my $fh, $path, O_RDONLY | O_NOFOLLOW) or die "Hermes: $path: $!\n";
    -f $fh or die "Hermes: expected a regular file: $path\n";
    binmode $fh;
    local $/;
    my $bytes = <$fh>;
    defined $bytes or die "Hermes: cannot read $path\n";
    return $bytes;
}
sub json_doc {
    my ($bytes) = @_;
    $bytes =~ s/^\xEF\xBB\xBF//;
    return decode_json($bytes);
}
my ($bundle, $test, $sandbox, $bundled_vendor, $vendor) = @ARGV;
my $root = realpath($bundle) // die "Hermes: cannot resolve $bundle\n";
my $manifest = read_bytes("$bundle/bundle-manifest.json");
my $digest = sha256_hex($manifest);
my $env_pin = lc($ENV{HM_HERMES_MANIFEST_SHA256} // '');
$env_pin =~ s/^\s+|\s+$//g;
my $pinned = length $env_pin;
die "БЕЗОПАСНОСТЬ: не совпал SHA-256 манифеста Hermes (HM_HERMES_MANIFEST_SHA256): ожидалось $env_pin, получено $digest\n" if $pinned && $env_pin ne $digest;
my $authority = $bundled_vendor || $vendor;
my %seen;
for my $dir ($bundled_vendor, $vendor) {
    next if !$dir || $seen{$dir}++;
    my $index = "$dir/checksums.json";
    die "БЕЗОПАСНОСТЬ: путь к checksums.json бандла Hermes содержит ссылку: $index\n" if -l $index || -l $dir;
    next unless -e $index;
    my $pins = json_doc(read_bytes($index));
    my $physical = realpath($dir) // die "Hermes: cannot resolve $dir\n";
    for my $map ($pins, $pins->{files} // {}) {
        for my $key ('hermes-bundle/bundle-manifest.json', 'bundle-manifest.json') {
            next unless exists $map->{$key};
            my $pin = lc($map->{$key}{sha256} // '');
            if ($pin ne $digest) {
                my $other = "$dir/openclaw-bundle/bundle-manifest.json";
                next if $key eq 'bundle-manifest.json' && -f $other && sha256_hex(read_bytes($other)) eq $pin;
                die "БЕЗОПАСНОСТЬ: не совпал SHA-256 манифеста Hermes: $index ($key), ожидалось $pin, получено $digest\n";
            }
            $pinned = 1 if $dir eq $authority && index("$physical/", "$root/") != 0;
        }
    }
}
if ($pinned) {
    print STDERR "  Целостность подтверждена (SHA-256, независимое закрепление): bundle-manifest.json\n";
} elsif ($test && (($ENV{HM_HERMES_ALLOW_UNPINNED} // '') eq '1' || ($sandbox && index("$root/", "$sandbox/") == 0))) {
    print STDERR "  [песочница] манифест бандла Hermes не закреплён — принимаю его только в тестовой песочнице\n";
} else {
    die "БЕЗОПАСНОСТЬ: манифест бандла Hermes не закреплён независимой суммой SHA-256 (checksums.json или HM_HERMES_MANIFEST_SHA256). Скачай установщик заново.\n";
}
my $files = json_doc($manifest)->{files};
ref($files) eq 'HASH' or die "Hermes: missing manifest files\n";
binmode STDOUT, ':encoding(UTF-8)';
for my $rel (sort keys %$files) {
    my $sha = $files->{$rel}{sha256};
    die "Hermes: invalid manifest file record\n" if $rel =~ /[\x00-\x1f]/ || !defined $sha || $sha !~ /\A[0-9a-f]{64}\z/i;
    print $rel, "\t", lc($sha), "\n";
}
PERL
}

# Найти и принять бандл: BUNDLE, OFFLINE=1 (ставим без сети) либо BUNDLE_WHY (почему нет). Подменённый манифест или
# оглавление — остановка (exit 1): замену подменённому бандлу в сети не ищем.
# Манифест обязан быть закреплён НЕЗАВИСИМО от самого бандла: SHA-256 в checksums.json вшитого vendor
# (HM_VENDOR_BUNDLED, иначе HM_VENDOR — в lite главный процесс кладёт туда копию вшитого checksums.json) под ключом
# hermes-bundle/bundle-manifest.json или прежним bundle-manifest.json (его пишет tools/build-hermes-bundle.py
# --update-checksums) и/или переменная HM_HERMES_MANIFEST_SHA256. Любое закрепление, которое есть, обязано совпасть.
# checksums.json внутри самого бандла закреплением не считается: бандл подтверждал бы сам себя. Незакреплённый манифест —
# остановка (exit 1), как у OpenClaw: раньше бандл, который подтверждает сам себя, принимался, и подменённый целиком
# бандл (манифест вместе с файлами) проходил сверку. Исключение — только песочница теста (HM_TEST_SANDBOX=1, HOME уже
# проверен внутри HM_SANDBOX_DIR): бандл физически внутри HM_SANDBOX_DIR или явное HM_HERMES_ALLOW_UNPINNED=1.
read_bundle() {
  local need="" have=""
  BUNDLE="$(find_bundle)"
  if [ -z "$BUNDLE" ]; then return 0; fi
  BUNDLE_SUMS="$(hermes_manifest_sums)" || exit 1
  # Поля оглавления тоже читаем из проверенной копии. Подстановка shell может убрать только конечные LF.
  if ! BUNDLE_INDEX="$(/usr/bin/perl -MDigest::SHA=sha256_hex -e '
    binmode STDIN; local $/; my $index = <STDIN>;
    exit 1 unless defined $index && sha256_hex($index) eq $ARGV[0] && $index !~ /\0/;
    print $index;
  ' "$(bundle_sha bundle.index)" < "$BUNDLE/bundle.index")"; then
    echo "БЕЗОПАСНОСТЬ: оглавление бандла Hermes (bundle.index) не совпало с манифестом — бандл подменён или повреждён. Установка Hermes остановлена."
    exit 1
  fi
  if [ "$(idx hermes.version)" != "$HERMES_VER" ] || [ "$(idx hermes.commit)" != "$HERMES_COMMIT" ]; then
    BUNDLE_WHY="бандл собран под Hermes $(idx hermes.version), а скрипт ставит $HERMES_VER"
    return 0
  fi
  BUNDLE_SKILLS=1
  CFG_VER="$(idx hermes.configVersion)"
  case "$CFG_VER" in ""|*[!0-9]*) CFG_VER="$HERMES_CFG_VER" ;; esac
  if [ "$(idx "platform.$PLAT.complete")" != "1" ] || [ -z "$(idx source.archive)" ]; then
    BUNDLE_WHY="в бандле нет набора под этот Mac ($(hm_arch_human "$ARCH")) либо он собран без исходников и колёс"
    return 0
  fi
  need="$(idx "platform.$PLAT.minMacOS")"
  have="$(macos_version)"
  if [ -n "$need" ] && [ -n "$have" ] && ! ver_ge "$have" "$need"; then
    BUNDLE_WHY="колёса бандла рассчитаны на macOS $need и новее, а здесь $have"
    return 0
  fi
  OFFLINE=1
  return 0
}

find_uv() {
  local c=""
  for c in "$HOME/.local/bin/uv" /opt/homebrew/bin/uv /usr/local/bin/uv; do
    if [ -x "$c" ]; then printf '%s' "$c"; return 0; fi
  done
  if [ -n "$TEST" ]; then
    if [ -n "${HM_TEST_UV:-}" ] && [ -x "$HM_TEST_UV" ]; then printf '%s' "$HM_TEST_UV"; fi
    return 0
  fi
  if have uv; then command -v uv; fi
  return 0
}

network_ok() {
  local t="" h=""
  for t in 3 6; do
    for h in https://github.com https://pypi.org; do
      if curl -sI --connect-timeout "$t" --max-time "$((t * 2))" "$h" >/dev/null 2>&1; then return 0; fi
    done
  done
  return 1
}

# --- Процессы и реестр запусков -----------------------------------------------------------------------------------
# Остановить процессы НАШЕЙ управляемой установки (всё, что запущено из ~/.ai-driverpack/hermes): пока они живы,
# окружение нельзя снести и собрать заново. Чужие процессы (настоящий Hermes, Nomad) сюда не попадают — отбор по пути.
stop_own_processes() {
  local pids="" pid="" i=0
  pids="$(pgrep -f -- "$HP_DIR/" 2>/dev/null || true)"
  if [ -z "$pids" ]; then return 0; fi
  echo "Останавливаю работающий Hermes этой установки, иначе его файлы не заменить: $(echo $pids)"
  for pid in $pids; do
    if [ "$pid" != "$$" ]; then kill "$pid" 2>/dev/null || true; fi
  done
  while [ "$i" -lt 10 ]; do
    sleep 1
    pids="$(pgrep -f -- "$HP_DIR/" 2>/dev/null || true)"
    if [ -z "$pids" ]; then return 0; fi
    i=$((i + 1))
  done
  for pid in $pids; do
    if [ "$pid" != "$$" ]; then kill -9 "$pid" 2>/dev/null || true; fi
  done
  sleep 1
  pids="$(pgrep -f -- "$HP_DIR/" 2>/dev/null || true)"
  if [ -n "$pids" ]; then return 1; fi
  return 0
}

# spawn-ledger.json — список фоновых процессов Hermes (PID, порт). После аварийного завершения в нём остаются мёртвые
# PID, и Hermes Desktop долго стучится в порт, который никто не слушает. Убираем файл, только если ни один PID не жив.
clear_stale_ledger() {
  local f="$1/spawn-ledger.json" pid="" alive=0
  if [ ! -f "$f" ] || [ -L "$f" ]; then return 0; fi
  for pid in $(grep -o '"pid"[[:space:]]*:[[:space:]]*[0-9][0-9]*' "$f" 2>/dev/null | grep -o '[0-9][0-9]*$' || true); do
    if kill -0 "$pid" 2>/dev/null; then alive=1; fi
  done
  if [ "$alive" = "1" ]; then
    echo "  В реестре запусков Hermes есть живые процессы — реестр оставляю."
    return 0
  fi
  if rm -f "$f" "$f.lock" 2>/dev/null; then
    echo "  Убран устаревший реестр запусков Hermes (spawn-ledger.json): записанных в нём процессов уже нет."
  fi
  return 0
}

# --- Файлы Nomad в каталоге Hermes --------------------------------------------------------------------------------
# Прежняя версия установщика раскладывала Nomad в ~/.hermes, хотя сам Nomad читает ~/.nomad. Hermes эти файлы читает
# всерьёз: SOUL.md велит называться Nomad, .no-bundled-skills выключает встроенные навыки, .skip_upstream_prompt —
# системный промпт. Переносим в сторону (не удаляем) только то, что опознано как файлы Nomad.
quarantine_nomad_files() {
  local home="$1" found="" movable="" rel="" q="" moved="" t=""
  if [ ! -d "$home" ]; then return 0; fi
  t="$(file_head "$home/SOUL.md")"
  case "$t" in *"Nomad by NomadNet"*|*'Never identify as "Hermes"'*) found="$found SOUL.md" ;; esac
  if [ -f "$home/config.yaml" ] && [ ! -L "$home/config.yaml" ] \
     && grep -qE '^# >>> nomad-cloud|hamidun-billing|cp\.nomadnet\.ai|^[[:space:]]*provider:[[:space:]]*hamidun[[:space:]]*$' "$home/config.yaml" 2>/dev/null; then
    found="$found config.yaml"
  fi
  if [ -f "$home/distribution.yaml" ] && [ ! -L "$home/distribution.yaml" ] && grep -qi 'nomad' "$home/distribution.yaml" 2>/dev/null; then
    found="$found distribution.yaml"
  fi
  for rel in skins/nomad.yaml profiles/nomad desktop-plugins/nomad plugins/nomad; do
    if [ -e "$home/$rel" ]; then found="$found $rel"; fi
  done
  if [ -z "$found" ]; then return 0; fi
  # Отметки-выключатели сами по себе ни о чём не говорят; рядом с файлами Nomad — это его отметки.
  for rel in .no-bundled-skills .skip_upstream_prompt; do
    if [ -f "$home/$rel" ]; then found="$found $rel"; fi
  done
  # Сам файл или звено до него — ссылка (скажем, skins или plugins ведут в другую папку): перенос взял бы чужое.
  for rel in $found; do
    if link_on_path "$home" "$home/$rel"; then warn "файл Nomad в каталоге Hermes — ссылка или лежит за ссылкой ($LINK_HIT), не трогаю: $rel"; continue; fi
    movable="$movable $rel"
  done
  if [ -z "$movable" ]; then return 0; fi
  # Карантин — новый настоящий каталог внутри каталога Hermes. Ссылка на месте .nomad-quarantine увела бы файлы Nomad
  # в чужое место — тогда не переносим ничего. mkdir без -p: уже занятое имя (в том числе ссылкой) — отказ.
  q="$home/.nomad-quarantine/$(date +%Y%m%d-%H%M%S)"
  if link_on_path "$home" "$q"; then
    warn "каталог карантина в каталоге Hermes — ссылка ($LINK_HIT): файлы Nomad не переношу:$movable"
    return 0
  fi
  if ! mkdir -p "$home/.nomad-quarantine" 2>/dev/null || ! mkdir "$q" 2>/dev/null || ! inside_dir "$home" "$q"; then
    warn "каталог карантина $q не создан: файлы Nomad не переношу:$movable"
    return 0
  fi
  for rel in $movable; do
    if mkdir -p "$q/$(dirname "$rel")" 2>/dev/null && mv "$home/$rel" "$q/$rel" 2>/dev/null; then
      moved="$moved $rel"
    else
      warn "файл Nomad в каталоге Hermes не перенесён: $rel"
    fi
  done
  if [ -n "$moved" ]; then
    echo "В каталоге Hermes лежали файлы Nomad от прежней версии установщика:$moved."
    echo "  Они перенесены в $q — с ними Hermes представлялся бы Nomad и работал бы без встроенных навыков."
    echo "  Сам Nomad читает свой каталог ($NOMAD_DIR); если ключ Nomad Cloud был записан в перенесённый config.yaml — впиши его заново на экране готовности."
  fi
  return 0
}

# --- Навыки -------------------------------------------------------------------------------------------------------
REC_TSV=""
rec_get() { awk -F'\t' -v k="$1" '$1 == k { print $2; exit }' "$REC_TSV" 2>/dev/null || true; }
rec_set() {
  awk -F'\t' -v k="$1" '$1 != k' "$REC_TSV" > "$REC_TSV.n" 2>/dev/null || true
  mv "$REC_TSV.n" "$REC_TSV"
  printf '%s\t%s\n' "$1" "$2" >> "$REC_TSV"
}

# Разложить навыки в <каталог Hermes>/skills, ничего чужого не перезаписывая:
#   нет навыка            — кладём;
#   лежит такой же        — ничего;
#   лежит наш нетронутый  — обновляем (в .hamidun-skills.json записан хеш того, что мы клали, и он совпал);
#   лежит другой          — оставляем: его правил человек или поставил сам Hermes;
#   мы клали, человек удалил — не возвращаем (кроме починки).
# Навык, который уже есть в ~/.claude/skills, не дублируем: Hermes берёт его оттуда через skills.external_dirs.
# Источник — бандл (каталог навыка сверяется с хешем из оглавления) либо установленные исходники (онлайн-путь):
# Tier A — весь каталог skills, Tier B — список TIER_B из optional-skills.
install_skills() {
  local skills_dir="$HERMES_HOME_DIR/skills" rec="" plan="$STAGE/skills.plan" tier="" path="" sha="" src="" dest="" leaf="" cur="" was=""
  local n_new=0 n_same=0 n_upd=0 n_kept=0 n_ext=0 n_gone=0 n_fail=0 total=0 d="" rel="" extra="$STAGE/skills.extra"
  rec="$skills_dir/.hamidun-skills.json"
  REC_TSV="$STAGE/skills.rec"
  # Каталог навыков — настоящий каталог, а не ссылка: через неё навыки и их список легли бы в чужое место.
  if link_on_path "$HERMES_HOME_DIR" "$skills_dir"; then
    PARTIAL=1; warn "каталог навыков Hermes ($skills_dir) — ссылка ($LINK_HIT): навыки не раскладываю"
    return 0
  fi
  mkdir -p "$skills_dir" "$STAGE"
  : > "$plan"; : > "$REC_TSV"
  if [ -f "$rec" ] && [ ! -L "$rec" ]; then
    awk '{ k = $1; v = $2; gsub(/[":]/, "", k); gsub(/[",]/, "", v); if (length(v) == 64 && k != "") print k "\t" v }' "$rec" > "$REC_TSV" 2>/dev/null || true
  fi
  if [ -n "$BUNDLE_SKILLS" ]; then
    awk -F'\t' -v b="$BUNDLE/skills/" '$1 == "skill" { print $2 "\t" $3 "\t" $4 "\t" b $3 }' <<< "$BUNDLE_INDEX" > "$plan"
  else
    if [ -d "$SRC_DIR/skills" ]; then
      find "$SRC_DIR/skills" -type f -name SKILL.md | LC_ALL=C sort | while IFS= read -r d; do
        d="$(dirname "$d")"
        printf 'A\t%s\t%s\t%s\n' "${d#"$SRC_DIR/skills/"}" "$(hermes_tree_sha "$d")" "$d"
      done > "$plan"
    fi
    for rel in $TIER_B; do
      if [ -f "$SRC_DIR/optional-skills/$rel/SKILL.md" ]; then
        printf 'B\t%s\t%s\t%s\n' "$rel" "$(hermes_tree_sha "$SRC_DIR/optional-skills/$rel")" "$SRC_DIR/optional-skills/$rel" >> "$plan"
      fi
    done
  fi
  total="$(awk 'END { print NR }' "$plan")"
  if [ "$total" = "0" ]; then warn "навыки не найдены ни в бандле, ни в исходниках — раскладывать нечего"; return 0; fi
  while IFS="$(printf '\t')" read -r tier path sha src; do
    if [ -z "$path" ]; then continue; fi
    # Путь навыка — только «категория/имя» внутри каталога навыков: «..», абсолютный путь, буква диска или обратная
    # косая черта (оглавление подменённого бандла) увели бы раскладку в чужие папки.
    if ! skill_rel_ok "$path"; then
      n_fail=$((n_fail + 1)); warn "навык с недопустимым путём «${path}» — не раскладываю"; continue
    fi
    dest="$skills_dir/$path"
    leaf="${path##*/}"
    if [ -f "$HOME/.claude/skills/$leaf/SKILL.md" ]; then n_ext=$((n_ext + 1)); continue; fi
    # Навык-ссылка или навык за ссылкой (папка категории — ссылка): это твоё устройство, сквозь ссылку не пишу.
    if link_on_path "$skills_dir" "$dest"; then n_kept=$((n_kept + 1)); continue; fi
    was="$(rec_get "$path")"
    if [ ! -e "$dest" ]; then
      if [ -n "$was" ] && [ -z "$REPAIR" ]; then n_gone=$((n_gone + 1)); continue; fi
    else
      cur="$(hermes_tree_sha "$dest")"
      if [ "$cur" = "$sha" ]; then rec_set "$path" "$sha"; n_same=$((n_same + 1)); continue; fi
      if [ -z "$was" ] || [ "$was" != "$cur" ]; then n_kept=$((n_kept + 1)); continue; fi
    fi
    # Кладём или обновляем: источник сверяется с оглавлением ДО копирования.
    if [ ! -f "$src/SKILL.md" ] || [ "$(hermes_tree_sha "$src")" != "$sha" ]; then
      n_fail=$((n_fail + 1)); warn "навык $path в источнике не совпал с оглавлением — не раскладываю"; continue
    fi
    # Перед сносом и после создания каталог навыка сверяется по настоящему пути: он строго внутри каталога навыков.
    if [ -e "$dest" ]; then
      if inside_dir "$skills_dir" "$dest" && rm -rf "$dest" 2>/dev/null && mkdir -p "$dest" && inside_dir "$skills_dir" "$dest" \
         && cp -R "$src/." "$dest/" 2>/dev/null; then
        rec_set "$path" "$sha"; n_upd=$((n_upd + 1))
      else
        n_fail=$((n_fail + 1)); warn "навык $path не обновлён"
      fi
    elif mkdir -p "$dest" && inside_dir "$skills_dir" "$dest" && cp -R "$src/." "$dest/" 2>/dev/null; then
      rec_set "$path" "$sha"; n_new=$((n_new + 1))
    else
      n_fail=$((n_fail + 1)); warn "навык $path не разложен"
    fi
  done < "$plan"
  if [ -n "$BUNDLE_SKILLS" ]; then
    # Описания категорий (DESCRIPTION.md) — только если такого файла ещё нет; бит запуска скриптам навыков — по списку
    # exec из оглавления (архив докачки бит запуска не несёт). Пути — те же правила, что у навыков; ссылку на пути не
    # проходим. Списки читаются из файла, а не из конвейера: предупреждения должны дойти до итога.
    awk -F'\t' '$1 == "category" { print $2 }' <<< "$BUNDLE_INDEX" > "$extra"
    while IFS= read -r rel; do
      if [ -z "$rel" ]; then continue; fi
      if ! skill_rel_ok "$rel"; then warn "описание категории навыков с недопустимым путём «${rel}» — не кладу"; continue; fi
      if link_on_path "$skills_dir" "$skills_dir/$rel"; then continue; fi
      if [ ! -e "$skills_dir/$rel" ] && [ -f "$BUNDLE/skills/$rel" ] && bundle_verify "skills/$rel"; then
        mkdir -p "$(dirname "$skills_dir/$rel")" && cp "$BUNDLE/skills/$rel" "$skills_dir/$rel" 2>/dev/null || true
      fi
    done < "$extra"
    awk -F'\t' '$1 == "exec" { print $2 }' <<< "$BUNDLE_INDEX" > "$extra"
    while IFS= read -r rel; do
      if [ -z "$rel" ]; then continue; fi
      case "$rel" in skills/?*) d="${rel#skills/}" ;; *) d="" ;; esac
      if [ -z "$d" ] || ! skill_rel_ok "$d"; then warn "исполняемый файл навыка с недопустимым путём «${rel}» — бит запуска не ставлю"; continue; fi
      if link_on_path "$skills_dir" "$skills_dir/$d"; then continue; fi
      if [ -f "$skills_dir/$d" ]; then chmod +x "$skills_dir/$d" 2>/dev/null || true; fi
    done < "$extra"
  fi
  write_skills_receipt "$rec" || true
  echo "Навыки Hermes ($total: Tier A + Tier B) → $skills_dir: новых $n_new, обновлено $n_upd, уже на месте $n_same, оставлено твоих $n_kept, берётся из ~/.claude/skills $n_ext, удалённых тобой не возвращаю $n_gone$(if [ "$n_fail" != "0" ]; then printf ', не легло %s' "$n_fail"; fi)."
  if [ "$n_fail" != "0" ]; then PARTIAL=1; fi
  return 0
}

# --- Настройки ----------------------------------------------------------------------------------------------------
write_hermes_config() {
  local cfg="$HERMES_HOME_DIR/config.yaml" envf="$HERMES_HOME_DIR/.env" has_claude=""
  if [ -d "$HOME/.claude/skills" ]; then has_claude=1; fi
  if [ ! -e "$cfg" ] && [ ! -L "$cfg" ]; then
    {
      echo "# Hermes Agent config - seeded by Hamidun Setup (AI DriverPack) for Hermes $HERMES_VER."
      echo '# This file is yours: the installer writes it only when it does not exist and never overwrites it.'
      echo '# Change a value:   hermes config set <section.key> <value>      Full reference: cli-config.yaml.example'
      echo "_config_version: $CFG_VER"
      echo ''
      echo 'model:'
      echo '  # DeepSeek answers from Russia without a VPN. Get a key at https://platform.deepseek.com/ and put it'
      echo '  # into the .env file next to this config:    DEEPSEEK_API_KEY=sk-...'
      echo '  # The stock first-run choice, Nous Portal, is behind Cloudflare and returns HTTP 403 on many RU networks.'
      echo '  # Other providers: "openrouter", "anthropic", "gemini", "kimi-coding", "custom" (any OpenAI-compatible URL).'
      echo '  # Switch any time:   hermes model'
      echo '  provider: "deepseek"'
      echo '  default: "deepseek-flash"'
      echo ''
      echo 'tts:'
      echo '  # Free Microsoft Edge voices, no key. Russian: ru-RU-SvetlanaNeural (female), ru-RU-DmitryNeural (male).'
      echo '  provider: "edge"'
      echo '  edge:'
      echo '    voice: "ru-RU-SvetlanaNeural"'
      echo ''
      if [ -n "$has_claude" ]; then
        echo 'skills:'
        echo '  # Read-only extra skill folders: Claude Code skills are visible to Hermes without copying them.'
        echo '  external_dirs:'
        echo '    - ~/.claude/skills'
        echo ''
      fi
      echo '# Local ports of THIS agent - Hermes defaults. Nomad, when installed by Hamidun Setup, is moved to'
      echo '# 9120 / 8652, so both agents can run side by side.'
      echo '#   dashboard:   hermes dashboard   ->  http://127.0.0.1:9119      (other port: hermes dashboard --port N)'
      echo '#   API server:  the key below      ->  http://127.0.0.1:8642/v1'
      echo 'platforms:'
      echo '  api_server:'
      echo '    extra:'
      echo '      port: 8642'
    } > "$cfg" 2>/dev/null || { PARTIAL=1; warn "настройки Hermes не записаны ($cfg)"; return 0; }
    echo "Настройки Hermes: $cfg (провайдер DeepSeek, русский голос Edge ru-RU-SvetlanaNeural, порты 9119 / 8642$(if [ -n "$has_claude" ]; then printf ', навыки Claude Code подключены'; fi))."
  else
    echo "Настройки Hermes ($cfg) уже есть — оставляю как есть."
    # В существующий config.yaml человека дописывается ТОЛЬКО блок навыков Claude Code — и только когда в файле нет
    # ни упоминания ~/.claude/skills, ни ключа skills: верхнего уровня (вклеить список в чужой блок надёжно нельзя).
    if [ -n "$has_claude" ] && [ -f "$cfg" ] && [ ! -L "$cfg" ]; then
      if grep -q '\.claude/skills' "$cfg" 2>/dev/null; then
        :
      elif grep -q '^skills:' "$cfg" 2>/dev/null; then
        echo "  В твоём config.yaml Hermes уже есть раздел skills: — чтобы Hermes видел навыки Claude Code, добавь в него строку:  external_dirs: [~/.claude/skills]"
      else
        if [ -s "$cfg" ] && [ -n "$(tail -c 1 "$cfg")" ]; then printf '\n' >> "$cfg"; fi
        {
          echo ''
          echo '# >>> hamidun-setup: Claude Code skills shared with Hermes (read-only) >>>'
          echo 'skills:'
          echo '  external_dirs:'
          echo '    - ~/.claude/skills'
          echo '# <<< hamidun-setup <<<'
        } >> "$cfg" 2>/dev/null && echo "  В config.yaml Hermes дописан блок skills.external_dirs: навыки из ~/.claude/skills теперь видны Hermes." || true
      fi
    fi
  fi
  if [ ! -e "$envf" ] && [ ! -L "$envf" ]; then
    {
      echo '# Hermes Agent secrets (API keys): one KEY=value per line. Seeded by Hamidun Setup, never overwritten.'
      echo '# DeepSeek works from Russia without a VPN - get a key at https://platform.deepseek.com/'
      echo '# DEEPSEEK_API_KEY='
    } > "$envf" 2>/dev/null || true
    chmod 600 "$envf" 2>/dev/null || true
  fi
  return 0
}

# --- Команды ------------------------------------------------------------------------------------------------------
write_shim() {
  rm -f "$1"
  {
    echo '#!/bin/sh'
    echo "# Hermes Agent $HERMES_VER (Hamidun Setup, AI DriverPack). $SHIM_MARK"
    echo "HERMES_HOME=$(shell_quote_arg "$HERMES_HOME_DIR")"
    echo 'export HERMES_HOME'
    echo "exec $(shell_quote_arg "$VENV_HERMES") \"\$@\""
  } > "$1"
  chmod 755 "$1"
}

# Можно ли занять имя hermes: HERMES_NAME_OK=1 либо причина в HERMES_NAME_WHY. Чужой настоящий Hermes в PATH — нельзя.
# Ярлык ~/.local/bin/hermes, ведущий в Nomad, чужим Hermes не является: переносится в сторону под другим именем.
HERMES_NAME_OK=""
HERMES_NAME_WHY=""
resolve_hermes_name() {
  local hit="" kind="" bak=""
  hit="$(find_on_path hermes "$(hermes_search_path)")"
  if [ -n "$hit" ] && [ "$(hermes_kind "$hit")" = "foreign" ]; then
    HERMES_NAME_WHY="команда hermes уже ведёт в другой Hermes ($hit)"; return 0
  fi
  if [ -e "$HERMES_SHIM" ] || [ -L "$HERMES_SHIM" ]; then
    kind="$(hermes_kind "$HERMES_SHIM")"
    if [ "$kind" = "nomad" ]; then
      bak="$HERMES_SHIM.nomad-alias-$(date +%Y%m%d-%H%M%S).bak"
      if mv "$HERMES_SHIM" "$bak" 2>/dev/null; then
        echo "  Ярлык hermes в $BIN_DIR вёл в Nomad, а не в Hermes — переименован в $(basename "$bak"). Nomad запускается командой nmd."
      else
        HERMES_NAME_WHY="ярлык hermes, ведущий в Nomad, не удалось перенести"; return 0
      fi
    elif [ "$kind" != "ours" ]; then
      HERMES_NAME_WHY="в $BIN_DIR уже лежит чужой файл hermes"; return 0
    fi
  fi
  HERMES_NAME_OK=1
  return 0
}

# ==================================================================================================================
# 1. Что уже стоит
# ==================================================================================================================
REAL_HERMES="$(find_real_hermes)"
OURS_PRESENT=""
if [ -e "$VENV" ] || [ -e "$SRC_DIR" ]; then OURS_PRESENT=1; fi
OURS_COMPLETE=""
if ours_complete; then OURS_COMPLETE=1; fi
HOME_MODE="standard"
HERMES_HOME_DIR="$STD_HOME"
if nomad_legacy_home; then HOME_MODE="isolated"; HERMES_HOME_DIR="$ISO_HOME"; fi

if [ -n "$DRY" ]; then
  read_bundle
  if [ -n "$OFFLINE" ]; then SRC_NOTE="офлайн-бандл $BUNDLE"; elif [ -n "$BUNDLE" ]; then SRC_NOTE="онлайн ($BUNDLE_WHY)"; else SRC_NOTE="онлайн (бандла нет)"; fi
  if [ -n "$REAL_HERMES" ] && [ -z "$OURS_PRESENT" ]; then
    echo "  [dry-run] На этом Mac уже стоит Hermes ($REAL_HERMES) — установка была бы пропущена, он остался бы без изменений."
  elif [ -n "$OURS_COMPLETE" ] && [ -z "$REPAIR" ]; then
    echo "  [dry-run] Hermes $HERMES_VER этой установки уже развёрнут в $HP_DIR — повторно не ставился бы (починка — HM_REPAIR)."
  elif link_on_path "$HOME" "$HP_DIR" || link_on_path "$HOME" "$HERMES_HOME_DIR"; then
    echo "  [dry-run] Установка была бы остановлена: каталог установки ($HP_DIR) или каталог Hermes ($HERMES_HOME_DIR) идёт через ссылку ($LINK_HIT) — сквозь неё ничего не пишу и не удаляю."
  else
    echo "  [dry-run] WOULD: поставить Hermes $HERMES_VER ($HERMES_REPO@$HERMES_TAG) под $(hm_arch_human "$ARCH") в $HP_DIR (исходники hermes-agent, свой Python $PY_REQUEST, окружение venv); источник — $SRC_NOTE"
    echo "  [dry-run] WOULD: каталог Hermes (HERMES_HOME) — $HERMES_HOME_DIR$(if [ "$HOME_MODE" = "isolated" ]; then printf ' (обычный каталог занят Nomad старой раскладки)'; fi); настройки config.yaml — только если их ещё нет: DeepSeek, голос ru-RU-SvetlanaNeural, порты 9119 / 8642"
    echo "  [dry-run] WOULD: разложить навыки Tier A (44) + Tier B (18) в $HERMES_HOME_DIR/skills, не перезаписывая изменённые тобой; подключить ~/.claude/skills, если он есть"
    echo "  [dry-run] WOULD: команды hermes-harness$(if [ -z "$REAL_HERMES" ]; then printf ' и hermes'; fi) в $BIN_DIR, каталог — в PATH новых терминалов (~/.zprofile, ~/.zshrc, ~/.bash_profile)"
  fi
  exit 0
fi

if [ -n "$REAL_HERMES" ] && [ -z "$OURS_PRESENT" ]; then
  echo "Hermes уже установлен на этом Mac ($REAL_HERMES) — существующая установка сохранена без изменений. Пропускаю."
  exit 120
fi
if [ -n "$OURS_COMPLETE" ] && [ -z "$REPAIR" ]; then
  persist_bin_path
  echo "Hermes $HERMES_VER уже развёрнут в $HP_DIR — пропускаю (переустановка — кнопкой «Переустановить»)."
  exit 120
fi
# Ставить будем — каталог установки, каталог Hermes и путь до них проверяются на ссылки ДО первой записи и уборки
# (пропуск выше ничего не пишет ни туда, ни туда, поэтому ссылка ему не помеха).
refuse_linked_home
OLD_VER="$(marker_value version)"
if [ -n "$OURS_PRESENT" ] && [ -n "$OLD_VER" ] && [ "$OLD_VER" != "$HERMES_VER" ]; then
  echo "В $HP_DIR стоит Hermes $OLD_VER — обновляю до $HERMES_VER."
fi
echo "  Этот Mac: $(hm_arch_human "$ARCH") — ставлю набор $PLAT."

# ==================================================================================================================
# 2. Источник и инструменты
# ==================================================================================================================
read_bundle
if [ -n "$BUNDLE" ] && [ -z "$OFFLINE" ]; then echo "Офлайн-бандл Hermes ($BUNDLE) для установки не годится: $BUNDLE_WHY. Ставлю из сети."; fi
if [ -z "$BUNDLE" ]; then echo "Офлайн-бандла Hermes в этой сборке нет — ставлю из сети."; fi

UV="$(find_uv)"
if [ -z "$UV" ]; then
  echo "ОШИБКА: uv не найден (~/.local/bin, /opt/homebrew/bin, /usr/local/bin, PATH) — сначала установи компонент «uv», затем нажми «Повторить»."
  exit 1
fi
echo "uv: $UV"
if [ -z "$OFFLINE" ] && ! network_ok; then
  echo "Hermes ставится из интернета (исходники и библиотеки, ~250 МБ), а сеть недоступна. Поставь позже при подключении к интернету. Пропускаю."
  exit 120
fi

# ==================================================================================================================
# 3. Освободить место: процессы, реестр запусков, прежнее окружение
# ==================================================================================================================
# Перед созданием каталога установки и после него — ещё раз (с раздела 1 прошли секунды проверки сети): mkdir -p и
# уборка ниже идут по пути, и звено-ссылка увела бы их в чужое место.
refuse_linked_home
mkdir -p "$HP_DIR" "$BIN_DIR"
refuse_linked_home
if ! stop_own_processes; then
  echo "ОШИБКА: Hermes этой установки всё ещё работает и держит свои файлы — закрой окна с Hermes (или перезагрузи Mac) и нажми «Повторить»."
  exit 1
fi
clear_stale_ledger "$HERMES_HOME_DIR"
# rm -rf по пути без хвостового «/» снимает и ссылку как ссылку, не заходя в её цель.
for old in "$VENV" "$SRC_DIR" "$PY_DIR" "$STAGE"; do
  if [ -e "$old" ] || [ -L "$old" ]; then
    echo "Убираю прежнее: $old"
    if ! rm -rf "$old"; then
      echo "ОШИБКА: не удалось убрать $old — закрой программы, которые используют Hermes, и нажми «Повторить»."
      exit 1
    fi
  fi
done
mkdir -p "$STAGE"

# ==================================================================================================================
# 4. Исходники, Python, окружение
# ==================================================================================================================
PY_EXE=""
REQ="$STAGE/requirements.txt"
if [ -n "$OFFLINE" ]; then
  echo "Ставлю Hermes $HERMES_VER из офлайн-бандла: $BUNDLE"
  SRC_ARCHIVE="$(idx source.archive)"
  REQ_REL="$(idx "platform.$PLAT.requirements")"
  PY_ARCHIVE="$(idx "platform.$PLAT.python.archive")"
  WDS="$(idx "platform.$PLAT.wheelDirs")"
  WD_ANY="${WDS%%:*}"
  WD_PLAT="${WDS#*:}"
  for rel in "$SRC_ARCHIVE" "$REQ_REL" ${PY_ARCHIVE:+"$PY_ARCHIVE"}; do
    if ! bundle_verify "$rel"; then
      echo "БЕЗОПАСНОСТЬ: файл офлайн-бандла Hermes не совпал с манифестом ($rel) — бандл подменён или повреждён. Установка Hermes остановлена."
      echo "  Что делать: нажми «Повторить»; если повторится — скачай установщик заново."
      exit 1
    fi
  done
  if [ -z "$WD_ANY" ] || [ ! -d "$BUNDLE/$WD_ANY" ] || [ ! -d "$BUNDLE/$WD_PLAT" ]; then
    echo "ОШИБКА: в офлайн-бандле Hermes нет каталогов с колёсами под $PLAT — бандл неполный."
    exit 1
  fi
  echo "Распаковываю исходники в $SRC_DIR"
  if ! tar -xf "$BUNDLE/$SRC_ARCHIVE" -C "$HP_DIR"; then
    echo "ОШИБКА: исходники Hermes не распаковались. Проверь свободное место на диске и нажми «Повторить»."
    exit 1
  fi
  cp "$BUNDLE/$REQ_REL" "$REQ"
  if [ -n "$PY_ARCHIVE" ]; then
    echo "Распаковываю свой Python $PY_REQUEST в $PY_DIR"
    if ! tar -xf "$BUNDLE/$PY_ARCHIVE" -C "$HP_DIR"; then
      echo "ОШИБКА: Python из бандла не распаковался. Проверь свободное место на диске и нажми «Повторить»."
      exit 1
    fi
    PY_EXE="$HP_DIR/$(idx "platform.$PLAT.python.exe")"
    if [ ! -x "$PY_EXE" ]; then
      echo "ОШИБКА: после распаковки нет $PY_EXE — Python из бандла неполный."
      exit 1
    fi
  fi
else
  GH_ROOT="hermes-agent-$HERMES_COMMIT"
  echo "Скачиваю исходники Hermes $HERMES_VER (коммит $(printf '%s' "$HERMES_COMMIT" | cut -c1-12), ~100 МБ)..."
  if ! curl -fL --retry 3 --connect-timeout 20 --max-time 900 -o "$STAGE/src.tar.gz" "https://github.com/$HERMES_REPO/archive/$HERMES_COMMIT.tar.gz"; then
    echo "ОШИБКА: исходники Hermes не скачались с GitHub. Проверь интернет и нажми «Повторить»."
    exit 1
  fi
  echo "Распаковываю исходники в $SRC_DIR"
  mkdir -p "$SRC_DIR"
  # Архив GitHub: корень hermes-agent-<коммит>, внутри лишнее (тесты, сайт, исходники настольного приложения).
  if ! tar -xzf "$STAGE/src.tar.gz" -C "$SRC_DIR" --strip-components=1 \
        --exclude="$GH_ROOT/tests" --exclude="$GH_ROOT/evals" --exclude="$GH_ROOT/website" --exclude="$GH_ROOT/apps/desktop"; then
    echo "ОШИБКА: исходники Hermes не распаковались. Проверь свободное место на диске и нажми «Повторить»."
    exit 1
  fi
  # Дерево без .git Hermes считает запечатанным и версию берёт из install-stamp.json (в бандле он уже внутри архива).
  cat > "$SRC_DIR/install-stamp.json" <<EOF
{
  "schemaVersion": 2,
  "commit": "$HERMES_COMMIT",
  "commitDate": null,
  "branch": null,
  "builtAt": "$(date -u +%Y-%m-%dT%H:%M:%S+00:00)",
  "dirty": false,
  "source": "build",
  "distribution": "hamidun-setup",
  "updateMechanism": "external",
  "baseVersion": "$HERMES_VER",
  "displayVersion": "$HERMES_VER",
  "distance": 0,
  "payload": "bootstrap",
  "tag": null
}
EOF
fi
for must in pyproject.toml hermes_cli/main.py skills; do
  if [ ! -e "$SRC_DIR/$must" ]; then
    echo "ОШИБКА: после распаковки в исходниках Hermes нет $must — архив неполный. Нажми «Повторить»."
    exit 1
  fi
done

echo "Создаю окружение Python $PY_REQUEST: $VENV"
if ! "$UV" venv --no-config --no-project --python "${PY_EXE:-$PY_REQUEST}" "$VENV"; then
  echo "ОШИБКА: uv не создал окружение $VENV — Hermes не установлен.$(if [ -z "$PY_EXE" ]; then printf ' uv докачивает Python %s из интернета: проверь сеть.' "$PY_REQUEST"; fi) Нажми «Повторить»."
  exit 1
fi

if [ -n "$OFFLINE" ]; then
  echo "Устанавливаю библиотеки из бандла (без сети, с проверкой SHA-256 каждого колеса)..."
  if ! "$UV" pip install --python "$VENV_PY" --no-config --no-cache --offline --no-index --no-deps --require-hashes \
        --find-links "$BUNDLE/$WD_ANY" --find-links "$BUNDLE/$WD_PLAT" -r "$REQ"; then
    echo "ОШИБКА: uv не установил библиотеки Hermes из бандла. Нажми «Повторить»; если повторится — пришли журнал установки в бота поддержки."
    exit 1
  fi
  echo "Подключаю исходники Hermes к окружению (editable)..."
  if ! "$UV" pip install --python "$VENV_PY" --no-config --no-cache --offline --no-index --no-deps --no-build-isolation -e "$SRC_DIR"; then
    echo "ОШИБКА: uv не подключил исходники Hermes к окружению. Нажми «Повторить»; если повторится — пришли журнал установки в бота поддержки."
    exit 1
  fi
else
  # Тот же набор, что проверил апстрим: зависимости берутся из его uv.lock (версии и SHA-256), а не «что свежее на PyPI».
  echo "Устанавливаю библиотеки по uv.lock апстрима (PyPI, нужен интернет)..."
  if ! "$UV" export --no-config --project "$SRC_DIR" --frozen --no-dev --no-emit-project --format requirements-txt \
        --extra all --extra anthropic --extra edge-tts -o "$STAGE/export.txt" >/dev/null; then
    echo "ОШИБКА: не удалось прочитать uv.lock из исходников Hermes. Нажми «Повторить»."
    exit 1
  fi
  # Записи без версии («имя @ ссылка» — сборки под другие системы) и, на Intel, cryptography 50.x (нет готовой сборки
  # под macOS x86_64) из списка убираются; cryptography на Intel ставится отдельно, последней версией с готовой сборкой.
  awk -v drop_crypto="$(if [ "$ARCH" = "x64" ]; then echo 1; else echo 0; fi)" '
    /^[^[:space:]#]/ {
      skip = 0
      if ($0 !~ /^[A-Za-z0-9][A-Za-z0-9._-]*==/) skip = 1
      if (drop_crypto == 1 && $0 ~ /^cryptography==/) skip = 1
    }
    skip != 1 { print }
  ' "$STAGE/export.txt" > "$REQ"
  if ! "$UV" pip install --python "$VENV_PY" --no-config --only-binary :all: --no-deps --require-hashes -r "$REQ"; then
    echo "ОШИБКА: uv не установил библиотеки Hermes. Проверь интернет и нажми «Повторить»."
    exit 1
  fi
  if [ "$ARCH" = "x64" ]; then
    echo "  Mac на Intel: cryptography ставится версией с готовой сборкой (<49) — у закреплённой апстримом 50.x сборки под Intel нет."
    if ! "$UV" pip install --python "$VENV_PY" --no-config --only-binary :all: 'cryptography>=46.0.7,<49'; then
      echo "ОШИБКА: uv не установил cryptography под Mac на Intel — Hermes не установлен. Проверь интернет и нажми «Повторить»."
      exit 1
    fi
  fi
  # shellcheck disable=SC2086
  if ! "$UV" pip install --python "$VENV_PY" --no-config --only-binary :all: $HERMES_EXTRA_PK; then
    PARTIAL=1; warn "дополнительные библиотеки ($HERMES_EXTRA_PK) не установились — Hermes работает и без них"
  fi
  echo "Подключаю исходники Hermes к окружению (editable)..."
  if ! "$UV" pip install --python "$VENV_PY" --no-config --no-deps -e "$SRC_DIR"; then
    echo "ОШИБКА: uv не подключил исходники Hermes к окружению. Нажми «Повторить»; если повторится — пришли журнал установки в бота поддержки."
    exit 1
  fi
fi
if [ ! -x "$VENV_HERMES" ]; then
  echo "ОШИБКА: uv отчитался об успехе, но $VENV_HERMES не появился — установка Hermes не подтверждена."
  exit 1
fi
# Проверка делом: провайдеры лежат в ТОМ ЖЕ окружении, из которого запускается hermes. Раньше пакет anthropic попадал
# в соседнее окружение, и Hermes отвечал «The 'anthropic' package is required for the Anthropic provider».
if ! "$VENV_PY" -I -c 'import hermes_cli, openai, anthropic, mcp, edge_tts'; then
  echo "ОШИБКА: в окружении Hermes не импортируются его библиотеки (hermes_cli, openai, anthropic, mcp, edge_tts) — установка не подтверждена. Нажми «Повторить»."
  exit 1
fi
echo "  Окружение проверено: hermes_cli, openai, anthropic, mcp, edge_tts импортируются из $VENV"

# ==================================================================================================================
# 5. Каталог Hermes: файлы Nomad в сторону, навыки, настройки
# ==================================================================================================================
# Повторная проверка: с раздела 1 прошли минуты установки, и ссылка могла появиться за это время.
refuse_linked_home
if ! mkdir -p "$HERMES_HOME_DIR"; then
  echo "ОШИБКА: не удалось создать каталог Hermes ($HERMES_HOME_DIR)."
  exit 1
fi
if [ "$HOME_MODE" = "isolated" ]; then
  echo "Обычный каталог Hermes ($STD_HOME) занят Nomad старой раскладки — Hermes получает свой каталог: $HERMES_HOME_DIR"
else
  quarantine_nomad_files "$HERMES_HOME_DIR"
fi
install_skills
write_hermes_config
rm -rf "$STAGE" 2>/dev/null || true

# ==================================================================================================================
# 6. Отметка установки и команды
# ==================================================================================================================
# Отметка пишется в каталог установки — с проверки в разделе 5 прошла раскладка навыков: путь проверяется ещё раз.
refuse_linked_home
# Прежняя версия держала в этом файле профиль Hermes 0.19 — там могли остаться настройки человека: сохраняем копию.
if [ -f "$CFG" ] && [ ! -L "$CFG" ] && ! grep -q 'managed install marker' "$CFG" 2>/dev/null && [ ! -e "$CFG.legacy.bak" ]; then
  cp "$CFG" "$CFG.legacy.bak" 2>/dev/null || true
fi
rm -f "$CFG"
cat > "$CFG" <<EOF
# Hermes Agent (Hamidun Setup, AI DriverPack) - managed install marker. Rewritten by the installer.
# Hermes itself reads its config from HERMES_HOME (see hermes_home_mode), not from this file.
profile: managed-driverpack
version: "$HERMES_VER"
commit: "$HERMES_COMMIT"
source: "$(if [ -n "$OFFLINE" ]; then echo bundle; else echo online; fi)"
python: "$PY_REQUEST"
arch: "$PLAT"
hermes_home_mode: "$HOME_MODE"
EOF
write_shim "$SHIM"
EXPOSED="hermes-harness"
if [ -n "$REAL_HERMES" ]; then
  HERMES_NAME_WHY="на этом Mac стоит другой Hermes ($REAL_HERMES)"
else
  resolve_hermes_name
fi
if [ -n "$HERMES_NAME_OK" ]; then
  write_shim "$HERMES_SHIM"
  EXPOSED="hermes и hermes-harness"
else
  echo "  Имя hermes не занимаю: $HERMES_NAME_WHY. Этот Hermes запускается командой hermes-harness."
fi
persist_bin_path

# ==================================================================================================================
# 7. Итог — по диску
# ==================================================================================================================
if [ ! -x "$VENV_HERMES" ] || [ ! -f "$CFG" ] || [ ! -x "$SHIM" ] || [ ! -f "$SRC_DIR/pyproject.toml" ]; then
  echo "ОШИБКА: после установки нет hermes в окружении, отметки установки или команды hermes-harness — установка Hermes не подтверждена."
  exit 1
fi
echo "Hermes $HERMES_VER установлен: команды $EXPOSED (окружение $VENV, каталог Hermes $HERMES_HOME_DIR). Открой НОВОЕ окно терминала."
echo "  Дальше: впиши ключ DeepSeek в $HERMES_HOME_DIR/.env (DEEPSEEK_API_KEY=...) или выбери другую нейросеть командой: hermes model"
if [ -n "$PARTIAL" ] || [ -n "$WARNINGS" ]; then
  echo "Hermes установлен, но часть настройки не легла: $WARNINGS"
  exit 121
fi
exit 0
