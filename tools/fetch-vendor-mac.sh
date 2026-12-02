#!/usr/bin/env bash
# Build-time (на macOS-раннере): качает Mac-бинари в vendor/ для ПОЛНОГО офлайна.
# UNIVERSAL: движки universal2 (Python/Node/VS Code/Claude Desktop), git+uv+VSIX едут
# ОБА arch (arm64 + x64), install-скрипты выбирают по $(arch_tag); Cursor+маскот universal.
# set -u, НЕ -e: нативные тулзы пишут в stderr. Запуск: bash tools/fetch-vendor-mac.sh [--refresh]
#   --refresh (то же — HM_VENDOR_REFRESH=1): ПЕРЕД загрузкой стереть vendor/apps целиком. Без него
#   каждый артефакт с готовым файлом получает «skip», и подъём версии (пин, latest у Node/Cursor/
#   VS Code/VSIX) в vendor не доезжает: на диске остаётся прошлый бинарь, а манифест снимается
#   с него же. Маскот на маке тоже стирается — он скачивается из релиза, локальной сборки нет.
set -uo pipefail
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
APPS="$ROOT/vendor/apps"

HM_REFRESH=0
case "$(printf '%s' "${HM_VENDOR_REFRESH:-}" | tr 'A-Z' 'a-z' | tr -d '[:space:]')" in
  1|true|yes) HM_REFRESH=1 ;;
esac
for hm_arg in "$@"; do
  case "$hm_arg" in
    --refresh|-refresh|-Refresh) HM_REFRESH=1 ;;
    -h|--help) echo "Запуск: bash tools/fetch-vendor-mac.sh [--refresh]   (или HM_VENDOR_REFRESH=1)"; exit 0 ;;
    *)
      # Неизвестный ключ — стоп, а не «молча проигнорировать»: опечатка в --refresh иначе
      # дала бы обычный прогон со старыми бинарями и зелёным логом.
      echo "[vendor-mac] FATAL: неизвестный ключ «$hm_arg». Поддерживается только --refresh (или HM_VENDOR_REFRESH=1)." >&2
      exit 2 ;;
  esac
done

