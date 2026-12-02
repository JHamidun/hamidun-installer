#!/usr/bin/env bash
# AI Memory (5-Layer Persistent Store + Local System One Decision Model) — macOS
# Зеркало scripts/windows/ai-memory.ps1 (та же раскладка, её же знает src/uninstall-targets.js):
#   • рантайм ~/.ai-memory/ai-memory-runtime.mjs + совместимый вход ~/.ai-memory/bin/ai-decide.mjs (одна строка
#     import рантайма — на него смотрят прежние записи MCP);
#   • команды ai-memory и ai-decide в ~/.local/bin (в PATH новых терминалов через ~/.zprofile и ~/.zshrc, без дублей);
#   • слои L1..L5 — только если их ещё нет: заметки и граф человека не перезаписываются;
#   • MCP-сервер «ai-memory» в ~/.claude.json — аддитивно: копия ~/.claude.json.bak, запись во временный
#     ~/.claude.json.tmp и перенос поверх (mv). Чужие ключи не трогаются; файл, который не разбирается как
#     JSON-объект или является ссылкой, не трогается вовсе. Итог печатается строкой; не вышло — «ЧАСТИЧНО:», код 121.
set -euo pipefail
DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"; source "$DIR/_lib.sh"
export PATH="/usr/local/bin:/opt/homebrew/bin:$HOME/.local/bin:$PATH"
DRY="${HM_DRY_RUN:-}"
# HM_REPAIR — «1» (починить всё) или список id через запятую («ai-memory,config»): починка одного компонента
# не переставляет соседние.
REPAIR=""
case ",${HM_REPAIR:-}," in *,1,*|*,ai-memory,*) REPAIR=1 ;; esac
CONFIG_SELECTED=0
case ",${HM_SELECTED:-}," in *,config,*) CONFIG_SELECTED=1 ;; esac

MEM_HOME="$HOME/.ai-memory"
BIN_DIR="$HOME/.local/bin"
SHIM_MEMORY="$BIN_DIR/ai-memory"
SHIM_DECIDE="$BIN_DIR/ai-decide"
RUNTIME_DST="$MEM_HOME/ai-memory-runtime.mjs"
COMPAT_DST="$MEM_HOME/bin/ai-decide.mjs"
CLAUDE_JSON="$HOME/.claude.json"
APP_ROOT="$(cd "$DIR/../.." && pwd)"
# Вшитый рантайм: в собранном приложении — <Resources>/ai-driverpack/runtimes (package.json → extraResources),
# в дереве разработки — <репозиторий>/src/ai-driverpack/runtimes.
RUNTIME_SRC="$APP_ROOT/ai-driverpack/runtimes/ai-memory-runtime.mjs"
if [ ! -f "$RUNTIME_SRC" ]; then
  RUNTIME_SRC="$APP_ROOT/src/ai-driverpack/runtimes/ai-memory-runtime.mjs"
fi

# ~/.local/bin в PATH новых терминалов. Общие помощники _lib.sh: строка с меткой HAMIDUN_LOCAL_BIN
# дописывается один раз (в ~/.zprofile — всегда, в ~/.zshrc — если её там ещё нет).
persist_bin_path() {
  persist_local_bin_zprofile
  persist_local_bin_path \
    || echo "  [warn] не удалось дописать ~/.local/bin в ~/.zshrc — добавь вручную: export PATH=\"\$HOME/.local/bin:\$PATH\""
}

if [ -n "$DRY" ]; then
  echo "  [dry-run] WOULD: развернуть 5-слойную память в $MEM_HOME (рантайм ai-memory-runtime.mjs) и команды ai-memory / ai-decide в $BIN_DIR, ~/.local/bin — в PATH (~/.zprofile, ~/.zshrc)"
  echo "  [dry-run] WOULD: зарегистрировать MCP-сервер ai-memory в ~/.claude.json (копия .claude.json.bak, запись .tmp и mv, чужие ключи не трогаю)"
  exit 0
fi

