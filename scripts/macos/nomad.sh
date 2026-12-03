#!/usr/bin/env bash
# Nomad Agent — macOS (Python CLI via uv)
# Nomad и Hermes — РАЗНЫЕ агенты, и этот скрипт держит их врозь:
#   • каталог Nomad — NOMAD_HOME, иначе ~/.nomad (там его читает сам Nomad). Каталог Hermes (~/.hermes) скрипт не
#     читает и не пишет, переменную HERMES_HOME не смотрит;
#   • команды Nomad — только nmd, nomad-agent, nomad-acp. Имя hermes принадлежит Hermes: ярлык ~/.local/bin/hermes,
#     ведущий в Nomad (его клали старые установки Nomad), переименовывается в сторону;
#   • порт API-сервера Nomad в его config.yaml — 8652 (у Hermes 8642); дашборд — 9120 (у Hermes 9119): команда
#     ~/.local/bin/nmd становится запускалкой, которая к «nmd dashboard» без порта дописывает --port 9120 и снимает
#     унаследованную переменную HERMES_HOME — без неё Nomad берёт свой каталог, а не каталог Hermes;
#   • из пакета, который ставит uv, убрана команда hermes (в копии pyproject.toml, после сверки дерева): uv не создаёт
#     её ни в ~/.local/bin, ни в своём каталоге команд (UV_TOOL_BIN_DIR);
#   • каталог Nomad проверяется ФИЗИЧЕСКИ: он сам и папки на пути к нему не могут быть ссылками, и он не может вести
#     в каталог Hermes (или содержать его) — иначе брендинг и ключ Nomad легли бы в чужой каталог.
# HM_TEST_SANDBOX=1 — HOME обязан лежать внутри HM_SANDBOX_DIR: настоящий профиль в тестах не трогается.
set -euo pipefail
DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"; source "$DIR/_lib.sh"
export PATH="/usr/local/bin:/opt/homebrew/bin:$HOME/.local/bin:$HOME/.cargo/bin:$PATH"
DRY="${HM_DRY_RUN:-}"

if [ "${HM_TEST_SANDBOX:-}" = "1" ]; then
  # Сверка по физическим путям (cd -P / pwd -P): «<песочница>/../чужое» и разная запись одного пути не пройдут.
  SBX_REAL=""; HOME_REAL=""
  if [ -n "${HM_SANDBOX_DIR:-}" ]; then SBX_REAL="$(cd "$HM_SANDBOX_DIR" 2>/dev/null && pwd -P || true)"; fi
  HOME_REAL="$(cd "$HOME" 2>/dev/null && pwd -P || true)"
  case "$HOME_REAL/" in
    "${SBX_REAL:-/nonexistent-hm-sandbox}"/*) : ;;
    *) echo "ОШИБКА: тестовый режим (HM_TEST_SANDBOX=1) разрешён только с HOME внутри HM_SANDBOX_DIR — настоящий профиль не трогаю."; exit 1 ;;
  esac
fi

# Имя hermes принадлежит другому агенту. Старые установки Nomad клали рядом с nmd ярлык hermes, ведущий в Nomad:
# человек набирал hermes — и получал Nomad (а пак навыков для Hermes ставился мимо). Такой ярлык переименовываем
# (не удаляем). Опознаём строго: ссылка на nomad-agent / nmd либо файл, в начале которого прописан nomad-agent или
# nomad_cli. Чужой hermes (настоящий Hermes, наша команда с меткой hm-managed) не трогаем.
# Каталоги, куда uv кладёт команды: ~/.local/bin, каталог команд uv (nomad_uv_bin_dir — тот же порядок, что у uv) и
# заданные переменными UV_TOOL_BIN_DIR / XDG_BIN_HOME.
nomad_hermes_alias_aside() {
  local d="" seen=""
  for d in "$HOME/.local/bin" "${NOMAD_UV_BIN:-}" "${UV_TOOL_BIN_DIR:-}" "${XDG_BIN_HOME:-}"; do
    if [ -z "$d" ]; then continue; fi
    d="${d%/}"
    case ":$seen:" in *":$d:"*) continue ;; esac
    seen="$seen:$d"
    nomad_hermes_alias_aside_in "$d"
  done
  return 0
}
nomad_hermes_alias_aside_in() {
  local p="$1/hermes" t="" is_nomad=0 bak=""
  if [ ! -e "$p" ] && [ ! -L "$p" ]; then return 0; fi
  if [ -L "$p" ]; then
    t="$(readlink "$p" 2>/dev/null || true)"
    case "$t" in *nomad-agent*|*/nmd|nmd) is_nomad=1 ;; esac
  elif [ -f "$p" ]; then
    t="$(head -c 4096 "$p" 2>/dev/null | LC_ALL=C tr -d '\000' || true)"
    case "$t" in
      *"hm-managed: hermes"*) is_nomad=0 ;;
      *nomad-agent*|*nomad_cli*) is_nomad=1 ;;
    esac
  fi
  if [ "$is_nomad" != "1" ]; then return 0; fi
  bak="$p.nomad-alias-$(date +%Y%m%d-%H%M%S).bak"
  if mv "$p" "$bak" 2>/dev/null; then
    echo "  Ярлык hermes в $1 вёл в Nomad — переименован в $(basename "$bak"): имя hermes принадлежит агенту Hermes, Nomad запускается командой nmd."
  else
    echo "  [warn] ярлык $p, ведущий в Nomad, не переименован — убери его сам, чтобы команда hermes не запускала Nomad."
  fi
  return 0
}

# Признак установленного Nomad — НЕПУСТОЙ ИСПОЛНЯЕМЫЙ ФАЙЛ команды (у ссылки — её цели): каталог, висячая ссылка и пустой
# файл (0 байт — оборванная запись) им не являются. Тот же признак у Electron (src/main.js): иначе экран показывал бы
# «Nomad не установлен», а установщик отвечал бы «уже стоит, пропускаю» — и поставить его было бы нечем.
nomad_runnable() { [ -f "$1" ] && [ -s "$1" ] && [ -x "$1" ]; }

# Каталог команд uv и каталог его тулов — тем же порядком, что у самого uv (uv-dirs: user_executable_directory и каталог
# состояния): команды — UV_TOOL_BIN_DIR, иначе XDG_BIN_HOME, иначе $XDG_DATA_HOME/../bin, иначе ~/.local/bin; тулы —
# UV_TOOL_DIR (относительный — от рабочего каталога, как у uv), иначе $XDG_DATA_HOME/uv/tools, иначе
# ~/.local/share/uv/tools. Неполный путь в XDG-переменных uv не берёт — не берём и мы.
nomad_uv_bin_dir() {
  local d=""
  for d in "${UV_TOOL_BIN_DIR:-}" "${XDG_BIN_HOME:-}" "${XDG_DATA_HOME:+${XDG_DATA_HOME%/}/../bin}"; do
    case "$d" in /*) printf '%s' "${d%/}"; return 0 ;; esac
  done
  printf '%s' "$HOME/.local/bin"
}
nomad_uv_tool_dir() {
  case "${UV_TOOL_DIR:-}" in
    "") : ;;
    /*) printf '%s' "${UV_TOOL_DIR%/}"; return 0 ;;
    *) printf '%s' "$PWD/${UV_TOOL_DIR%/}"; return 0 ;;
  esac
  case "${XDG_DATA_HOME:-}" in /*) printf '%s' "${XDG_DATA_HOME%/}/uv/tools"; return 0 ;; esac
  printf '%s' "$HOME/.local/share/uv/tools"
}
NOMAD_UV_BIN="$(nomad_uv_bin_dir)"
NOMAD_UV_TOOLS="$(nomad_uv_tool_dir)"

# Первая ссылка (symlink) на пути $2 ниже корня $1: проверяются все папки между корнем и путём и сам путь.
# Пусто — ссылок нет. Сам корень не проверяется (домашний каталог на другом томе — законная настройка).
nomad_link_below() {
  local root="${1%/}" rest="" cur="" part=""
  case "$2/" in
    "$root"/*) : ;;
    *) if [ -L "$2" ]; then printf '%s' "$2"; fi; return 0 ;;
  esac
  rest="${2#"$root"}"; rest="${rest#/}"; cur="$root"
  while [ -n "$rest" ]; do
    part="${rest%%/*}"
    if [ "$part" = "$rest" ]; then rest=""; else rest="${rest#*/}"; fi
    if [ -z "$part" ]; then continue; fi
    cur="$cur/$part"
    if [ -L "$cur" ]; then printf '%s' "$cur"; return 0; fi
  done
  return 0
}

# Физический путь: ближайший существующий каталог раскрывается (cd -P / pwd -P, все ссылки на пути), несуществующий
# хвост дописывается как есть. Пусто — раскрыть не удалось.
nomad_phys_path() {
  local p="${1%/}" tail="" real=""
  while [ -n "$p" ] && [ "$p" != "/" ] && [ ! -d "$p" ]; do
    tail="/$(basename "$p")$tail"
    p="$(dirname "$p")"
  done
  # cd -P: «..» раскрывается после ссылок, как у самой системы (cd без -P свернул бы «ссылка/..» по тексту).
  real="$(cd -P "${p:-/}" 2>/dev/null && pwd -P || true)"
  if [ -z "$real" ]; then return 0; fi
  if [ "$real" = "/" ]; then real=""; fi
  printf '%s%s' "$real" "$tail"
  return 0
}

# На месте какого-либо пути из дерева $1 в приёмнике $2 стоит ссылка? Печатает первую найденную (пусто — нет):
# cp -R пишет сквозь ссылку в приёмнике, и файлы профиля легли бы в чужой каталог.
nomad_dest_link() {
  local rel=""
  ( cd "$1" 2>/dev/null && find . -mindepth 1 -print ) | sed 's|^\./||' | while IFS= read -r rel; do
    if [ -L "$2/$rel" ]; then printf '%s' "$2/$rel"; break; fi
  done
  return 0
}

