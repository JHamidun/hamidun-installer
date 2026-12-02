#!/usr/bin/env bash
# Локальная Decision-модель ONNX для Claude Code (компонент local-decision) — macOS (зеркало scripts/windows/local-decision.ps1)
# Встраивается прямо в ~/.claude: к каждому запросу хук UserPromptSubmit подсказывает нужные скиллы и заметки памяти.
# Шаги 1–3 идут первыми и состоят только из присваиваний и встроенных команд bash: ни одной внешней программы и ни
# одной подстановки команды, пока не пройдена проверка на root.
#   1. Хостовая защита: в ~/.claude уже работает личный роутер hooks/skill-router-hook.py — шаг пропускается целиком
#      (exit 120) ДО любой записи на диск.
#   2. HM_DRY_RUN — только план: ни одной записи и ни одного запуска. HM_REPAIR=1 или список «…,local-decision,…» —
#      переустановка.
#   3. Только от обычного пользователя: под root (sudo) — отказ (exit 1) ДО запуска чего-либо вообще (ни из PATH, ни
#      из профиля: uv, python, node из ~/.local/bin): компоненту права администратора не нужны ("needsAdmin": false), а
#      исполнять под root файлы, которые может подменить сам пользователь, — подъём привилегий. Дальше umask 077: всё
#      созданное — только для владельца. Лишь после этого bash сам находит каталог скрипта (срез пути, cd -P и pwd -P),
#      подгружает общие функции установщика и сверяет песочницу теста.
#   4. Уже установлено целиком — exit 120: роутер и хук на месте, разрешение говорит "ready", "onnxReady" и
#      "hookRegistered": true, наш хук в settings.json — ровно node "<хук>" с timeout 1, пакеты окружения и модель на
#      месте, а приватность готова (privacy_ready): каталоги проходят проверку ниже, разрешение, decision-python.txt,
#      маркер владения, notes_vectors.* и каждый файл cache/ipc — одна жёсткая ссылка и 0600, кэшей первой версии нет.
#      Частичную установку ("ready": false) и прежний хук с timeout 2 повторный запуск доделывает.
#   5. Ни одно звено от $HOME до наших файлов не ссылка, каталоги принадлежат тебе; $HOME, ~/.claude, hooks и scripts —
#      без записи для группы и остальных (0o022), memory-graph, cache, onnx, ~/.ai-driverpack, owned и ipc — приватные
#      0700 (0o077); на macOS у звеньев нет записей ACL «allow» с правом записи для чужих, у приватных каталогов — ни
#      одной записи «allow» для чужих вовсе (иначе они наследуются каждым новым файлом), а каждый приватный файл
#      (разрешение, маркеры, notes_vectors.*, кэш, ipc, модель) проверяется и по ACL. На macOS и Linux ВСЁ это — LD_DIRFD_PY:
#      каталоги создаются и чинятся (bootstrap-dirs: mkdirat 0700, fchmod, снятие ACL), проверки шага 3 (permit-ready,
#      hook-registered, privacy-ready, models-ok) и все записи (write_atomic_file, стейдж, скачивание — curl пишет только в
#      свой stdout, копия .bak и уборка модели, memory_vec.py и settings.json с их копиями .bak) идут относительно
#      дескрипторов каталогов (O_DIRECTORY|O_NOFOLLOW на каждом звене от $HOME, O_EXCL-временный файл, renameat), а ACL
#      macOS читается и снимается только на открытом дескрипторе (acl_get_fd_np / acl_set_fd_np) — ни /bin/ls, ни
#      /bin/chmod; временный файл получает режим и теряет унаследованный ACL, пока он пуст, а в неприватном каталоге ещё и
#      рождается в приватном стейдже. node и оболочка по путям в ~/.claude там не создают и не пишут ничего; по путям
#      остаются только uv / python3 -m venv и rm -rf прежнего окружения внутри ~/.ai-driverpack/decision-venv. Без
#      Python с dir_fd ~/.claude не трогается: сначала окружение, его python и пишет. Кэши первой версии:
#      skills_router_* убираются, notes_vectors.* — приватными.
#   6. Окружение ~/.ai-driverpack/decision-venv: uv venv + uv pip install onnxruntime tokenizers numpy только готовыми
#      колёсами (--only-binary :all:, компилятор не запускается никогда); без uv — python3 -m venv и -m pip.
#   7. Модель Xenova/paraphrase-multilingual-MiniLM-L12-v2 @ 2c4055b1, пять файлов: уже лежит с верным SHA-256 — не
#      качается; иначе скачивается в приватный каталог со случайным именем внутри onnx (0700), размер и SHA-256
#      сверяются ДО переноса (fail-closed: каталог удаляется при любом исходе). На macOS и Linux всё это — один вызов
#      LD_DIRFD_PY install-models под дескрипторами от $HOME до стейджа. Запасной путь Git Bash (Windows) — mktemp -d и
#      один вызов node на файл: dev:ino каталогов от $HOME до стейджа сверяются со снимком, снятым до скачивания;
#      подменённый каталог, ссылка или каталог на месте цели — отказ, ничего не перенесено.
#   8. Роутер → ~/.claude/scripts/skill_decision_router.py, хук → ~/.claude/hooks/skill-decision-hook.mjs, маркеры —
#      через временный файл mktemp (эксклюзивно, случайное имя) и mv, а не усечением на месте: ссылка или жёсткая
#      ссылка на месте цели не уводит запись в чужой файл. memory_vec.py со старым жёстким путём к памяти правится
#      (копия memory_vec.py.bak при первой правке), если это обычный файл с одной жёсткой ссылкой.
#   9. Хук UserPromptSubmit (timeout 1 с) в ~/.claude/settings.json: на macOS и Linux — целиком в LD_DIRFD_PY settings
#      (чтение, копия settings.json.bak и запись относительно дескриптора ~/.claude), под Git Bash — в node: копия
#      settings.json.bak, новый текст во временный файл со случайным именем (wx), перед rename — сверка, что ~/.claude и
#      settings.json всё те же. Наша прежняя запись (timeout 2, другой путь) приводится к timeout 1 на месте, без второй
#      группы. Ссылку и файл, который не разбирается как JSON-объект, не трогаем; прочие ключи и хуки сохраняются.
#  10. Индекс скиллов и памяти (skill_decision_router.py build --require-onnx); не собрался или собрался только
#      лексически (ONNX не поднялся, код 2) — ЧАСТИЧНО (exit 121), а не «готово».
#  11. Разрешение ~/.ai-driverpack/local-decision.json пишется последним — после хука и индекса — с честной готовностью:
#      ready, onnxReady, hookRegistered, mock.
# Тест: HM_TEST_SANDBOX=1 и HM_DECISION_MOCK_ONNX_DIR — модель копируется из папки-заглушки, сеть и Python не трогаются;
# HOME обязан ФИЗИЧЕСКИ лежать внутри HM_SANDBOX_DIR (сверка после cd -P / pwd -P: «<песочница>/../чужое» не пройдёт).
# Вне песочницы заглушка игнорируется.
set -euo pipefail
# До проверки на root — только присваивания и встроенные команды bash: ни внешних программ, ни подстановки команд.
DRY="${HM_DRY_RUN:-}"
REPAIR=""
case ",${HM_REPAIR:-}," in *,1,*|*,local-decision,*) REPAIR=1 ;; esac
TEST=""
[ "${HM_TEST_SANDBOX:-}" = "1" ] && TEST=1
MOCK=""

MODEL_REPO="Xenova/paraphrase-multilingual-MiniLM-L12-v2"
MODEL_REV="2c4055b12046f11709e9df2c122e59ffbdc2f900"
MODEL_BASE="https://huggingface.co/$MODEL_REPO/resolve/$MODEL_REV"
# remote-путь, имя, байты, SHA-256
MODEL_FILES="onnx/model_quantized.onnx model_quantized.onnx 118308126 66fc00f5f29afcaff34092e1bdd20008ca3918265a82fb9695a551e510cc4ebc
tokenizer.json tokenizer.json 17082913 b60b6b43406a48bf3638526314f3d232d97058bc93472ff2de930d43686fa441
config.json config.json 673 05b570bff786faa5c4604152aa16f19f77ed6dfc31e47dd0f3dd987078693ac7
tokenizer_config.json tokenizer_config.json 496 3f5961b9ac86288cccdb97f32fb848d6187c78e1603958c53f3ea1f296b7d8a2
special_tokens_map.json special_tokens_map.json 280 06e405a36dfe4b9604f484f6a1e619af1a7f7d09e34a8555eb0b77b66318067f"

CLAUDE_HOME_DIR="$HOME/.claude"
HOOKS_DIR="$CLAUDE_HOME_DIR/hooks"
SCRIPTS_DIR="$CLAUDE_HOME_DIR/scripts"
GRAPH_DIR="$CLAUDE_HOME_DIR/memory-graph"
CACHE_DIR="$GRAPH_DIR/cache"
ONNX_DIR="$GRAPH_DIR/onnx"
SETTINGS="$CLAUDE_HOME_DIR/settings.json"
PERSONAL="$HOOKS_DIR/skill-router-hook.py"
ROUTER_DST="$SCRIPTS_DIR/skill_decision_router.py"
HOOK_DST="$HOOKS_DIR/skill-decision-hook.mjs"
MEM_VEC="$SCRIPTS_DIR/memory_vec.py"
PACK_DIR="$HOME/.ai-driverpack"
VENV="$PACK_DIR/decision-venv"
VENV_PY="$VENV/bin/python"
VENV_READY="$VENV/.hm-ready"
PY_TXT="$PACK_DIR/decision-python.txt"
PERMIT="$PACK_DIR/local-decision.json"
OWNED="$PACK_DIR/owned/local-decision"
PY_PKGS="onnxruntime>=1.17,<2 tokenizers>=0.15,<1 numpy>=1.24,<3"

# --- 1. Хостовая защита: личный роутер владельца — ни одной записи -------------------------------------------------
if [ -e "$PERSONAL" ] || [ -L "$PERSONAL" ]; then
  echo "В ~/.claude уже работает личный роутер скиллов (hooks/skill-router-hook.py) — его не трогаю и Decision-модель не ставлю. Пропускаю."
  exit 120
fi

if [ -n "$DRY" ]; then
  echo "  [dry-run] WOULD: создать окружение $VENV (uv venv, Python 3.12) и поставить onnxruntime, tokenizers, numpy только готовыми колёсами"
  echo "  [dry-run] WOULD: проверить или скачать модель $MODEL_REPO@${MODEL_REV:0:8} (5 файлов, ~135 МБ, SHA-256 сверяется до переноса) в $ONNX_DIR"
  echo "  [dry-run] WOULD: положить роутер $ROUTER_DST и хук $HOOK_DST, добавить хук UserPromptSubmit в ~/.claude/settings.json (копия .bak, чужие ключи и хуки не трогаю)"
  echo "  [dry-run] WOULD: собрать индекс скиллов и памяти (skill_decision_router.py build --require-onnx) в $GRAPH_DIR"
  exit 0
fi

# --- 2. Только обычный пользователь: под root — отказ до запуска чего-либо вообще -----------------------------------
# $EUID ставит сам bash (только чтение); id — по абсолютному пути, а не из PATH, где ниже окажется ~/.local/bin.
if [ "${EUID:-$(/usr/bin/id -u)}" = "0" ]; then
  echo "ОШИБКА: Этот компонент ставится от обычного пользователя без sudo/root — перезапусти без sudo."
  exit 1
fi
umask 077