# ---- ~/.claude.json: строгий разбор, копия .bak, новый текст — в .tmp; перенос поверх (mv) делает shell ниже ----
# Коды выхода: 0 — .tmp готов к переносу, 10 — запись ai-memory уже есть, 11 — Claude Code ещё не настроен,
# 12 — файл трогать нельзя или запись не удалась. Единственная строка вывода — причина для человека.
run_mcp_registration() {
  local am_js='
const fs = require("fs");
const [cfgPath, runtime, configSelected] = process.argv.slice(1);
const finish = (code, msg) => { fs.writeSync(1, msg + "\n"); process.exit(code); };
let st = null;
try { st = fs.lstatSync(cfgPath); } catch (e) {
  if (e.code !== "ENOENT") finish(12, "~/.claude.json не читается (" + e.message + ")");
}
if (st && st.isSymbolicLink()) finish(12, "~/.claude.json — ссылка (symlink), внешний файл не трогаю");
if (st && !st.isFile()) finish(12, "~/.claude.json — не обычный файл");
if (!st && configSelected !== "1") finish(11, "Claude Code ещё не настроен (нет ~/.claude.json и конфиг не выбран)");
let raw = null;
let data = {};
if (st) {
  try { raw = fs.readFileSync(cfgPath); } catch (e) { finish(12, "~/.claude.json не читается (" + e.message + ")"); }
  let text = "";
  try { text = new TextDecoder("utf-8", { fatal: true }).decode(raw); } catch (e) { finish(12, "~/.claude.json не в кодировке UTF-8 — файл не трогаю"); }
  if (text.charCodeAt(0) === 0xFEFF) text = text.slice(1);
  if (text.trim()) {
    try { data = JSON.parse(text); } catch (e) { finish(12, "~/.claude.json не разбирается как JSON (" + e.message + ") — файл не трогаю"); }
  }
}
if (!data || typeof data !== "object" || Array.isArray(data)) finish(12, "~/.claude.json — не JSON-объект, файл не трогаю");
const ms = data.mcpServers;
if (ms !== undefined && (!ms || typeof ms !== "object" || Array.isArray(ms))) finish(12, "mcpServers в ~/.claude.json — не объект, файл не трогаю");
if (ms && Object.prototype.hasOwnProperty.call(ms, "ai-memory")) finish(10, "сервер ai-memory уже записан в ~/.claude.json");
const rootKeysBefore = Object.keys(data).length;
const serversBefore = Object.keys(ms || {}).length;
data.mcpServers = Object.assign({}, ms || {}, { "ai-memory": { type: "stdio", command: "node", args: [runtime, "mcp"] } });
const out = JSON.stringify(data, null, 2) + "\n";
try {
  const back = JSON.parse(out);
  if (!back.mcpServers || !back.mcpServers["ai-memory"]) throw new Error("записи нет");
  if (Object.keys(back).length !== rootKeysBefore + (ms === undefined ? 1 : 0)) throw new Error("число ключей корня изменилось");
  if (Object.keys(back.mcpServers).length !== serversBefore + 1) throw new Error("число серверов mcpServers изменилось");
} catch (e) { finish(12, "самопроверка новой записи не прошла (" + e.message + ") — ~/.claude.json оставляю как есть"); }
const mode = st ? (st.mode & 0o777) : 0o600;
const bak = cfgPath + ".bak";
const tmp = cfgPath + ".tmp";
try {
  if (raw) {
    try { fs.unlinkSync(bak); } catch (e) { if (e.code !== "ENOENT") throw e; }
    fs.writeFileSync(bak, raw, { flag: "wx", mode });
  }
  try { fs.unlinkSync(tmp); } catch (e) { if (e.code !== "ENOENT") throw e; }
  fs.writeFileSync(tmp, out, { flag: "wx", mode });
} catch (e) {
  try { fs.unlinkSync(tmp); } catch (e2) {}
  finish(12, "запись копии или временного файла не удалась (" + e.message + ")");
}
finish(0, raw ? "копия до правки: ~/.claude.json.bak" : "создан ~/.claude.json с разделом mcpServers");
'
  AM_RC=0
  AM_MSG="$(node -e "$am_js" "$CLAUDE_JSON" "$RUNTIME_DST" "$CONFIG_SELECTED" 2>&1)" || AM_RC=$?
  AM_MSG="$(printf '%s\n' "$AM_MSG" | tail -n 1)"
  MCP_FAIL=""
  case "$AM_RC" in
    0)
      if mv -f "$CLAUDE_JSON.tmp" "$CLAUDE_JSON"; then
        MCP_ADDED=1
      else
        rm -f "$CLAUDE_JSON.tmp" 2>/dev/null || true
        MCP_FAIL="перенос ~/.claude.json.tmp поверх ~/.claude.json (mv) не удался"
      fi
      ;;
    10|11) MCP_ADDED=0 ;;
    *) MCP_FAIL="${AM_MSG:-node завершился с кодом $AM_RC}" ;;
  esac
}

if [ -z "$REPAIR" ] && [ -f "$RUNTIME_DST" ] && [ -x "$SHIM_MEMORY" ] && [ -x "$SHIM_DECIDE" ]; then
  if have node; then
    MCP_ADDED=0
    run_mcp_registration
    if [ -n "$MCP_FAIL" ]; then
      persist_bin_path
      echo "Память и команды ai-memory / ai-decide уже установлены: $MEM_HOME"
      echo "ЧАСТИЧНО: MCP-сервер ai-memory не зарегистрирован в ~/.claude.json — $MCP_FAIL. Добавь его вручную из ~/.ai-memory/mcp-config.json."
      exit 121
    fi
    if [ "$MCP_ADDED" = "1" ]; then
      persist_bin_path
      echo "MCP-сервер ai-memory зарегистрирован в ~/.claude.json ($AM_MSG). Перезапусти Claude Code, чтобы он подхватил сервер."
      exit 0
    fi
  fi
  echo "5-слойная система памяти (ai-memory, ai-decide) уже установлена — бережно сохраняю существующие заметки и граф. Пропускаю."
  persist_bin_path
  exit 120