# Запускалка nmd. uv кладёт в СВОЙ каталог команд (nomad_uv_bin_dir: UV_TOOL_BIN_DIR, XDG_BIN_HOME, $XDG_DATA_HOME/../bin
# или ~/.local/bin) ссылку nmd → <каталог тулов uv>/nomad-agent/bin/nmd; на её место встаёт маленький сценарий, который
# запускает ту же программу, но (1) без унаследованной HERMES_HOME — с ней Nomad (когда свой NOMAD_HOME не задан)
# работал бы в каталоге Hermes, и (2) с --port 9120 для «nmd dashboard» без порта (у Hermes остаётся 9119); явный порт
# (--port / -p) и «nmd dashboard register» идут как есть. Раньше заменялась только ссылка в ~/.local/bin: при своём
# каталоге команд uv обе защиты пропадали. Обычный файл nmd (копия команды вместо ссылки) заменяется так же, если он совпадает
# с командой в каталоге тула или это исполняемая точка входа nomad_cli — запускалка тогда ведёт прямо туда, ничего не переименовывая. Программа, в
# которую ведёт запускалка, — непустой исполняемый обычный файл ФИЗИЧЕСКИ внутри тула nomad-agent (все ссылки на пути
# раскрыты): ссылка или копия, ведущая мимо тула, — не наша и остаётся как есть. Сам Nomad и каталог тула не трогаются.
nomad_install_launcher() {
  local tool="" bin="" seen=""
  tool="$(nomad_phys_path "$NOMAD_UV_TOOLS/nomad-agent")"
  for bin in "$NOMAD_UV_BIN" "$HOME/.local/bin"; do
    case ":$seen:" in *":$bin:"*) continue ;; esac
    seen="$seen:$bin"
    nomad_wrap_nmd "$bin" "$tool"
  done
  return 0
}
# Запускалка на месте $1/nmd; $2 — физический путь тула nomad-agent.
nomad_wrap_nmd() {
  local bin="$1" tool="$2" shim="$1/nmd" target="" dir="" tmp=""
  if [ -n "$tool" ] && [ "$bin" -ef "$tool/bin" ]; then return 0; fi
  if [ -L "$shim" ]; then
    target="$(readlink "$shim" 2>/dev/null || true)"
    case "$target" in
      "") return 0 ;;
      /*) : ;;
      *) target="$bin/$target" ;;
    esac
  elif [ -f "$shim" ]; then
    if [ -z "$tool" ] || ! nomad_runnable "$shim" || {
      ! cmp -s "$shim" "$tool/bin/nmd" && ! LC_ALL=C grep -Eq '(^|[^[:alnum:]_])nomad_cli([^[:alnum:]_]|$)' "$shim"
    }; then
      echo "  [warn] запускалка nmd не создана: $shim — не распознана команда uv для nomad-agent, не трогаю. Дашборд Nomad запускай так: nmd dashboard --port 9120"
      return 0
    fi
    target="$tool/bin/nmd"
  else
    return 0
  fi
  if ! nomad_runnable "$target"; then return 0; fi
  dir="$(cd -P "$(dirname "$target")" 2>/dev/null && pwd -P || true)"
  if [ -z "$dir" ]; then return 0; fi
  target="$dir/$(basename "$target")"
  # Без побега по ссылкам: сама программа — не ещё одна ссылка и лежит физически внутри тула nomad-agent.
  case "$target" in
    "$tool"/*) if [ -n "$tool" ] && [ ! -L "$target" ]; then :; else target=""; fi ;;
    *) target="" ;;
  esac
  if [ -z "$target" ]; then
    echo "  [warn] запускалка nmd не создана: $shim ведёт мимо тула nomad-agent ($tool), не трогаю. Дашборд Nomad запускай так: nmd dashboard --port 9120"
    return 0
  fi
  # Новый файл — mktemp (создаётся заново, на занятом имени — отказ), затем перенос на место nmd.
  tmp="$(mktemp "$bin/.nmd.hm-new.XXXXXX" 2>/dev/null)" || tmp=""
  if [ -z "$tmp" ]; then
    echo "  [warn] запускалка nmd не создана (не удалось создать файл в $bin) — дашборд Nomad запускай так: nmd dashboard --port 9120"
    return 0
  fi
  {
    echo '#!/bin/sh'
    echo '# Nomad launcher (Hamidun Setup, AI DriverPack). hm-managed: nomad'
    echo '# Nomad and Hermes are different agents: Nomad must not inherit the Hermes home (HERMES_HOME),'
    echo '# and its dashboard stays off the Hermes port 9119 (nmd dashboard without a port uses 9120).'
    echo 'unset HERMES_HOME'
    echo "real=$(shell_quote_arg "$target")"
    echo 'if [ "${1:-}" = "dashboard" ]; then'
    echo '  add=1'
    echo '  for a in "$@"; do'
    echo '    case "$a" in -p*|-P*|--p*|register) add=0 ;; esac'
    echo '  done'
    echo '  if [ "$add" = "1" ]; then exec "$real" "$@" --port 9120; fi'
    echo 'fi'
    echo 'exec "$real" "$@"'
  } > "$tmp" 2>/dev/null || { rm -f "$tmp" 2>/dev/null || true; return 0; }
  # mv на имя, которое ведёт в каталог, положил бы файл ВНУТРЬ каталога, а не на место nmd.
  if [ ! -d "$shim" ] && chmod 755 "$tmp" 2>/dev/null && mv -f "$tmp" "$shim" 2>/dev/null; then
    echo "  Запускалка nmd ($shim): «nmd dashboard» без порта открывается на 9120 (у Hermes 9119), а переменная HERMES_HOME от Hermes до Nomad не доходит."
  else
    rm -f "$tmp" 2>/dev/null || true
    echo "  [warn] запускалка nmd не создана — дашборд Nomad запускай так: nmd dashboard --port 9120"
  fi
  return 0
}

# Порт API-сервера в СУЩЕСТВУЮЩИЙ раздел platforms: — тот же разбор, что injectApiPort в src/nomad-key.js и
# Add-HmNomadApiPort в scripts/windows/nomad.ps1. Блочная запись — недостающее api_server → extra → port вписывается
# строками; запись в фигурных скобках (platforms: {telegram: {...}}, в том числе на нескольких строках) дополняется
# внутри скобок: {api_server: {extra: {port: 8652}}, telegram: …} — ключи и значения человека остаются байт в байт
# (раньше такая запись оставалась как есть, и Nomad молча садился на 8642). Новый текст — в stdout. Код: 0 — порт
# вписан; 3 — значение, куда порт не вписать (строка, список, якорь, запись не разобралась); 4 — порт человек задал
# сам; 5 — раздела нет. При кодах 3–5 вывод пуст.
nomad_api_port_inject() {
  awk '
    function bare(i,  s) { s = L[i]; sub(/\r$/, "", s); return s }
    function blank(i) { return (bare(i) ~ /^[ \t]*(#.*)?$/) }
    function indent(i,  s) { s = bare(i); match(s, /^ */); return RLENGTH }
    function sp(n,  s) { s = ""; while (n-- > 0) s = s " "; return s }
    function kind(rest,  v) {
      v = rest
      if (v ~ /^#/) v = ""; else sub(/[ \t]#.*$/, "", v)
      gsub(/^[ \t]+|[ \t]+$/, "", v)
      if (v == "") return ""
      if (v ~ /^(\{[ \t]*\}|~|[Nn][Uu][Ll][Ll])$/) return "empty"
      if (substr(v, 1, 1) == "{") return "flow"
      return "inline"
    }
    # Значение блочного ключа на следующей строке: «{» — запись в скобках, «[» или «- » — список.
    function nextkind(i,  s) {
      s = bare(i); sub(/^[ \t]+/, "", s)
      if (substr(s, 1, 1) == "{") return "flow"
      if (substr(s, 1, 1) == "[" || s ~ /^-([ \t]|$)/) return "inline"
      return ""
    }
    function keyre(name) { return "^(" name "|\"" name "\"|\047" name "\047)[ \t]*:" }
    function haskey(i, level, name) { return (!blank(i) && indent(i) == level && substr(bare(i), level + 1) ~ keyre(name)) }
    function keyrest(i, level, name,  t) { t = substr(bare(i), level + 1); sub(keyre(name), "", t); return t }
    function firstreal(from, to,  i) { for (i = from; i < to; i++) if (!blank(i)) return i; return 0 }
    function sectionend(from, to, level,  i) { for (i = from; i < to; i++) if (!blank(i) && indent(i) <= level) return i; return to }
    function findkey(from, to, level, name,  i) { for (i = from; i < to; i++) if (haskey(i, level, name)) return i; return 0 }
    # Колонка «{» значения на строке ключа (rest — текст строки после двоеточия).
    function brace(i, rest) { return length(bare(i)) - length(rest) + index(rest, "{") }
    # --- Запись в скобках: текст T (длина TN) с той строки, где она начинается; индексы с 1, 0 — «не разобралось».
    function ws(c) { return (c == " " || c == "\t" || c == "\r" || c == "\n") }
    function ch(i) { return (i >= 1 && i <= TN) ? substr(T, i, 1) : "" }
    function fskip(i) {
      while (1) {
        while (i <= TN && ws(ch(i))) i++
        if (i <= TN && ch(i) == "#" && (i == 1 || ws(ch(i - 1)))) { while (i <= TN && ch(i) != "\n") i++; continue }
        return i
      }
    }
    function fquoted(i,  q, j) {
      q = ch(i)
      for (j = i + 1; j <= TN; j++) {
        if (q == "\"" && ch(j) == "\\") { j++; continue }
        if (ch(j) == q) {
          if (q == "\047" && ch(j + 1) == "\047") { j++; continue }
          return j + 1
        }
      }
      return 0
    }
    function fnested(i,  want, j, c, q, endpos) {
      want = ""
      for (j = i; j <= TN; j++) {
        c = ch(j)
        if (c == "\"" || c == "\047") { q = fquoted(j); if (q == 0) return 0; j = q - 1; continue }
        if (c == "#" && ws(ch(j - 1))) { while (j <= TN && ch(j) != "\n") j++; continue }
        if (c == "{") want = want "}"
        else if (c == "[") want = want "]"
        else if (c == "}" || c == "]") {
          if (want == "" || substr(want, length(want), 1) != c) return 0
          want = substr(want, 1, length(want) - 1)
          if (want == "") return j + 1
        } else if (c == "&" || c == "!") {
          while (j < TN && !ws(ch(j + 1)) && !index(",{}[]", ch(j + 1))) j++
        } else if (!ws(c) && c != "," && c != ":") {
          endpos = fplain(j)
          if (endpos > j) j = endpos - 1
        }
      }
      return 0
    }
    function fplain(i,  j, c, d) {
      j = i
      while (j <= TN) {
        c = ch(j)
        if (index(",{}[]", c) > 0) break
        if (c == ":") { d = ch(j + 1); if (d == "" || ws(d) || index(",{}[]", d) > 0) break }
        if (c == "#" && j > i && ws(ch(j - 1))) break
        j++
      }
      while (j > i && ws(ch(j - 1))) j--
      return j
    }
    # Ключи верхнего уровня записи с «{» в позиции open: FK[k] ключ, FKE[k] конец ключа, FC[k] двоеточие (0 — ключ без
    # значения), FVS[k] / FVE[k] — значение. 1 — разобрано, 0 — нет (якорь, тег, сложный ключ, скобки не сходятся).
    function fscan(open,  i, c, ke, key, colon, vs, ve) {
      FN = 0
      if (ch(open) != "{") return 0
      i = fskip(open + 1)
      while (1) {
        if (i > TN) return 0
        c = ch(i)
        if (c == "}") return 1
        if (index("{[]&*!?|>,:%@`", c) > 0) return 0
        if (c == "\"" || c == "\047") { ke = fquoted(i); if (ke == 0) return 0; key = substr(T, i + 1, ke - i - 2) }
        else { ke = fplain(i); if (ke == i) return 0; key = substr(T, i, ke - i) }
        i = fskip(ke)
        colon = 0; vs = 0; ve = 0
        if (ch(i) == ":") {
          colon = i
          i = fskip(i + 1)
          vs = i
          c = ch(i)
          if (c == "," || c == "}") ve = i
          else {
            if (c == "" || index("&*!|>%@`", c) > 0) return 0
            if (c == "{" || c == "[") ve = fnested(i)
            else if (c == "\"" || c == "\047") ve = fquoted(i)
            else ve = fplain(i)
            if (ve <= i) return 0
          }
          i = fskip(ve)
        }
        FN++; FK[FN] = key; FKE[FN] = ke; FC[FN] = colon; FVS[FN] = vs; FVE[FN] = ve
        c = ch(i)
        if (c == ",") { i = fskip(i + 1); continue }
        if (c == "}") return 1
        return 0
      }
    }
    function fsnip(path, from,  parts, cnt, s, k) {
      cnt = split(path, parts, " ")
      s = parts[cnt] ": 8652"
      for (k = cnt - 1; k >= from; k--) s = parts[k] ": {" s "}"
      return s
    }
    # Дописать в запись с «{» в позиции open ключи path (через пробел, начиная с номера from) → port: 8652. Код: 0 —
    # дописано (T изменён), 4 — порт уже задан, 3 — не запись в скобках либо не разобралась.
    function fensure(open, path, from,  parts, cnt, k, hit, ke, colon, vs, ve, v, inner, lead, sep) {
      if (!fscan(open)) return 3
      cnt = split(path, parts, " ")
      hit = 0
      for (k = 1; k <= FN; k++) if (FK[k] == parts[from]) { hit = k; break }
      if (!hit) {
        sep = ""
        if (FN > 0) sep = (ch(open + 1) == "\n" || ch(open + 1) == "\r") ? "," : ", "
        T = substr(T, 1, open) fsnip(path, from) sep substr(T, open + 1); TN = length(T)
        return 0
      }
      if (from == cnt) return 4
      ke = FKE[hit]; colon = FC[hit]; vs = FVS[hit]; ve = FVE[hit]
      inner = "{" fsnip(path, from + 1) "}"
      if (colon == 0) { T = substr(T, 1, ke - 1) ": " inner substr(T, ke); TN = length(T); return 0 }
      v = substr(T, vs, ve - vs)
      if (v == "" || v == "~" || v ~ /^[Nn][Uu][Ll][Ll]$/) {
        lead = ws(ch(vs - 1)) ? "" : " "
        T = substr(T, 1, vs - 1) lead inner substr(T, ve); TN = length(T)
        return 0
      }
      if (ch(vs) == "{") return fensure(vs, path, from + 1)
      return 3
    }
    # Запись в скобках, «{» которой на строке line в колонке col: порт дописывается внутрь, строкой выше (с отступом
    # строки line) — пометка. Печатает новый текст и завершает работу (код 0), иначе завершает с кодом 3 / 4.
    function viaflow(line, col, path,  i, r, le) {
      T = L[line]; for (i = line + 1; i <= n; i++) T = T "\n" L[i]
      TN = length(T)
      r = fensure(col, path, 1)
      if (r != 0) exit r
      for (i = 1; i < line; i++) print L[i]
      le = (L[line] ~ /\r$/) ? "\r" : ""
      print sp(indent(line)) note le
      print T
      exit 0
    }
    { L[NR] = $0 }
    END {
      n = NR; note = "# nomad-ports (managed by installer): keeps the Nomad API server off the Hermes port 8642"
      p = 0
      for (i = 1; i <= n; i++) if (bare(i) ~ keyre("platforms")) { p = i; break }
      if (p == 0) exit 5
      eol = (L[p] ~ /\r$/) ? "\r" : ""
      t = bare(p); sub(keyre("platforms"), "", t); k = kind(t)
      if (k == "inline") exit 3
      if (k == "flow") viaflow(p, brace(p, t), "api_server extra port")
      if (k == "empty") L[p] = "platforms:" eol
      e = n + 1
      for (i = p + 1; i <= n; i++) if (!blank(i) && indent(i) == 0) { e = i; break }
      f = firstreal(p + 1, e)
      if (f != 0) { k = nextkind(f); if (k == "inline") exit 3; if (k == "flow") viaflow(f, index(bare(f), "{"), "api_server extra port") }
      ind1 = (f == 0) ? 2 : indent(f)
      at = 0; cnt = 0
      a = findkey(p + 1, e, ind1, "api_server")
      if (a == 0) {
        at = p + 1
        A[++cnt] = sp(ind1) note; A[++cnt] = sp(ind1) "api_server:"; A[++cnt] = sp(ind1 + 2) "extra:"; A[++cnt] = sp(ind1 + 4) "port: 8652"
      } else {
        t = keyrest(a, ind1, "api_server"); k = kind(t)
        if (k == "inline") exit 3
        if (k == "flow") viaflow(a, brace(a, t), "extra port")
        if (k == "empty") L[a] = sp(ind1) "api_server:" eol
        ae = sectionend(a + 1, e, ind1)
        f = firstreal(a + 1, ae)
        if (f != 0) { k = nextkind(f); if (k == "inline") exit 3; if (k == "flow") viaflow(f, index(bare(f), "{"), "extra port") }
        ind2 = (f == 0) ? ind1 + 2 : indent(f)
        x = findkey(a + 1, ae, ind2, "extra")
        if (x == 0) {
          at = a + 1
          A[++cnt] = sp(ind2) note; A[++cnt] = sp(ind2) "extra:"; A[++cnt] = sp(ind2 + 2) "port: 8652"
        } else {
          t = keyrest(x, ind2, "extra"); k = kind(t)
          if (k == "inline") exit 3
          if (k == "flow") viaflow(x, brace(x, t), "port")
          if (k == "empty") L[x] = sp(ind2) "extra:" eol
          xe = sectionend(x + 1, ae, ind2)
          f = firstreal(x + 1, xe)
          if (f != 0) { k = nextkind(f); if (k == "inline") exit 3; if (k == "flow") viaflow(f, index(bare(f), "{"), "port") }
          ind3 = (f == 0) ? ind2 + 2 : indent(f)
          if (findkey(x + 1, xe, ind3, "port") != 0) exit 4
          at = x + 1
          A[++cnt] = sp(ind3) note; A[++cnt] = sp(ind3) "port: 8652"
        }
      }
      for (i = 1; i <= n; i++) {
        if (i == at) for (j = 1; j <= cnt; j++) print A[j] eol
        print L[i]
      }
      if (at == n + 1) for (j = 1; j <= cnt; j++) print A[j] eol
      exit 0
    }
  ' "$1"
}