# Каталог скрипта находит сам bash: срез пути до последнего «/», затем cd -P и pwd -P (CDPATH не участвует).
SELF="${BASH_SOURCE[0]}"
case "$SELF" in */*) SELF_DIR="${SELF%/*}" ;; *) SELF_DIR="." ;; esac
DIR="$( CDPATH='' cd -P -- "${SELF_DIR:-/}" && pwd -P )" || { echo "ОШИБКА: не удалось определить каталог скрипта ($SELF)."; exit 1; }
source "$DIR/_lib.sh"

# Физический путь каталога: только встроенные cd -P и pwd -P — ничего из PATH, CDPATH не участвует.
canon_dir() { ( CDPATH='' cd -P -- "$1" 2>/dev/null && pwd -P ) || return 1; }

if [ -n "$TEST" ]; then
  h=""; s=""
  h="$(canon_dir "$HOME")" || h=""
  if [ -n "${HM_SANDBOX_DIR:-}" ]; then s="$(canon_dir "$HM_SANDBOX_DIR")" || s=""; fi
  # Прогон тестов под Git Bash: HOME и HM_SANDBOX_DIR могут прийти в разной записи (/tmp/… и C:/Users/…).
  if [ -n "$h" ] && [ -n "$s" ] && have cygpath; then h="$(cygpath -m "$h")"; s="$(cygpath -m "$s")"; fi
  h="${h//\\//}"; s="${s//\\//}"; s="${s%/}"
  case "$s" in ""|?:) s="" ;; esac   # корень диска или «/» песочницей не бывает
  case "$h/" in
    "${s:-/nonexistent-sandbox}"/*) ;;
    *) echo "ОШИБКА: тестовый режим (HM_TEST_SANDBOX=1) разрешён только с HOME физически внутри HM_SANDBOX_DIR — настоящий профиль не трогаю."; exit 1 ;;
  esac
  MOCK="${HM_DECISION_MOCK_ONNX_DIR:-}"
fi

APP_ROOT="$(CDPATH='' cd -P -- "$DIR/../.." && pwd -P)"
RT_DIR="$APP_ROOT/ai-driverpack/runtimes"
[ -f "$RT_DIR/claude-decision-router.py" ] || RT_DIR="$APP_ROOT/src/ai-driverpack/runtimes"
ROUTER_SRC="$RT_DIR/claude-decision-router.py"
HOOK_SRC="$RT_DIR/skill-decision-hook.mjs"
export PATH="/usr/local/bin:/opt/homebrew/bin:$HOME/.local/bin:$PATH"
LD_HOME="${HOME%/}"
LD_REPAIRED=""

# Первый Python 3 с настоящим dir_fd (POSIX): окружение компонента, Homebrew, /usr/local, PATH, системный — последним.
# На Mac без Command Line Tools /usr/bin/python3 — заглушка установщика Xcode (запуск открывает окно): её не трогаем.
# Под Git Bash (Windows) — пусто: там работает запасной путь на node. Ищется сразу: на macOS и Linux проверки шага 3,
# каталоги шага 4 и все записи дальше идут только через него (LD_DIRFD_PY).
find_posix_py() {
  case "${OSTYPE:-}" in darwin*|linux*) ;; *) return 0 ;; esac
  local py c stub=""
  c="$(command -v python3 2>/dev/null || true)"
  case "${OSTYPE:-}" in
    darwin*) [ -x /Library/Developer/CommandLineTools/usr/bin/python3 ] || [ -d /Applications/Xcode.app ] || stub=/usr/bin/python3 ;;
  esac
  for py in "$VENV_PY" /opt/homebrew/bin/python3 /usr/local/bin/python3 "$c" /usr/bin/python3; do
    [ -n "$py" ] && [ -x "$py" ] && [ "$py" != "$stub" ] || continue
    if "$py" -I -c 'import os, sys; sys.exit(0 if os.name == "posix" and os.open in os.supports_dir_fd and os.stat in os.supports_dir_fd else 1)' </dev/null >/dev/null 2>&1; then
      printf '%s\n' "$py"
      return 0
    fi
  done
  return 0
}
POSIX_PY="$(find_posix_py)"

# --- Проверка каталогов (node): от $HOME до наших файлов -----------------------------------------------------------
# Аргументы — пары «вид путь»: A <путь> — звено пути (каталог, не ссылка, твой, без записи для группы и остальных: маска 0o022),
# P <путь> — приватный каталог компонента (ещё и без чтения: 0o077), O <путь> — приватный, если есть. Под Windows (Git
# Bash) биты режима и uid ничего не значат — там только тип. На macOS ещё и расширенные ACL (/bin/ls -lde): у звена пути
# запись «разрешить» с правом записи для кого-либо, кроме тебя (user:<имя>), — отказ; у приватного каталога — ЛЮБАЯ запись
# «разрешить» для чужих (чтение открывает файлы, а запись с file_inherit наследует каждый новый файл).
LD_DIR_CHECK_JS='
// >>> ld-dir-check
const fs = require("fs");
const posix = process.platform !== "win32";
const darwin = process.platform === "darwin";
const bad = (p, why) => { process.stderr.write("ОШИБКА: " + p + " — " + why + "\n"); process.exit(1); };
const WRITE = ["write", "append", "add_file", "add_subdirectory", "delete_child", "delete", "writeattr", "writeextattr", "writesecurity", "chown"];
const me = posix ? process.geteuid() : -1;
const seen = [];
const args = process.argv.slice(1);
for (let i = 0; i + 1 < args.length; i += 2) {
  const kind = args[i];
  const p = args[i + 1];
  let st = null;
  try { st = fs.lstatSync(p); } catch (e) {
    if (kind === "O" && e.code === "ENOENT") continue;
    bad(p, "не читается (" + (e.code || e.message) + ")");
  }
  if (st.isSymbolicLink() || !st.isDirectory()) bad(p, "ссылка или не каталог");
  seen.push([p, kind !== "A"]);
  if (!posix) continue;
  if (st.uid !== me) bad(p, "принадлежит не тебе");
  const mask = kind === "A" ? 0o022 : 0o077;
  if ((st.mode & mask) !== 0) {
    bad(p, (kind === "A" ? "открыт на запись для группы или остальных" : "открыт для группы или остальных") + " (права " + (st.mode & 0o777).toString(8) + ")");
  }
}
if (darwin) {
  const user = "user:" + require("os").userInfo().username;
  for (const [p, priv] of seen) {
    let out = "";
    try { out = String(require("child_process").execFileSync("/bin/ls", ["-lde", "--", p], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] })); }
    catch (e) { bad(p, "не удалось прочитать ACL (/bin/ls -lde)"); }
    for (const line of out.split("\n").slice(1)) {
      const m = /^\s*\d+:\s*(.+)$/.exec(line);
      if (!m) continue;
      const ace = /^(.*?)\s+(?:inherited\s+)?(allow|deny)\s+([a-z_,]+)\s*$/.exec(m[1].trim());
      if (!ace) bad(p, "непонятная запись ACL: " + m[1].trim());
      if (ace[2] !== "allow" || ace[1] === user) continue;
      const risky = priv ? ace[3].split(",") : ace[3].split(",").filter((r) => WRITE.includes(r));
      if (risky.length) bad(p, "ACL разрешает " + ace[1] + ": " + risky.join(",") + (priv ? " — приватный каталог открыт для чужих" : " — каталог открыт для чужих"));
    }
  }
}
// <<< ld-dir-check
'

# Приватность готова (только чтение): разрешение, закреплённый python (вне заглушки), маркер владения (если есть),
# notes_vectors.* (если есть) и каждый файл в cache и ipc — обычный файл (не ссылка) с ОДНОЙ жёсткой ссылкой, а вне
# Windows ещё твой и без прав для группы и остальных; на macOS у всех этих файлов (один вызов /bin/ls -lde на все) нет ни
# одной записи ACL «allow» для кого-либо, кроме тебя: 0600 с «user:bob allow read» bob читает всё равно. Устаревших
# skills_router_* в memory-graph нет. Код 0 — готово.
LD_PRIVACY_JS='
// >>> ld-privacy
const fs = require("fs");
const path = require("path");
const [graph, cache, ipc, permit, pyTxt, owned] = process.argv.slice(1);
const posix = process.platform !== "win32";
const me = posix ? process.geteuid() : -1;
const files = [];
const lst = (p) => { try { return fs.lstatSync(p); } catch (e) { if (e.code === "ENOENT") return null; throw e; } };
const priv = (p) => { const st = lst(p); files.push(p); return !!st && st.isFile() && !st.isSymbolicLink() && st.nlink === 1 && (!posix || (st.uid === me && (st.mode & 0o077) === 0)); };
const no = (why) => { process.stderr.write("не готово: " + why + "\n"); process.exit(1); };
if (!priv(permit)) no(permit);
if (pyTxt !== "-" && !priv(pyTxt)) no(pyTxt);
if (lst(owned) && !priv(owned)) no(owned);
for (const n of ["skills_router_vectors.npz", "skills_router_meta.json", "skills_router_server.json"]) if (lst(path.join(graph, n))) no(n);
for (const n of ["notes_vectors.npz", "notes_vectors.json"]) { const p = path.join(graph, n); if (lst(p) && !priv(p)) no(p); }
for (const d of [cache, ipc]) {
  if (!lst(d)) continue;
  for (const n of fs.readdirSync(d)) if (!priv(path.join(d, n))) no(path.join(d, n));
}
if (process.platform === "darwin" && files.length) {
  const user = "user:" + require("os").userInfo().username;
  let out = "";
  try { out = String(require("child_process").execFileSync("/bin/ls", ["-lde", "--", ...files], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], maxBuffer: 64 * 1024 * 1024 })); }
  catch (e) { no("не удалось прочитать ACL файлов (/bin/ls -lde)"); }
  for (const line of out.split("\n")) {
    const m = /^\s*\d+:\s*(.+)$/.exec(line);
    if (!m) continue;
    const ace = /^(.*?)\s+(?:inherited\s+)?(allow|deny)\s+([a-z_,]+)\s*$/.exec(m[1].trim());
    if (!ace) no("непонятная запись ACL: " + m[1].trim());
    if (ace[2] === "allow" && ace[1] !== user) no("ACL файла разрешает " + ace[1] + ": " + ace[3]);
  }
}
// <<< ld-privacy
'

# Кэши первой версии и файлы приватных каталогов — запасной путь без POSIX-Python (Git Bash под Windows): skills_router_*
# в memory-graph снимаются (сама запись: ссылка снимается как ссылка), notes_vectors.* и файлы cache/ipc с несколькими
# жёсткими ссылками (вне Windows — и с правами для чужих) пересоздаются байт в байт новым файлом (wx, 0600) и rename.
# Ссылка или каталог в приватном каталоге — отказ; старый временный файл записи и файл больше 64 МБ — убираются.
LD_LEGACY_JS='
// >>> ld-legacy
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const [graph, cache, ipc] = process.argv.slice(1);
const posix = process.platform !== "win32";
const me = posix ? process.geteuid() : -1;
const MAX = 64 * 1024 * 1024;
const TMP = /\.tmp-\d+-[0-9a-f]{16}$|^\.hm\.[0-9A-Za-z]{6,16}$/;
const fail = (why) => { process.stderr.write("ОШИБКА: " + why + "\n"); process.exit(1); };
const lst = (p) => { try { return fs.lstatSync(p, { bigint: true }); } catch (e) { if (e.code === "ENOENT") return null; throw e; } };
const isPriv = (st) => st.nlink === 1n && (!posix || (Number(st.uid) === me && (Number(st.mode) & 0o077) === 0));
const remake = (p, st) => {
  const fd = fs.openSync(p, "r");
  let data = null;
  try {
    const f = fs.fstatSync(fd, { bigint: true });
    // inode сверяется везде; dev — только вне Windows: там lstat в node отдаёт dev 0, а fstat — серийный номер тома
    // (повторная сверка ниже — lstat с lstat: там dev сравним и под Windows).
    if (!f.isFile() || f.ino !== st.ino || (posix && f.dev !== st.dev)) fail(p + " подменили во время чтения");
    if (posix && Number(f.uid) !== me) fail(p + " принадлежит не тебе");
    if (f.size > BigInt(MAX)) fail(p + " больше 64 МБ — не переписываю");
    data = fs.readFileSync(fd);
  } finally { fs.closeSync(fd); }
  const now = lst(p);
  if (!now || now.dev !== st.dev || now.ino !== st.ino || now.size !== st.size || now.mtimeNs !== st.mtimeNs) return;
  const tmp = path.join(path.parse(p).dir, ".hm." + crypto.randomBytes(8).toString("hex"));
  const out = fs.openSync(tmp, "wx", 0o600);
  try { fs.writeFileSync(out, data); fs.fchmodSync(out, 0o600); } finally { fs.closeSync(out); }
  try { fs.renameSync(tmp, p); } catch (e) { try { fs.unlinkSync(tmp); } catch (e2) {} throw e; }
  process.stdout.write("  пересоздан приватным (одна жёсткая ссылка, 0600): " + p + "\n");
};
try {
  for (const n of ["skills_router_vectors.npz", "skills_router_meta.json", "skills_router_server.json"]) {
    const p = path.join(graph, n);
    const st = lst(p);
    if (!st) continue;
    if (st.isDirectory() && !st.isSymbolicLink()) fail(p + " — каталог на месте устаревшего кэша роутера");
    fs.unlinkSync(p);
    process.stdout.write("  убран устаревший кэш роутера: " + n + "\n");
  }
  for (const n of ["notes_vectors.npz", "notes_vectors.json"]) {
    const p = path.join(graph, n);
    const st = lst(p);
    if (!st) continue;
    if (st.isSymbolicLink() || !st.isFile()) fail(p + " — ссылка или не обычный файл");
    if (!isPriv(st)) remake(p, st);
  }
  for (const d of [cache, ipc]) {
    if (!lst(d)) continue;
    for (const n of fs.readdirSync(d)) {
      const p = path.join(d, n);
      const st = lst(p);
      if (!st) continue;
      if (st.isSymbolicLink() || st.isDirectory()) fail(p + " — ссылка или каталог в приватном каталоге");
      const temp = TMP.test(n);
      if (temp || !st.isFile() || st.size > BigInt(MAX)) {
        if (temp && Date.now() - Number(st.mtimeMs) <= 300000) continue;
        fs.unlinkSync(p);
        continue;
      }
      if (!isPriv(st)) remake(p, st);
    }
  }
} catch (e) { fail("кэши не приведены к приватным (" + (e.code || e.message) + ")"); }
// <<< ld-legacy
'

# Запись относительно дескрипторов каталогов (POSIX, Python 3 stdlib): каждый ход от $HOME открывается os.open(звено,
# O_RDONLY|O_DIRECTORY|O_NOFOLLOW|O_CLOEXEC, dir_fd=родитель) и сверяется fstat (каталог, твой uid, маска 0o022 у звеньев
# пути и 0o077 у приватных каталогов — memory-graph, cache, onnx, ipc, ~/.ai-driverpack, owned) и, на macOS, ACL на ЭТОМ ЖЕ
# дескрипторе: у звена пути ни одной записи «allow» с правом записи для чужих, у приватного — ни одной записи «allow» для
# чужих вовсе; дальше — только *at-вызовы: stat(follow_symlinks=False), open(O_EXCL|O_NOFOLLOW), replace/link/unlink/
# mkdir/rmdir с dir_fd. Строка пути после проверки больше не разрешается заново — подменить звено нечем.
# ACL macOS читается и снимается только по открытому дескриптору (acl_get_fd_np / acl_set_fd_np из libSystem через ctypes,
# файл и каталог одинаково) — ни /bin/ls, ни /bin/chmod, ни одного подпроцесса и ни одного пути. Новый временный файл
# получает режим (fchmod) и теряет унаследованные записи ACL (со сверкой) ПОКА ОН ПУСТ — до первого байта содержимого; а
# если каталог записи не приватный (~/.claude, hooks, scripts), то и рождается он не в нём, а в приватном стейдже
# .hm-stage.<hex> внутри (mkdirat 0700, ACL снят и сверен по дескриптору ДО создания файла): чужой, у кого нет поиска по
# стейджу, не откроет файл и с дескриптором каталога, взятым раньше. Остался доступ для чужих — отказ, ничего не публикуется.
#   write <home> <отн. каталог> <имя> <режим>     — stdin → временный .hm.<hex> (O_EXCL) → fchmod → replace на имя;
#   legacy <home>                                 — skills_router_* снимаются (unlinkat), notes_vectors.* и файлы cache/ipc —
#     приватными (одна ссылка, 0600, на macOS без ACL для чужих) байт в байт;
#   models-ok <home> <1|пусто>                    — пять файлов модели (stdin: remote имя байты sha) на месте: SHA-256 и длина
#     с открытого дескриптора, одна ссылка, твой, 0600, без ACL для чужих (1 — песочница-заглушка: достаточно непустого);
#   install-models <home> <owned> <заглушка|-> <url> — стейдж .hm-stage.<hex> (mkdirat 0700) внутри onnx, каждый файл —
#     O_EXCL в стейдже: копия из заглушки или поток curl (пишет ТОЛЬКО в свой stdout) прямо в дескриптор; размер и SHA-256
#     сверяются ДО переноса, копия .bak прежнего чужого файла (linkat), renameat в onnx, стейдж убирается (unlinkat, rmdirat);
#   memvec <home>                                 — memory_vec.py со старым жёстким путём к памяти: копия .bak (O_EXCL + linkat,
#     без перезаписи), новый текст — O_EXCL + renameat, права файла сохраняются;
#   settings <home> <хук>                         — хук UserPromptSubmit в settings.json (timeout 1): чтение, копия .bak и запись —
#     всё относительно дескриптора ~/.claude. Коды: 0 — записано, 10 — уже такая запись, 12 — файл не трогаю;
#   bootstrap-dirs <home>                         — каталоги компонента (шаг 4): недостающие — mkdirat 0700, звенья пути
#     проверяются, memory-graph чинится (fchmod 0700, ACL снимается по дескриптору), прочие приватные — приватны;
#   check-dirs <home> <1|пусто>                   — та же проверка без единой записи (1 — memory-graph уже починен);
#   privacy-ready <home> <1|пусто>, hook-registered <home> <хук>, permit-ready <home> <1|пусто> — проверки шага 3 (только
#     чтение, через дескрипторы): код 0 — готово.
LD_DIRFD_PY='
import errno, hashlib, json, os, re, secrets, stat, subprocess, sys, time
EUID = os.geteuid()
DIRF = os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW | os.O_CLOEXEC
FILEF = os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK | os.O_CLOEXEC
NEWF = os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW | os.O_CLOEXEC
DARWIN = sys.platform == "darwin"
PRIVATE = (".claude/memory-graph", ".claude/memory-graph/cache", ".claude/memory-graph/onnx", ".claude/memory-graph/ipc",
           ".ai-driverpack", ".ai-driverpack/owned")
# Каталоги компонента по порядку: A — звено пути (проверяется, не чинится), G — memory-graph (чинится, если безопасно), P —
# приватный (новый делается приватным, прежний обязан им быть), O — приватный, если есть (не создаётся).
DIR_PLAN = ((".claude", "A"), (".claude/hooks", "A"), (".claude/scripts", "A"), (".claude/memory-graph", "G"),
            (".claude/memory-graph/cache", "P"), (".claude/memory-graph/onnx", "P"), (".claude/memory-graph/ipc", "O"),
            (".ai-driverpack", "P"), (".ai-driverpack/owned", "P"))
RETIRED = ("skills_router_vectors.npz", "skills_router_meta.json", "skills_router_server.json")
SHARED = ("notes_vectors.npz", "notes_vectors.json")
MAX = 64 * 1024 * 1024
TMP = re.compile(r"\.tmp-\d+-[0-9a-f]{16}$|^\.hm\.[0-9A-Za-z]{6,16}$")
ACL_TYPE_EXTENDED = 0x00000100
ACL_FLAGS = ("inherited", "file_inherit", "directory_inherit", "limit_inherit", "only_inherit")
WRITE_RIGHTS = ("write", "append", "add_file", "add_subdirectory", "delete_child", "delete", "writeattr", "writeextattr",
                "writesecurity", "chown")
ACL_RIGHT = re.compile(r"^[a-z_]+$")
ACL_ID = re.compile(r"^-?\d*$")
LIBC = []
ME = []
MEM_RE = re.compile(r"MEM\s*=\s*Path\.home\(\)\s*/\s*\x22\.claude\x22\s*/\s*\x22projects\x22\s*/\s*\x22[^\x22/\\]+\x22\s*/\s*\x22memory\x22")
FIX = "MEM = Path(__import__(\"os\").environ.get(\"CLAUDE_MEMORY_DIR\") or next((p.parent for p in sorted((Path.home() / \".claude\" / \"projects\").glob(\"*/memory/MEMORY.md\"), key=lambda q: q.stat().st_mtime, reverse=True)), Path.home() / \".claude\" / \"memory\"))  # local-decision: no fixed project folder"
CURL = ["--disable", "--silent", "--show-error", "--fail", "--location", "--proto", "=https", "--proto-redir", "=https", "--tlsv1.2",
        "--connect-timeout", "20", "--max-time", "900", "--output", "-"]