mkdir -p "$APPS"
if [ "$HM_REFRESH" = "1" ]; then
  echo "[vendor-mac] --refresh: стираю vendor/apps целиком — всё скачается заново, «skip» прошлой версии не будет..."
  HM_REFRESH_N=0
  for hm_it in "$APPS"/* "$APPS"/.[!.]* "$APPS"/..?*; do
    if [ -e "$hm_it" ] || [ -L "$hm_it" ]; then
      rm -rf "$hm_it"
      HM_REFRESH_N=$((HM_REFRESH_N + 1))
    fi
  done
  # Проверка ФАКТА: что-то не удалилось — значит, следующий шаг снова «пропустит» старый файл.
  if [ -n "$(ls -A "$APPS" 2>/dev/null)" ]; then
    echo "[vendor-mac] FATAL: --refresh не очистил vendor/apps — осталось:" >&2
    ls -la "$APPS" >&2
    exit 1
  fi
  echo "  удалено объектов: $HM_REFRESH_N"
fi

# Общие функции install-скриптов (нужен hm_tree_sha256 — ЕДИНЫЙ рецепт хеша дерева
# nomad-src на сборке и на установке). dl() ниже НАМЕРЕННО переопределяет _lib-шный
# (наш добавляет skip-по-наличию и не валит скрипт при сбое).
. "$ROOT/scripts/macos/_lib.sh"

# Качаем во ВРЕМЕННЫЙ файл и переносим на место только при успехе — зеркало Dl() из
# fetch-vendor.ps1, там же полный разбор. Коротко: curl без --remove-on-error оставляет
# на диске частично скачанное, следующий прогон пропускает обрубок по `[ -f "$2" ]` как
# готовый, а сумма для манифеста целостности снимается С НЕГО ЖЕ — и дальше всё сходится
# на каждом гейте, потому что сверяют обрубок сам с собой. Здесь единственное место, где
# это можно разорвать: под настоящим именем на диск попадает только докачанное до конца.
# _lib.sh-версия dl() делает `rm -f` при провале, но эта её переопределяет — значит
# защиту надо повторить, а не унаследовать.
dl() {
  if [ -f "$2" ]; then echo "  skip $(basename "$2")"; return; fi
  echo "  GET $1"
  rm -f "$2.part" 2>/dev/null || true
  if curl -fsSL "$1" -o "$2.part" && [ -s "$2.part" ]; then
    mv -f "$2.part" "$2"
  else
    echo "  ! не скачалось $(basename "$2")"
    rm -f "$2.part" 2>/dev/null || true
  fi
}

# Транзиентный сбой реестра npm не должен валить многогигабайтную сборку: после шага
# «пара одной версии для обеих арх» ниже любой промах кладёт всю сборку (FATAL), поэтому
# каждое обращение к реестру — три попытки с растущей паузой. Вывод глушится, как и был.
retry3() {
  local n=1
  while [ "$n" -le 3 ]; do
    if "$@" >/dev/null 2>&1; then return 0; fi
    if [ "$n" -lt 3 ]; then
      echo "    попытка $n/3 не удалась — повтор через $((n * 5)) с: ${1:-} ${2:-} ${3:-}"
      sleep $((n * 5))
    fi
    n=$((n + 1))
  done
  return 1
}

# Вызов api.github.com С аутентификацией, если задан GITHUB_TOKEN (в CI = github.token).
# Анонимный GitHub API на shared-IP раннера жёстко лимитируется → транзиентные 403
# (маскот/шрифт «не нашлись» → FATAL). С токеном — лимит 1000-5000/ч. bash 3.2 + set -u
# safe: без разворота пустых массивов. Пустой токен → анонимный вызов (локальная сборка).
gh_api() {
  if [ -n "${GITHUB_TOKEN:-}" ]; then curl -fsSL -m 60 -H "Authorization: Bearer $GITHUB_TOKEN" "$1"
  else curl -fsSL -m 60 "$1"; fi
}

# Пин Python. 3.12.10 — последний патч 3.12 с официальными бинарными установщиками (3.12.11+
# выходят только исходниками), он же объявлен в components.json (pydeps) и стоит в Windows-сборке.
# Минор обязан совпасть с колёсами pywheels (cp312). Имя python.pkg версии не несёт, поэтому файл
# качается КАЖДЫЙ прогон — как python-setup.exe в fetch-vendor.ps1: «skip python.pkg» оставил бы
# на диске прошлый 3.12.7 при поднятом пине, и раздавался бы он.
HM_PY_MAC_VER="3.12.10"
echo "[vendor-mac] Python $HM_PY_MAC_VER (universal2 pkg) — ставим на раннер, чтобы wheels совпали..."
PYPKG="$APPS/python.pkg"
rm -f "$PYPKG"
dl "https://www.python.org/ftp/python/$HM_PY_MAC_VER/python-$HM_PY_MAC_VER-macos11.pkg" "$PYPKG"
sudo installer -pkg "$PYPKG" -target / >/dev/null 2>&1 || echo "  (install python skipped)"
PY="/Library/Frameworks/Python.framework/Versions/3.12/bin/python3"
[ -x "$PY" ] || PY="python3"
echo "  python для сборки: $("$PY" --version 2>&1)"
if [ "$("$PY" --version 2>&1)" != "Python $HM_PY_MAC_VER" ]; then
  echo "  ! ВНИМАНИЕ: python сборки не $HM_PY_MAC_VER — колёса pywheels снимаются под него; проверь установку python.pkg выше"
fi

echo "[vendor-mac] Node.js LTS (universal2 pkg)..."
VER=$(curl -fsSL https://nodejs.org/dist/index.json | "$PY" -c 'import sys,json;print(next(x["version"] for x in json.load(sys.stdin) if x.get("lts") and x["version"].startswith("v24.")))')
dl "https://nodejs.org/dist/$VER/node-$VER.pkg" "$APPS/node.pkg"

echo "[vendor-mac] Handy (голосовой ввод, MIT) — ДВА арх-специфичных dmg..."
# Handy, в отличие от Cursor, universal-сборки НЕ даёт: в релизе отдельные
# Handy_<ver>_aarch64.dmg и Handy_<ver>_x64.dmg. dmg нашего установщика universal,
# поэтому кладём ОБА — handy.sh берёт нужный по arch_tag (как для uv).
gh_api https://api.github.com/repos/cjpais/Handy/releases/latest > /tmp/handy-rel.json 2>/dev/null || true
if [ -s /tmp/handy-rel.json ]; then
  for pair in "aarch64:arm64" "x64:x64"; do
    SRC_ARCH="${pair%%:*}"; DST_ARCH="${pair##*:}"
    URL=$("$PY" -c "
import sys, json
d = json.load(open('/tmp/handy-rel.json'))
tag = '_${SRC_ARCH}.dmg'
print(next((a['browser_download_url'] for a in d.get('assets', []) if a['name'].endswith(tag)), ''))
" 2>/dev/null)
    if [ -n "$URL" ]; then
      dl "$URL" "$APPS/handy-macos-$DST_ARCH.dmg"
    else
      echo "  ! в релизе Handy нет ассета *_$SRC_ARCH.dmg — компонент пропустится при установке"
    fi
  done
else
  echo "  ! GitHub API недоступен для Handy — компонент пропустится при установке"
fi

echo "[vendor-mac] Cursor (darwin-universal dmg — один файл, оба arch)..."
# Cursor раздаёт universal-сборку (arm64 + x86_64 в одном .app) → один cursor.dmg
# работает и на Apple Silicon, и на Intel. Онлайн-фолбэк в cursor.sh тоже universal.
CUR=$(curl -fsSL "https://www.cursor.com/api/download?platform=darwin-universal&releaseTrack=stable" | "$PY" -c 'import sys,json;print(json.load(sys.stdin).get("downloadUrl",""))' 2>/dev/null)
[ -n "$CUR" ] && dl "$CUR" "$APPS/cursor.dmg" || echo "  ! Cursor API недоступен"

echo "[vendor-mac] VS Code (рекомендуемый редактор, darwin-universal zip — офлайн)..."
# Редирект на актуальный .zip с 'Visual Studio Code.app' внутри; curl -L следует за ним.
dl "https://update.code.visualstudio.com/latest/darwin-universal/stable" "$APPS/vscode.zip"

echo "[vendor-mac] Claude Code CLI -> npm cache (офлайн -g, ОБА arch)..."
CACHE="$ROOT/vendor/npm-cache"; TMP="$ROOT/vendor/_claudetmp"; mkdir -p "$TMP"
# --ignore-scripts — как в fetch-vendor.ps1 (там же разобрано, почему и что проверено): цель шага —
# наполнить КЕШ архивами, а скрипты установки пакета с «плавающей» версией исполнялись бы на машине
# сборки, где лежат ключи подписи. Содержимое кеша от флага не зависит (проверено офлайн).
retry3 npm install '@anthropic-ai/claude-code' --prefix "$TMP" --cache "$CACHE" --no-audit --no-fund --ignore-scripts || true
# ГЛАВНОЕ: настоящий бинарь Claude Code едет НЕ в основном пакете, а в платформенном
# optionalDependency (@anthropic-ai/claude-code-darwin-arm64 | -darwin-x64). `npm install`
# качает optionalDependency ТОЛЬКО под платформу раннера, а раннер macos-latest — Apple
# Silicon. В кеш при этом попадает ОТВЕТ РЕЕСТРА про x64-пакет (метаданные), но НЕ его
# .tgz — и офлайн-установка на Intel молча ставила обёртку-пустышку, после чего claude.sh
# уходил в интернет. То есть «офлайн-издание» на Intel офлайн не работало.
# `npm cache add` кладёт в кеш САМ АРХИВ и НЕ проверяет os/cpu — это единственный способ
# получить пакет чужой платформы на этом раннере.
CC_VER="$("$PY" -c "
import json, sys
try:
    print(json.load(open('$TMP/node_modules/@anthropic-ai/claude-code/package.json'))['version'])
except Exception:
    print('')
" 2>/dev/null)"
if [ -n "$CC_VER" ]; then
  echo "  версия Claude Code: $CC_VER — докладываю платформенные пакеты обеих арх"
  for CCA in arm64 x64; do
    if retry3 npm cache add "@anthropic-ai/claude-code-darwin-$CCA@$CC_VER" --cache "$CACHE"; then
      echo "    ok claude-code-darwin-$CCA@$CC_VER"
    else
      echo "    ! claude-code-darwin-$CCA@$CC_VER не лёг в кеш — на этой арх офлайн-установка Claude Code работать НЕ будет"
    fi
  done
else
  echo "  ! не удалось определить версию claude-code — платформенные пакеты в кеш не добавлены"
fi
rm -rf "$TMP"

# ЧИСТКА КЕША — ОБЯЗАТЕЛЬНЫЙ ШАГ, А НЕ ГИГИЕНА.
# `npm install --cache` и `npm cache add` ДОБАВЛЯЮТ версии и НИКОГДА не удаляют старые:
# каждый релиз Claude Code оставляет предыдущие архивы навсегда (на маке их ДВА — обе
# арх). На Windows это уже уронило офлайн-сборку (13 версий = 1005 МиБ вместо 84,
# прогноз exe 112% от потолка makensis). Прунер оставляет версию, которую резолвит
# `npm install --offline` (dist-tags.latest), и ОБЕ darwin-арх по optionalDependencies —
# набор платформ он берёт из метаданных, а не из констант, поэтому здесь чистится
# ровно то же, что и на Windows, но с сохранением darwin-arm64 И darwin-x64.
# ВАЖНО: прунер идёт ПОСЛЕ `npm cache add` обеих арх — иначе он не увидит, что их надо
# сохранить, а до проверки наличия архивов ниже, чтобы она проверяла уже итоговый кеш.
echo "[vendor-mac] Чистка npm-кеша от устаревших версий..."
node "$(dirname "$0")/prune-npm-cache.js" --cache "$CACHE" \
  || echo "  ! чистка кеша ОТКАЗАЛА (кеш не тронут) — разбери причину выше"

# Проверка ФАКТА, а не намерения: в cacache должен лежать АРХИВ (ключ содержит
# "/<имя>/-/<имя>-"), а не только ответ реестра. hm_npm_cache_has_tarball — та же
# функция, которой claude.sh на установке решает, идти ли офлайн-путём.
for CCA in arm64 x64; do
  if hm_npm_cache_has_tarball "$CACHE" "claude-code-darwin-$CCA"; then
    echo "  npm-cache: архив claude-code-darwin-$CCA на месте"
  else
    echo "  ! npm-cache: АРХИВА claude-code-darwin-$CCA НЕТ — Claude Code на Mac с этой арх потребует интернет"
  fi
done

echo "[vendor-mac] Claude Code VSIX (расширение для VSCode/Cursor, офлайн — ОБА arch)..."
# Расширение платформо-специфичное (нативные бинари внутри): latest/vspackage БЕЗ
# targetPlatform отдаёт чужую платформу (linux-x64). Резолвим версию под каждый
# darwin-arch и качаем versioned URL. Оба .vsix → extension.sh/vscode.sh выбирают
# claude-code-$(arch_tag).vsix. universal-vsix у Marketplace нет — потому два файла.
claude_vsix_get() {
  # $1 = targetPlatform (darwin-arm64|darwin-x64) $2 = наш тег арх (arm64|x64)
  # РАЗДЕЛЬНЫЕ local: под set -u forward-ссылка на $tag в одном local падает (unbound).
  local tp="$1" tag="$2"
  local out="$APPS/claude-code-$tag.vsix"
  if [ -f "$out" ]; then echo "  skip $(basename "$out")"; return; fi
  local ver
  ver=$(curl -fsSL -m 60 -X POST "https://marketplace.visualstudio.com/_apis/public/gallery/extensionquery?api-version=7.2-preview.1" -H "Content-Type: application/json" -d '{"filters":[{"criteria":[{"filterType":7,"value":"anthropic.claude-code"}]}],"flags":1}' | "$PY" -c "import sys,json;vs=json.load(sys.stdin)['results'][0]['extensions'][0]['versions'];m=[v['version'] for v in vs if v.get('targetPlatform')=='$tp'];print(m[0] if m else '')" 2>/dev/null)
  if [ -n "$ver" ]; then
    local url="https://marketplace.visualstudio.com/_apis/public/gallery/publishers/anthropic/vsextensions/claude-code/$ver/vspackage?targetPlatform=$tp"
    echo "  GET claude-code $tp v$ver"
    # Marketplace отдаёт vspackage с Content-Encoding: gzip — --compressed распаковывает в валидный .vsix.
    curl -fsSL --compressed "$url" -o "$out" || { rm -f "$out"; echo "  ! VSIX $tp недоступен — расширение поставится онлайн при установке"; }
  else
    echo "  ! Marketplace: версия под $tp не найдена (расширение поставится онлайн)"
  fi
}
claude_vsix_get darwin-arm64 arm64
claude_vsix_get darwin-x64   x64

echo "[vendor-mac] Codex VSIX (openai.chatgpt из Open VSX, офлайн — ОБА arch)..."
# Open VSX: расширение платформо-специфичное (внутри bundled codex-бинарь). /latest БЕЗ
# платформы отдаёт чужую платформу → офлайн-install упадёт. Тянем под каждый darwin-arch
# → vscode.sh выбирает chatgpt-$(arch_tag).vsix. Non-fatal: Codex опционален (online-фолбэк).
codex_vsix_get() {
  # $1 = targetPlatform (darwin-arm64|darwin-x64) $2 = наш тег арх (arm64|x64)
  # РАЗДЕЛЬНЫЕ local: под set -u forward-ссылка на $tag в одном local падает (unbound).
  local tp="$1" tag="$2"
  local out="$APPS/chatgpt-$tag.vsix"
  if [ -f "$out" ]; then echo "  skip $(basename "$out")"; return; fi
  local url
  url=$(curl -fsSL -m 60 "https://open-vsx.org/api/openai/chatgpt/$tp/latest" | "$PY" -c 'import sys,json;print(json.load(sys.stdin).get("files",{}).get("download",""))' 2>/dev/null)
  if [ -n "$url" ]; then dl "$url" "$out"; else echo "  ! Open VSX: цель $tp не найдена — Codex($tag) поставится онлайн"; fi
}
codex_vsix_get darwin-arm64 arm64
codex_vsix_get darwin-x64   x64

echo "[vendor-mac] JetBrains Mono Regular (шрифт, лицензия OFL)..."
FONT="$APPS/JetBrainsMono-Regular.ttf"
if [ -s "$FONT" ]; then
  echo "  skip $(basename "$FONT")"
else
  # Официальный релиз JetBrains/JetBrainsMono — zip с fonts/ttf/*.ttf внутри.
  JBURL=$(gh_api https://api.github.com/repos/JetBrains/JetBrainsMono/releases/latest | "$PY" -c 'import sys,json;A=[x["browser_download_url"] for x in json.load(sys.stdin).get("assets",[]) if x["name"].startswith("JetBrainsMono-") and x["name"].endswith(".zip")];print(A[0] if A else "")' 2>/dev/null)
  if [ -n "$JBURL" ]; then
    JBZIP="$APPS/_jbmono.zip"
    JBTMP="$APPS/_jbmono_extract"
    echo "  GET $JBURL"
    if curl -fsSL "$JBURL" -o "$JBZIP"; then
      rm -rf "$JBTMP"; mkdir -p "$JBTMP"
      unzip -q -o "$JBZIP" -d "$JBTMP" 2>/dev/null || echo "  ! zip не распаковался"
      JBTTF=$(find "$JBTMP" -type f -name 'JetBrainsMono-Regular.ttf' 2>/dev/null | head -n 1)
      [ -n "$JBTTF" ] && cp -f "$JBTTF" "$FONT"
      rm -rf "$JBTMP" "$JBZIP"
    else
      echo "  ! релиз JetBrains Mono не скачался"
    fi
  fi
  if [ ! -s "$FONT" ]; then
    # Фолбэк: raw-файл из репозитория (тот же OFL ttf).
    dl "https://github.com/JetBrains/JetBrainsMono/raw/master/fonts/ttf/JetBrainsMono-Regular.ttf" "$FONT"
  fi
  if [ -s "$FONT" ]; then
    echo "  ok $(basename "$FONT")"
  else
    rm -f "$FONT"
    echo "  ! шрифт не скачался — extension поставится без шрифта (не критично)"
  fi
fi

echo "[vendor-mac] Python wheels (macosx, под bundled python 3.12 — arm64 + x86_64)..."
WH="$ROOT/vendor/pywheels"; rm -rf "$WH"; mkdir -p "$WH"
REQ="$ROOT/vendor/config-pack/requirements.txt"
# Honest-репорт Intel-паритета (см. итоговую сводку ниже) — init до if (set -u).
ARM64_NATIVE_COUNT=0; X64_NATIVE_COUNT=0; X64_NATIVE_MISSING=""
# Провал скачивания колёс на хостовой арх — в сводку полноты ниже (add_missing определён позже).
# Раньше сбой был невидим: gate смотрел только «в каталоге есть хоть один файл».
WHEELS_FAIL=""
if [ -f "$REQ" ]; then
  # ТОЛЬКО КОЛЁСА (находка S-6, зеркало fetch-vendor.ps1 — там разобрано подробно): `pip download`
  # обычного sdist ИСПОЛНЯЕТ его setup.py на машине сборки, где лежат ключи подписи. Поэтому
  # --only-binary=:all:, а единственный пакет без колеса (pyaes, зависимость telethon) качается
  # отдельным вызовом с --require-hashes и затем идёт в общий вызов прямой ссылкой file://…#sha256=…
  # — индекс про него не спрашивают. Пин лежит в tools/vendor-signers.json (pythonSdists).
  # Что закрыто и что НЕТ: setup.py подменённого pyaes и пакета без колеса не исполняются (отказ по sha256 / по
  # --only-binary до сборки). Остаётся: метаданные sdist pyaes pip собирает в изолированном окружении, куда ставит
  # сборочный бэкенд (setuptools) из PyPI БЕЗ хеша — его код исполняется; поэтому --no-binary стоит ТОЛЬКО на pyaes
  # (с :all: бэкенд собирался бы ещё и из sdist). Доверие остаётся к PyPI и TLS до него (то же у playwright).
  PYAES_VER="$("$PY" -c 'import json,sys;print(json.load(open(sys.argv[1]))["pythonSdists"]["pyaes"]["version"])' "$ROOT/tools/vendor-signers.json" 2>/dev/null)"
  PYAES_SHA="$("$PY" -c 'import json,sys;print(json.load(open(sys.argv[1]))["pythonSdists"]["pyaes"]["sha256"])' "$ROOT/tools/vendor-signers.json" 2>/dev/null)"
  PYAES_FILE="$WH/pyaes-$PYAES_VER.tar.gz"
  # 1) Host-arch (arm64 раннер): pip тянет arm64-колёса + pure-python py3-none-any (годятся везде).
  "$PY" -m pip download pip setuptools wheel --only-binary=:all: -d "$WH" >/dev/null 2>&1 || WHEELS_FAIL="$WHEELS_FAIL pip/setuptools/wheel не скачались;"
  if [ -z "$PYAES_VER" ] || [ -z "$PYAES_SHA" ]; then
    WHEELS_FAIL="$WHEELS_FAIL нет пина pyaes в tools/vendor-signers.json (pythonSdists);"
  else
    PYAES_PIN="$(mktemp)"
    printf 'pyaes==%s --hash=sha256:%s\n' "$PYAES_VER" "$PYAES_SHA" > "$PYAES_PIN"
    if "$PY" -m pip download --no-deps --no-binary pyaes --require-hashes -r "$PYAES_PIN" -d "$WH" 2>&1 | tail -3; then
      PYAES_URI="$("$PY" -c 'import pathlib,sys;print(pathlib.Path(sys.argv[1]).resolve().as_uri())' "$PYAES_FILE")#sha256=$PYAES_SHA"
      if ! "$PY" -m pip download -r "$REQ" pystray pillow "pyaes @ $PYAES_URI" --only-binary=:all: -d "$WH" 2>&1 | tail -2; then
        WHEELS_FAIL="$WHEELS_FAIL pip download (requirements.txt + pystray/pillow) завершился с ошибкой;"
      fi
      # Результат — по файлу, а не по тексту pip: в pywheels лежит ровно тот pyaes, что закреплён.
      if [ "$(shasum -a 256 "$PYAES_FILE" 2>/dev/null | awk '{print $1}')" != "$PYAES_SHA" ]; then
        rm -f "$PYAES_FILE"
        WHEELS_FAIL="$WHEELS_FAIL pyaes в pywheels не совпал с пином sha256 (или не скачан);"
      fi
    else
      WHEELS_FAIL="$WHEELS_FAIL pyaes с пином sha256 не принят (остальные пакеты не качались);"
    fi
    rm -f "$PYAES_PIN"
  fi
  # 2) x86_64-колёса для НАТИВНЫХ пакетов, чтобы офлайн-install встал на Intel (--find-links
  #    выберет колесо по тегу хоста). --platform требует --only-binary; pure-python уже выше.
  #    pillow — известный нативный (pystray = py3-none-any). Полный req — best-effort сверху
  #    (ОСТАВЛЕН best-effort сознательно: pip download --platform падает ЦЕЛИКОМ, если хоть
  #    один пакет не отдаёт совместимый x86_64-wheel), но результат считаем и честно
  #    репортим в WARNING-сводке ниже — молчаливого «|| true» больше нет.
  "$PY" -m pip download --only-binary=:all: --platform macosx_10_13_x86_64 --python-version 3.12 pillow -d "$WH" 2>&1 | tail -1 || true
  "$PY" -m pip download --only-binary=:all: --platform macosx_10_13_x86_64 --python-version 3.12 -r "$REQ" -d "$WH" 2>&1 | tail -1 || true
  # Подсчёт: каждый нативный arm64-wheel обязан иметь x86_64/universal2-пару того же
  # пакета — иначе офлайн-install на Intel по нему провалится (pydeps.sh уйдёт в
  # онлайн-фолбэк). Имя пакета в wheel-имени нормализовано ('-'→'_') → первый '-'
  # отделяет имя (PEP 427). bash 3.2-safe: без массивов.
  for w in "$WH"/*.whl; do
    [ -e "$w" ] || continue
    case "$(basename "$w")" in
      *macosx*arm64*)
        ARM64_NATIVE_COUNT=$((ARM64_NATIVE_COUNT+1))
        WPKG="$(basename "$w" | cut -d- -f1)"
        if ! ls "$WH/$WPKG"-*macosx*x86_64*.whl >/dev/null 2>&1 && ! ls "$WH/$WPKG"-*macosx*universal2*.whl >/dev/null 2>&1; then
          case " $X64_NATIVE_MISSING " in *" $WPKG "*) : ;; *) X64_NATIVE_MISSING="$X64_NATIVE_MISSING $WPKG" ;; esac
        fi ;;
      *macosx*x86_64*|*macosx*universal2*) X64_NATIVE_COUNT=$((X64_NATIVE_COUNT+1)) ;;
    esac
  done
  echo "  wheels/sdists: $(ls "$WH" 2>/dev/null | wc -l | tr -d ' ') (нативных arm64: $ARM64_NATIVE_COUNT, x86_64/universal2: $X64_NATIVE_COUNT)"
fi

echo "[vendor-mac] Playwright Chromium (mac, host-arch = arm64 раннер)..."
# Chromium — host-arch (playwright тянет только под текущую арх раннера = arm64). Кладём в
# arch-теговую директорию; pydeps.sh берёт playwright-browsers-$(arch_tag). На Intel такой
# папки нет → pydeps.sh уходит в онлайн-докачку chromium (единственный не-офлайн шаг на x64;
# кросс-скачать x64-Chromium на arm64-раннере playwright штатно не умеет).
PW="$ROOT/vendor/playwright-browsers-arm64"; mkdir -p "$PW"
"$PY" -m pip install --quiet --only-binary=:all: playwright >/dev/null 2>&1 || true
PLAYWRIGHT_BROWSERS_PATH="$PW" "$PY" -m playwright install chromium >/dev/null 2>&1 || true

echo "[vendor-mac] Git: вшитый портативный dugite-native (офлайн, без Apple CLT-диалога)..."
# Пинним версию и SHA-256 (не 'latest' — иначе checksum поплывёт). dugite-native от
# GitHub Desktop: самодостаточный git, TLS через системный libcurl. arm64 + x64.
# v2.56.1 (сборка 238326e, релиз 10.11.2026): суммы сверены с официальными .sha256 релиза
# и с digest ассетов в GitHub API. Бамп = версия, сборка и ОБЕ суммы ниже разом.
DUGITE_VER="v2.56.1"
DUGITE_BUILD="238326e"
DUGITE_BASE="https://github.com/desktop/dugite-native/releases/download/$DUGITE_VER"
dugite_get() {
  # $1=arch(arm64|x64) $2=ожидаемый sha256
  # ВАЖНО: раздельные local — под set -u forward-ссылка на $arch в одном local падает.
  local arch="$1" want="$2"
  local out="$APPS/git-macos-$arch.tar.gz"
  local part="$out.part"
  local got
  # «skip» только по СОВПАВШЕЙ сумме, а не по наличию файла: имя архива версии не несёт, и
  # прежний «skip по размеру» оставлял на диске v2.53.0 после бампа пина — без --refresh
  # новая версия не доезжала бы никогда, а манифест заверял бы старый архив.
  if [ -s "$out" ]; then
    got=$(shasum -a 256 "$out" | awk '{print $1}')
    if [ "$got" = "$want" ]; then echo "  skip git-macos-$arch.tar.gz (SHA-256 = пин $DUGITE_VER)"; return; fi
    echo "  ! git-macos-$arch.tar.gz на диске не $DUGITE_VER (SHA-256 не совпал с пином) — перекачиваю"
    rm -f "$out"
  fi
  rm -f "$part"
  echo "  GET dugite-native $DUGITE_VER macOS-$arch"
  if curl -fsSL "$DUGITE_BASE/dugite-native-$DUGITE_VER-$DUGITE_BUILD-macOS-$arch.tar.gz" -o "$part"; then
    got=$(shasum -a 256 "$part" | awk '{print $1}')
    if [ "$got" = "$want" ]; then
      mv -f "$part" "$out"
      echo "  ok git-macos-$arch.tar.gz ($DUGITE_VER, SHA-256 совпал)"
    else
      echo "  ! SHA-256 git-macos-$arch НЕ совпал (ожидалось $want, получено $got) — удаляю."
      rm -f "$part"
    fi
  else
    rm -f "$part"
    echo "  ! dugite-native macOS-$arch не скачался — git на этой арх уйдёт в CLT-фолбэк."
  fi
}
dugite_get arm64 "a882ec6882416b57d212a22bac845ae27944f96cf73453a864f6a12c17863a79"
dugite_get x64   "3fdb0c2f102fe0273d64b5d5fb77315c19f2b4648a154593723cb9ed98f2bc7d"
# GPLv2-комплаенс: вкладываем текст лицензии + ссылки на исходники.
mkdir -p "$ROOT/vendor/licenses"
cat > "$ROOT/vendor/licenses/git-dugite-NOTICE.txt" <<'NOTICE'
Вшитый Git — сборка dugite-native (GitHub Desktop), git под лицензией GNU GPL v2.0.
Исходники: https://github.com/desktop/dugite-native  и  https://git-scm.com
Полный текст GPL-2.0: https://www.gnu.org/licenses/old-licenses/gpl-2.0.txt
NOTICE

echo "[vendor-mac] uv (Astral) — вшитый офлайн-компонент (arm64 + x64 tar.gz)..."
# Официальный источник — GitHub releases astral-sh/uv (latest/download — стабильный
# URL без API). Архивы кладём в apps/ с УНИКАЛЬНЫМИ именами (checksums.json ключуется
# по basename — два бинаря `uv` разных архитектур коллидировали бы), распаковка на
# установке (uv.sh) ПОСЛЕ fail-closed verify_artifact по архиву.
# Валиден ли uv-tarball: gzip-tar читается И содержит ОБА бинаря (uv + uvx).
# basename uv/uvx — префикс-каталог астраловского архива допускаем (^|/)uv$ / uvx$.
uv_tarball_valid() {
  local f="$1" listing
  [ -s "$f" ] || return 1
  listing="$(tar -tzf "$f" 2>/dev/null)" || return 1
  printf '%s\n' "$listing" | grep -qE '(^|/)uv$'  || return 1
  printf '%s\n' "$listing" | grep -qE '(^|/)uvx$' || return 1
  return 0
}
uv_get() {
  # $1=наш тег арх (arm64|x64) $2=triple ассета релиза astral-sh/uv
  # P1-B: качаем во ВРЕМЕННЫЙ .part и делаем atomic mv ТОЛЬКО после того, как tarball
  # валиден И содержит оба бинаря (uv + uvx). Иначе сбой curl оставил бы непустой
  # partial/corrupt архив, который прошёл бы FATAL-гейт по размеру → сломанный DMG.
  local arch="$1" triple="$2"
  local out="$APPS/uv-macos-$arch.tar.gz"
  local part="$out.part"
  # P1 (Codex): skip доверяем ТОЛЬКО валидному существующему архиву (те же проверки,
  # что при свежей закачке). Непустой, но битый/полу-извлечённый partial от прерванного
  # fetch → НЕ skip: удаляем и качаем заново (иначе он прошёл бы size-only FATAL-гейт).
  if [ -f "$out" ]; then
    if uv_tarball_valid "$out"; then echo "  skip $(basename "$out")"; return; fi
    echo "  ! существующий $(basename "$out") битый/неполный (нет uv/uvx или tar не читается) — перекачиваю"
    rm -f "$out"
  fi
  rm -f "$part"
  echo "  GET uv-$triple"
  if ! curl -fsSL "https://github.com/astral-sh/uv/releases/latest/download/uv-$triple.tar.gz" -o "$part"; then
    rm -f "$part"; echo "  ! uv-$triple не скачался — компонент uv не попадёт в сборку (FATAL-гейт ниже)"; return
  fi
  if ! uv_tarball_valid "$part"; then
    rm -f "$part"; echo "  ! uv-$triple: битый tarball или нет uv/uvx — удалил .part"; return
  fi
  mv -f "$part" "$out"
  echo "  ok $(basename "$out")"
}
uv_get arm64 "aarch64-apple-darwin"
uv_get x64   "x86_64-apple-darwin"

echo "[vendor-mac] Скрепка Claude (маскот, arm64 .app — подписан + нотаризован)..."
# Тянем ПОДПИСАННУЮ+НОТАРИЗОВАННУЮ .app-сборку скрепки из публичного релиза
# claude-mascot-macos-ci (репозиторий public → без токена). URL переопределяется через
# HM_MASCOT_MAC_URL. Идемпотентно: пропускаем, если .app уже лежит в vendor.
MASCOT_DIR="$APPS/claude-mascot"
MASCOT_APP="$(find "$MASCOT_DIR" -maxdepth 1 -type d -name '*.app' 2>/dev/null | head -n1)"
if [ -n "$MASCOT_APP" ] && [ -d "$MASCOT_APP" ]; then
  echo "  skip $(basename "$MASCOT_APP") (уже в vendor)"
else
  mkdir -p "$MASCOT_DIR"
  MURL="${HM_MASCOT_MAC_URL:-}"
  if [ -z "$MURL" ]; then
    MURL=$(gh_api "https://api.github.com/repos/JHamidun/claude-mascot-macos-ci/releases?per_page=15" \
      | "$PY" -c 'import sys,json
u=""
try:
  for r in json.load(sys.stdin):
    for a in r.get("assets",[]):
      if a.get("name","").endswith(".app.zip"): u=a["browser_download_url"]; break
    if u: break
except Exception: pass
print(u)' 2>/dev/null)
  fi
  if [ -n "$MURL" ]; then
    MZIP="$MASCOT_DIR/_mascot.app.zip"
    echo "  GET $MURL"
    if curl -fsSL -m 600 "$MURL" -o "$MZIP"; then
      # ditto (НЕ unzip!): сохраняет символлинки/xattr/подпись бандла — unzip ломает code signature.
      ditto -x -k "$MZIP" "$MASCOT_DIR" 2>/dev/null || echo "  ! .app.zip не распаковался (ditto)"
      rm -f "$MZIP"
      MASCOT_APP="$(find "$MASCOT_DIR" -maxdepth 1 -type d -name '*.app' 2>/dev/null | head -n1)"
    else
      echo "  ! скрепка не скачалась ($MURL)"
    fi
  else
    echo "  ! не нашёл .app.zip в релизах claude-mascot-macos-ci (задай HM_MASCOT_MAC_URL)"
  fi
  if [ -n "${MASCOT_APP:-}" ] && [ -d "$MASCOT_APP" ]; then
    # Ранний сигнал (только подпись; полный fail-closed гейт с TeamID и нотаризацией — ниже).
    if codesign --verify --deep --strict "$MASCOT_APP" >/dev/null 2>&1; then
      echo "  ok $(basename "$MASCOT_APP") (подпись цела — codesign --verify)"
    else
      echo "  ! ВНИМАНИЕ: codesign --verify не подтвердил подпись скрепки"
    fi
  fi
fi

# --- Экспорт-фильтр nomad-src (гигиена раздаваемого dmg) -------------------------
# В dmg уезжает ВСЁ дерево vendor/nomad-src каждому покупателю. Репо агента НЕ трогаем —
# фильтруем ТОЛЬКО экспортированную копию после git archive/clone: внутренние
# dev-артефакты (.superpowers/, docs/plans|superpowers/, deploy/, *report*-отчёты)
# вырезаем, деанон/секрет-паттерны гейтуем. FATAL — только если паттерн остаётся
# в коде, НУЖНОМ для установки (py/toml пакетных директорий + pyproject.toml);
# остальное чистим сами с логом — билд не падает по мелочи.
# Юридическое имя из сертификата Apple и Team ID добавлены после того, как ученик
# увидел это имя у себя. Поимённое удаление файла (1b) проблему не закрывает: то же
# имя приезжает в любой новый документ про подпись или в лог сборки.
# Паттерны деанона/секретов для экспорт-фильтра. РЕПОЗИТОРИЙ ПУБЛИЧНЫЙ (находка S-3, зеркало
# fetch-vendor.ps1 — там разобрано подробно), поэтому здесь только ОБЩИЕ паттерны — ключи и токены.
# Личные (имя владельца, его адреса и домены) читаются из НЕОТСЛЕЖИВАЕМОГО файла
# tools/leak-patterns.local.json (он в .gitignore) либо из переменной окружения HM_LEAK_PATTERNS
# (тот же JSON целиком — под секрет CI). Формат:
#   { "patterns": [ { "re": "<regex, годный и для .NET, и для POSIX ERE>", "scrub": "<чем заменить>" }, ... ] }
# Нет личного списка:
#   - локально — работаем по общим паттернам и громко об этом говорим;
#   - в РЕЛИЗНОЙ сборке (CI=true / GITHUB_ACTIONS=true / HM_RELEASE=1) — стоп: фильтр, «предупредивший» и
#     пропустивший имя владельца в раздаваемый dmg, хуже отсутствующего фильтра. Осознанный обход —
#     HM_ALLOW_NO_PRIVATE_LEAK_LIST=1 (баннер в журнале). Как CI получает список — спека «Обслуживание vendor».
# Список есть, но битый или пустой — стоп.
NOMAD_LEAK_GENERIC_RE='3VN93XA9DY|ghp_[A-Za-z0-9]{36}|github_pat_[A-Za-z0-9_]{36}|sk-[A-Za-z0-9_-]{40}|xoxb-[0-9]{8}'
# leak_patterns_load <файл>: выставляет NOMAD_LEAK_RE (общие + личные через |), NOMAD_LEAK_SCRUBS
# (строки «regex<TAB>замена», по одной на паттерн со scrub), NOMAD_LEAK_PRIVATE (0/1), NOMAD_LEAK_COUNT,
# NOMAD_LEAK_SOURCE. Возвращает 1 на битом списке; значения паттернов в сообщения не попадают.
# bash 3.2 (macOS): без mapfile и ассоциативных массивов.
leak_patterns_load() {
  local file="${1:-}" json="" tab p s parsed n=0
  tab="$(printf '\t')"
  NOMAD_LEAK_RE="$NOMAD_LEAK_GENERIC_RE"; NOMAD_LEAK_SCRUBS=""; NOMAD_LEAK_PRIVATE=0; NOMAD_LEAK_COUNT=0; NOMAD_LEAK_SOURCE=""
  if [ -n "${HM_LEAK_PATTERNS:-}" ]; then
    json="$HM_LEAK_PATTERNS"; NOMAD_LEAK_SOURCE="переменная HM_LEAK_PATTERNS"
  elif [ -n "$file" ] && [ -f "$file" ]; then
    json="$(cat "$file")"; NOMAD_LEAK_SOURCE="$(basename "$file")"
  fi
  [ -n "$json" ] || return 0
  # JSON разбирает python (он уже нужен этому скрипту): строки «re<TAB>scrub», либо код 3 и причина.
  parsed="$(printf '%s' "$json" | "$PY" -c '
import json, sys
try:
    d = json.loads(sys.stdin.buffer.read().decode("utf-8-sig"))
    items = d["patterns"]
    assert isinstance(items, list)
except Exception:
    sys.stderr.write("JSON не разбирается или нет массива patterns\n"); sys.exit(3)
for i, p in enumerate(items, 1):
    re_ = p.get("re") if isinstance(p, dict) else None
    sc = p.get("scrub") if isinstance(p, dict) else None
    sc = "" if sc is None else sc
    if not isinstance(re_, str) or not re_.strip():
        sys.stderr.write("паттерн №%d пуст\n" % i); sys.exit(3)
    if not isinstance(sc, str):
        sys.stderr.write("scrub паттерна №%d не строка\n" % i); sys.exit(3)
    for v in (re_, sc):
        if any(c in v for c in "\t\r\n"):
            sys.stderr.write("в паттерне №%d перевод строки или табуляция\n" % i); sys.exit(3)
    sys.stdout.buffer.write((re_ + "\t" + sc + "\n").encode("utf-8"))
')" || { echo "[vendor-mac] FATAL: список личных паттернов (tools/leak-patterns.local.json / HM_LEAK_PATTERNS) не годится — стоп." >&2; return 1; }
  while IFS="$tab" read -r p s; do
    [ -n "$p" ] || continue
    n=$((n+1))
    # паттерн обязан компилироваться как ERE и не совпадать с пустой строкой (иначе выбьет все файлы)
    printf '\n' | grep -Eq -- "$p" 2>/dev/null; rc=$?
    if [ "$rc" -ne 1 ]; then
      echo "[vendor-mac] FATAL: личный паттерн №$n не компилируется как ERE или совпадает с пустой строкой — стоп." >&2; return 1
    fi
    NOMAD_LEAK_RE="$NOMAD_LEAK_RE|$p"
    if [ -n "$s" ]; then NOMAD_LEAK_SCRUBS="$NOMAD_LEAK_SCRUBS$p$tab$s
"; fi
  done <<EOF
$parsed
EOF
  # Пустой список — ошибка, а не «личный список есть»: пустая переменная окружения иначе заслоняла бы
  # настоящий файл и гасила предупреждение «личный список не найден», не добавив ни одного паттерна.
  if [ "$n" -eq 0 ]; then
    echo "[vendor-mac] FATAL: в списке личных паттернов нет ни одного паттерна — стоп." >&2; return 1
  fi
  NOMAD_LEAK_PRIVATE=1; NOMAD_LEAK_COUNT=$n
  return 0
}
# leak_is_release_build <CI> <GITHUB_ACTIONS> <HM_RELEASE>: 0 — сборка релизная (любое из значений
# true/1/yes без учёта регистра). Значения приходят аргументами, а не читаются здесь, — чтобы решение
# проверялось таблицей (зеркало Test-HmReleaseBuild в fetch-vendor.ps1). bash 3.2: без ${var,,}.
leak_is_release_build() {
  local v lc
  for v in "${1:-}" "${2:-}" "${3:-}"; do
    lc="$(printf '%s' "$v" | tr 'A-Z' 'a-z' | tr -d '[:space:]')"
    case "$lc" in true|1|yes) return 0 ;; esac
  done
  return 1
}
# leak_list_verdict <есть ли личный список 0/1> <релизная 0/1> <HM_ALLOW_NO_PRIVATE_LEAK_LIST>:
# печатает ok | warn | fatal | allowed (зеркало Get-HmLeakListVerdict). Флаг «разрешить» действует
# ТОЛЬКО в релизной сборке: локально он ничего не меняет — там и так предупреждение.
leak_list_verdict() {
  local allow
  if [ "${1:-0}" = "1" ]; then echo ok; return 0; fi
  if [ "${2:-0}" != "1" ]; then echo warn; return 0; fi
  allow="$(printf '%s' "${3:-}" | tr 'A-Z' 'a-z' | tr -d '[:space:]')"
  case "$allow" in true|1|yes) echo allowed ;; *) echo fatal ;; esac
  return 0
}
nomad_src_is_critical() {
  # $1 = путь ОТНОСИТЕЛЬНО корня nomad-src. Код, нужный `uv tool install`:
  # pyproject.toml + *.py/*.toml пакетных дир (pyproject [tool.setuptools.packages.find]
  # include: agent, tools, nomad_cli, gateway, tui_gateway, cron, acp_adapter, plugins,
  # providers) + top-level py-modules (cli.py, run_agent.py, ...). В bash-case `*`
  # матчит и `/` — покрывает любую вложенность.
  case "$1" in
    pyproject.toml) return 0 ;;
    # pyproject ссылается на них (readme=/license-files=): удаление молча сломало бы
    # `uv tool install` у каждого покупателя → скрабим, а не удаляем.
    README.md|LICENSE|MANIFEST.in) return 0 ;;
    nomad_cli/tui_dist/*) return 0 ;;
    agent/*.py|tools/*.py|nomad_cli/*.py|gateway/*.py|tui_gateway/*.py|cron/*.py|acp_adapter/*.py|plugins/*.py|providers/*.py) return 0 ;;
    */*) return 1 ;;
    *.py|*.toml) return 0 ;;
  esac
  return 1
}
nomad_src_sanitize() {
  local S="$1" rel f removed=0 sre srep
  echo "  [nomad-src] экспорт-фильтр: внутренние артефакты НЕ едут пользователям..."
  # Паттерны: общие (в репозитории) + личные (неотслеживаемый файл / HM_LEAK_PATTERNS) — см. leak_patterns_load.
  # HM_LEAK_PATTERNS_FILE — явный путь к списку; заданный, но несуществующий — стоп (как в fetch-vendor.ps1).
  if [ -n "${HM_LEAK_PATTERNS_FILE:-}" ] && [ ! -f "$HM_LEAK_PATTERNS_FILE" ]; then
    echo "[vendor-mac] FATAL: HM_LEAK_PATTERNS_FILE указывает на несуществующий файл — личный список паттернов не прочитать."; return 1
  fi
  leak_patterns_load "${HM_LEAK_PATTERNS_FILE:-$ROOT/tools/leak-patterns.local.json}" || return 1
  # Нет личного списка: в релизной сборке (CI / GITHUB_ACTIONS / HM_RELEASE) это стоп, локально — предупреждение
  # (разбор — в шапке блока паттернов). HM_ALLOW_NO_PRIVATE_LEAK_LIST=1 разрешает релиз без списка осознанно.
  local REL=0
  if leak_is_release_build "${CI:-}" "${GITHUB_ACTIONS:-}" "${HM_RELEASE:-}"; then REL=1; fi
  case "$(leak_list_verdict "$NOMAD_LEAK_PRIVATE" "$REL" "${HM_ALLOW_NO_PRIVATE_LEAK_LIST:-}")" in
    ok)
      echo "  [nomad-src] личных паттернов: $NOMAD_LEAK_COUNT (источник: $NOMAD_LEAK_SOURCE)" ;;
    fatal)
      echo "[vendor-mac] FATAL: релизная сборка (CI / GITHUB_ACTIONS / HM_RELEASE) без личного списка паттернов экспорт-фильтра nomad-src."
      echo "             Без него имя владельца, его адреса и домены не ищутся, и сборка раздала бы их покупателям, оставшись зелёной."
      echo "             Дай список: файл tools/leak-patterns.local.json, путь в HM_LEAK_PATTERNS_FILE или JSON целиком в HM_LEAK_PATTERNS"
      echo "             (в CI — секрет; лучше записать его файлом в \$RUNNER_TEMP и указать HM_LEAK_PATTERNS_FILE)."
      echo "             Осознанно без списка — HM_ALLOW_NO_PRIVATE_LEAK_LIST=1 (в журнале будет баннер)."
      return 1 ;;
    allowed)
      echo "  [nomad-src] !!! ВНИМАНИЕ: РЕЛИЗНАЯ СБОРКА БЕЗ ЛИЧНОГО СПИСКА ПАТТЕРНОВ (разрешено HM_ALLOW_NO_PRIVATE_LEAK_LIST) !!!"
      echo "              Проверяются только общие ключи и токены; имя владельца, его адреса и домены в раздаваемый dmg НЕ проверены." ;;
    *)
      echo "  [nomad-src] ВНИМАНИЕ: личный список паттернов не найден (tools/leak-patterns.local.json или HM_LEAK_PATTERNS) —"
      echo "              проверяются только общие ключи и токены. Имя владельца, его адреса и домены НЕ ловятся: релиз собирай на машине с локальным файлом." ;;
  esac
  # 1) Внутренние директории целиком (отчёты процессов, планы/спеки, deploy-доки с IP).
  # docs целиком: каталог не нужен ни сборке, ни рантайму — его нет ни в MANIFEST.in, ни
  # в [tool.setuptools] (packages.find / package-data / data-files), и ни один .py дерева
  # его не читает (проверено обходом). Зато он вёз покупателю внутреннюю кухню: релизный
  # процесс подписи Windows, аудит сессий, планы фаз, RCA-разборы. Перечислять такие
  # файлы по одному бессмысленно — за 422 коммита список отстанет снова.
  for rel in .superpowers .plans .github .claude \
             docs \
             deploy scripts/tests; do
    if [ -e "$S/$rel" ]; then rm -rf "$S/$rel"; echo "    - удалил $rel/"; fi
  done
  # 1a) СТОРОЖ вместо одного лишь списка — зеркало fetch-vendor.ps1, там же
  #     разобрано почему. Коротко: поимённый список отстаёт МОЛЧА. Он писался
  #     под структуру Nomad на тот день, за 422 коммита завелись .plans/,
  #     .github/, docs/nomad-upgrade-reports/ — и все уехали покупателям, потому
  #     что строки для них никто не дописал. Признак устойчивее имени.
  for d in "$S"/.*; do
    b=$(basename "$d")
    case "$b" in
      .|..|.python-version) continue ;;
    esac
    if [ -d "$d" ]; then rm -rf "$d"; echo "    - удалил по признаку (точка в начале): $b/"; fi
  done
  #     Тот же сторож — по ФАЙЛАМ верхнего уровня. Прежняя редакция смотрела только
  #     каталоги (-type d), и внутренние документы, лежащие файлами, проходили мимо:
  #     PHASE2_SAAS_PLAN.md содержал слово из списка признаков и всё равно уезжал.
  #     Проверка, которая ловит половину случаев, зелёная ровно так же, как настоящая.
  while IFS= read -r f; do
    [ -f "$f" ] || continue
    rm -f "$f"; echo "    - удалил по признаку (внутренний документ): $(basename "$f")"
  done <<EOF