# GUARD (Codex P0): не перезаписываем ЧУЖОЙ uv-tool/шимы. Если uv-tool nomad-agent ИЛИ
# команды nmd/nomad-agent/nomad-acp (entrypoints агента) уже существуют — установщик их
# НЕ трогает и НЕ ставит поверх (без принудительной перезаписи): осознанный skip (exit 120).
# Клонирования нет вовсе (vendor-only).
# Признак «чужое стоит» — ИСПОЛНЯЕМЫЙ ФАЙЛ, а не каталог тула. `uv tool install`
# создаёт каталог venv первым, а entrypoint'ы кладёт последними (проверено запуском
# вшитого uv): каталог без bin/nmd — это не чужая установка, а огрызок нашей
# собственной, оборванной закрытым окном. Раньше такой огрызок давал exit 120 на
# КАЖДОМ повторном запуске, и человек не мог поставить агента вообще ничем.
if [ -z "$DRY" ]; then
  # Огрызки, а не установки — и в ~/.local/bin, и в каталоге команд uv: висячая ссылка-команда (тул удалён, ссылка
  # осталась) и пустой файл команды (0 байт — оборванная запись). Их uv не перезаписал бы («уже существует»), а шаг
  # пропускался бы вечно при Nomad, который не запускается. Висячая ссылка убирается, пустой файл переносится в сторону.
  NOMAD_STAMP="$(date +%Y%m%d-%H%M%S)"
  for bin in "$HOME/.local/bin" "$NOMAD_UV_BIN"; do
    for name in nmd nomad-agent nomad-acp; do
      stale="$bin/$name"
      if [ -L "$stale" ] && [ ! -e "$stale" ]; then
        if rm -f "$stale"; then echo "  Убрана висячая ссылка $stale: команды Nomad по ней уже нет."; fi
      elif [ -f "$stale" ] && [ ! -L "$stale" ] && [ ! -s "$stale" ]; then
        if mv "$stale" "$stale.empty-$NOMAD_STAMP.bak" 2>/dev/null; then
          echo "  Пустой файл $stale (0 байт) — не команда Nomad: переименован в $name.empty-$NOMAD_STAMP.bak, uv создаст команду заново."
        fi
      fi
    done
  done
  # Признак «уже стоит» — непустой исполняемый файл команды (nomad_runnable) в тех же каталогах и в каталоге тула uv.
  NOMAD_FOUND=""
  for cand in "$HOME/.local/share/uv/tools/nomad-agent/bin/nmd" "$HOME/.local/share/uv/tools/nomad-agent/bin/nomad-agent" \
              "$NOMAD_UV_TOOLS/nomad-agent/bin/nmd" "$NOMAD_UV_TOOLS/nomad-agent/bin/nomad-agent" \
              "$HOME/.local/bin/nmd" "$HOME/.local/bin/nomad-agent" "$HOME/.local/bin/nomad-acp" \
              "$NOMAD_UV_BIN/nmd" "$NOMAD_UV_BIN/nomad-agent" "$NOMAD_UV_BIN/nomad-acp"; do
    if nomad_runnable "$cand"; then NOMAD_FOUND="$cand"; break; fi
  done
  if [ -n "$NOMAD_FOUND" ]; then
    nomad_hermes_alias_aside
    echo "uv-tool nomad-agent или команды nmd/nomad-agent/nomad-acp уже установлены ($NOMAD_FOUND) — не перезаписываю чужое (без принудительной перезаписи). Пропускаю."
    exit 120
  fi