def say(msg, stream=None):
    (stream or sys.stdout).buffer.write((msg + "\n").encode("utf-8"))
    (stream or sys.stdout).flush()

def die(msg, code=1):
    say("ОШИБКА: " + msg, sys.stderr)
    sys.exit(code)

def my_id():
    if not ME:
        import pwd
        ME.append((pwd.getpwuid(EUID).pw_name, str(EUID)))
    return ME[0]

def libsystem():
    if not LIBC:
        import ctypes
        lib = ctypes.CDLL("/usr/lib/libSystem.B.dylib", use_errno=True)
        lib.acl_get_fd_np.argtypes, lib.acl_get_fd_np.restype = [ctypes.c_int, ctypes.c_int], ctypes.c_void_p
        lib.acl_set_fd_np.argtypes, lib.acl_set_fd_np.restype = [ctypes.c_int, ctypes.c_void_p, ctypes.c_int], ctypes.c_int
        lib.acl_init.argtypes, lib.acl_init.restype = [ctypes.c_int], ctypes.c_void_p
        lib.acl_to_text.argtypes, lib.acl_to_text.restype = [ctypes.c_void_p, ctypes.POINTER(ctypes.c_ssize_t)], ctypes.c_void_p
        lib.acl_free.argtypes, lib.acl_free.restype = [ctypes.c_void_p], ctypes.c_int
        lib.fremovexattr.argtypes, lib.fremovexattr.restype = [ctypes.c_int, ctypes.c_char_p, ctypes.c_int], ctypes.c_int
        LIBC.append((ctypes, lib))
    return LIBC[0]

def _darwin_acl_get_fd(fd):
    """macOS: acl_to_text() расширенного ACL объекта, открытого как fd (acl_get_fd_np); "" — ACL нет (NULL и ENOENT), None —
    не прочитался (любой другой errno, нет текста): отказ. Одно из двух нативных мест — тест подменяет его дублёром."""
    try:
        ctypes, lib = libsystem()
    except (OSError, AttributeError):
        return None
    ctypes.set_errno(0)
    acl = lib.acl_get_fd_np(fd, ACL_TYPE_EXTENDED)
    if not acl:
        return "" if ctypes.get_errno() == errno.ENOENT else None
    try:
        size = ctypes.c_ssize_t(0)
        text = lib.acl_to_text(acl, ctypes.byref(size))
        if not text:
            return None
        try:
            return ctypes.string_at(text, size.value).decode("utf-8", "replace")
        finally:
            lib.acl_free(text)
    finally:
        lib.acl_free(acl)

def _darwin_acl_clear_fd(fd):
    """macOS: все записи ACL объекта, открытого как fd, сняты — пустой ACL на дескриптор (acl_set_fd_np), запасной путь —
    fremovexattr(com.apple.system.Security). Итог вызывающий ВСЕГДА перечитывает (acl_private_fd)."""
    try:
        ctypes, lib = libsystem()
    except (OSError, AttributeError):
        return False
    empty = lib.acl_init(0)
    if not empty:
        return False
    try:
        ctypes.set_errno(0)
        if lib.acl_set_fd_np(fd, empty, ACL_TYPE_EXTENDED) == 0 or ctypes.get_errno() == errno.ENOENT:
            return True
    finally:
        lib.acl_free(empty)
    return lib.fremovexattr(fd, b"com.apple.system.Security", 0) == 0

def acl_text_ok(text, writes_only=False):
    """Текст acl_to_text(): «!#acl 1» и по записи на строку — «user|group:<uuid>:<имя>:<id>:allow|deny[,<флаг>…][:<право>,…]»
    (inherited, file_inherit и прочие флаги идут через запятую за действием). Приватный объект (writes_only False): ни одной
    записи «allow» ни для кого, кроме тебя (user, твоё имя И твой uid); звено пути (writes_only True): ни одной чужой записи
    «allow» с правом записи. deny только отнимает права. Строка не разбирается — False."""
    for raw in text.splitlines():
        line = raw.strip()
        if not line or line.startswith("!#acl"):
            continue
        fields = line.split(":")
        if len(fields) < 5 or fields[0] not in ("user", "group") or not fields[1] or not ACL_ID.match(fields[3]):
            return False
        rest = fields[4:]
        tokens, rights = [], []
        for i, part in enumerate(rest):
            words = [w for w in part.split(",") if w]
            if i and i == len(rest) - 1 and not all(w.lower() in ACL_FLAGS for w in words):
                rights = words
            else:
                tokens += [w.lower() for w in words]
        actions = [t for t in tokens if t in ("allow", "deny")]
        if len(actions) != 1 or any(t not in ACL_FLAGS for t in tokens if t not in ("allow", "deny")) \
                or not all(ACL_RIGHT.match(r) for r in rights):
            return False
        if actions[0] == "deny":
            continue
        if fields[0] == "user" and (fields[2], fields[3]) == my_id():
            continue
        if not writes_only or any(r in WRITE_RIGHTS for r in rights):
            return False
    return True

def acl_ok_fd(fd, writes_only=False):
    if not DARWIN:
        return True
    text = _darwin_acl_get_fd(fd)
    return text is not None and acl_text_ok(text, writes_only)

def acl_private_fd(fd):
    """macOS: у объекта, открытого как fd, ни одной записи ACL «allow» для чужих. Linux: True (запись POSIX ACL видна в
    битах группы режима, их проверяют и без этого)."""
    return acl_ok_fd(fd)

def acl_ancestor_fd(fd):
    """macOS: у каталога-звена, открытого как fd, ни одной чужой записи ACL «allow» с правом записи."""
    return acl_ok_fd(fd, writes_only=True)

def acl_make_private_fd(fd, what):
    """macOS: объект компонента, открытый как fd (приватный каталог, ещё ПУСТОЙ временный файл), без записей ACL для чужих:
    они снимаются с самого дескриптора, итог читается заново; остался доступ для чужих — отказ, ничего не пишется."""
    if not DARWIN or acl_private_fd(fd):
        return
    _darwin_acl_clear_fd(fd)
    if not acl_private_fd(fd):
        die(what + " — на macOS осталась запись ACL для чужих (снять с дескриптора не удалось): не публикую")

def absp(home, rel, name=None):
    p = home.rstrip("/") + ("/" + rel if rel else "")
    return p + "/" + name if name else p

def hop(fd, rel, ancestor=False):
    """Звено, открытое как fd: каталог, твой, маска 0o022 (звено пути) или 0o077 (приватный каталог) и, на macOS, ACL на
    этом же дескрипторе. ancestor — приватный каталог проверяется как звено пути (memory-graph до починки)."""
    st = os.fstat(fd)
    priv = not ancestor and (rel in PRIVATE or rel.startswith(".claude/memory-graph/onnx/.hm-stage."))
    if not stat.S_ISDIR(st.st_mode) or st.st_uid != EUID or st.st_mode & (0o077 if priv else 0o022):
        die("~/%s — не каталог, не твой или открыт для группы и остальных (права %o)" % (rel, stat.S_IMODE(st.st_mode)))
    if not acl_ok_fd(fd, writes_only=not priv):
        die("~/%s — на macOS у %s" % (rel, "приватного каталога есть запись ACL «allow» для чужих" if priv
                                       else "каталога есть запись ACL «allow» с правом записи для чужих"))
    return st

def walk(home, rel):
    parts = [s for s in rel.split("/") if s]
    if any(s in (".", "..") for s in parts):
        die("недопустимое звено пути: " + rel)
    fd = os.open(home, DIRF)
    ids = []
    try:
        ids.append(hop(fd, ""))
        cur = ""
        for s in parts:
            nxt = os.open(s, DIRF, dir_fd=fd)
            os.close(fd)
            fd = nxt
            cur = cur + "/" + s if cur else s
            ids.append(hop(fd, cur))
    except BaseException:
        os.close(fd)
        raise
    return fd, ids

def sheltered(rel):
    """Хоть одно звено от $HOME до ~/rel — приватный каталог: чужой до файла в нём не дойдёт (нет поиска по звену)."""
    parts = [s for s in rel.split("/") if s]
    return any("/".join(parts[:i]) in PRIVATE for i in range(1, len(parts) + 1))

def leaf(name):
    if not name or "/" in name or name in (".", ".."):
        die("недопустимое имя файла: " + name)
    return name

def lstat_at(dfd, name):
    try:
        return os.stat(name, dir_fd=dfd, follow_symlinks=False)
    except FileNotFoundError:
        return None

def ident(st):
    return [st.st_dev, st.st_ino, st.st_size, st.st_mtime_ns]

def mode_private(st):
    return stat.S_ISREG(st.st_mode) and st.st_nlink == 1 and st.st_uid == EUID and not st.st_mode & 0o077

def put(fd, data):
    view = memoryview(data)
    while view:
        view = view[os.write(fd, view):]

def open_stage(dfd, what):
    """Приватный стейдж .hm-stage.<hex> внутри dfd (каталог записи не приватный): mkdirat 0700, сверка, что это он, затем —
    ДО создания в нём хоть одного файла — fchmod 0700 и (macOS) снятие унаследованных записей ACL с его дескриптора со
    сверкой. Поиск по каталогу проверяется при каждом поиске имени, так что чужой не откроет созданное внутри и с
    дескриптором стейджа, взятым раньше. Возвращает (имя, fd)."""
    name = ".hm-stage." + secrets.token_hex(8)
    os.mkdir(name, 0o700, dir_fd=dfd)
    sfd = None
    try:
        sfd = os.open(name, DIRF, dir_fd=dfd)
        made, sst = lstat_at(dfd, name), os.fstat(sfd)
        if made is None or (made.st_dev, made.st_ino) != (sst.st_dev, sst.st_ino) or not stat.S_ISDIR(sst.st_mode) \
                or sst.st_uid != EUID:
            die(what + " — временный каталог подменили сразу после создания: не пишу")
        os.fchmod(sfd, 0o700)
        acl_make_private_fd(sfd, what + " (временный каталог)")
        return name, sfd
    except BaseException:
        if sfd is not None:
            os.close(sfd)
        try:
            os.rmdir(name, dir_fd=dfd)
        except OSError:
            pass
        raise

def close_stage(dfd, stage):
    name, sfd = stage
    for n in os.listdir(sfd):
        try:
            os.unlink(n, dir_fd=sfd)
        except OSError:
            pass
    os.close(sfd)
    try:
        os.rmdir(name, dir_fd=dfd)
    except OSError:
        pass

def new_temp(tdfd, mode, what):
    """Новый ПУСТОЙ временный .hm.<hex> в tdfd (O_EXCL|O_NOFOLLOW): режим ставится на его дескриптор и — режим только для
    тебя, macOS — унаследованные записи ACL снимаются и сверяются на нём же ДО первого байта содержимого. Возвращает
    (имя, fd); сбой — файла нет."""
    tmp = ".hm." + secrets.token_hex(8)
    fd = os.open(tmp, NEWF, 0o600, dir_fd=tdfd)
    try:
        os.fchmod(fd, mode)
        if DARWIN and not mode & 0o077:
            acl_make_private_fd(fd, what)
    except BaseException:
        os.close(fd)
        try:
            os.unlink(tmp, dir_fd=tdfd)
        except OSError:
            pass
        raise
    return tmp, fd

def scratch(dfd, mode, rel, what):
    """Где родится временный файл записи в dfd (~/rel): в самом dfd, если на пути к нему есть приватный каталог или режим и
    так не только для тебя; иначе (macOS) — в приватном стейдже внутри dfd (open_stage)."""
    if DARWIN and not mode & 0o077 and not sheltered(rel):
        return open_stage(dfd, what)
    return None

def write_at(dfd, name, data, mode, rel, where, expect=None):
    """data → новый временный .hm.<hex> (new_temp: режим и ACL — пока он пуст; в неприватном каталоге — внутри приватного
    стейджа), fsync, renameat на name в dfd. where — путь dfd для сообщений. Ссылка, каталог или особый файл на месте
    name — отказ; expect: «absent» или stat, прочитанный вызывающим (иначе код 12)."""
    cur = lstat_at(dfd, name)
    if cur is not None and not stat.S_ISREG(cur.st_mode):
        die(name + " — ссылка, каталог или не обычный файл: писать сквозь ссылку не буду")
    if expect == "absent" and cur is not None:
        die(name + " появился во время правки — файл не трогаю", 12)
    if expect is not None and expect != "absent" and (cur is None or ident(cur) != ident(expect)):
        die(name + " подменили во время правки — файл не трогаю", 12)
    stage = scratch(dfd, mode, rel, where + "/" + name)
    tdfd = stage[1] if stage else dfd
    try:
        tmp, fd = new_temp(tdfd, mode, where + "/" + name)
        done = False
        try:
            try:
                put(fd, data)
                os.fsync(fd)
            finally:
                os.close(fd)
            os.replace(tmp, name, src_dir_fd=tdfd, dst_dir_fd=dfd)
            done = True
        finally:
            if not done:
                try:
                    os.unlink(tmp, dir_fd=tdfd)
                except OSError:
                    pass
    finally:
        if stage:
            close_stage(dfd, stage)