$(find "$S" -maxdepth 1 -type f \
    \( -iname '*_plan*' -o -iname '*plan_*' -o -iname '*_spec*' -o -iname '*spec_*' \
       -o -iname '*internal*' -o -iname '*audit*' -o -iname '*backlog*' -o -iname 'phase[0-9]*' \) \
    2>/dev/null)
EOF
  # 1b) Поимённые внутренние документы, не подпадающие под глобы ниже.
  #     MAC_SIGNING.md — руководство по подписи релиза: несёт юридическое имя владельца
  #     из сертификата Developer ID и Apple Team ID. Покупателю не нужно, а ехало
  #     каждому внутри сборки. Именно это имя ученик и увидел у себя на машине.
  for rel in apps/desktop/MAC_SIGNING.md; do
    if [ -e "$S/$rel" ]; then rm -f "$S/$rel"; echo "    - удалил $rel"; fi
  done
  # 2) Внутренние *report*-отчёты: top-level (PHASE1_*_REPORT.md), docs/, scripts/.
  #    Продуктовые файлы, матчащие глоб (agent/lsp/reporter.py, шаблоны skills/
  #    bug-report.md и т.п.), НЕ трогаем — они часть агента.
  while IFS= read -r f; do
    [ -f "$f" ] || continue
    rm -f "$f"; echo "    - удалил ${f#$S/}"
  done < <(find "$S" -maxdepth 1 -type f -iname '*report*' 2>/dev/null; \
           find "$S/docs" "$S/scripts" -type f -iname '*report*' 2>/dev/null)
  # 3) Файлы с деанон/секрет-паттернами: НЕ нужные установке — удаляем (с логом);
  #    install-critical py/toml — скрабим IP/домен (текстовая замена безопасна и в
  #    комментарии, и в строковом литерале). Токен-паттерн в критическом коде
  #    скрабить нельзя (меняет семантику) → останется до гейта ниже → FATAL.
  while IFS= read -r f; do
    rel="${f#$S/}"
    if nomad_src_is_critical "$rel"; then
      while IFS="$(printf '\t')" read -r sre srep; do
        [ -n "$sre" ] || continue
        HM_RE="$sre" HM_REP="$srep" /usr/bin/perl -pi -e 's/$ENV{HM_RE}/$ENV{HM_REP}/g' "$f"
      done <<EOS