fi

# === Nomad Clean v0.23.6 (macOS: изолированное ядро + веб-панель + 19 РФ MCP + 152-ФЗ) ===
# Если в HM_VENDOR лежит nomad-darwin (core + package + nomad-darwin.sha256), ставим в
# "$HOME/Library/Application Support/Nomad" без какого-либо касания ~/.hermes.
DARWIN_SRC="${HM_NOMAD_DARWIN:-}"
if [ -z "$DARWIN_SRC" ] && [ -n "${HM_VENDOR:-}" ] && [ -d "$HM_VENDOR/nomad-darwin" ]; then
  DARWIN_SRC="$HM_VENDOR/nomad-darwin"
fi
if [ -n "$DARWIN_SRC" ] && [ -f "$DARWIN_SRC/core/pyproject.toml" ] && [ -f "$DARWIN_SRC/package/distribution.yaml" ]; then
  NOMAD_VER="0.23.6"
  PY_SERIES="3.14"
  NOMAD_ROOT="$HOME/Library/Application Support/Nomad"
  CORE_DIR="$NOMAD_ROOT/core"
  PKG_DIR="$NOMAD_ROOT/package"
  VENV_DIR="$NOMAD_ROOT/venv"
  HOME_ROOT="$NOMAD_ROOT/home"
  PROF_DIR="$HOME_ROOT/profiles/nomad"
  BIN_DIR="$NOMAD_ROOT/bin"
  TOOLS_DIR="$NOMAD_ROOT/tools"
  MANIFEST_SHA="${DARWIN_SRC%/}.sha256"
  echo "Nomad Clean v$NOMAD_VER → $NOMAD_ROOT"

  if [ ! -f "$MANIFEST_SHA" ]; then
    echo "ОШИБКА: отсутствует манифест целостности $MANIFEST_SHA — установка Nomad прервана (fail-closed)."
    exit 1
  fi
  if [ -n "$DRY" ]; then
    echo "  [dry-run] WOULD: проверить $MANIFEST_SHA и дерево $DARWIN_SRC"
    echo "  [dry-run] WOULD: установить Nomad Clean v$NOMAD_VER в $NOMAD_ROOT (изолированно от ~/.hermes)"
    echo "  [dry-run] WOULD: создать $BIN_DIR/nmd и ~/.local/bin/nmd (веб-панель 127.0.0.1:9120)"
    exit 0
  fi

  if [ -n "${HM_VENDOR:-}" ] && [ -f "$HM_VENDOR/checksums.json" ] && grep -q '"nomad-darwin.sha256"' "$HM_VENDOR/checksums.json" 2>/dev/null; then
    verify_artifact "$MANIFEST_SHA"
  else
    # Архив nomad-darwin уже проверен по SHA-256 реестра remote-components.json при распаковке;
    # дополнительно сверяем, что сам манифест дерева не пуст и начинается с валидной SHA-256 строки.
    if [ ! -s "$MANIFEST_SHA" ] || ! head -1 "$MANIFEST_SHA" | grep -Eq '^[0-9a-f]{64}  '; then
      echo "ОШИБКА: повреждён манифест целостности $MANIFEST_SHA — fail-closed."
      exit 1
    fi
  fi
  # Проверка каждого файла дерева nomad-darwin по манифесту.
  (
    cd "$DARWIN_SRC"
    while IFS= read -r line; do
      [ -z "$line" ] && continue
      want="${line%%  *}"
      rel="${line#*  }"
      if [ ! -f "$rel" ] || [ -L "$rel" ]; then
        echo "ОШИБКА: файл $rel отсутствует или является ссылкой в nomad-darwin." >&2
        exit 1
      fi
      got="$(shasum -a 256 "$rel" | awk '{print $1}')"
      if [ "$got" != "$want" ]; then
        echo "ОШИБКА: SHA-256 не совпал для $rel в nomad-darwin." >&2
        exit 1
      fi
    done < "$MANIFEST_SHA"
  ) || exit 1

  # Защита от ссылок на пути к целевой папке (не выходим за HOME и не трогаем ~/.hermes).
  LINK_HIT="$(nomad_link_below "$HOME" "$NOMAD_ROOT")"
  if [ -n "$LINK_HIT" ]; then
    echo "ОШИБКА: на пути к $NOMAD_ROOT обнаружена символическая ссылка ($LINK_HIT) — fail-closed."
    exit 1
  fi

  mkdir -p "$NOMAD_ROOT" "$CORE_DIR" "$PKG_DIR" "$HOME_ROOT" "$BIN_DIR/shim" "$TOOLS_DIR"
  rm -rf "$CORE_DIR" "$PKG_DIR"
  cp -R "$DARWIN_SRC/core" "$CORE_DIR"
  cp -R "$DARWIN_SRC/package" "$PKG_DIR"
  cp "$DARWIN_SRC/nomad-profile.requirements.txt" "$TOOLS_DIR/nomad-profile.requirements.txt"

  UV_BIN="$(command -v uv || true)"
  if [ -z "$UV_BIN" ] && [ -x "$HOME/.local/bin/uv" ]; then UV_BIN="$HOME/.local/bin/uv"; fi
  if [ -z "$UV_BIN" ]; then
    echo "ОШИБКА: uv не найден — без него невозможно собрать Python $PY_SERIES окружение Nomad."
    exit 1
  fi

  echo "Настраиваю изолированный Python $PY_SERIES, зависимости и профиль Nomad (19 РФ MCP, 152-ФЗ)..."
  UV_PROJECT_ENVIRONMENT="$VENV_DIR" UV_PYTHON_INSTALL_DIR="$TOOLS_DIR/python" \
    "$UV_BIN" python install --no-bin --no-registry "$PY_SERIES"
  (
    cd "$CORE_DIR"
    env -u VIRTUAL_ENV -u PYTHONPATH -u PYTHONHOME -u UV_PYTHON -u UV_PYTHON_PREFERENCE \
      UV_PROJECT_ENVIRONMENT="$VENV_DIR" UV_PYTHON_INSTALL_DIR="$TOOLS_DIR/python" \
      "$UV_BIN" sync --frozen --extra all --no-dev --managed-python --python "$PY_SERIES" --compile-bytecode
  )
  "$UV_BIN" pip install --python "$VENV_DIR/bin/python" --require-hashes --no-deps -r "$TOOLS_DIR/nomad-profile.requirements.txt"
  HERMES_HOME="$HOME_ROOT" PYTHONUTF8=1 "$VENV_DIR/bin/python" -B "$CORE_DIR/scripts/assemble_nomad_clean_home.py" \
    --package "$PKG_DIR" --home-root "$HOME_ROOT"

  # Запись NOMADNET_CP_URL и ключа Nomad Cloud (если передан) в .env профиля.
  ENV_FILE="$PROF_DIR/.env"
  CP_URL="${HM_NOMAD_CLOUD_BASEURL:-https://cp.nomadnet.ai/v1}"
  CP_ORIGIN="${CP_URL%/}"; CP_ORIGIN="${CP_ORIGIN%/v1}"
  touch "$ENV_FILE"
  if ! grep -q '^NOMADNET_CP_URL=' "$ENV_FILE" 2>/dev/null; then
    printf 'NOMADNET_CP_URL=%s\n' "$CP_ORIGIN" >> "$ENV_FILE"
  fi
  if [ -n "${HM_NOMAD_CLOUD_KEY:-}" ]; then
    case "$HM_NOMAD_CLOUD_KEY" in
      nmd_*)
        grep -v '^NOMADNET_API_KEY=' "$ENV_FILE" > "$ENV_FILE.tmp" 2>/dev/null || true
        printf 'NOMADNET_API_KEY=%s\n' "$HM_NOMAD_CLOUD_KEY" >> "$ENV_FILE.tmp"
        mv "$ENV_FILE.tmp" "$ENV_FILE"
        ;;
    esac
  fi

  cat > "$BIN_DIR/nomad" <<'NOMAD_SH'