fi

if ! have node; then
  echo "ОШИБКА: Node.js не найден — сначала установи компонент Node.js LTS."
  exit 1
fi

if [ ! -f "$RUNTIME_SRC" ]; then
  echo "ОШИБКА: вшитый модуль памяти не найден ($RUNTIME_SRC)."
  exit 1
fi

mkdir -p "$MEM_HOME/bin" "$MEM_HOME/notes" "$BIN_DIR"
rm -f "$RUNTIME_DST"
cp "$RUNTIME_SRC" "$RUNTIME_DST"
chmod 755 "$RUNTIME_DST"
rm -f "$COMPAT_DST"
printf '%s\n' "// Compatibility entry point (Hamidun Setup, AI DriverPack): the runtime lives one level up." \
  "import '../ai-memory-runtime.mjs';" > "$COMPAT_DST"

# Обе команды — один и тот же рантайм: ai-memory (имя компонента) и ai-decide (System One, MCP: ai-decide mcp).
for shim in "$SHIM_MEMORY" "$SHIM_DECIDE"; do
  rm -f "$shim"
  printf '%s\n' '#!/usr/bin/env bash' 'exec node "$HOME/.ai-memory/ai-memory-runtime.mjs" "$@"' > "$shim"
  chmod 755 "$shim"
done

# Слои L1..L5 — только если их ещё нет (заметки и граф человека не перезаписываем).
if [ ! -f "$MEM_HOME/MEMORY.md" ]; then
  printf '# AI Memory — Layer 1 Hot Index\n\n> Auto-maintained index of active rules, project decisions, and debugging trajectories.\n\n' > "$MEM_HOME/MEMORY.md"
fi
if [ ! -f "$MEM_HOME/graph.json" ]; then
  printf '{\n  "nodes": {},\n  "edges": []\n}\n' > "$MEM_HOME/graph.json"
fi
for jf in trajectories.jsonl sessions.jsonl; do
  if [ ! -f "$MEM_HOME/$jf" ]; then : > "$MEM_HOME/$jf"; fi
done

for must in "$RUNTIME_DST" "$COMPAT_DST" "$SHIM_MEMORY" "$SHIM_DECIDE"; do
  if [ ! -f "$must" ]; then
    echo "ОШИБКА: после развёртывания нет файла $must — установка памяти не подтверждена."
    exit 1
  fi
done
persist_bin_path

# Образец настроек MCP — для других клиентов (Cursor, Codex, Hermes) и для ручной правки.
if ! node -e '
const fs = require("fs");
const [out, runtime] = process.argv.slice(1);
const cfg = { mcpServers: { "ai-memory": { type: "stdio", command: "node", args: [runtime, "mcp"] } } };
fs.writeFileSync(out, JSON.stringify(cfg, null, 2) + "\n");
' "$MEM_HOME/mcp-config.json" "$RUNTIME_DST"; then
  echo "  [warn] образец ~/.ai-memory/mcp-config.json не записан — на установку это не влияет."
fi

# ---- ~/.claude.json: итог регистрации (функция run_mcp_registration выше) ----
MCP_ADDED=0
run_mcp_registration
if [ "$AM_RC" = "0" ] && [ "$MCP_ADDED" = "1" ]; then
  echo "MCP-сервер ai-memory зарегистрирован в ~/.claude.json ($AM_MSG). Перезапусти Claude Code, чтобы он подхватил сервер."
elif [ "$AM_RC" = "10" ]; then
  echo "MCP-сервер ai-memory: $AM_MSG — оставляю как есть."
elif [ "$AM_RC" = "11" ]; then
  echo "MCP-сервер ai-memory не регистрирую: $AM_MSG. Готовые настройки — ~/.ai-memory/mcp-config.json."
fi
if [ -n "$MCP_FAIL" ]; then
  echo "Память и команды ai-memory / ai-decide установлены: $MEM_HOME"
  echo "ЧАСТИЧНО: MCP-сервер ai-memory не зарегистрирован в ~/.claude.json — $MCP_FAIL. Добавь его вручную из ~/.ai-memory/mcp-config.json."
  exit 121
fi

echo "5-слойная система памяти и локальная Decision-модель установлены: $MEM_HOME (команды ai-memory и ai-decide)"
exit 0