def backup_at(dfd, name, data, mode, rel, where, replace):
    """Копия name.bak с байтами data: новый временный файл (new_temp: права исходного, ACL — пока он пуст; в неприватном
    каталоге — внутри приватного стейджа), затем replace — renameat поверх копии (ссылка или каталог на её месте —
    False), иначе linkat: прежнюю копию не перезаписывает никогда (тома без жёстких ссылок — renameat, пока копии всё ещё
    нет). Ни одного пути — только dir_fd."""
    bak = name + ".bak"
    b = lstat_at(dfd, bak)
    if replace and b is not None and not stat.S_ISREG(b.st_mode):
        return False
    stage = scratch(dfd, mode, rel, where + "/" + bak)
    tdfd = stage[1] if stage else dfd
    try:
        tmp, fd = new_temp(tdfd, mode, where + "/" + bak)
        done = False
        try:
            try:
                put(fd, data)
                os.fsync(fd)
            finally:
                os.close(fd)
            if replace:
                os.replace(tmp, bak, src_dir_fd=tdfd, dst_dir_fd=dfd)
                done = True
            else:
                try:
                    os.link(tmp, bak, src_dir_fd=tdfd, dst_dir_fd=dfd, follow_symlinks=False)
                except FileExistsError:
                    pass
                except OSError:
                    if lstat_at(dfd, bak) is None:
                        os.rename(tmp, bak, src_dir_fd=tdfd, dst_dir_fd=dfd)
                        done = True
        finally:
            if not done:
                try:
                    os.unlink(tmp, dir_fd=tdfd)
                except OSError:
                    pass
    finally:
        if stage:
            close_stage(dfd, stage)
    return True

def read_at(dfd, name, st, limit):
    """Байты обычного файла name через дескриптор, который и есть запись st (dev, inode); None — больше limit."""
    f = os.open(name, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK | os.O_CLOEXEC, dir_fd=dfd)
    try:
        fst = os.fstat(f)
        if not stat.S_ISREG(fst.st_mode) or (fst.st_dev, fst.st_ino) != (st.st_dev, st.st_ino):
            die(name + " подменили во время чтения — файл не трогаю", 12)
        chunks, left = [], limit + 1
        while left > 0:
            chunk = os.read(f, min(left, 1 << 20))
            if not chunk:
                break
            chunks.append(chunk)
            left -= len(chunk)
    finally:
        os.close(f)
    data = b"".join(chunks)
    return None if len(data) > limit else data

def restrict_at(dfd, name, home, rel):
    """Файл name в dfd (каталог ~/rel) — приватный САМ, байт в байт: одна ссылка, твой, 0600, на macOS без записей ACL для
    чужих — всё по его собственному дескриптору, сверенному с записью; иначе его байты (через тот же дескриптор) пишутся
    заново (write_at)."""
    where = absp(home, rel)
    st = lstat_at(dfd, name)
    if st is None:
        return
    if not stat.S_ISREG(st.st_mode):
        die("~/%s/%s — ссылка, каталог или не обычный файл" % (rel, name))
    chunks = []
    f = os.open(name, FILEF, dir_fd=dfd)
    try:
        fst = os.fstat(f)
        if not stat.S_ISREG(fst.st_mode) or (fst.st_dev, fst.st_ino) != (st.st_dev, st.st_ino):
            die("~/%s/%s подменили во время чтения" % (rel, name))
        if mode_private(fst) and acl_private_fd(f):
            return
        if fst.st_uid != EUID:
            die("~/%s/%s принадлежит не тебе" % (rel, name))
        if fst.st_size > MAX:
            die("~/%s/%s больше 64 МБ — не переписываю" % (rel, name))
        left = MAX + 1
        while left > 0:
            chunk = os.read(f, min(left, 1 << 20))
            if not chunk:
                break
            chunks.append(chunk)
            left -= len(chunk)
    finally:
        os.close(f)
    now = lstat_at(dfd, name)
    if now is None or ident(now) != ident(st):
        return
    write_at(dfd, name, b"".join(chunks), 0o600, rel, where)
    say("  пересоздан приватным (одна жёсткая ссылка, 0600%s): ~/%s/%s" % (", без ACL для чужих" if DARWIN else "", rel, name))

def restrict_all(dfd, names, home, rel):
    for n in names:
        restrict_at(dfd, n, home, rel)

def op_write(home, rel, name, mode):
    dfd, _ = walk(home, rel)
    try:
        write_at(dfd, leaf(name), sys.stdin.buffer.read(), int(mode, 8), rel, absp(home, rel))
    finally:
        os.close(dfd)

def op_legacy(home):
    graph, _ = walk(home, ".claude/memory-graph")
    try:
        for n in RETIRED:
            st = lstat_at(graph, n)
            if st is None:
                continue
            if stat.S_ISDIR(st.st_mode):
                die("~/.claude/memory-graph/%s — каталог на месте устаревшего кэша роутера" % n)
            os.unlink(n, dir_fd=graph)
            say("  убран устаревший кэш роутера: " + n)
        restrict_all(graph, list(SHARED), home, ".claude/memory-graph")
        for sub in ("cache", "ipc"):
            if lstat_at(graph, sub) is None:
                continue
            rel = ".claude/memory-graph/" + sub
            dfd, _ = walk(home, rel)
            try:
                todo = []
                for n in sorted(os.listdir(dfd)):
                    st = lstat_at(dfd, n)
                    if st is None:
                        continue
                    if stat.S_ISLNK(st.st_mode) or stat.S_ISDIR(st.st_mode):
                        die("~/%s/%s — ссылка или каталог в приватном каталоге" % (rel, n))
                    temp = bool(TMP.search(n))
                    if temp or not stat.S_ISREG(st.st_mode) or st.st_size > MAX:
                        if temp and time.time() - st.st_mtime <= 300:
                            continue
                        os.unlink(n, dir_fd=dfd)
                        continue
                    todo.append(n)
                restrict_all(dfd, todo, home, rel)
            finally:
                os.close(dfd)
    finally:
        os.close(graph)

def specs():
    out = []
    for line in sys.stdin.read().splitlines():
        f = line.split()
        if len(f) == 4:
            leaf(f[1])
            out.append(f)
    return out

def model_ok_at(onnx, name, size, sha):
    """Файл модели лежит так, как его кладёт установка: обычный файл, твой, одна ссылка, 0600, на macOS без записей ACL для
    чужих (по его дескриптору); вне заглушки — ровно size байт и этот SHA-256, посчитанный с открытого дескриптора (size и
    sha «-» — достаточно непустого)."""
    st = lstat_at(onnx, name)
    if st is None or not stat.S_ISREG(st.st_mode):
        return False
    try:
        f = os.open(name, FILEF, dir_fd=onnx)
    except OSError:
        return False
    try:
        fst = os.fstat(f)
        if (fst.st_dev, fst.st_ino) != (st.st_dev, st.st_ino) or not mode_private(fst) or not acl_private_fd(f):
            return False
        if sha == "-":
            return fst.st_size > 0
        if fst.st_size != int(size):
            return False
        h = hashlib.sha256()
        while True:
            chunk = os.read(f, 1 << 20)
            if not chunk:
                break
            h.update(chunk)
        return h.hexdigest() == sha
    finally:
        os.close(f)

def op_models_ok(home, mock=""):
    rel = ".claude/memory-graph/onnx"
    onnx, _ = walk(home, rel)
    try:
        for _remote, name, size, sha in specs():
            if mock == "1":
                size, sha = "-", "-"
            if not model_ok_at(onnx, name, size, sha):
                sys.exit(1)
        sys.exit(0)
    finally:
        os.close(onnx)

def fill_mock(src, fd):
    try:
        m = os.open(src, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK | os.O_CLOEXEC)
    except OSError:
        return False
    try:
        st = os.fstat(m)
        if not stat.S_ISREG(st.st_mode) or st.st_size <= 0:
            return False
        while True:
            chunk = os.read(m, 1 << 20)
            if not chunk:
                break
            put(fd, chunk)
        return True
    finally:
        os.close(m)

def fetch(url, fd, size, name):
    """Скачивание по HTTPS прямо в открытый дескриптор fd: curl пишет ТОЛЬКО в свой stdout (канал), ни одного пути. До трёх
    повторов через 2 с — каждый с нулевого байта (ftruncate); больше байт, чем ожидалось, — передача обрывается.
    Итог — (байт, SHA-256) последней попытки или None, если не удалась ни одна."""
    curl = "/usr/bin/curl" if os.path.isfile("/usr/bin/curl") else "curl"
    for attempt in range(4):
        if attempt:
            time.sleep(2)
            os.ftruncate(fd, 0)
            os.lseek(fd, 0, os.SEEK_SET)
        h, total, shown, over = hashlib.sha256(), 0, 0, False
        proc = subprocess.Popen([curl] + CURL + ["--", url], stdin=subprocess.DEVNULL, stdout=subprocess.PIPE)
        try:
            while True:
                chunk = proc.stdout.read(1 << 20)
                if not chunk:
                    break
                total += len(chunk)
                if total > size:
                    over = True
                    break
                h.update(chunk)
                put(fd, chunk)
                if size >= 10 << 20 and total * 10 // size > shown:
                    shown = total * 10 // size
                    say("  %s: %d%% (%d из %d МБ)" % (name, shown * 10, total >> 20, size >> 20))
        finally:
            if proc.poll() is None and over:
                proc.kill()
            rc = proc.wait()
            proc.stdout.close()
        if over:
            return total, ""
        if rc == 0:
            return total, h.hexdigest()
        say("  %s: попытка %d из 4 не удалась (curl, код %d)" % (name, attempt + 1, rc), sys.stderr)
    return None

def op_install_models(home, owned_before, mock, base_url):
    rel = ".claude/memory-graph/onnx"
    todo = specs()
    onnx, ids = walk(home, rel)
    stage = sfd = None
    try:
        for remote, name, size, sha in todo:
            want = ("-", "-") if mock != "-" else (size, sha)
            if model_ok_at(onnx, name, *want):
                say("  модель: %s уже на месте и совпадает с эталоном — не качаю" % name)
                continue
            if sfd is None:
                stage = ".hm-stage." + secrets.token_hex(8)
                os.mkdir(stage, 0o700, dir_fd=onnx)
                sfd = os.open(stage, DIRF, dir_fd=onnx)
                made, sst = lstat_at(onnx, stage), os.fstat(sfd)
                if made is None or (made.st_dev, made.st_ino) != (sst.st_dev, sst.st_ino) or not stat.S_ISDIR(sst.st_mode) \
                        or sst.st_uid != EUID:
                    die("стейдж модели в onnx подменили сразу после создания — ничего не переношу")
                # До первого файла в стейдже: 0700 и ни одной записи ACL для чужих — на его же дескрипторе.
                os.fchmod(sfd, 0o700)
                acl_make_private_fd(sfd, "~/" + rel + "/" + stage)
                hop(sfd, rel + "/" + stage)
            f = os.open(leaf(name), NEWF, 0o600, dir_fd=sfd)
            try:
                # Файл ещё ПУСТ: режим и ACL — до первого байта модели (копии заглушки или потока curl).
                os.fchmod(f, 0o600)
                acl_make_private_fd(f, "~/" + rel + "/" + stage + "/" + name)
                if mock != "-":
                    if not fill_mock(mock.rstrip("/") + "/" + name, f):
                        die("в папке-заглушке модели нет файла %s (%s)." % (name, mock))
                else:
                    say("Скачиваю %s с HuggingFace..." % name)
                    got = fetch(base_url + "/" + remote, f, int(size), name)
                    if got is None:
                        die("не удалось скачать %s. Проверь интернет и нажми «Повторить»." % name)
                    if got != (int(size), sha):
                        say("БЕЗОПАСНОСТЬ: НЕ СОВПАЛ SHA-256 файла модели %s — файл подменён или повреждён. Ничего не перенесено, установка остановлена." % name, sys.stderr)
                        say("  ожидалось: %s (%s байт)" % (sha, size), sys.stderr)
                        say("  получено:  %s (%d байт)" % (got[1] or "—", got[0]), sys.stderr)
                        sys.exit(3)
                os.fsync(f)
                fst = os.fstat(f)
                if not acl_private_fd(f):
                    die(name + " в стейдже — на macOS у файла появилась запись ACL для чужих: ничего не переношу")
            finally:
                os.close(f)
            if not stat.S_ISREG(fst.st_mode) or fst.st_nlink != 1 or fst.st_uid != EUID:
                die(name + " в стейдже — не обычный файл, не твой или у него не одна жёсткая ссылка")
            again = lstat_at(sfd, name)
            if again is None or (again.st_dev, again.st_ino) != (fst.st_dev, fst.st_ino):
                die(name + " в стейдже подменили после проверки — ничего не переношу")
            dst = lstat_at(onnx, name)
            if dst is not None and not stat.S_ISREG(dst.st_mode):
                die(name + " в onnx — ссылка, каталог или не обычный файл")
            backed = False
            if dst is not None and owned_before == "0" and lstat_at(onnx, name + ".bak") is None:
                try:
                    os.link(name, name + ".bak", src_dir_fd=onnx, dst_dir_fd=onnx, follow_symlinks=False)
                    backed = True
                except FileExistsError:
                    pass
                except OSError:
                    if lstat_at(onnx, name + ".bak") is None:
                        os.rename(name, name + ".bak", src_dir_fd=onnx, dst_dir_fd=onnx)
                        backed = True
            os.replace(name, name, src_dir_fd=sfd, dst_dir_fd=onnx)
            if backed:
                say("  прежний %s не совпал с эталоном — сохранён как %s.bak" % (name, name))
            say("  модель: %s записан%s" % (name, "" if mock != "-" else ", целостность подтверждена (SHA-256 с дескриптора)"))
        if sfd is not None:
            check, now = walk(home, rel)
            os.close(check)
            if [(s.st_dev, s.st_ino) for s in now] != [(s.st_dev, s.st_ino) for s in ids]:
                die("каталоги от ~ до onnx подменили во время установки — модель легла не туда, повтори установку")
    finally:
        if sfd is not None:
            for n in os.listdir(sfd):
                try:
                    os.unlink(n, dir_fd=sfd)
                except OSError:
                    pass
            os.close(sfd)
        if stage is not None:
            try:
                os.rmdir(stage, dir_fd=onnx)
            except OSError:
                pass
        os.close(onnx)

def op_memvec(home):
    rel = ".claude/scripts"
    dfd, _ = walk(home, rel)
    try:
        st = lstat_at(dfd, "memory_vec.py")
        if st is None:
            return say("нет файла")
        if stat.S_ISLNK(st.st_mode):
            return say("ссылка — не трогаю")
        if not stat.S_ISREG(st.st_mode):
            return say("не обычный файл — не трогаю")
        if st.st_nlink > 1:
            return say("у файла несколько жёстких ссылок — не трогаю")
        raw = read_at(dfd, "memory_vec.py", st, 4 << 20)
        if raw is None:
            return say("файл больше 4 МБ — не трогаю")
        try:
            text = raw.decode("utf-8")
        except UnicodeDecodeError:
            return say("файл не в UTF-8 — не трогаю")
        if not MEM_RE.search(text):
            return say("правка не нужна")
        mode = stat.S_IMODE(st.st_mode) & 0o777
        where = absp(home, rel)
        if lstat_at(dfd, "memory_vec.py.bak") is None:
            backup_at(dfd, "memory_vec.py", raw, mode, rel, where, replace=False)
        write_at(dfd, "memory_vec.py", MEM_RE.sub(lambda m: FIX, text, count=1).encode("utf-8"), mode, rel, where, st)
        say("исправлен (копия memory_vec.py.bak)")
    finally:
        os.close(dfd)