#!/bin/sh
SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
NOMAD_ROOT="$(cd "$SCRIPT_DIR/.." && pwd)"
export HERMES_HOME="$NOMAD_ROOT/home/profiles/nomad"
export NOMAD_HOME="$NOMAD_ROOT/home/profiles/nomad"
export HERMES_WEB_DIST="$NOMAD_ROOT/core/hermes_cli/web_dist"
unset PYTHONPATH PYTHONHOME VIRTUAL_ENV
export PATH="$NOMAD_ROOT/bin/shim:$NOMAD_ROOT/venv/bin:$PATH"
if [ "${1:-}" = "dashboard" ]; then
  add=1
  for a in "$@"; do
    case "$a" in -p*|-P*|--p*|register) add=0 ;; esac
  done
  if [ "$add" = "1" ]; then
    exec "$NOMAD_ROOT/venv/bin/python" -m hermes_cli.main "$@" --port 9120
  fi
fi
exec "$NOMAD_ROOT/venv/bin/python" -m hermes_cli.main "$@"
NOMAD_SH
  chmod 755 "$BIN_DIR/nomad"
  ln -sf "$BIN_DIR/nomad" "$BIN_DIR/nmd"
  cat > "$BIN_DIR/shim/hermes" <<'SHIM_SH'
#!/bin/sh
exec "$(dirname "$0")/../nomad" "$@"
SHIM_SH
  chmod 755 "$BIN_DIR/shim/hermes"
  mkdir -p "$HOME/.local/bin"
  ln -sf "$BIN_DIR/nmd" "$HOME/.local/bin/nmd"
  nomad_hermes_alias_aside

  "$BIN_DIR/nomad" config set plugins.load_timeout_seconds 120 >/dev/null 2>&1 || true
  if ! "$BIN_DIR/nomad" nomad --help >/dev/null 2>&1; then
    echo "ОШИБКА: проверка плагина Nomad Clean не прошла."
    exit 1
  fi
  echo "OK: Nomad Clean v$NOMAD_VER установлен ($NOMAD_ROOT)"
  echo "  Изолирован от Hermes (~/.hermes не затронут). Запуск: nmd или веб-панель nmd dashboard (127.0.0.1:9120)."
  echo "HM-RECEIPT path $NOMAD_ROOT"
  exit 0
fi

# 1. Источник Nomad — VENDOR-ONLY: ТОЛЬКО вшитый bundled vendor (HM_NOMAD_SRC с
#    pyproject.toml; путь задаёт main из vendorRoot, не renderer). Клонирования НЕТ:
#    ветка клонирования удалена целиком, и с ней ушла TOCTOU-P0 (Фаза 2, Codex round-7) —
#    подмена чужого pyproject.toml между Test-Path и клоном → исполнение чужого
#    build-backend. Нет vendor → graceful skip 120 (НЕ клонируем, НЕ падаем).
SRC="${HM_NOMAD_SRC:-}"
SRC_TRUSTED=0      # можно ли ставить из SRC: доверенный вшитый vendor
if [ -n "$SRC" ] && [ -f "$SRC/pyproject.toml" ]; then
  # Доверенный bundled vendor — единственный источник, из которого можно ставить.
  SRC_TRUSTED=1
fi
# Vendor не вшит → осознанный skip: distinct-код 120 (main НЕ пишет маркер установки).
# В dry-run — 0.
if [ "$SRC_TRUSTED" != "1" ]; then
  echo "Источник Nomad (vendor/nomad-src) не вшит — устанавливать нечего (клонирование не выполняется). Вшей vendor/nomad-src (см. tools/fetch-vendor-mac.sh). Пропускаю."
  [ -n "$DRY" ] && exit 0
  exit 120
fi

# 1b. Целостность вшитого nomad-src — fail-closed ДО любого использования $SRC
#     (тот же принцип, что verify_artifact для vendor/apps): (а) манифест дерева
#     vendor/nomad-src.sha256 сам закреплён в checksums.json; (б) детерминированный
#     SHA-256 ДЕРЕВА $SRC (hm_tree_sha256, рецепт общий с fetch-vendor-mac.sh)
#     обязан совпасть с манифестом; (в) pyproject.toml дополнительно закреплён в
#     checksums.json. Несовпадение/нет манифеста → exit 1, uv tool install НЕ идёт.
if [ -z "$DRY" ]; then
  TREE_SHA_FILE="${HM_VENDOR:-}/nomad-src.sha256"
  if [ -z "${HM_VENDOR:-}" ] || [ ! -f "$TREE_SHA_FILE" ]; then
    echo "БЕЗОПАСНОСТЬ: нет манифеста целостности nomad-src (vendor/nomad-src.sha256) — отказываюсь ставить Nomad из непроверенного дерева. Пересобери установщик (tools/fetch-vendor-mac.sh). Установка остановлена."
    exit 1
  fi
  verify_artifact "$TREE_SHA_FILE"      # сам манифест — против checksums.json
  verify_artifact "$SRC/pyproject.toml" # точечный пин главного файла пакета
  TREE_WANT="$(tr -d '[:space:]' < "$TREE_SHA_FILE" | tr 'A-Z' 'a-z')"
  TREE_GOT="$(hm_tree_sha256 "$SRC")"
  if [ -z "$TREE_WANT" ] || [ "$TREE_GOT" != "$TREE_WANT" ]; then
    echo "БЕЗОПАСНОСТЬ: НЕ СОВПАЛ SHA-256 дерева nomad-src — vendor подменён/повреждён. Установка Nomad остановлена."
    echo "  ожидалось: ${TREE_WANT:-<пусто>}"
    echo "  получено:  $TREE_GOT"
    exit 1
  fi
  echo "  Целостность подтверждена (SHA-256 дерева): vendor/nomad-src"
fi

# 2. uv — менеджер Python. БЕЗ curl|sh (P1-фикс: неверифицированный сетевой
#    инсталлер ломал инвариант uv.sh P1-A «uv только из vendor c fail-closed SHA»).
#    Единственный источник uv = вшитый vendor-архив uv-macos-$(arch_tag).tar.gz —
#    пере-используем scripts/macos/uv.sh (verify_artifact + распаковка + проверка
#    запуском из источника), НЕ дублируем. Нет vendor-архива (uv.sh exit 120) →
#    честный graceful skip компонента: сначала выбери компонент uv.
if ! have uv; then
  echo "uv не найден — ставлю из вшитого vendor-архива (fail-closed SHA-256, без сети)..."
  if bash "$DIR/uv.sh"; then UV_RC=0; else UV_RC=$?; fi
  if [ "$UV_RC" = "120" ]; then
    echo "Компонент Nomad требует uv, а vendor-архив uv не вшит в эту сборку — сначала выбери компонент uv (или пересобери установщик с uv). Пропускаю Nomad."
    [ -n "$DRY" ] && exit 0
    exit 120
  elif [ "$UV_RC" != "0" ]; then
    echo "ОШИБКА: установка uv из вшитого архива не удалась (код $UV_RC) — Nomad не устанавливаю (fail-closed)."
    exit "$UV_RC"
  fi
  export PATH="$HOME/.local/bin:$PATH"
  if [ -z "$DRY" ] && ! have uv; then
    echo "ОШИБКА: uv не появился в PATH после установки — Nomad не устанавливаю."
    exit 1
  fi
fi

# 2b. Честная проверка сети (vendor-honesty): вшит только ИСХОДНИК Nomad —
#     `uv python install` тянет CPython с GitHub, а `uv tool install` резолвит
#     зависимости из PyPI. Полностью офлайн-машина падала бы криптичной ошибкой uv →
#     вместо этого осознанный skip 120 (НЕ красный крест): Nomad поставится позже при
#     подключении. Быстрая проба: TCP/TLS-ответ ЛЮБОГО из хостов с коротким таймаутом,
#     без скачиваний; curl внутри условия if — под set -e упавшая проба скрипт не убивает.
#     В dry-run сеть не пробуем.
if [ -z "$DRY" ]; then
  # ТРИ попытки с растущим таймаутом — зеркало Test-NomadNetwork в nomad.ps1, там же
  # разбор. Коротко: единственная проба на 3 секунды решала судьбу компонента целиком, а
  # не ответить она может и на живой сети (холодный DNS после сна, поднимающийся Wi-Fi,
  # VPN). Цена ошибки несимметрична — секунды ожидания против навсегда не поставленного
  # агента, к которому человек уже не вернётся.
  NET_OK=0
  for probe_timeout in 3 5 8; do
    for probe_host in https://github.com https://pypi.org; do
      if curl -sI --connect-timeout "$probe_timeout" --max-time "$((probe_timeout * 2))" "$probe_host" >/dev/null 2>&1; then NET_OK=1; break; fi
    done
    # Полная форма if, а не `[ ... ] && cmd`: под `set -e` ложное условие делает всю
    # строку неуспешной и роняет скрипт — здесь это случилось бы на ПОСЛЕДНЕЙ попытке,
    # то есть ровно тогда, когда сети действительно нет.
    if [ "$NET_OK" = "1" ]; then break; fi
    if [ "$probe_timeout" != "8" ]; then sleep 1; fi
  done
  if [ "$NET_OK" != "1" ]; then
    echo "Nomad требует интернет (Python + библиотеки, ~300 МБ) — сеть недоступна. Поставь позже при подключении к интернету. Пропускаю."
    exit 120
  fi
  echo "Nomad докачивает Python и библиотеки из интернета (~300 МБ) — это займёт время..."
fi