$NOMAD_LEAK_SCRUBS
EOS
      echo "    ~ скраб IP/домена в $rel (install-critical, файл сохранён)"
    else
      rm -f "$f"; removed=$((removed+1)); echo "    - удалил $rel (деанон/секрет-паттерн)"
    fi
  done < <(grep -rIlE "$NOMAD_LEAK_RE" "$S" 2>/dev/null)
  # 4) Жёсткий grep-гейт: после чистки паттернов быть НЕ должно НИГДЕ. Сюда доходит
  #    только несводимое (токен в install-critical коде / непокрытый скраб) → FATAL
  #    с перечислением файлов.
  local LEFT
  LEFT="$(grep -rIlE "$NOMAD_LEAK_RE" "$S" 2>/dev/null || true)"
  if [ -n "$LEFT" ]; then
    echo "[vendor-mac] FATAL: в vendor/nomad-src остались деанон/секрет-паттерны (IP/домен/токены) в файлах:"
    printf '%s\n' "$LEFT" | sed "s|^$S/|  - |"
    echo "[vendor-mac] Вычисти их в репо агента (или расширь экспорт-фильтр) и перезапусти сборку."
    return 1
  fi
  # Санити: структура пакета для `uv tool install` не сломана.
  if [ ! -f "$S/pyproject.toml" ]; then
    echo "[vendor-mac] FATAL: экспорт-фильтр повредил nomad-src (нет pyproject.toml)"; return 1
  fi
  # Файлы, на которые ссылается pyproject (readme=/license-files=), обязаны пережить фильтр —
  # иначе `uv tool install` падает у покупателя на install-time без сигнала в сборке.
  for rel in README.md LICENSE; do
    if grep -q "$rel" "$S/pyproject.toml" 2>/dev/null && [ ! -f "$S/$rel" ]; then
      echo "[vendor-mac] FATAL: экспорт-фильтр удалил $rel, на который ссылается pyproject.toml"; return 1
    fi
  done
  echo "  [nomad-src] фильтр ок (файлов с паттернами удалено: $removed)"
  return 0
}