def no_constant(name):
    raise ValueError("not JSON: " + name)

def is_one(v):
    return type(v) in (int, float) and v == 1

def ours_in(groups):
    found = []
    for g in groups if isinstance(groups, list) else []:
        if isinstance(g, dict) and isinstance(g.get("hooks"), list):
            for h in g["hooks"]:
                if isinstance(h, dict) and isinstance(h.get("command"), str) and "skill-decision-hook.mjs" in h["command"]:
                    found.append(h)
    return found

def stop(code, msg):
    say(msg)
    sys.exit(code)

def op_settings(home, hook_path):
    rel = ".claude"
    dfd, _ = walk(home, rel)
    try:
        where = absp(home, rel)
        st = lstat_at(dfd, "settings.json")
        if st is not None and stat.S_ISLNK(st.st_mode):
            stop(12, "settings.json — ссылка (symlink), не трогаю")
        if st is not None and not stat.S_ISREG(st.st_mode):
            stop(12, "settings.json — не обычный файл")
        raw, data = None, {}
        if st is not None:
            raw = read_at(dfd, "settings.json", st, 16 << 20)
            if raw is None:
                stop(12, "settings.json больше 16 МБ — файл не трогаю")
            try:
                text = raw.decode("utf-8")
                if text[:1] == "\ufeff":
                    text = text[1:]
                if text.strip():
                    data = json.loads(text, parse_constant=no_constant)
            except (ValueError, RecursionError):
                stop(12, "settings.json не разбирается как JSON — файл не трогаю")
        if not isinstance(data, dict):
            stop(12, "settings.json — не JSON-объект, файл не трогаю")
        has_hooks = "hooks" in data
        hooks = data.get("hooks")
        if has_hooks and not isinstance(hooks, dict):
            stop(12, "раздел hooks — не объект, файл не трогаю")
        ups = hooks.get("UserPromptSubmit") if has_hooks else None
        if has_hooks and "UserPromptSubmit" in hooks and not isinstance(ups, list):
            stop(12, "hooks.UserPromptSubmit — не массив, файл не трогаю")
        cmd = "node \"" + hook_path + "\""
        good = lambda h: is_one(h.get("timeout")) and h.get("command") == cmd
        ours = ours_in(ups)
        if ours and all(good(h) for h in ours):
            stop(10, "хук уже записан в settings.json")
        normalize = bool(ours)
        keys_before, groups_before = len(data), len(ups or [])
        if normalize:
            for h in ours:
                h["type"], h["command"], h["timeout"] = "command", cmd, 1
        else:
            data["hooks"] = dict(hooks or {})
            data["hooks"]["UserPromptSubmit"] = list(ups or []) + [{"hooks": [{"type": "command", "command": cmd, "timeout": 1}]}]
        try:
            out = json.dumps(data, indent=2, ensure_ascii=False, allow_nan=False) + "\n"
            body = out.encode("utf-8")
            back = json.loads(out)
        except (ValueError, RecursionError):
            stop(12, "самопроверка не прошла — файл не трогаю")
        after = back["hooks"].get("UserPromptSubmit") if isinstance(back.get("hooks"), dict) else None
        mine = ours_in(after)
        if not isinstance(after, list) or len(back) != keys_before + (0 if has_hooks else 1) \
                or len(after) != groups_before + (0 if normalize else 1) or len(mine) != (len(ours) if normalize else 1) \
                or not all(good(h) and h.get("type") == "command" for h in mine):
            stop(12, "самопроверка не прошла — файл не трогаю")
        mode = stat.S_IMODE(st.st_mode) & 0o777 if st is not None else 0o600
        note = ""
        if st is not None and not normalize:
            if not backup_at(dfd, "settings.json", raw, mode, rel, where, replace=True):
                stop(12, "settings.json.bak — ссылка или каталог, файл не трогаю")
            note = "копия до правки: settings.json.bak"
        elif st is not None:
            if lstat_at(dfd, "settings.json.bak") is not None:
                note = "копия settings.json.bak не тронута"
            else:
                backup_at(dfd, "settings.json", raw, mode, rel, where, replace=False)
                note = "копия до правки: settings.json.bak"
        done = ("timeout хука приведён к 1, " + note) if normalize else (note if st is not None else "создан settings.json с хуком")
        write_at(dfd, "settings.json", body, mode, rel, where, st if st is not None else "absent")
        stop(0, done)
    finally:
        os.close(dfd)

def check_dirs(home, create, repaired, need=False):
    """Каталоги компонента (DIR_PLAN) от $HOME — каждый открыт O_DIRECTORY|O_NOFOLLOW относительно родителя и проверен на
    СВОЁМ дескрипторе (hop: владелец, маска, ACL macOS). create — недостающий создаётся (mkdirat 0700), memory-graph
    чинится, если это безопасно (твой, без записи для чужих — проверка звена пути): fchmod 0700 и снятие записей ACL для
    чужих с его дескриптора; новый приватный каталог — так же; прежний cache, onnx, ~/.ai-driverpack, owned, ipc обязан
    быть приватным и без починки. Без create — ни одной записи: repaired — memory-graph проверяется как приватный, иначе
    как звено пути (до починки); need — нет каталога (кроме ipc) — отказ."""
    fds = {}
    try:
        fds[""] = os.open(home, DIRF)
        hop(fds[""], "")
        for rel, kind in DIR_PLAN:
            parent, _, s = rel.rpartition("/")
            if parent not in fds:
                continue
            made = False
            if create and kind != "O":
                try:
                    os.mkdir(s, 0o700, dir_fd=fds[parent])
                    made = True
                except FileExistsError:
                    pass
            try:
                fds[rel] = os.open(s, DIRF, dir_fd=fds[parent])
            except FileNotFoundError:
                if kind == "O" or not (create or need):
                    continue
                die("~/%s — нет каталога" % rel)
            fd = fds[rel]
            if kind == "A":
                hop(fd, rel)
            elif made or (create and kind == "G"):
                if not made:
                    hop(fd, rel, ancestor=True)
                os.fchmod(fd, 0o700)
                acl_make_private_fd(fd, "~/" + rel)
                hop(fd, rel)
            else:
                hop(fd, rel, ancestor=kind == "G" and not repaired)
    finally:
        for fd in fds.values():
            os.close(fd)

def op_bootstrap_dirs(home):
    check_dirs(home, True, True)

def op_check_dirs(home, repaired=""):
    check_dirs(home, False, repaired == "1")

def file_private_at(dfd, name):
    """name в dfd — обычный файл (не ссылка) с одной жёсткой ссылкой, твой, без прав для группы и остальных и (macOS) без
    записей ACL для чужих: всё по его собственному дескриптору, сверенному с записью."""
    st = lstat_at(dfd, name)
    if st is None or not stat.S_ISREG(st.st_mode):
        return False
    try:
        f = os.open(name, FILEF, dir_fd=dfd)
    except OSError:
        return False
    try:
        fst = os.fstat(f)
        return (fst.st_dev, fst.st_ino) == (st.st_dev, st.st_ino) and mode_private(fst) and acl_private_fd(f)
    finally:
        os.close(f)

def op_privacy_ready(home, mock=""):
    """privacy-ready: каталоги — как после починки (check_dirs, все на месте, кроме необязательного ipc); разрешение,
    decision-python.txt (вне заглушки), маркер владения (если есть), notes_vectors.* (если есть) и каждый файл cache и ipc —
    приватные файлы; устаревших skills_router_* в memory-graph нет. Код 0 — готово, 1 — нет."""
    check_dirs(home, False, True, need=True)
    pack, _ = walk(home, ".ai-driverpack")
    try:
        for n in ["local-decision.json"] + ([] if mock == "1" else ["decision-python.txt"]):
            if not file_private_at(pack, n):
                sys.exit(1)
    finally:
        os.close(pack)
    owned, _ = walk(home, ".ai-driverpack/owned")
    try:
        if lstat_at(owned, "local-decision") is not None and not file_private_at(owned, "local-decision"):
            sys.exit(1)
    finally:
        os.close(owned)
    graph, _ = walk(home, ".claude/memory-graph")
    try:
        if any(lstat_at(graph, n) is not None for n in RETIRED):
            sys.exit(1)
        if any(lstat_at(graph, n) is not None and not file_private_at(graph, n) for n in SHARED):
            sys.exit(1)
        subs = [s for s in ("cache", "ipc") if lstat_at(graph, s) is not None]
    finally:
        os.close(graph)
    for s in subs:
        d, _ = walk(home, ".claude/memory-graph/" + s)
        try:
            if not all(file_private_at(d, n) for n in os.listdir(d)):
                sys.exit(1)
        finally:
            os.close(d)
    sys.exit(0)

def op_hook_registered(home, hook_path):
    """hook-registered: settings.json в ~/.claude (чтение через дескриптор каталога) — JSON-объект, и КАЖДАЯ наша запись в
    hooks.UserPromptSubmit — ровно node "<хук>" с timeout 1. Код 0 — записан."""
    dfd, _ = walk(home, ".claude")
    try:
        st = lstat_at(dfd, "settings.json")
        raw = read_at(dfd, "settings.json", st, 16 << 20) if st is not None and stat.S_ISREG(st.st_mode) else None
        try:
            text = raw.decode("utf-8") if raw is not None else ""
            data = json.loads(text[1:] if text[:1] == "﻿" else text, parse_constant=no_constant) if text else None
        except (ValueError, RecursionError):
            data = None
        hooks = data.get("hooks") if isinstance(data, dict) else None
        ours = ours_in(hooks.get("UserPromptSubmit") if isinstance(hooks, dict) else None)
        cmd = "node \"" + hook_path + "\""
        sys.exit(0 if ours and all(is_one(h.get("timeout")) and h.get("command") == cmd for h in ours) else 1)
    finally:
        os.close(dfd)

def op_permit_ready(home, mock=""):
    """permit-ready: ~/.ai-driverpack/local-decision.json (через дескриптор каталога, не больше 64 КБ) — JSON-объект с
    "ready", "onnxReady" и "hookRegistered" true, а вне песочницы-заглушки ещё и "mock" false. Код 0 — готово."""
    dfd, _ = walk(home, ".ai-driverpack")
    try:
        st = lstat_at(dfd, "local-decision.json")
        raw = read_at(dfd, "local-decision.json", st, 65536) if st is not None and stat.S_ISREG(st.st_mode) else None
        try:
            data = json.loads(raw.decode("utf-8")) if raw is not None else None
        except (ValueError, RecursionError):
            data = None
        ok = isinstance(data, dict) and all(data.get(k) is True for k in ("ready", "onnxReady", "hookRegistered")) \
            and (mock == "1" or data.get("mock") is False)
        sys.exit(0 if ok else 1)
    finally:
        os.close(dfd)

OPS = {"write": op_write, "legacy": op_legacy, "models-ok": op_models_ok, "install-models": op_install_models,
       "memvec": op_memvec, "settings": op_settings, "bootstrap-dirs": op_bootstrap_dirs, "check-dirs": op_check_dirs,
       "privacy-ready": op_privacy_ready, "hook-registered": op_hook_registered, "permit-ready": op_permit_ready}
if __name__ == "__main__":
    try:
        if len(sys.argv) < 2 or sys.argv[1] not in OPS:
            die("неизвестная операция")
        OPS[sys.argv[1]](*sys.argv[2:])
    except OSError as exc:
        die("%s (%s)" % (exc.strerror or exc, exc.filename or ""))
'

file_size() { wc -c < "$1" 2>/dev/null | tr -d ' ' || echo 0; }

# Файл модели на месте и совпадает с эталоном (в песочнице-заглушке достаточно непустого файла). Запасной путь Git Bash:
# на macOS и Linux модель проверяет только LD_DIRFD_PY models-ok (ниже), по путям здесь ничего не читается.
model_file_ok() { # <имя> <байты> <sha>
  local p="$ONNX_DIR/$1"
  [ -f "$p" ] && [ ! -L "$p" ] || return 1
  if [ -n "$MOCK" ]; then [ -s "$p" ]; return $?; fi
  [ "$(file_size "$p")" = "$2" ] || return 1
  [ "$(hm_sha256 "$p" | tr 'A-Z' 'a-z')" = "$3" ]
}

# Все пять файлов модели на месте. macOS и Linux: один вызов LD_DIRFD_PY models-ok — дескрипторы от $HOME до onnx, файл
# открыт O_NOFOLLOW, длина и SHA-256 считаются с дескриптора, плюс одна ссылка, твой, 0600 и (macOS) ни одной записи ACL
# для чужих; без Python с dir_fd — «не на месте» (установка дойдёт до проверки POSIX_PY и откажет сама).
model_all_ok() {
  case "${OSTYPE:-}" in
    darwin*|linux*)
      [ -n "$POSIX_PY" ] || POSIX_PY="$(find_posix_py)"
      [ -n "$POSIX_PY" ] || return 1
      printf '%s\n' "$MODEL_FILES" | "$POSIX_PY" -I -c "$LD_DIRFD_PY" models-ok "$LD_HOME" "${MOCK:+1}" >/dev/null 2>&1
      return $? ;;
  esac
  local remote name bytes sha
  while read -r remote name bytes sha; do
    [ -n "$name" ] || continue
    model_file_ok "$name" "$bytes" "$sha" || return 1
  done <<EOF
$MODEL_FILES
EOF
  return 0
}

# Хук записан так, как его пишет шаг 8: settings.json — обычный файл (не ссылка), разбирается как JSON, и КАЖДАЯ наша
# запись в hooks.UserPromptSubmit — ровно команда node "<хук>" с timeout 1. Прежняя запись с timeout 2 (или без него,
# или с другим путём) — не «готово»: повторный запуск приведёт её к timeout 1, а не пропустит шаг. macOS и Linux —
# LD_DIRFD_PY hook-registered: settings.json читается через дескриптор ~/.claude, node по путям не читает ничего.
hook_registered() {
  if [ -n "$POSIX_PY" ]; then
    "$POSIX_PY" -I -c "$LD_DIRFD_PY" hook-registered "$LD_HOME" "$HOOK_DST" </dev/null >/dev/null 2>&1
    return $?
  fi
  [ -f "$SETTINGS" ] && [ ! -L "$SETTINGS" ] || return 1
  have node || return 1
  node -e '
const fs = require("fs");
const [file, hookPath] = process.argv.slice(1);
try {
  const st = fs.lstatSync(file);
  if (st.isSymbolicLink() || !st.isFile()) process.exit(1);
  let text = fs.readFileSync(file, "utf8");
  if (text.charCodeAt(0) === 0xFEFF) text = text.slice(1);
  const data = JSON.parse(text);
  const hooks = data && typeof data === "object" ? data.hooks : null;
  const ups = hooks && typeof hooks === "object" ? hooks.UserPromptSubmit : null;
  const cmd = "node \"" + hookPath + "\"";
  const ours = [];
  for (const g of Array.isArray(ups) ? ups : []) {
    if (!g || !Array.isArray(g.hooks)) continue;
    for (const h of g.hooks) if (!!h && typeof h.command === "string" && h.command.includes("skill-decision-hook.mjs")) ours.push(h);
  }
  process.exit(ours.length > 0 && ours.every((h) => h.timeout === 1 && h.command === cmd) ? 0 : 1);
} catch (e) { process.exit(1); }
' "$SETTINGS" "$HOOK_DST" >/dev/null 2>&1
}