# 3. Python 3.12 (pyproject требует <3.14) + установка nomad (команды nmd/nomad-agent/nomad-acp).
# БЕЗ принудительной перезаписи: uv-тул/шимы этого имени уже отсеяны guard-ом выше, а
# принудительная замена могла бы затронуть и не-uv бинарь того же имени — недопустимо.
if [ -z "$DRY" ]; then
  uv python install 3.12
  echo "Устанавливаю Nomad (команды nmd/nomad-agent/nomad-acp)..."
  # $SRC на маке лежит на ТОЛЬКО-ЧИТАЕМОМ томе (vendor едет в dmg рядом с .app, UDZO
  # монтируется read-only), а uv/setuptools собирают пакет IN-TREE — создают build/ и
  # nomad_agent.egg-info/ прямо в исходнике → EROFS и падение сборки. Ставим из КОПИИ
  # УЖЕ ПРОВЕРЕННОГО (tree-SHA выше) дерева в приватном mktemp-каталоге 0700: порядок
  # «verify → copy → install» сохраняет fail-closed. Побочно — vendor не загрязняется
  # артефактами сборки (иначе повторный прогон дал бы ложное «vendor подменён»).
  BUILD_SRC="$(mktemp -d "${TMPDIR:-/tmp}/hm-nomad-build.XXXXXX")" || {
    echo "ОШИБКА: не удалось создать временный каталог для сборки Nomad."; exit 1; }
  WHL_DIR="$(mktemp -d "${TMPDIR:-/tmp}/hm-nomad-whl.XXXXXX")" || {
    echo "ОШИБКА: не удалось создать временный каталог для сборки Nomad."; exit 1; }
  NOMAD_LOG="$WHL_DIR/uv-output.log"
  trap 'rm -rf "$BUILD_SRC" "$WHL_DIR"' EXIT
  cp -R "$SRC/." "$BUILD_SRC/" || {
    echo "ОШИБКА: не удалось скопировать проверенный nomad-src во временный каталог."; exit 1; }

  # Команда hermes принадлежит агенту Hermes. Пакет Nomad объявляет её вторым именем для nmd ([project.scripts]), и uv
  # создал бы hermes рядом с nmd — в ~/.local/bin или в своём каталоге команд (UV_TOOL_BIN_DIR). Объявление убирается
  # в КОПИИ уже сверенного дерева (vendor и его манифест не трогаются): uv эту команду не создаёт нигде.
  # Код awk: 0 — строка убрана, 3 — убирать было нечего; любой другой — сбой (установка останавливается).
  if awk '
      /^[[:space:]]*\[/ { in_scripts = ($0 ~ /^[[:space:]]*\[[[:space:]]*project[[:space:]]*\.[[:space:]]*scripts[[:space:]]*\]/) ? 1 : 0 }
      in_scripts == 1 && /^[[:space:]]*("hermes"|\047hermes\047|hermes)[[:space:]]*=/ { dropped++; next }
      { print }
      END { exit (dropped > 0 ? 0 : 3) }
    ' "$BUILD_SRC/pyproject.toml" > "$BUILD_SRC/pyproject.toml.hm-new"; then STRIP_RC=0; else STRIP_RC=$?; fi
  if [ "$STRIP_RC" = "0" ]; then
    mv -f "$BUILD_SRC/pyproject.toml.hm-new" "$BUILD_SRC/pyproject.toml" || {
      echo "ОШИБКА: не удалось записать pyproject.toml без команды hermes — Nomad не устанавливаю."; exit 1; }
    echo "  Из копии pyproject.toml убрана команда hermes (это имя принадлежит агенту Hermes): Nomad ставится с командами nmd, nomad-agent, nomad-acp."
  else
    rm -f "$BUILD_SRC/pyproject.toml.hm-new"
    if [ "$STRIP_RC" != "3" ]; then
      echo "ОШИБКА: не удалось разобрать pyproject.toml копии (код $STRIP_RC) — команда hermes могла остаться в пакете, Nomad не устанавливаю."
      exit 1
    fi
  fi

  # На Intel-маках cryptography ставим НЕ свежайшую. Upstream убрал колёса под
  # macOS x86_64 начиная с 49.0.0: 48.0.1 ещё едет как cp311-abi3-universal2, а
  # 49 и 50 — только macosx_11_0_arm64. Без готового колеса pip уходит собирать
  # из исходников, тянет за собой Rust/PyO3 и openssl-sys, и установка падает —
  # у пользователя это выглядит как каскад ошибок сборки на ровном месте.
  # Взять версию из uv.lock (46.0.7, universal2) само не выйдет: `uv tool install`
  # резолвит зависимости заново и lock ИГНОРИРУЕТ — проверено на uv 0.9.13. А вот
  # -c constraints он уважает, поэтому пин передаём именно так.
  # На Apple Silicon ограничение НЕ накладываем: там колёса есть для всех версий,
  # и подсовывать заведомо старую библиотеку ради чужой проблемы незачем.
  # Две явные ветки, а НЕ массив аргументов: скрипт идёт под `set -u`, а на маке
  # /bin/bash — версии 3.2, где расширение ПУСТОГО массива "${arr[@]}" считается
  # обращением к неустановленной переменной и роняет установку. То есть аккуратная
  # на вид сборка аргументов в массив сломала бы Apple Silicon — большинство маков —
  # ради Intel. Тесты это поймали сразу; ветки дешевле и честнее.
  CONSTRAINTS=""
  if [ "$(arch_tag)" = "x64" ]; then
    CONSTRAINTS="$BUILD_SRC/.hm-constraints.txt"
    echo 'cryptography>=46.0.7,<49' > "$CONSTRAINTS"
    echo "  Intel-мак: cryptography ограничена версией с готовым колесом (<49)."
  fi

  # Компилировать ли зависимости (решение и живой случай — hm_build_policy в _lib.sh).
  # Intel, Rosetta и Mac без инструментов разработчика: зависимости ТОЛЬКО готовыми
  # сборками (--no-build) — uv сам берёт самые новые версии, у которых готовая сборка
  # под этот Mac есть, и не запускает ни Rust, ни CMake, ни системный cc с его окном.
  # Сам Nomad — чистый Python, его пакет собираем отдельно (uv build): --no-build
  # запрещает сборку и корневого каталога, так что ставим уже готовый .whl.
  NOMAD_POLICY="$(hm_build_policy "$(arch_tag)" "$(hm_rosetta_flag)" "$(hm_clt_flag)")"
  nomad_uv() {  # вывод uv — и в журнал установки, и в файл для разбора причины
    "$@" 2>&1 | tee -a "$NOMAD_LOG"; return "${PIPESTATUS[0]}"
  }
  case "$NOMAD_POLICY" in
    wheels-only:*)
      hm_build_policy_note "$NOMAD_POLICY"
      echo "  Собираю пакет самого Nomad (чистый Python, без компилятора)..."
      if ! nomad_uv uv build --wheel --python 3.12 --out-dir "$WHL_DIR" "$BUILD_SRC"; then
        echo "ОШИБКА: пакет Nomad не собрался (вывод выше). Проверь интернет и нажми «Повторить»."
        exit 1
      fi
      NOMAD_WHL="$(ls "$WHL_DIR"/*.whl 2>/dev/null | head -n 1 || true)"
      if [ -z "$NOMAD_WHL" ]; then
        echo "ОШИБКА: сборка Nomad завершилась без пакета (.whl) — установка остановлена."
        exit 1
      fi
      NOMAD_REQ="nomad-agent @ file://${NOMAD_WHL// /%20}"
      : > "$NOMAD_LOG"
      if [ -n "$CONSTRAINTS" ]; then
        if nomad_uv uv tool install --python 3.12 --no-build -c "$CONSTRAINTS" "$NOMAD_REQ"; then NOMAD_RC=0; else NOMAD_RC=$?; fi
      else
        if nomad_uv uv tool install --python 3.12 --no-build "$NOMAD_REQ"; then NOMAD_RC=0; else NOMAD_RC=$?; fi
      fi
      if [ "$NOMAD_RC" != "0" ]; then
        if hm_uv_no_wheel "$NOMAD_LOG"; then
          echo "--------------------------------------------------------------"
          echo "  Nomad: части нужных ему библиотек нет в готовом виде под этот Mac."
          echo "  Компилировать их здесь установщик не стал: на обычном Mac для этого нет"
          echo "  инструментов, а попытка только грела бы компьютер и вызывала системное"
          echo "  окно «требуются инструменты разработчика»."
          echo "  Это НЕ ошибка установки. Claude Code и остальное работают без Nomad."
          echo "--------------------------------------------------------------"
          echo "Nomad пропущен: под этот Mac нет готовых сборок нужных ему библиотек, а компилировать их здесь установщик не стал."
          exit 120
        fi
        echo "ОШИБКА: установка Nomad не удалась (код $NOMAD_RC) — причина в выводе выше."
        exit "$NOMAD_RC"
      fi
      ;;
    *)
      # Apple Silicon с инструментами разработчика — как раньше.
      uv tool install --python 3.12 "$BUILD_SRC"
      ;;
  esac
  export PATH="$HOME/.local/bin:$PATH"
  # Запускалка поверх ссылки от uv: порт дашборда 9120 и запуск без унаследованной HERMES_HOME.
  nomad_install_launcher
  # v1: ownership-маркеры в venv БОЛЬШЕ НЕ пишем (маркерная логика удалена вместе с
  # авто-удалением Nomad — см. src/uninstall-targets.js). Запись маркера-владения в
  # пользовательские candidate-venv была install-side P0 (портила чужой uv-tool).
fi