echo "[vendor-mac] Исходник Nomad → vendor/nomad-src (git archive, БЕЗ .git; vendor-only установка)..."
# Компонент Nomad объявлен? На локальной машине: git archive из HM_NOMAD_AGENT_REPO.
# На GitHub-раннере (нет локального репо): git clone --depth 1 из NOMAD_AGENT_GIT_URL
#   (приватный репо → URL со встроенным токеном, напр. https://x:${TOKEN}@github.com/OWNER/nomad-agent.git).
# nomad-src приватный, в git НЕ коммитится (.gitignore vendor/*). Нет исходника →
# компонент Nomad у пользователя выполнит graceful skip (exit 120) — сборку НЕ валим (WARNING).
if grep -q '"nomad"' "$ROOT/components.json" 2>/dev/null; then
  AGENT_REPO="${HM_NOMAD_AGENT_REPO:-/d/Nomad/hamidun-agent}"   # переехал 30.09.2026 с /c/Vibecode/hamidun-agent
  # ПИН релизной версии агента: дефолт = стабильный тег, НЕ движущийся main (иначе в
  # раздачу утечёт незакоммиченная/недоделанная работа при активной разработке агента).
  # Бамп версии = сменить дефолт здесь (и в fetch-vendor.ps1) или задать env HM_NOMAD_REF.
  # 18.10.2026 пин встал на 638847bf55 — это коммит ДО подъёма версии: в его pyproject.toml 0.18.1,
  # и после установки UI вечно показывал «доступно обновление» до 0.21.7. 01.12.2026 пин поднят
  # на сам коммит релиза 0.21.7 (8b251c6ba6) — держать синхронно с tools/fetch-vendor.ps1.
  # Раннер берёт коммит по SHA из NOMAD_AGENT_GIT_URL: пока коммит не запушен в репозиторий агента,
  # fetch по SHA его не найдёт, и Nomad честно пропустится (ветка ниже), а не подменится чужой версией.
  NOMAD_REF="${HM_NOMAD_REF:-8b251c6ba64137476e96e77de39639eaf69c0afb}"
  GITURL="${NOMAD_AGENT_GIT_URL:-}"
  SRCOUT="$ROOT/vendor/nomad-src"
  # Стейл-манифест дерева не должен пережить перевыкачку (nomad.sh сверяет fail-closed).
  rm -f "$ROOT/vendor/nomad-src.sha256"
  rm -rf "$SRCOUT"; mkdir -p "$SRCOUT"
  if [ -d "$AGENT_REPO/.git" ]; then
    echo "  git archive $NOMAD_REF из локального репо $AGENT_REPO"
    git -C "$AGENT_REPO" archive --format=tar "$NOMAD_REF" | tar -x -C "$SRCOUT"
  elif [ -n "$GITURL" ]; then
    # Пин — КОММИТ, а `git clone -b` принимает только ветку или тег: раньше clone по SHA
    # падал (stderr скрыт), и фолбэк молча клонировал ветку по умолчанию. Mac offline 21.09
    # так получил Nomad 0.18.3 вместо закреплённого 0.18.1. Теперь пин берётся через
    # `fetch <ref>` (GitHub отдаёт коммит по SHA), а недоступный пин НЕ подменяется
    # чужой версией: Nomad пропускается громко.
    echo "  git fetch --depth 1 $NOMAD_REF <NOMAD_AGENT_GIT_URL> (раннер без локального репо)"
    TMPC="$(mktemp -d)"
    if git -C "$TMPC" init -q \
       && git -C "$TMPC" remote add origin "$GITURL" \
       && git -C "$TMPC" fetch -q --depth 1 origin "$NOMAD_REF" \
       && git -C "$TMPC" checkout -q FETCH_HEAD; then
      echo "  ok: Nomad из коммита $(git -C "$TMPC" rev-parse --short HEAD) (пин $NOMAD_REF)"
      (cd "$TMPC" && git archive --format=tar HEAD) | tar -x -C "$SRCOUT"
    else
      echo "  ! [vendor-mac] ПИН Nomad $NOMAD_REF недоступен (NOMAD_AGENT_GIT_URL/токен?) — другую версию НЕ подставляю. Компонент Nomad → graceful skip."
    fi
    rm -rf "$TMPC"
  else
    echo "  ! нет локального репо ($AGENT_REPO) и не задан NOMAD_AGENT_GIT_URL — nomad-src НЕ вшит (компонент Nomad → graceful skip)."
  fi
  if [ -f "$SRCOUT/pyproject.toml" ]; then
    # A11: сборка TUI-бандла (nomad_cli/tui_dist/entry.js), если он не пришёл из локального репо.
    if [ ! -f "$SRCOUT/nomad_cli/tui_dist/entry.js" ] && [ -f "$AGENT_REPO/nomad_cli/tui_dist/entry.js" ]; then
      mkdir -p "$SRCOUT/nomad_cli/tui_dist"
      cp "$AGENT_REPO/nomad_cli/tui_dist/entry.js" "$SRCOUT/nomad_cli/tui_dist/entry.js"
    elif [ ! -f "$SRCOUT/nomad_cli/tui_dist/entry.js" ] && [ -f "$SRCOUT/ui-tui/package.json" ]; then
      (cd "$SRCOUT/ui-tui" && npm install --no-audit --no-fund --ignore-scripts && npm run build && mkdir -p "$SRCOUT/nomad_cli/tui_dist" && cp dist/entry.js "$SRCOUT/nomad_cli/tui_dist/entry.js") \
        || echo "  ! сборка TUI-бандла (ui-tui) не удалась — nomad_cli/tui_dist/entry.js не вшит"
    fi
    # Остатки сборки TUI убираются ВСЕГДА, а не только после удачной сборки. Прежний
    # `&& rm -rf node_modules dist` стоял в конце цепочки, и любой сбой (npm, build, cp)
    # оставлял node_modules с симлинками .bin/* внутри nomad-src: дерево уезжало в dmg и в
    # архив nomad-darwin, а симлинки разводили хеш дерева сборки и установки. Ни
    # `uv tool install`, ни рантайму Nomad эти каталоги не нужны.
    rm -rf "$SRCOUT/ui-tui/node_modules" "$SRCOUT/ui-tui/dist"
    # Экспорт-фильтр + гейт (FATAL внутри при несводимых паттернах), затем манифест
    # дерева: nomad.sh пересчитает hm_tree_sha256 и сверит fail-closed перед установкой.
    nomad_src_sanitize "$SRCOUT" || exit 1
    # Оставшиеся симлинки называем в журнале: hm_tree_sha256 (find -type f) их не считает, а
    # архив nomad-darwin (push-component.py) их не берёт — у lite-установки их не будет вовсе.
    # Пропажа нужного симлинка должна быть видна на сборке, а не у человека.
    HM_SRC_LINKS="$(find "$SRCOUT" -type l 2>/dev/null)"
    if [ -n "$HM_SRC_LINKS" ]; then
      echo "  ! в nomad-src симлинков: $(printf '%s\n' "$HM_SRC_LINKS" | wc -l | tr -d ' ') — в хеш дерева и в lite-архив они не входят (первые 10):"
      printf '%s\n' "$HM_SRC_LINKS" | head -n 10 | sed "s|^$SRCOUT/|    - |"
    fi
    hm_tree_sha256 "$SRCOUT" > "$ROOT/vendor/nomad-src.sha256"
    echo "  ok vendor/nomad-src (pyproject.toml на месте; фильтр пройден; nomad-src.sha256 записан)"
  else
    # Пустое/битое дерево не оставляем: иначе оно уехало бы в dmg как есть.
    rm -rf "$SRCOUT"
    echo "  ! в vendor/nomad-src нет pyproject.toml — дерево убрано, компонент Nomad у пользователя выполнит graceful skip."
  fi
  # Профиль Nomad (plugins/nomad, skills, mcp-servers, desktop UI) → vendor/nomad-profile
  PROF_SRC="${HM_NOMAD_PROFILE_DIR:-/d/Nomad/nomad-overlay/package}"
  PROF_URL="${NOMAD_PROFILE_GIT_URL:-https://github.com/JHamidun/nomad-profile.git}"
  PROFOUT="$ROOT/vendor/nomad-profile"
  rm -f "$ROOT/vendor/nomad-profile.sha256"
  rm -rf "$PROFOUT"
  if [ -d "$PROF_SRC" ] && [ -f "$PROF_SRC/distribution.yaml" ]; then
    echo "[vendor-mac] Профиль Nomad из $PROF_SRC → vendor/nomad-profile..."
    mkdir -p "$PROFOUT"
    # Манифест профиля теперь идёт в checksums.json — неполную копию не заверяем, а убираем.
    if ! cp -R "$PROF_SRC/." "$PROFOUT/"; then
      echo "  ! профиль Nomad скопировался не целиком — НЕ вшиваю"
      rm -rf "$PROFOUT"
    fi
  elif [ -n "$PROF_URL" ]; then
    echo "[vendor-mac] git clone --depth 1 $PROF_URL → vendor/nomad-profile..."
    git clone -q --depth 1 "$PROF_URL" "$PROFOUT" 2>/dev/null || true
    rm -rf "$PROFOUT/.git"
  fi
  if [ -f "$PROFOUT/distribution.yaml" ]; then
    if leak_patterns_load "${HM_LEAK_PATTERNS_FILE:-$ROOT/tools/leak-patterns.local.json}" 2>/dev/null && [ -n "$NOMAD_LEAK_SCRUBS" ]; then
      while IFS= read -r pf; do
        [ -f "$pf" ] || continue
        while IFS="$(printf '\t')" read -r sre srep; do
          [ -n "$sre" ] || continue
          HM_RE="$sre" HM_REP="$srep" /usr/bin/perl -pi -e 's/$ENV{HM_RE}/$ENV{HM_REP}/gi' "$pf"
        done <<EOS