# Разрешение записано шагом 10 этой версии: обычный файл (не ссылка) со строками "ready": true, "onnxReady": true,
# "hookRegistered": true, а вне песочницы-заглушки ещё и "mock": false. Последнее значение ключа побеждает, как в
# JSON.parse. Только встроенные средства bash: чтение через $(< …), разбор строк — срезами. macOS и Linux — LD_DIRFD_PY
# permit-ready: разрешение читается через дескриптор ~/.ai-driverpack и разбирается как JSON.
permit_ready() {
  if [ -n "$POSIX_PY" ]; then
    "$POSIX_PY" -I -c "$LD_DIRFD_PY" permit-ready "$LD_HOME" "${MOCK:+1}" </dev/null >/dev/null 2>&1
    return $?
  fi
  [ -f "$PERMIT" ] && [ ! -L "$PERMIT" ] || return 1
  local content rest line nl=$'\n' ready="" onnx="" hook="" real=""
  content="$(< "$PERMIT")" || return 1
  rest="$content$nl"
  while [ -n "$rest" ]; do
    line="${rest%%"$nl"*}"; rest="${rest#*"$nl"}"
    line="${line#"${line%%[![:space:]]*}"}"; line="${line%"${line##*[![:space:]]}"}"; line="${line%,}"
    case "$line" in
      '"ready": true') ready=1 ;;
      '"ready": '*) ready="" ;;
      '"onnxReady": true') onnx=1 ;;
      '"onnxReady": '*) onnx="" ;;
      '"hookRegistered": true') hook=1 ;;
      '"hookRegistered": '*) hook="" ;;
      '"mock": false') real=1 ;;
      '"mock": '*) real="" ;;
    esac
  done
  [ -n "$ready" ] && [ -n "$onnx" ] && [ -n "$hook" ] || return 1
  [ -n "$MOCK" ] || [ -n "$real" ]
}

# Окружение действительно собрано: интерпретатор, маркер .hm-ready и каталоги onnxruntime, tokenizers, numpy в
# site-packages (python3.X — любой).
venv_packages_ok() {
  [ -x "$VENV_PY" ] && [ -f "$VENV_READY" ] || return 1
  local pkg d found
  for pkg in onnxruntime tokenizers numpy; do
    found=""
    for d in "$VENV"/lib/python3*/site-packages/"$pkg"; do
      if [ -d "$d" ]; then found=1; break; fi
    done
    [ -n "$found" ] || return 1
  done
  return 0
}

# Ни одно звено от $HOME до наших файлов не ссылка, а каждый уже существующий каталог на этом пути — каталог, и он
# твой (владелец — текущий пользователь): писать в каталог, который может подменить кто-то другой, нельзя. Проверяется
# до работы и ещё раз — перед записями (после долгих скачиваний и установки пакетов).
check_ancestors_and_links() {
  local p
  for p in "$HOME" "$CLAUDE_HOME_DIR" "$HOOKS_DIR" "$SCRIPTS_DIR" "$GRAPH_DIR" "$CACHE_DIR" "$ONNX_DIR" "$PACK_DIR" "$PACK_DIR/owned" \
           "$VENV" "$ROUTER_DST" "$HOOK_DST" "$PERMIT" "$PY_TXT" "$OWNED"; do
    if [ -L "$p" ]; then
      echo "ОШИБКА: $p — символическая ссылка. Писать сквозь ссылку не буду — убери её и нажми «Повторить»."
      return 1
    fi
  done
  # macOS и Linux: каталоги проверяет LD_DIRFD_PY check-dirs — по дескрипторам от $HOME (O_NOFOLLOW на каждом звене),
  # владелец, маски и ACL macOS на дескрипторе каждого каталога; ничего не создаётся и не меняется.
  if [ -n "$POSIX_PY" ]; then
    "$POSIX_PY" -I -c "$LD_DIRFD_PY" check-dirs "$LD_HOME" "${LD_REPAIRED:+1}" </dev/null && return 0
    echo "ОШИБКА: каталоги компонента не прошли проверку (ссылка, чужой владелец, открытые права или ACL) — писать туда не буду. Проверь их и нажми «Повторить»."
    return 1
  fi
  for p in "$HOME" "$CLAUDE_HOME_DIR" "$HOOKS_DIR" "$SCRIPTS_DIR" "$GRAPH_DIR" "$CACHE_DIR" "$ONNX_DIR" "$PACK_DIR" "$PACK_DIR/owned"; do
    if [ -e "$p" ] && { [ ! -d "$p" ] || [ ! -O "$p" ]; }; then
      echo "ОШИБКА: $p — не каталог или принадлежит не тебе. Писать туда не буду — проверь владельца и нажми «Повторить»."
      return 1
    fi
  done
  # Уже существующие каталоги — ещё и по правам: звенья пути без записи для чужих (0o022), приватные без доступа для
  # чужих (0o077), на macOS — без расширенных ACL, открывающих их чужим (LD_DIR_CHECK_JS). memory-graph — приватный
  # каталог, но ДО починки (шаг 4: chmod 700, на macOS chmod -N) он лишь должен быть безопасен для неё (твой, без записи
  # для чужих — как звено пути: 0755 первой версии чинится, а не валит установку); после неё (LD_REPAIRED) — как приватный.
  local args=() graph=A
  [ -n "$LD_REPAIRED" ] && graph=O
  for p in "$HOME" "$CLAUDE_HOME_DIR" "$HOOKS_DIR" "$SCRIPTS_DIR"; do [ -e "$p" ] && args+=(A "$p"); done
  [ -e "$GRAPH_DIR" ] && args+=("$graph" "$GRAPH_DIR")
  for p in "$CACHE_DIR" "$ONNX_DIR" "$PACK_DIR" "$PACK_DIR/owned" "$GRAPH_DIR/ipc"; do [ -e "$p" ] && args+=(O "$p"); done
  if [ "${#args[@]}" -gt 0 ] && ! node -e "$LD_DIR_CHECK_JS" "${args[@]}" </dev/null; then
    echo "ОШИБКА: каталоги компонента не прошли проверку (ссылка, чужой владелец, открытые права или ACL) — писать туда не буду. Проверь их и нажми «Повторить»."
    return 1
  fi
  return 0
}

# Приватность установки готова: все звенья пути и приватные каталоги (memory-graph среди них) проходят полную проверку
# (владелец, маски 0o022 и 0o077, ACL macOS), а файлы компонента и кэшей — LD_PRIVACY_JS. Без этого шаг 3 установку не
# пропускает. macOS и Linux — LD_DIRFD_PY privacy-ready: то же по дескрипторам (ACL macOS — acl_get_fd_np на каждом).
privacy_ready() {
  if [ -n "$POSIX_PY" ]; then
    "$POSIX_PY" -I -c "$LD_DIRFD_PY" privacy-ready "$LD_HOME" "${MOCK:+1}" </dev/null >/dev/null 2>&1
    return $?
  fi
  have node || return 1
  local pyt="$PY_TXT"
  [ -n "$MOCK" ] && pyt="-"
  node -e "$LD_DIR_CHECK_JS" A "$HOME" A "$CLAUDE_HOME_DIR" A "$HOOKS_DIR" A "$SCRIPTS_DIR" \
    P "$GRAPH_DIR" P "$CACHE_DIR" P "$ONNX_DIR" P "$PACK_DIR" P "$PACK_DIR/owned" O "$GRAPH_DIR/ipc" </dev/null >/dev/null 2>&1 || return 1
  node -e "$LD_PRIVACY_JS" "$GRAPH_DIR" "$CACHE_DIR" "$GRAPH_DIR/ipc" "$PERMIT" "$pyt" "$OWNED" </dev/null >/dev/null 2>&1
}

# Содержимое со stdin → <путь> с правами <режим>: временный файл mktemp рядом (эксклюзивно, случайное имя), chmod и
# rename поверх цели. Ссылку или каталог на месте цели не трогаем; жёсткую ссылку rename не продолжает (новый inode).
# На POSIX (найден POSIX_PY) — относительно дескрипторов каталогов от $HOME (LD_DIRFD_PY write): ни одна строка пути
# после проверки не разрешается заново; на macOS и Linux без POSIX_PY — отказ, а не запись по путям. Под Git Bash
# (Windows) — mktemp и mv, как раньше.
write_atomic_file() { # <путь> <режим>
  local dst="$1" mode="$2" dir tmp rel
  dir="${dst%/*}"
  if [ -n "$POSIX_PY" ]; then
    case "$dir/" in
      "$LD_HOME"/*) rel="${dir#"$LD_HOME"}"; rel="${rel#/}" ;;
      *) echo "ОШИБКА: $dst — вне домашнего каталога, писать не буду." >&2; return 1 ;;
    esac
    "$POSIX_PY" -I -c "$LD_DIRFD_PY" write "$LD_HOME" "$rel" "${dst##*/}" "$mode"
    return $?
  fi
  case "${OSTYPE:-}" in
    darwin*|linux*) echo "ОШИБКА: $dst — без Python с dir_fd писать по путям не буду." >&2; return 1 ;;
  esac
  if [ -L "$dst" ] || [ -d "$dst" ] || [ -L "$dir" ]; then
    echo "ОШИБКА: $dst — ссылка или каталог (или каталог над ним — ссылка). Писать сквозь ссылку не буду." >&2
    return 1
  fi
  tmp="$(mktemp "$dir/.hm.XXXXXX")" || return 1
  if ! cat > "$tmp" || ! chmod "$mode" "$tmp"; then rm -f -- "$tmp"; return 1; fi
  if [ -L "$dst" ] || [ -d "$dst" ]; then rm -f -- "$tmp"; echo "ОШИБКА: $dst подменили во время записи." >&2; return 1; fi
  mv -f -- "$tmp" "$dst" || { rm -f -- "$tmp"; return 1; }
}

# Окружение ~/.ai-driverpack/decision-venv (шаг 5; на macOS и Linux без Python с dir_fd — раньше шага 4). Его строят uv или
# python3 -m venv — по путям, внутри ~/.ai-driverpack (вне ~/.claude): это граница гарантии дескрипторов, как и rm -rf
# прежнего окружения. Маркер .hm-ready — уже через write_atomic_file.
setup_venv() {
  if [ -z "$REPAIR" ] && [ -x "$VENV_PY" ] && [ -f "$VENV_READY" ]; then
    echo "Окружение $VENV уже готово — не пересоздаю."
    return 0
  fi
  if [ -e "$VENV" ] || [ -L "$VENV" ]; then
    echo "Убираю прежнее окружение $VENV — строю заново..."
    rm -rf "$VENV" || { echo "ОШИБКА: не удалось убрать прежнее окружение $VENV — закрой Claude Code и нажми «Повторить»."; return 1; }
  fi
  local uv="" c py=""
  for c in "$HOME/.local/bin/uv" /opt/homebrew/bin/uv /usr/local/bin/uv; do
    if [ -x "$c" ]; then uv="$c"; break; fi
  done
  if [ -z "$uv" ] && have uv; then uv="$(command -v uv)"; fi
  # shellcheck disable=SC2086
  if [ -n "$uv" ]; then
    echo "Создаю окружение Python 3.12 через uv ($uv): $VENV"
    "$uv" venv --python 3.12 "$VENV" || { echo "ОШИБКА: uv не создал окружение $VENV. Проверь интернет (uv может докачать Python 3.12) и нажми «Повторить»."; return 1; }
    echo "Ставлю onnxruntime, tokenizers, numpy (PyPI, только готовые колёса)..."
    "$uv" pip install --python "$VENV_PY" --only-binary :all: $PY_PKGS \
      || { echo "ОШИБКА: uv не поставил onnxruntime, tokenizers, numpy в $VENV (для этого Mac может не быть готовых колёс). Проверь интернет и нажми «Повторить»."; return 1; }
  else
    for c in /Library/Frameworks/Python.framework/Versions/3.12/bin/python3 /Library/Frameworks/Python.framework/Versions/3.13/bin/python3 /opt/homebrew/bin/python3 /usr/local/bin/python3; do
      if [ -x "$c" ]; then py="$c"; break; fi
    done
    if [ -z "$py" ]; then echo "ОШИБКА: не найден ни uv, ни Python 3 — сначала установи компонент «uv», затем нажми «Повторить»."; return 1; fi
    echo "uv не найден — окружение создаю через $py"
    "$py" -I -m venv "$VENV" || { echo "ОШИБКА: python3 -m venv не создал $VENV."; return 1; }
    "$VENV_PY" -I -m pip install --only-binary :all: $PY_PKGS \
      || { echo "ОШИБКА: pip не поставил onnxruntime, tokenizers, numpy в $VENV. Проверь интернет и нажми «Повторить»."; return 1; }
  fi
  [ -x "$VENV_PY" ] || { echo "ОШИБКА: после установки нет $VENV_PY — окружение не подтверждено."; return 1; }
  POSIX_PY="$(find_posix_py)"
  printf 'onnxruntime tokenizers numpy\n' | write_atomic_file "$VENV_READY" 600 || true
}

# --- 3. Уже установлено целиком — повторно не ставим ---------------------------------------------------------------
# Частичная установка (разрешение "ready": false, хук с timeout 2, нет пакетов окружения или файла модели) сюда не
# попадает и доделывается.
if [ -z "$REPAIR" ] && [ -f "$ROUTER_DST" ] && [ ! -L "$ROUTER_DST" ] && [ -f "$HOOK_DST" ] && [ ! -L "$HOOK_DST" ] \
   && permit_ready && hook_registered && { [ -n "$MOCK" ] || venv_packages_ok; } && model_all_ok; then
  if privacy_ready; then
    echo "Локальная Decision-модель уже установлена ($ROUTER_DST, модель в $ONNX_DIR) — пропускаю."
    exit 120
  fi
  echo "Локальная Decision-модель стоит, но права её каталогов, файлов или кэшей не закрыты (или остались кэши первой версии) — довожу."
fi

# --- 4. Предусловия -------------------------------------------------------------------------------------------------
if ! have node; then
  echo "ОШИБКА: Node.js не найден — сначала установи компонент Node.js LTS (хук Claude Code работает на node)."
  exit 1
fi
for src in "$ROUTER_SRC" "$HOOK_SRC"; do
  if [ ! -f "$src" ]; then echo "ОШИБКА: вшитый файл компонента не найден ($src)."; exit 1; fi