# 4. Брендинг → КАТАЛОГ NOMAD: NOMAD_HOME, иначе ~/.nomad — ровно там его читает сам Nomad (nomad_constants.py).
# Каталог Hermes (~/.hermes) и переменная HERMES_HOME здесь НЕ участвуют. Раньше всё ниже ложилось в ~/.hermes: Nomad
# этих файлов не видел, настоящий Hermes человека получал SOUL.md «ты Nomad», выключатели .no-bundled-skills /
# .skip_upstream_prompt и чужой блок model:, а сам каталог потом принимался за «Hermes уже установлен».
# Брендинг-файл копируем ТОЛЬКО если целевого НЕТ — существующий пользовательский файл НЕ перезаписываем.
NH="${NOMAD_HOME:-$HOME/.nomad}"
NH="${NH%/}"
NH_WHY=""
case "$NH" in
  /*) : ;;
  *) NH_WHY="переменная NOMAD_HOME должна быть полным путём" ;;
esac
case "$NH/" in
  "$HOME/.hermes"/*) NH_WHY="переменная NOMAD_HOME указывает на каталог Hermes, а это другой агент" ;;
esac
# Сверка по НАПИСАНИЮ пути ссылку не видит: ~/.nomad → ~/.hermes написан «как каталог Nomad», а всё ниже легло бы в
# каталог Hermes. Поэтому проверяется и ФИЗИЧЕСКИЙ путь: (1) сам каталог Nomad и папки на пути к нему (ниже домашнего
# каталога, а для NOMAD_HOME вне его — сам каталог) не могут быть ссылками; (2) каталог Nomad и каталог Hermes (он
# раскрывается через все ссылки) не могут совпадать или лежать один в другом.
NH_ROOT="$HOME"
case "$NH/" in
  "$HOME"/*) : ;;
  *) NH_ROOT="$(dirname "$NH")" ;;
esac
if [ -z "$NH_WHY" ]; then
  NH_LINK="$(nomad_link_below "$NH_ROOT" "$NH")"
  if [ -n "$NH_LINK" ]; then
    NH_WHY="каталог Nomad или папка на пути к нему — ссылка ($NH_LINK), а сквозь ссылку установщик не пишет"
  else
    NH_REAL="$(nomad_phys_path "$NH")"
    HH_REAL="$(nomad_phys_path "$HOME/.hermes")"
    if [ -z "$NH_REAL" ]; then
      NH_WHY="не удалось определить, куда физически ведёт каталог Nomad ($NH)"
    elif [ -n "$HH_REAL" ]; then
      case "$NH_REAL/" in "$HH_REAL"/*) NH_WHY="каталог Nomad физически лежит в каталоге Hermes ($HH_REAL), а это другой агент" ;; esac
      case "$HH_REAL/" in "$NH_REAL"/*) NH_WHY="каталог Hermes ($HH_REAL) физически лежит в каталоге Nomad, а это другой агент" ;; esac
    fi
  fi
fi
WROTE_SOUL=0; WROTE_SKIN=0
NH_OK=0
if [ -n "$NH_WHY" ]; then
  echo "Nomad: брендинг и настройки НЕ записаны: $NH_WHY. Сам Nomad установлен. Убери переменную NOMAD_HOME и ссылки на каталоге Nomad (Nomad возьмёт свой каталог ~/.nomad) и повтори установку Nomad."
elif [ -n "$DRY" ]; then
  echo "  [dry-run] WOULD: разложить брендинг, профиль и настройки Nomad в $NH (каталог Hermes ~/.hermes не читается и не пишется)"
else
  mkdir -p "$NH/skins"
  # После создания — ещё раз: папка skins (или сам каталог) могла оказаться ссылкой.
  NH_LINK="$(nomad_link_below "$NH_ROOT" "$NH/skins")"
  if [ -n "$NH_LINK" ]; then
    echo "Nomad: брендинг и настройки НЕ записаны: в каталоге Nomad стоит ссылка ($NH_LINK), а сквозь ссылку установщик не пишет. Сам Nomad установлен. Убери ссылку и повтори установку Nomad."
  else
    NH_OK=1
  fi
fi
if [ -z "$DRY" ] && [ "$NH_OK" = "1" ]; then
  PROF_SRC="${HM_NOMAD_PROFILE:-${HM_VENDOR:+$HM_VENDOR/nomad-profile}}"
  if [ -n "$PROF_SRC" ] && [ -f "$PROF_SRC/distribution.yaml" ]; then
    # Манифест профиля (nomad-profile.sha256 — SHA-256 дерева, тот же рецепт hm_tree_sha256, что у nomad-src) лежит рядом
    # с каталогом профиля. Есть манифест — профиль сверяется ДО копирования; не сошёлся — профиль не раскладываем.
    PROF_OK=1
    PROF_SHA_FILE=""
    for prof_cand in "$(dirname "$PROF_SRC")/nomad-profile.sha256" "${HM_VENDOR:+$HM_VENDOR/nomad-profile.sha256}"; do
      if [ -n "$prof_cand" ] && [ -f "$prof_cand" ]; then PROF_SHA_FILE="$prof_cand"; break; fi
    done
    if [ -n "$PROF_SHA_FILE" ]; then
      PROF_WANT="$(tr -d '[:space:]' < "$PROF_SHA_FILE" | tr 'A-Z' 'a-z')"
      PROF_GOT="$(hm_tree_sha256 "$PROF_SRC")"
      if [ -z "$PROF_WANT" ] || [ "$PROF_GOT" != "$PROF_WANT" ]; then
        echo "БЕЗОПАСНОСТЬ: НЕ СОВПАЛ SHA-256 дерева nomad-profile — профиль Nomad подменён или повреждён, НЕ раскладываю. Сам Nomad установлен."
        echo "  ожидалось: ${PROF_WANT:-<пусто>}"
        echo "  получено:  $PROF_GOT"
        PROF_OK=0
      else
        echo "  Целостность подтверждена (SHA-256 дерева): nomad-profile"
      fi
    fi
    if [ "$PROF_OK" = "1" ]; then
      # cp -R пишет сквозь ссылку в приёмнике: ссылка на месте любого файла или папки профиля увела бы запись из
      # каталога Nomad (в том числе в каталог Hermes). Нашлась — профиль не раскладываем.
      PROF_LINK="$(nomad_link_below "$NH_ROOT" "$NH/profiles/nomad/desktop-plugins/nomad")"
      if [ -z "$PROF_LINK" ]; then PROF_LINK="$(nomad_link_below "$NH_ROOT" "$NH/desktop-plugins/nomad")"; fi
      if [ -z "$PROF_LINK" ]; then PROF_LINK="$(nomad_dest_link "$PROF_SRC" "$NH/profiles/nomad")"; fi
      if [ -z "$PROF_LINK" ]; then PROF_LINK="$(nomad_dest_link "$PROF_SRC" "$NH")"; fi
      if [ -z "$PROF_LINK" ] && [ -d "$PROF_SRC/plugins/nomad/desktop" ]; then
        PROF_LINK="$(nomad_dest_link "$PROF_SRC/plugins/nomad/desktop" "$NH/desktop-plugins/nomad")"
        if [ -z "$PROF_LINK" ]; then PROF_LINK="$(nomad_dest_link "$PROF_SRC/plugins/nomad/desktop" "$NH/profiles/nomad/desktop-plugins/nomad")"; fi
      fi
      if [ -z "$PROF_LINK" ] && { [ -L "$NH/.no-bundled-skills" ] || [ -L "$NH/.skip_upstream_prompt" ]; }; then PROF_LINK="$NH/.no-bundled-skills или .skip_upstream_prompt"; fi
      if [ -n "$PROF_LINK" ]; then
        echo "  [warn] профиль Nomad НЕ развёрнут: в каталоге Nomad стоит ссылка ($PROF_LINK), а сквозь ссылку установщик не пишет. Убери её и повтори установку Nomad."
        PROF_OK=0
      fi
    fi
    if [ "$PROF_OK" = "1" ]; then
      echo "Разворачиваю профиль Nomad (плагин, суверенные модели РФ, 11 коннекторов РФ, DLP 152-ФЗ, Бадди)..."
      mkdir -p "$NH/profiles/nomad" "$NH/desktop-plugins/nomad" "$NH/profiles/nomad/desktop-plugins/nomad"
      cp -R "$PROF_SRC"/. "$NH/profiles/nomad/"
      cp -R "$PROF_SRC"/. "$NH/"
      if [ -d "$PROF_SRC/plugins/nomad/desktop" ]; then
        cp -R "$PROF_SRC/plugins/nomad/desktop"/. "$NH/desktop-plugins/nomad/"
        cp -R "$PROF_SRC/plugins/nomad/desktop"/. "$NH/profiles/nomad/desktop-plugins/nomad/"
      fi
      # Выключатели встроенных навыков и системного промпта апстрима — в каталоге NOMAD: у Nomad свои навыки и свой
      # промпт. В каталоге Hermes эти же файлы лишили бы навыков и промпта настоящий Hermes.
      : > "$NH/.no-bundled-skills"
      : > "$NH/.skip_upstream_prompt"
    fi
  fi
  # Имя, на котором стоит ссылка (в том числе висячая: «файла нет»), не пишется: cp положил бы файл в её цель.
  if [ ! -f "$NH/SOUL.md" ]; then
    if [ -L "$NH/SOUL.md" ]; then echo "  [warn] SOUL.md в каталоге Nomad — ссылка: не пишу сквозь неё."
    elif [ -f "$SRC/branding/SOUL.md" ]; then cp "$SRC/branding/SOUL.md" "$NH/SOUL.md"; WROTE_SOUL=1
    else echo "  [warn] branding/SOUL.md не найден — пропускаю"; fi
  else echo "  SOUL.md уже существует — не перезаписываю."; fi
  if [ ! -f "$NH/skins/nomad.yaml" ]; then
    if [ -L "$NH/skins/nomad.yaml" ]; then echo "  [warn] skins/nomad.yaml в каталоге Nomad — ссылка: не пишу сквозь неё."
    elif [ -f "$SRC/branding/skins/nomad.yaml" ]; then cp "$SRC/branding/skins/nomad.yaml" "$NH/skins/nomad.yaml"; WROTE_SKIN=1
    else echo "  [warn] branding/skins/nomad.yaml не найден — пропускаю"; fi
  else echo "  skins/nomad.yaml уже существует — не перезаписываю."; fi
  if [ ! -f "$NH/config.yaml" ]; then
    if [ -L "$NH/config.yaml" ]; then echo "  [warn] config.yaml в каталоге Nomad — ссылка: шаблон сквозь неё не пишу."
    elif [ -f "$SRC/branding/config.yaml.template" ]; then cp "$SRC/branding/config.yaml.template" "$NH/config.yaml"
    else echo "  [warn] branding/config.yaml.template не найден — пропускаю"; fi
  fi
fi

# 5. Nomad Cloud (cp.nomadnet.ai) — доступ к ИИ-моделям через облако владельца (без VPN).
#    OpenAI-совместимый custom-провайдер: model.provider=custom + base_url + api_key + default.
#    Ключ — ТОЛЬКО кабинетный ключ ДРУГА (HM_NOMAD_CLOUD_KEY), ключ владельца нигде не зашит.
#    Ключ не задан → блок НЕ пишем (graceful): любую нейросеть подключишь позже своим ключом
#    через `nmd model`. Идемпотентно: awk снимает прежний управляемый блок + top-level model:.
#    Блок пишется в config.yaml КАТАЛОГА NOMAD.
CLOUD_KEY="${HM_NOMAD_CLOUD_KEY:-}"
CLOUD_URL="${HM_NOMAD_CLOUD_BASEURL:-https://cp.nomadnet.ai/v1}"
CLOUD_MODEL="${HM_NOMAD_CLOUD_MODEL:-nomadnet-auto}"
# trim + вычистка кавычек/переводов строк (значение уходит в YAML в кавычках)
CLOUD_KEY="$(printf '%s' "$CLOUD_KEY" | tr -d '"\r\n' | sed 's/^[[:space:]]*//;s/[[:space:]]*$//')"
CLOUD_URL="$(printf '%s' "$CLOUD_URL" | tr -d '"\r\n' | sed 's/^[[:space:]]*//;s/[[:space:]]*$//')"
CLOUD_MODEL="$(printf '%s' "$CLOUD_MODEL" | tr -d '"\r\n' | sed 's/^[[:space:]]*//;s/[[:space:]]*$//')"
CFGY="$NH/config.yaml"
if [ -z "$CLOUD_KEY" ]; then
  echo "Ключ Nomad Cloud не задан — облачный блок НЕ пишу (graceful). Подключишь позже: nmd model → custom endpoint $CLOUD_URL или свой ключ любой нейросети."