$NOMAD_LEAK_SCRUBS
EOS
      done < <(grep -rIlE "$NOMAD_LEAK_RE" "$PROFOUT" 2>/dev/null || true)
    fi
    hm_tree_sha256 "$PROFOUT" > "$ROOT/vendor/nomad-profile.sha256"
    echo "  ok vendor/nomad-profile (distribution.yaml на месте; nomad-profile.sha256 записан)"
  else
    rm -rf "$PROFOUT"
  fi
else
  echo "  (компонент nomad не объявлен в components.json — пропускаю nomad-src)"
fi

echo "[vendor-mac] checksums.json — SHA-256 всех файлов vendor/apps (целостность/доверие)..."
CHK="$ROOT/vendor/checksums.json"
{
  printf '{\n'
  printf '  "generatedAt": "%s",\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)"
  printf '  "algorithm": "sha256",\n'
  printf '  "files": {\n'
  CHK_FIRST=1
  while IFS= read -r f; do
    [ -f "$f" ] || continue
    [ -s "$f" ] || continue
    CHK_SUM=$(shasum -a 256 "$f" | awk '{print $1}')
    CHK_SIZE=$(wc -c < "$f" | tr -d ' ')
    if [ "$CHK_FIRST" -eq 1 ]; then CHK_FIRST=0; else printf ',\n'; fi
    printf '    "%s": { "sha256": "%s", "bytes": %s }' "$(basename "$f")" "$CHK_SUM" "$CHK_SIZE"
  done < <(
    find "$APPS" -maxdepth 1 -type f
    # Главный бинарь скрепки лежит ВНУТРИ .app — Confirm/verify_artifact ищет по basename,
    # путь не важен (как -Recurse в Windows-манифесте).
    find "$APPS/claude-mascot" -type f -path '*/Contents/MacOS/*' 2>/dev/null
    # Курс-симулятор: архив исполняется Claude Code как скиллы → course.sh делает
    # verify_artifact (fail-closed) — запись обязана быть в манифесте.
    find "$ROOT/vendor/course" -maxdepth 1 -type f 2>/dev/null
    # Nomad: pyproject.toml (точечный пин) + nomad-src.sha256 (манифест ДЕРЕВА —
    # nomad.sh сверяет его сначала против checksums.json, затем пересчитывает
    # hm_tree_sha256 всего дерева). Ключи-basename уникальны в vendor.
    find "$ROOT/vendor/nomad-src" -maxdepth 1 -type f -name 'pyproject.toml' 2>/dev/null
    find "$ROOT/vendor" -maxdepth 1 -type f -name 'nomad-src.sha256' 2>/dev/null
    # Профиль Nomad: манифест его дерева (nomad-profile.sha256, тот же hm_tree_sha256) — туда же.
    # Без записи в checksums.json установке не с чем сверить сам манифест профиля, а запись
    # докачки nomad (gatedFiles архива) не может на него сослаться. Пишется он выше только при
    # целом профиле (distribution.yaml), а стейл удаляется до перевыкачки.
    find "$ROOT/vendor" -maxdepth 1 -type f -name 'nomad-profile.sha256' 2>/dev/null
  )
  printf '\n  }\n}\n'
} > "$CHK"
echo "  файлов захешировано: $(find "$APPS" -type f -size +0c 2>/dev/null | wc -l | tr -d ' ')"