done
# macOS и Linux: без Python с dir_fd ~/.claude не трогаем вовсе. Нет такого Python (ни Homebrew, ни Command Line Tools) —
# сначала окружение ~/.ai-driverpack/decision-venv (его python и станет таким Python), и только потом каталоги ~/.claude.
VENV_DONE=""
case "${OSTYPE:-}" in
  darwin*|linux*)
    if [ -z "$POSIX_PY" ] && [ -z "$MOCK" ]; then
      echo "Python 3 с dir_fd не найден — сначала строю окружение $VENV (его python и будет писать в ~/.claude)."
      [ ! -L "$PACK_DIR" ] || { echo "ОШИБКА: $PACK_DIR — символическая ссылка. Писать сквозь ссылку не буду — убери её и нажми «Повторить»."; exit 1; }
      setup_venv || exit 1
      VENV_DONE=1
      [ -n "$POSIX_PY" ] || POSIX_PY="$(find_posix_py)"
    fi
    if [ -z "$POSIX_PY" ]; then
      echo "ОШИБКА: не найден Python 3 с поддержкой dir_fd (окружение компонента, Homebrew или /usr/bin/python3) — без него писать в ~/.claude не буду. Установи компонент «uv» или Python 3 и нажми «Повторить»."
      exit 1
    fi ;;
esac
check_ancestors_and_links || exit 1
if [ -n "$POSIX_PY" ]; then
  # Каталоги — одним вызовом LD_DIRFD_PY bootstrap-dirs: недостающие создаются mkdirat (0700) относительно уже проверенного
  # родителя; звенья пути ($HOME, ~/.claude, hooks, scripts) проверяются, но не меняются; memory-graph чинится, если это
  # безопасно (твой, без записи для чужих): fchmod 0700 и снятие записей ACL для чужих (acl_set_fd_np) — на его дескрипторе;
  # новый приватный каталог — так же, прежний cache, onnx, ~/.ai-driverpack, owned, ipc обязан быть приватным. Итог
  # сверяется строго (0o077, ни одной записи «allow» для чужих) — ни mkdir, ни chmod, ни /bin/chmod по путям.
  "$POSIX_PY" -I -c "$LD_DIRFD_PY" bootstrap-dirs "$LD_HOME" </dev/null \
    || { echo "ОШИБКА: каталоги компонента не прошли проверку (ссылка, чужой владелец, открытые права или ACL) — писать туда не буду. Проверь их и нажми «Повторить»."; exit 1; }
  LD_REPAIRED=1
  if [ -n "$VENV_DONE" ] && [ ! -f "$VENV_READY" ]; then
    printf 'onnxruntime tokenizers numpy\n' | write_atomic_file "$VENV_READY" 600 || true
  fi
else
  # Запасной путь Git Bash (Windows): mkdir -p и chmod 700 по путям (биты режима там ничего не значат), сверка — node.
  mkdir -p "$HOOKS_DIR" "$SCRIPTS_DIR" "$ONNX_DIR" "$CACHE_DIR" "$PACK_DIR/owned" || { echo "ОШИБКА: не удалось создать каталоги компонента в ~/.claude и ~/.ai-driverpack."; exit 1; }
  LD_PRIVATE_DIRS=("$GRAPH_DIR" "$CACHE_DIR" "$ONNX_DIR" "$PACK_DIR" "$PACK_DIR/owned")
  if [ -d "$GRAPH_DIR/ipc" ] && [ ! -L "$GRAPH_DIR/ipc" ]; then LD_PRIVATE_DIRS+=("$GRAPH_DIR/ipc"); fi
  chmod 700 "${LD_PRIVATE_DIRS[@]}" || { echo "ОШИБКА: не удалось закрыть каталоги компонента (chmod 700)."; exit 1; }
  LD_REPAIRED=1
  # Сверка после mkdir — ВСЕ звенья и приватные каталоги: не ссылка и каталог (под Windows — только тип).
  node -e "$LD_DIR_CHECK_JS" A "$HOME" A "$CLAUDE_HOME_DIR" A "$HOOKS_DIR" A "$SCRIPTS_DIR" \
    P "$GRAPH_DIR" P "$CACHE_DIR" P "$ONNX_DIR" P "$PACK_DIR" P "$PACK_DIR/owned" O "$GRAPH_DIR/ipc" </dev/null \
    || { echo "ОШИБКА: каталоги компонента не прошли проверку (ссылка, чужой владелец, открытые права или ACL) — писать туда не буду. Проверь их и нажми «Повторить»."; exit 1; }
fi

# --- 5. Окружение Python --------------------------------------------------------------------------------------------
if [ -n "$MOCK" ]; then
  echo "Песочница теста: окружение Python и сеть пропускаю, модель беру из $MOCK"
elif [ -z "$VENV_DONE" ]; then
  setup_venv || exit 1
fi

# --- 5a. Запись относительно дескрипторов (POSIX) и кэши первой версии ------------------------------------------------
# На macOS и Linux дальше всё пишется только через LD_DIRFD_PY (dir_fd от $HOME, O_NOFOLLOW на каждом звене): без
# POSIX-Python отказ, а не запись по строкам путей. Под Git Bash (Windows) — запасной путь на node.
[ -n "$POSIX_PY" ] || POSIX_PY="$(find_posix_py)"
case "${OSTYPE:-}" in
  darwin*|linux*)
    if [ -z "$POSIX_PY" ]; then
      echo "ОШИБКА: не найден Python 3 с поддержкой dir_fd (окружение компонента, Homebrew или /usr/bin/python3) — без него писать в ~/.claude не буду. Установи компонент «uv» или Python 3 и нажми «Повторить»."
      exit 1
    fi ;;
esac
# Кэши первой версии роутера прямо в memory-graph: skills_router_* снимаются, notes_vectors.* (их читает memory_vec.py) и
# каждый файл cache и ipc пересоздаются приватными байт в байт, если у них не одна жёсткая ссылка или права для чужих.
if [ -n "$POSIX_PY" ]; then
  "$POSIX_PY" -I -c "$LD_DIRFD_PY" legacy "$LD_HOME" </dev/null \
    || { echo "ОШИБКА: не удалось убрать кэши первой версии или закрыть файлы кэша для чужих — проверь $GRAPH_DIR и нажми «Повторить»."; exit 1; }
else
  node -e "$LD_LEGACY_JS" "$GRAPH_DIR" "$CACHE_DIR" "$GRAPH_DIR/ipc" </dev/null \
    || { echo "ОШИБКА: не удалось убрать кэши первой версии или закрыть файлы кэша для чужих — проверь $GRAPH_DIR и нажми «Повторить»."; exit 1; }
fi

# --- 6. Модель ------------------------------------------------------------------------------------------------------
OWNED_BEFORE=0; [ -f "$OWNED" ] && OWNED_BEFORE=1
HAD_MODEL=0; [ -f "$ONNX_DIR/model_quantized.onnx" ] && HAD_MODEL=1
STAGE_DIR=""
ID_SNAP=""
cleanup_stage() {
  if [ -n "$STAGE_DIR" ] && [ -d "$STAGE_DIR" ] && [ ! -L "$STAGE_DIR" ]; then rm -rf -- "$STAGE_DIR"; fi
  STAGE_DIR=""
}
trap cleanup_stage EXIT
install_model() {
  local remote name bytes sha dst staged actual bak placed
  # macOS и Linux: проверка уже лежащих файлов, стейдж .hm-stage.<hex> (mkdirat 0700), копия из заглушки или скачивание
  # (curl пишет только в свой stdout, байты идут в дескриптор файла стейджа), сверка размера и SHA-256 до переноса, копия
  # .bak, перенос и уборка стейджа — один вызов LD_DIRFD_PY install-models, всё под дескрипторами от $HOME. Оболочка
  # здесь по путям не создаёт, не пишет и не удаляет ничего (ни mktemp, ни chmod, ни curl -o, ни rm -rf).
  if [ -n "$POSIX_PY" ]; then
    printf '%s\n' "$MODEL_FILES" | "$POSIX_PY" -I -c "$LD_DIRFD_PY" install-models "$LD_HOME" "$OWNED_BEFORE" "${MOCK:--}" "$MODEL_BASE" \
      || { echo "ОШИБКА: модель не установлена (стейдж, скачивание, SHA-256 или перенос не прошли — причина выше). Нажми «Повторить»."; return 1; }
    return 0
  fi
  # Запасной путь Git Bash (Windows): приватный каталог со случайным именем внутри onnx (та же ФС — перенос атомарный);
  # предсказуемого <файл>.tmp, который можно подменить между rm и curl, больше нет.
  STAGE_DIR="$(mktemp -d "$ONNX_DIR/.hm-stage.XXXXXX")" || { STAGE_DIR=""; echo "ОШИБКА: не удалось создать временный каталог в $ONNX_DIR."; return 1; }
  chmod 700 "$STAGE_DIR" || return 1
  # Снимок dev:ino каталогов от $HOME до стейджа — ДО скачивания. Перенос каждого файла ниже сверяется с ним и при
  # любой подмене (ссылка, другой каталог на том же месте) отказывает, ничего не перенося.
  ID_SNAP="$(node -e '
const fs = require("fs");
try {
  const ids = process.argv.slice(1).map((p) => {
    const st = fs.lstatSync(p, { bigint: true });
    if (st.isSymbolicLink() || !st.isDirectory()) throw new Error(p + " — ссылка или не каталог");
    return st.dev.toString() + ":" + st.ino.toString();
  });
  process.stdout.write(ids.join(" ") + "\n");
} catch (e) { process.stderr.write("ОШИБКА: " + e.message + "\n"); process.exit(1); }
' "$HOME" "$CLAUDE_HOME_DIR" "$GRAPH_DIR" "$ONNX_DIR" "$STAGE_DIR" </dev/null)" \
    || { ID_SNAP=""; echo "ОШИБКА: каталоги модели (от ~ до onnx) — ссылка или не каталог. Ничего не переношу."; return 1; }
  while read -r remote name bytes sha; do
    [ -n "$name" ] || continue
    dst="$ONNX_DIR/$name"; staged="$STAGE_DIR/$name"
    if model_file_ok "$name" "$bytes" "$sha"; then echo "  модель: $name уже на месте и совпадает с эталоном — не качаю"; continue; fi
    if [ -n "$MOCK" ]; then
      if [ ! -s "$MOCK/$name" ]; then echo "ОШИБКА: в папке-заглушке модели нет файла $name ($MOCK)."; return 1; fi
      cp -- "$MOCK/$name" "$staged" || { echo "ОШИБКА: не удалось скопировать $name из заглушки."; return 1; }
    else
      echo "Скачиваю $name с HuggingFace..."
      if ! dl "$MODEL_BASE/$remote" "$staged"; then echo "ОШИБКА: не удалось скачать $name. Проверь интернет и нажми «Повторить»."; return 1; fi
      actual="$(hm_sha256 "$staged" | tr 'A-Z' 'a-z')"
      if [ "$(file_size "$staged")" != "$bytes" ] || [ "$actual" != "$sha" ]; then
        echo "БЕЗОПАСНОСТЬ: НЕ СОВПАЛ SHA-256 файла модели $name — файл подменён или повреждён. Временный файл удалён, установка остановлена."
        echo "  ожидалось: $sha ($bytes байт)"
        echo "  получено:  ${actual:-не удалось вычислить}"
        return 1
      fi
    fi
    if [ -L "$dst" ] || [ -d "$dst" ]; then
      echo "ОШИБКА: $dst — ссылка или каталог. Писать сквозь ссылку не буду — убери её и нажми «Повторить»."
      return 1
    fi
    bak="$dst.bak"
    # Перенос (Git Bash) — один вызов node: (а) пять каталогов те же (dev:ino как в снимке, не ссылки), (б) стейдж — обычный
    # файл, (в) на месте цели не ссылка и не каталог, (г) прежний чужой файл (маркера owned ещё не было) сохраняется
    # как .bak — жёсткой ссылкой, а rename только если .bak всё ещё нет; существующий .bak не трогается, (д) rename.
    placed="$(node -e '
const fs = require("fs");
const [staged, dst, bak, ownedBefore, snap, ...dirs] = process.argv.slice(1);
const fail = (why) => { process.stderr.write("ОШИБКА: " + why + "\n"); process.exit(1); };
const lst = (p) => { try { return fs.lstatSync(p, { bigint: true }); } catch (e) { if (e.code === "ENOENT") return null; throw e; } };
try {
  const ids = dirs.map((p) => {
    const st = lst(p);
    if (!st || st.isSymbolicLink() || !st.isDirectory()) fail(p + " — ссылка, не каталог или исчез");
    return st.dev.toString() + ":" + st.ino.toString();
  });
  if (!snap || ids.join(" ") !== snap) fail("каталоги от ~ до onnx подменили во время установки — ничего не переношу");
  const s = lst(staged);
  if (!s || s.isSymbolicLink() || !s.isFile()) fail(staged + " — не обычный файл");
  const d = lst(dst);
  if (d && (d.isSymbolicLink() || d.isDirectory() || !d.isFile())) fail(dst + " — ссылка, каталог или не обычный файл");
  let backed = false;
  if (d && ownedBefore === "0" && !lst(bak)) {
    try { fs.linkSync(dst, bak); backed = true; }
    catch (e) { if (e.code !== "EEXIST" && !lst(bak)) { fs.renameSync(dst, bak); backed = true; } }
  }
  fs.renameSync(staged, dst);
  if (backed) process.stdout.write("bak\n");
} catch (e) { fail("перенос не удался (" + (e.code || e.message) + ")"); }
' "$staged" "$dst" "$bak" "$OWNED_BEFORE" "$ID_SNAP" "$HOME" "$CLAUDE_HOME_DIR" "$GRAPH_DIR" "$ONNX_DIR" "$STAGE_DIR" </dev/null)" \
      || { echo "ОШИБКА: не удалось положить $dst."; return 1; }
    if [ "$placed" = "bak" ]; then echo "  прежний $name не совпал с эталоном — сохранён как $name.bak"; fi
    echo "  модель: $name записан"
  done <<EOF
$MODEL_FILES
EOF
  cleanup_stage
  return 0
}
install_model || exit 1

# --- 7. Роутер, хук, memory_vec.py и маркеры (разрешение — последним, шаг 10) ------------------------------------------
check_ancestors_and_links || exit 1
write_atomic_file "$ROUTER_DST" 600 < "$ROUTER_SRC" || { echo "ОШИБКА: не удалось положить роутер $ROUTER_DST."; exit 1; }
write_atomic_file "$HOOK_DST" 600 < "$HOOK_SRC" || { echo "ОШИБКА: не удалось положить хук $HOOK_DST."; exit 1; }
if [ -z "$MOCK" ]; then
  printf '%s\n' "$VENV_PY" | write_atomic_file "$PY_TXT" 600 || { echo "ОШИБКА: не удалось записать $PY_TXT."; exit 1; }
fi
if [ "$OWNED_BEFORE" = "1" ] || [ "$HAD_MODEL" = "0" ]; then
  printf 'local-decision model %s\n' "$MODEL_REV" | write_atomic_file "$OWNED" 600 || { echo "ОШИБКА: не удалось записать маркер $OWNED."; exit 1; }
fi