elif [ -n "$DRY" ]; then
  echo "  [dry-run] WOULD: в $CFGY вписать model.provider=custom base_url=$CLOUD_URL default=$CLOUD_MODEL api_key=<скрыт>"
elif [ "$NH_OK" != "1" ]; then
  echo "Nomad Cloud: ключ в config.yaml НЕ записан — каталог агента ($NH) не принят (см. выше). Подключишь позже: nmd model."
elif [ -L "$CFGY" ]; then
  # Читать и писать сквозь ссылку нельзя: ключ лёг бы в её цель — например в config.yaml агента Hermes.
  echo "Nomad Cloud: ключ в config.yaml НЕ записан — сам config.yaml это ссылка (symlink), а сквозь ссылки установщик не пишет. Удали ссылку и повтори установку Nomad (или подключи облако позже: nmd model)."
else
  STRIPPED=""
  if [ -f "$CFGY" ]; then
    STRIPPED="$(awk '
      /^# >>> nomad-cloud/ { skipm=1; next }
      skipm==1 { if ($0 ~ /^# <<< nomad-cloud/) { skipm=0 } next }
      /^model:[[:blank:]]*$/ { skipmod=1; next }
      skipmod==1 { if ($0 ~ /^[[:blank:]]/ || $0 ~ /^[[:blank:]]*$/) { next } else { skipmod=0 } }
      { print }
    ' "$CFGY")"
  fi
  {
    echo '# >>> nomad-cloud (managed by installer -- do not edit inside markers) >>>'
    echo 'model:'
    echo '  provider: "custom"'
    echo "  base_url: \"$CLOUD_URL\""
    echo "  api_key: \"$CLOUD_KEY\""
    echo "  default: \"$CLOUD_MODEL\""
    echo '# <<< nomad-cloud <<<'
    printf '%s\n' "$STRIPPED"
  } > "$CFGY"
  echo "OK: Nomad подключён к облаку $CLOUD_URL (модель $CLOUD_MODEL). Ключ записан в config.yaml."
fi

# 5b. Порты. Nomad — форк Hermes, порты по умолчанию у них одни и те же (API-сервер 8642, дашборд 9119): запущенные
#     рядом, они делят порт. API-сервер Nomad переводится на 8652 ключом в ЕГО config.yaml (тот же блок пишет
#     src/nomad-key.js). Порт дашборда в этой версии Nomad задаётся только флагом — nmd dashboard --port 9120
#     (флаг дописывает запускалка nmd, см. nomad_install_launcher).
#     Свой раздел platforms: человека: второй такой же ключ верхнего уровня затёр бы его настройки, поэтому порт
#     вписывается ВНУТРЬ существующего раздела (api_server → extra → port), если своего порта там нет.
if [ -n "$DRY" ]; then
  if [ -z "$NH_WHY" ]; then
    echo "  [dry-run] WOULD: в $CFGY дописать порт API-сервера Nomad 8652 (у Hermes остаётся 8642); дашборд — nmd dashboard --port 9120"
  fi
elif [ "$NH_OK" = "1" ] && [ ! -L "$CFGY" ]; then
  if [ -f "$CFGY" ] && grep -q '^# >>> nomad-ports' "$CFGY"; then
    :
  elif [ -f "$CFGY" ] && grep -Eq "^(platforms|\"platforms\"|'platforms')[[:blank:]]*:" "$CFGY"; then
    # Свой раздел platforms: человека (в том числе в фигурных скобках). Раньше он означал «порт не трогаю» — и API-сервер
    # Nomad оставался на 8642. Ключ узнаётся и в кавычках: иначе рядом лёг бы второй platforms:, и парсер потерял бы первый.
    PORT_TMP="$CFGY.hm-ports.$$"
    if nomad_api_port_inject "$CFGY" > "$PORT_TMP" 2>/dev/null; then PORT_RC=0; else PORT_RC=$?; fi
    case "$PORT_RC" in
      0)
        # cat поверх файла, а не mv: права config.yaml (в нём ключ) остаются прежними.
        if [ -s "$PORT_TMP" ] && cat "$PORT_TMP" > "$CFGY"; then
          echo "  Порты Nomad: в твой раздел platforms: вписан порт API-сервера 8652 (api_server → extra → port), остальное в разделе не тронуто. У Hermes остаётся 8642."
        else
          echo "  [warn] порт API-сервера Nomad в config.yaml не записан. Чтобы Nomad и Hermes не делили порт 8642, задай в разделе platforms: api_server → extra → port: 8652."
        fi ;;
      4) echo "  В config.yaml Nomad порт API-сервера уже задан тобой — не меняю. Если там 8642, Nomad и Hermes делят порт: поставь api_server → extra → port: 8652." ;;
      *) echo "  [warn] раздел platforms: в config.yaml Nomad (или api_server / extra в нём) записан так, что порт надёжно не вписать (строка, список, якорь) — порт API-сервера сам не вписан. Чтобы Nomad и Hermes не делили порт 8642, задай в нём api_server → extra → port: 8652." ;;
    esac
    rm -f "$PORT_TMP"
  else
    # Последняя строка файла без перевода строки — добавляем его, иначе блок приклеится к ней.
    if [ -s "$CFGY" ] && [ -n "$(tail -c 1 "$CFGY")" ]; then printf '\n' >> "$CFGY"; fi
    {
      echo '# >>> nomad-ports (managed by installer -- keeps Nomad off the Hermes ports 9119 / 8642) >>>'
      echo '# API server port is read from here. Dashboard port is a command-line flag: nmd dashboard --port 9120'
      echo 'platforms:'
      echo '  api_server:'
      echo '    extra:'
      echo '      port: 8652'
      echo '# <<< nomad-ports <<<'
    } >> "$CFGY"
    echo "  Порты Nomad: API-сервер 8652 (записан в config.yaml), дашборд — nmd dashboard --port 9120. У Hermes остаются 8642 и 9119."
  fi
fi

# P0-4: квитанция владения — ТОЧНЫЕ пути СОЗДАННЫХ артефактов (main соберёт в receipt).
# ВАЖНО: config.yaml каталога Nomad НЕ записываем — после установки это пользовательский конфиг.
# Vendor-only: клона ~/.nomad-src больше нет (источник — read-only вшитый vendor) → в
# квитанцию его НЕ пишем. Брендинг — ТОЛЬКО если МЫ его создали (чужой файл не присваиваем).
if [ -z "$DRY" ]; then
  # Команды — в ~/.local/bin и в каталоге команд uv, если он свой (UV_TOOL_BIN_DIR и т.п.); тул — там же, где его держит uv.
  RECEIPT_SEEN=""
  for bin in "$HOME/.local/bin" "$NOMAD_UV_BIN"; do
    case ":$RECEIPT_SEEN:" in *":$bin:"*) continue ;; esac
    RECEIPT_SEEN="$RECEIPT_SEEN:$bin"
    for shim in nmd nomad-agent nomad-acp; do
      [ -e "$bin/$shim" ] && echo "HM-RECEIPT path $bin/$shim"
    done
  done
  # P1-4: uv-тул называется по pyproject [project].name = nomad-agent.
  [ -d "$HOME/.local/share/uv/tools/nomad-agent" ] && echo "HM-RECEIPT path $HOME/.local/share/uv/tools/nomad-agent"
  if [ "$NOMAD_UV_TOOLS" != "$HOME/.local/share/uv/tools" ] && [ -d "$NOMAD_UV_TOOLS/nomad-agent" ]; then
    echo "HM-RECEIPT path $NOMAD_UV_TOOLS/nomad-agent"
  fi
  [ "$WROTE_SOUL" = "1" ] && [ -f "$NH/SOUL.md" ] && echo "HM-RECEIPT path $NH/SOUL.md"
  [ "$WROTE_SKIN" = "1" ] && [ -f "$NH/skins/nomad.yaml" ] && echo "HM-RECEIPT path $NH/skins/nomad.yaml"
  # Nomad отзывается только на nmd / nomad-agent / nomad-acp: ярлык hermes, ведущий в Nomad, убираем с дороги Hermes.
  nomad_hermes_alias_aside
fi

if have nmd; then echo "OK: nomad установлен ($(nmd --version 2>&1 | head -n1))"; else echo "Nomad установлен — команда nmd появится в PATH после перезапуска терминала."; fi
exit 0