echo "[vendor-mac] Проверка полноты vendor..."
MISSING=""
add_missing() { MISSING="$MISSING
  - $1"; }
chk_file() { [ -s "$1" ] || add_missing "$2"; }
chk_dir() { if [ -z "$(find "$1" -type f -size +0c 2>/dev/null | head -n 1)" ]; then add_missing "$2"; fi; }
chk_file "$APPS/python.pkg"       "apps/python.pkg"
chk_file "$APPS/node.pkg"         "apps/node.pkg"
chk_file "$APPS/cursor.dmg"       "apps/cursor.dmg"
chk_file "$APPS/vscode.zip"       "apps/vscode.zip (рекомендуемый редактор — иначе компонент VS Code пропустится)"
chk_file "$APPS/claude-code-arm64.vsix" "apps/claude-code-arm64.vsix"
chk_file "$APPS/claude-code-x64.vsix"   "apps/claude-code-x64.vsix (Intel — иначе расширение онлайн)"
chk_file "$APPS/git-macos-arm64.tar.gz" "apps/git-macos-arm64.tar.gz (вшитый git — иначе CLT-диалог)"
chk_file "$APPS/git-macos-x64.tar.gz"   "apps/git-macos-x64.tar.gz (Intel — иначе CLT-диалог)"
chk_file "$APPS/uv-macos-arm64.tar.gz"  "apps/uv-macos-arm64.tar.gz (вшитый uv — офлайн, без фолбэка)"
chk_file "$APPS/uv-macos-x64.tar.gz"    "apps/uv-macos-x64.tar.gz (вшитый uv — офлайн, без фолбэка)"
# Handy: онлайн-фолбэка у компонента НЕТ — без dmg под нужную арх handy.sh уходит в
# exit 120. Раньше отсутствие ассета в релизе печаталось одной строкой посреди лога
# сборки и в итоговую сводку не попадало: релиз уезжал, а у половины Mac'ов компонента
# просто не было. Теперь это видно в WARNING «неполный vendor».
chk_file "$APPS/handy-macos-arm64.dmg"  "apps/handy-macos-arm64.dmg (Handy — офлайн, без фолбэка)"
chk_file "$APPS/handy-macos-x64.dmg"    "apps/handy-macos-x64.dmg (Intel — Handy без него не поставится)"
chk_dir "$ROOT/vendor/npm-cache"   "npm-cache/ (нет файлов)"
# Паритет арх В КЕШЕ npm: без архива платформенного пакета офлайн-установка Claude
# Code на этой арх невозможна (см. блок выше). Это ровно та дыра, из-за которой
# «офлайн-издание» на Intel требовало интернета, и никто об этом не знал.
for CCA in arm64 x64; do
  hm_npm_cache_has_tarball "$ROOT/vendor/npm-cache" "claude-code-darwin-$CCA" \
    || add_missing "npm-cache: нет архива @anthropic-ai/claude-code-darwin-$CCA — офлайн-установка Claude Code на Mac $CCA не сработает (уйдёт в онлайн)"
done
chk_dir "$ROOT/vendor/pywheels"    "pywheels/ (нет файлов)"
# Колёса качаются ТОЛЬКО как колёса (S-6): пакет без колеса под эту платформу роняет вызов pip.
# «В каталоге есть хоть один файл» этого не показывает — поэтому провал называем отдельно.
[ -z "$WHEELS_FAIL" ] || add_missing "pywheels/ (скачивание колёс завершилось с ошибкой —$WHEELS_FAIL набор НЕПОЛНЫЙ)"
chk_dir "$ROOT/vendor/config-pack" "config-pack/ (нет файлов)"
# Honest-репорт Intel-паритета wheels (best-effort скачивание x86_64 выше — НЕ гейт,
# но и НЕ молчит): сколько нативных колёс есть и каким пакетам не хватает x64-пары.
echo "[vendor-mac] Intel-паритет wheels: нативных arm64=$ARM64_NATIVE_COUNT, x86_64/universal2=$X64_NATIVE_COUNT, без x64-пары:${X64_NATIVE_MISSING:- нет}"
if [ -n "$X64_NATIVE_MISSING" ]; then
  add_missing "pywheels: нет x86_64-колёс для:$X64_NATIVE_MISSING — офлайн-паритет Intel неполный (pydeps.sh на Intel уйдёт в онлайн-фолбэк по этим пакетам)"
fi
if [ -n "$MISSING" ]; then
  echo ""
  echo "[vendor-mac] WARNING: неполный vendor — отсутствуют/пустые артефакты:$MISSING"
  echo "[vendor-mac] Установка на этих компонентах уйдёт в онлайн-фолбэк или упадёт."
else
  echo "[vendor-mac] OK: все ключевые артефакты на месте."
fi

# Claude Code: «архив под арх есть» мало — нужна ПАРА одной версии. claude.sh ставит
# офлайн ровно ту версию, для которой в кеше лежат и основной пакет, и платформенный
# под эту арх (hm_claude_offline_version). Живой случай 23.09.2026: в кеше архивы
# 2.1.197, а latest в метаданных 2.1.278 — на Intel ENOTCACHED, установка ушла в
# интернет и без VPN повисла. Кеш этого же каталога едет и в lite-компонент
# claude/darwin, поэтому валим сборку здесь, а не человека потом.
CC_OFF_ARM="$(hm_claude_offline_version "$ROOT/vendor/npm-cache" arm64)"
CC_OFF_X64="$(hm_claude_offline_version "$ROOT/vendor/npm-cache" x64)"
if [ -z "$CC_OFF_ARM" ] || [ "$CC_OFF_ARM" != "$CC_OFF_X64" ] \
   || { [ -n "${CC_VER:-}" ] && [ "$CC_OFF_ARM" != "$CC_VER" ]; }; then
  echo "[vendor-mac] FATAL: npm-cache Claude Code неполный: пара для arm64=${CC_OFF_ARM:-нет}, для x64=${CC_OFF_X64:-нет}, основной пакет ${CC_VER:-не определён}."
  echo "  Нужны архивы @anthropic-ai/claude-code и claude-code-darwin-arm64/-x64 ОДНОЙ версии — перезапусти tools/fetch-vendor-mac.sh."
  exit 1
fi
echo "[vendor-mac] OK: npm-cache Claude Code $CC_OFF_ARM — основной пакет и оба платформенных одной версии."

# Курсовое издание: архив симулятора ОБЯЗАН быть в vendor/course — без него компонент
# «Курс интенсива» падает у КАЖДОГО покупателя. Валим сборку сразу, а не пользователя.
# (Архив трекается в git — см. исключение !vendor/course/ в .gitignore.)
if grep -q '"course"' "$ROOT/components.json" 2>/dev/null; then
  if [ ! -s "$ROOT/vendor/course/vibecoding-course.zip" ]; then
    echo "[vendor-mac] FATAL: нет vendor/course/vibecoding-course.zip — курс-симулятор покупательского издания не попадёт в сборку."
    exit 1
  fi
  echo "[vendor-mac] OK: курс-симулятор на месте (vendor/course/vibecoding-course.zip)."
fi

# uv: вшитый ОФЛАЙН-компонент БЕЗ онлайн-фолбэка (uv.sh ставит только из vendor).
# Если компонент «uv» объявлен в components.json — оба арх-архива обязаны лежать в
# vendor И быть ВАЛИДНЫМИ (P1 Codex: не size-only — tar читается И содержит uv+uvx,
# иначе прерванный fetch протащил бы битый архив). Валим сборку сразу, а не пользователя.
if grep -q '"uv"' "$ROOT/components.json" 2>/dev/null; then
  for UVA in arm64 x64; do
    if [ ! -s "$APPS/uv-macos-$UVA.tar.gz" ]; then
      echo "[vendor-mac] FATAL: нет vendor/apps/uv-macos-$UVA.tar.gz — компонент uv (вшитый, офлайн) не попадёт в сборку. Проверь скачивание с github.com/astral-sh/uv или убери компонент uv из components.json."
      exit 1
    fi
    if ! uv_tarball_valid "$APPS/uv-macos-$UVA.tar.gz"; then
      echo "[vendor-mac] FATAL: vendor/apps/uv-macos-$UVA.tar.gz битый/неполный (tar не читается ИЛИ нет обоих uv+uvx). Удали его и перезапусти fetch-vendor-mac."
      exit 1
    fi
  done
  echo "[vendor-mac] OK: uv на месте и валиден (uv-macos-arm64.tar.gz + uv-macos-x64.tar.gz, оба содержат uv+uvx)."
fi

# Скрепка: если компонент «mascot» объявлен в components.json — .app ОБЯЗАНА лежать в
# vendor целой, подписанной нашим Team ID и нотаризованной (FATAL, как в Windows
# fetch-vendor.ps1). Транзиентный сетевой сбой честно валит mac-сборку, а не отгружает
# dmg с нерабочим компонентом: mascot.sh у пользователя всё равно делает hard exit 1
# без валидной .app — «пропуска компонента» при установке НЕ существует.
MASCOT_TEAM_ID="3VN93XA9DY"
mascot_fatal() {
  echo "[vendor-mac] FATAL: Скрепка: $1 — задай HM_MASCOT_MAC_URL или убери компонент mascot из components.json."
  exit 1
}
# Гейт по СТРУКТУРЕ components.json (как его читает renderer), не по подстроке:
# случайная строка "mascot" в описании не должна валить билд, а реально объявленный
# компонент — обязан ловиться.
if "$PY" -c '
import json, sys
try:
    with open(sys.argv[1], encoding="utf-8") as f:
        d = json.load(f)
except Exception:
    sys.exit(1)
ok = any(c.get("id") == "mascot"
         for g in d.get("groups", [])
         for c in g.get("components", []))
sys.exit(0 if ok else 1)
' "$ROOT/components.json" 2>/dev/null; then
  GATE_APP="$(find "$APPS/claude-mascot" -maxdepth 1 -type d -name '*.app' 2>/dev/null | head -n1)"
  if [ -z "$GATE_APP" ] || [ ! -d "$GATE_APP" ]; then
    mascot_fatal "нет vendor/apps/claude-mascot/*.app (не скачалась)"
  fi
  # Главный бинарь — ИМЕННО CFBundleExecutable из Info.plist, не «первый файл в
  # Contents/MacOS»: sha256-пин обязан указывать на реально запускаемый бинарь.
  GATE_PLIST="$GATE_APP/Contents/Info.plist"
  if [ ! -f "$GATE_PLIST" ]; then
    mascot_fatal "в .app нет Contents/Info.plist"
  fi
  GATE_BIN=""
  if [ -x /usr/libexec/PlistBuddy ]; then
    GATE_BIN="$(/usr/libexec/PlistBuddy -c "Print :CFBundleExecutable" "$GATE_PLIST" 2>/dev/null || true)"
  fi
  if [ -z "$GATE_BIN" ]; then
    GATE_BIN="$(defaults read "$GATE_APP/Contents/Info" CFBundleExecutable 2>/dev/null || true)"
  fi
  if [ -z "$GATE_BIN" ]; then
    mascot_fatal "в Info.plist нет ключа CFBundleExecutable"
  fi
  GATE_BIN_PATH="$GATE_APP/Contents/MacOS/$GATE_BIN"
  if [ ! -f "$GATE_BIN_PATH" ] || [ ! -x "$GATE_BIN_PATH" ]; then
    mascot_fatal "главный бинарь из CFBundleExecutable не найден или не исполняем (Contents/MacOS/$GATE_BIN)"
  fi
  if ! file "$GATE_BIN_PATH" 2>/dev/null | grep -q "Mach-O"; then
    mascot_fatal "главный бинарь не является Mach-O (Contents/MacOS/$GATE_BIN)"
  fi
  # UNIVERSAL: главный бинарь ОБЯЗАН содержать оба слайса (arm64 + x86_64) — иначе на Intel
  # скрепка не запустится. lipo -archs на раннере есть; отсутствие любого слайса = FATAL.
  if command -v lipo >/dev/null 2>&1; then
    GATE_ARCHS="$(lipo -archs "$GATE_BIN_PATH" 2>/dev/null || echo '')"
    echo "$GATE_ARCHS" | grep -q arm64  || mascot_fatal "нет arm64-слайса в скрепке (lipo: '${GATE_ARCHS:-нет}')"
    echo "$GATE_ARCHS" | grep -q x86_64 || mascot_fatal "нет x86_64-слайса в скрепке — не universal (lipo: '${GATE_ARCHS:-нет}'); пересобери claude-mascot-macos-ci с universal2"
  fi
  # Подпись цела (codesign проверяет ТОЛЬКО подпись — нотаризацию подтверждаем отдельно ниже).
  if ! codesign --verify --deep --strict "$GATE_APP" >/dev/null 2>&1; then
    mascot_fatal "подпись .app не прошла codesign --verify --deep --strict"
  fi
  # Пин издателя: TeamID сравниваем ТОЧНО (извлекаем значение), не подстрокой —
  # grep -q поймал бы и TeamIdentifier=${MASCOT_TEAM_ID}EVIL.
  GATE_TEAM="$(codesign -dv --verbose=4 "$GATE_APP" 2>&1 | sed -n 's/^TeamIdentifier=//p' | head -n1)"
  if [ "$GATE_TEAM" != "$MASCOT_TEAM_ID" ]; then
    mascot_fatal "TeamIdentifier='${GATE_TEAM:-нет}' не равен $MASCOT_TEAM_ID (подписано чужим Developer ID)"
  fi
  # Нотаризация: staple-тикет (офлайн) или вердикт Gatekeeper (spctl). На раннере есть оба.
  MASCOT_NOTAR_OK=0
  if command -v xcrun >/dev/null 2>&1 && xcrun stapler validate "$GATE_APP" >/dev/null 2>&1; then MASCOT_NOTAR_OK=1; fi
  if [ "$MASCOT_NOTAR_OK" = "0" ] && command -v spctl >/dev/null 2>&1 && spctl --assess --type execute -vv "$GATE_APP" >/dev/null 2>&1; then MASCOT_NOTAR_OK=1; fi
  if [ "$MASCOT_NOTAR_OK" != "1" ]; then
    mascot_fatal "нотаризация не подтверждена (stapler validate и spctl --assess оба не прошли)"
  fi
  # Целостность на установке: главный бинарь обязан быть в манифесте checksums.json.
  if ! grep -Fq "\"$GATE_BIN\":" "$CHK" 2>/dev/null; then
    mascot_fatal "в checksums.json нет записи для '$GATE_BIN'"
  fi
  echo "[vendor-mac] OK: скрепка на месте ($(basename "$GATE_APP") — подпись Developer ID $MASCOT_TEAM_ID + нотаризация подтверждены)."
fi

# Маркер издания: offlineEdition=true пишем ТОЛЬКО если completeness-проверка выше прошла
# без пропусков ($MISSING пуст). Неполный vendor → честно offlineEdition=false (сбрасываем
# и возможный true от прошлого прогона): установка работает в online/lite-режиме, а не даёт
# ложную офлайн-гарантию (git.sh без git-tar ушёл бы в 'xcode-select --install' — диалог
# Apple CLT). Сборку НЕ валим (WARNING, не exit 1). main.js по true жёстко блокирует запуск
# офлайн-издания без vendor (translocation/оторванный sibling); онлайн/lite-издание лишь
# мягко предупреждает. Текстовая вставка (perl, слёрп -0777, первое вхождение) — сохраняет
# формат/комментарии.
OFFLINE_VAL=true
if [ -n "$MISSING" ]; then
  OFFLINE_VAL=false
  echo "[vendor-mac] WARNING: vendor неполон — offlineEdition=false (издание НЕ заявляется офлайн-полным). Недостающее:$MISSING"
fi
echo "[vendor-mac] config.json: offlineEdition=$OFFLINE_VAL..."
CFG="$ROOT/config.json"
if [ -f "$CFG" ]; then
  if grep -q '"offlineEdition"' "$CFG"; then
    /usr/bin/perl -0777 -pi -e 's/"offlineEdition"\s*:\s*(?:true|false)/"offlineEdition": '"$OFFLINE_VAL"'/' "$CFG"
  else
    /usr/bin/perl -0777 -pi -e 's/\{/\{\n  "offlineEdition": '"$OFFLINE_VAL"',/' "$CFG"
  fi
  echo "  ok config.json offlineEdition=$OFFLINE_VAL"
else
  echo "  ! config.json не найден ($CFG) — offlineEdition не записан"
fi

echo "[vendor-mac] ГОТОВО: vendor = $(du -sh "$ROOT/vendor" 2>/dev/null | cut -f1)"