# memory_vec.py и его копия .bak: lstat обоих (висячая ссылка на месте .bak тоже видна), ссылку, не файл и файл с
# несколькими жёсткими ссылками не трогаем; новый текст — во временный файл со случайным именем и rename. macOS и Linux:
# чтение, копия .bak (O_EXCL + linkat, без перезаписи) и запись — LD_DIRFD_PY memvec под дескриптором ~/.claude/scripts;
# node с файлами здесь не работает вовсе. Запасной путь Git Bash — node (wx-временный файл и rename).
MV_MSG="нет файла"
if [ -n "$POSIX_PY" ]; then
  MV_RC=0
  MV_OUT="$("$POSIX_PY" -I -c "$LD_DIRFD_PY" memvec "$LD_HOME" </dev/null 2>&1)" || MV_RC=$?
  MV_MSG="${MV_OUT##*$'\n'}"
  [ "$MV_RC" = "0" ] || MV_MSG="не записан${MV_MSG:+ ($MV_MSG)}"
elif [ -L "$MEM_VEC" ]; then
  MV_MSG="ссылка — не трогаю"
elif [ -f "$MEM_VEC" ]; then
  MV_RC=0
  MV_OUT="$(node -e '
const fs = require("fs");
const crypto = require("crypto");
const file = process.argv[1];
const bak = file + ".bak";
const say = (msg) => { console.log(msg); process.exit(0); };
const st = fs.lstatSync(file);
if (st.isSymbolicLink()) say("ссылка — не трогаю");
if (!st.isFile()) say("не обычный файл — не трогаю");
if (st.nlink > 1) say("у файла несколько жёстких ссылок — не трогаю");
const text = fs.readFileSync(file, "utf8");
const re = /MEM\s*=\s*Path\.home\(\)\s*\/\s*"\.claude"\s*\/\s*"projects"\s*\/\s*"[^"\/\\]+"\s*\/\s*"memory"/;
if (!re.test(text)) say("правка не нужна");
const fix = "MEM = Path(__import__(\"os\").environ.get(\"CLAUDE_MEMORY_DIR\") or next((p.parent for p in sorted((Path.home() / \".claude\" / \"projects\").glob(\"*/memory/MEMORY.md\"), key=lambda q: q.stat().st_mtime, reverse=True)), Path.home() / \".claude\" / \"memory\"))  # local-decision: no fixed project folder";
const mode = st.mode & 0o777;
const temp = (content) => {
  const tmp = file + ".hm-" + crypto.randomBytes(8).toString("hex") + ".tmp";
  const fd = fs.openSync(tmp, "wx", 0o600);
  try { fs.writeFileSync(fd, content); fs.fchmodSync(fd, mode); } finally { fs.closeSync(fd); }
  return tmp;
};
let bst = null;
try { bst = fs.lstatSync(bak); } catch (e) { if (e.code !== "ENOENT") throw e; }
if (!bst) {
  const tmpBak = temp(text);
  try {
    try { fs.linkSync(tmpBak, bak); }
    catch (e) {
      if (e.code !== "EEXIST") {
        let absent = false;
        try { fs.lstatSync(bak); } catch (e2) { absent = e2.code === "ENOENT"; }
        if (!absent) throw e;
        fs.renameSync(tmpBak, bak);
      }
    }
  } finally { try { fs.unlinkSync(tmpBak); } catch (e) {} }
}
const tmp = temp(text.replace(re, () => fix));
try {
  const now = fs.lstatSync(file);
  if (now.isSymbolicLink() || !now.isFile() || now.ino !== st.ino) { fs.unlinkSync(tmp); say("файл подменили во время правки — не трогаю"); }
  fs.renameSync(tmp, file);
} catch (e) { try { fs.unlinkSync(tmp); } catch (e2) {} throw e; }
say("исправлен (копия memory_vec.py.bak)");
' "$MEM_VEC" 2>&1)" || MV_RC=$?
  MV_MSG="${MV_OUT##*$'\n'}"
  [ "$MV_RC" = "0" ] || MV_MSG="не записан${MV_MSG:+ ($MV_MSG)}"
fi
echo "memory_vec.py: $MV_MSG"

# --- 8. Хук в settings.json ------------------------------------------------------------------------------------------
# Коды: 0 — записано (хук добавлен или наша прежняя запись приведена к timeout 1), 10 — запись уже такая, 12 — файл
# трогать нельзя (ссылка, не файл, не JSON-объект, hooks или UserPromptSubmit не того типа, самопроверка или запись не
# удались). Временные файлы — только со случайным именем (O_EXCL / wx, права исходного файла) и удаляются при любом
# исходе. Копия settings.json.bak: при добавлении хука обновляется (временный файл и rename поверх; ссылка или каталог на
# её месте — отказ), при приведении timeout — создаётся, только если её ещё нет (link не перезаписывает чужое).
# macOS и Linux: чтение, копия .bak и запись — целиком LD_DIRFD_PY settings под дескриптором ~/.claude (node с файлом
# здесь не работает вовсе). Запасной путь Git Bash — node: перед rename сверяется, что ~/.claude (dev:ino) и
# settings.json (inode, размер, время) всё те же, иначе отказ.
PARTIAL=""
HK_RC=0
if [ -n "$POSIX_PY" ]; then
  HK_MSG="$("$POSIX_PY" -I -c "$LD_DIRFD_PY" settings "$LD_HOME" "$HOOK_DST" </dev/null 2>&1)" || HK_RC=$?
else
HK_MSG="$(node -e '
const fs = require("fs");
const crypto = require("crypto");
const [file, hookPath, claudeDir] = process.argv.slice(1);
const bak = file + ".bak";
const temps = new Set();
const stop = (code, msg) => {
  for (const t of temps) { try { fs.unlinkSync(t); } catch (e) {} }
  fs.writeSync(1, msg + "\n");
  process.exit(code);
};
const lst = (p) => { try { return fs.lstatSync(p, { bigint: true }); } catch (e) { if (e.code === "ENOENT") return null; throw e; } };
try {
  const dir0 = lst(claudeDir);
  if (!dir0 || dir0.isSymbolicLink() || !dir0.isDirectory()) stop(12, "~/.claude — ссылка или не каталог, settings.json не трогаю");
  const st = lst(file);
  if (st && st.isSymbolicLink()) stop(12, "settings.json — ссылка (symlink), не трогаю");
  if (st && !st.isFile()) stop(12, "settings.json — не обычный файл");
  let raw = null, data = {};
  if (st) {
    raw = fs.readFileSync(file);
    let text = raw.toString("utf8");
    if (text.charCodeAt(0) === 0xFEFF) text = text.slice(1);
    if (text.trim()) { try { data = JSON.parse(text); } catch (e) { stop(12, "settings.json не разбирается как JSON — файл не трогаю"); } }
  }
  if (!data || typeof data !== "object" || Array.isArray(data)) stop(12, "settings.json — не JSON-объект, файл не трогаю");
  const hooks = data.hooks;
  if (hooks !== undefined && (!hooks || typeof hooks !== "object" || Array.isArray(hooks))) stop(12, "раздел hooks — не объект, файл не трогаю");
  const ups = hooks ? hooks.UserPromptSubmit : undefined;
  if (ups !== undefined && !Array.isArray(ups)) stop(12, "hooks.UserPromptSubmit — не массив, файл не трогаю");
  const cmd = "node \"" + hookPath + "\"";
  const isOurs = (h) => !!h && typeof h.command === "string" && h.command.includes("skill-decision-hook.mjs");
  const collect = (list) => {
    const found = [];
    for (const g of Array.isArray(list) ? list : []) if (g && Array.isArray(g.hooks)) for (const h of g.hooks) if (isOurs(h)) found.push(h);
    return found;
  };
  const good = (h) => h.timeout === 1 && h.command === cmd;
  const ours = collect(ups);
  if (ours.length && ours.every(good)) stop(10, "хук уже записан в settings.json");
  const normalize = ours.length > 0;
  const keysBefore = Object.keys(data).length;
  const groupsBefore = (ups || []).length;
  if (normalize) {
    for (const h of ours) { h.type = "command"; h.command = cmd; h.timeout = 1; }
  } else {
    data.hooks = Object.assign({}, hooks || {});
    data.hooks.UserPromptSubmit = (ups || []).concat([{ hooks: [{ type: "command", command: cmd, timeout: 1 }] }]);
  }
  const out = JSON.stringify(data, null, 2) + "\n";
  const back = JSON.parse(out);
  const upsAfter = back.hooks ? back.hooks.UserPromptSubmit : undefined;
  const oursAfter = collect(upsAfter);
  if (!Array.isArray(upsAfter)
      || Object.keys(back).length !== keysBefore + (hooks === undefined ? 1 : 0)
      || upsAfter.length !== groupsBefore + (normalize ? 0 : 1)
      || oursAfter.length !== (normalize ? ours.length : 1)
      || !oursAfter.every((h) => good(h) && h.type === "command")) stop(12, "самопроверка не прошла — файл не трогаю");
  const mode = st ? Number(st.mode) & 0o777 : 0o600;
  const temp = (suffix, content) => {
    const tmp = file + ".hm-" + crypto.randomBytes(8).toString("hex") + suffix;
    const fd = fs.openSync(tmp, "wx", mode);
    temps.add(tmp);
    try { fs.writeFileSync(fd, content); fs.fchmodSync(fd, mode); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
    return tmp;
  };
  let bakNote = "";
  if (raw && !normalize) {
    const b = lst(bak);
    if (b && (b.isSymbolicLink() || b.isDirectory())) stop(12, "settings.json.bak — ссылка или каталог, файл не трогаю");
    const tb = temp(".bak.tmp", raw);
    fs.renameSync(tb, bak);
    temps.delete(tb);
    bakNote = "копия до правки: settings.json.bak";
  } else if (raw) {
    if (lst(bak)) bakNote = "копия settings.json.bak не тронута";
    else {
      const tb = temp(".bak.tmp", raw);
      try {
        try { fs.linkSync(tb, bak); }
        catch (e) { if (e.code !== "EEXIST") { if (lst(bak)) throw e; fs.renameSync(tb, bak); } }
      } finally { try { fs.unlinkSync(tb); } catch (e) {} temps.delete(tb); }
      bakNote = "копия до правки: settings.json.bak";
    }
  }
  const done = normalize ? "timeout хука приведён к 1, " + bakNote : (raw ? bakNote : "создан settings.json с хуком");
  const tmp = temp(".tmp", out);
  const dir1 = lst(claudeDir);
  const now = lst(file);
  const dirSame = !!dir1 && !dir1.isSymbolicLink() && dir1.isDirectory() && dir1.dev === dir0.dev && dir1.ino === dir0.ino;
  const fileSame = st
    ? (!!now && !now.isSymbolicLink() && now.isFile() && now.dev === st.dev && now.ino === st.ino && now.size === st.size && now.mtimeNs === st.mtimeNs)
    : !now;
  if (!dirSame || !fileSame) stop(12, "~/.claude или settings.json подменили во время правки — файл не трогаю");
  fs.renameSync(tmp, file);
  temps.delete(tmp);
  stop(0, done);
} catch (e) {
  stop(12, "запись копии или временного файла не удалась (" + e.message + ")");
}
' "$SETTINGS" "$HOOK_DST" "$CLAUDE_HOME_DIR" 2>&1)" || HK_RC=$?
fi
HK_MSG="$(printf '%s\n' "$HK_MSG" | tail -n 1)"
case "$HK_RC" in
  0) echo "Хук UserPromptSubmit записан в ~/.claude/settings.json ($HK_MSG)." ;;
  10) echo "Хук UserPromptSubmit: $HK_MSG — оставляю как есть." ;;
  *) PARTIAL="хук не записан в settings.json — ${HK_MSG:-node завершился с кодом $HK_RC}. Добавь вручную в hooks.UserPromptSubmit команду: node \"$HOOK_DST\"" ;;
esac

# --- 9. Индекс скиллов и памяти ---------------------------------------------------------------------------------------
# --require-onnx: индекс, собранный только лексически из-за сломанного колеса или модели, — не успех ONNX (код 2).
BUILD_RC=0
if [ -z "$MOCK" ]; then
  echo "Собираю индекс скиллов и памяти (skill_decision_router.py build --require-onnx)..."
  "$VENV_PY" -I "$ROUTER_DST" build --require-onnx || BUILD_RC=$?
  if [ "$BUILD_RC" = "2" ]; then
    PARTIAL="${PARTIAL:+$PARTIAL; }ONNX-движок не поднялся (onnxruntime, tokenizers или модель) — подсказки работают лексически (BM25); нажми «Переустановить»"
  elif [ "$BUILD_RC" != "0" ]; then
    PARTIAL="${PARTIAL:+$PARTIAL; }индекс скиллов не собран — роутер соберёт его сам при первом запросе"
  fi
fi

# --- 10. Разрешение — последним, с честной готовностью ----------------------------------------------------------------
# hookRegistered — шаг 8 записал или застал наш хук (код 0 или 10); onnxReady — индекс собран с ONNX (build, код 0), а в
# песочнице-заглушке ONNX не поднимается вовсе — там true; ready — оба сразу. Частичная установка записывается с
# "ready": false, и шаг 3 следующего запуска её не пропустит. Запись — через временный файл и rename.
HOOK_OK=false
case "$HK_RC" in 0|10) HOOK_OK=true ;; esac
ONNX_OK=false
if [ -n "$MOCK" ] || [ "$BUILD_RC" = "0" ]; then ONNX_OK=true; fi
READY=false
if [ "$HOOK_OK" = "true" ] && [ "$ONNX_OK" = "true" ]; then READY=true; fi
MOCK_FLAG=false; PERMIT_PY="$VENV_PY"
if [ -n "$MOCK" ]; then MOCK_FLAG=true; PERMIT_PY=""; fi
PERMIT_JSON="$(node -e '
const [model, python, ready, onnxReady, hookRegistered, mock] = process.argv.slice(1);
const yes = (v) => v === "true";
const data = { component: "local-decision", version: "1.0.0", model, python, ready: yes(ready), onnxReady: yes(onnxReady),
  hookRegistered: yes(hookRegistered), mock: yes(mock), installedAt: new Date().toISOString().replace(/\.\d+Z$/, "Z") };
process.stdout.write(JSON.stringify(data, null, 2) + "\n");
' "$MODEL_REPO@$MODEL_REV" "$PERMIT_PY" "$READY" "$ONNX_OK" "$HOOK_OK" "$MOCK_FLAG")" \
  && printf '%s\n' "$PERMIT_JSON" | write_atomic_file "$PERMIT" 600 \
  || { echo "ОШИБКА: не удалось записать разрешение $PERMIT."; exit 1; }

# --- 11. Итог -------------------------------------------------------------------------------------------------------
for must in "$ROUTER_DST" "$HOOK_DST" "$PERMIT"; do
  if [ ! -f "$must" ]; then echo "ОШИБКА: после установки нет файла $must — установка не подтверждена."; exit 1; fi
done
echo "HM-RECEIPT path $ROUTER_DST"
echo "HM-RECEIPT path $HOOK_DST"
echo "HM-RECEIPT path $PERMIT"
[ -n "$MOCK" ] || echo "HM-RECEIPT path $VENV"
[ -f "$OWNED" ] && echo "HM-RECEIPT path $OWNED"
if [ -n "$PARTIAL" ]; then
  echo "Локальная Decision-модель установлена: $ROUTER_DST"
  echo "ЧАСТИЧНО: $PARTIAL"
  exit 121
fi
echo "Локальная Decision-модель установлена: роутер $ROUTER_DST, хук UserPromptSubmit, модель $MODEL_REPO в $ONNX_DIR. Перезапусти Claude Code, чтобы он подхватил хук."
exit 0
