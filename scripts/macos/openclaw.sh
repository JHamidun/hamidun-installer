#!/usr/bin/env bash
# OpenClaw 2026.11.12 (openclaw/openclaw: CLI + Gateway, npm-пакет openclaw) + адаптированные скиллы Hermes — macOS
# Зеркало scripts/windows/openclaw.ps1. CLI и Gateway работают на macOS 13.5+ (Apple Silicon и Intel); приложение
# строки меню OpenClaw.app требует macOS 26.2 и этим скриптом не ставится.
# 1. Уже есть openclaw и починка (HM_REPAIR) не запрошена — сам пакет не трогаем (exit 120); недостающие скиллы и
#    настройки при этом досоздаются.
# 2. Нужен Node.js ">=24.16.0 <25 || >=26.1.0" (компонент Node.js LTS) — иначе понятная ошибка, exit 1.
# 3. Офлайн-набор (HM_REMOTE_CACHE или HM_VENDOR, папка openclaw-bundle: npm-cache.tar, skills, SHA256SUMS,
#    bundle-manifest.json). npm-кеш едет ОДНИМ файлом npm-cache.tar (на Windows тысячи файлов кеша с именами по 124
#    знака не укладываются в 260 знаков пути — набор един для обеих систем). SHA-256 файла сверяется со списком
#    SHA256SUMS (fail-closed: не совпал — exit 1), файл распаковывается во временный каталог (npm пишет в кеш даже
#    офлайн, а набор лежит на образе только для чтения), архив самого пакета в распакованном кеше сверяется с
#    закреплённой здесь суммой sha512 из реестра npm, и пакет ставится командой
#    npm install -g --prefix ~/.local openclaw@2026.11.12 --offline --cache <распакованный кеш>. Набор с кешем
#    каталогом (npm-cache/, сборка с --cache-layout dir) тоже принимается: там каждый файл сверяется по SHA256SUMS.
#    Набора нет или офлайн не вышло — онлайн-установка той же закреплённой версии из реестра npm; подмена набора —
#    не «нет сети»: exit 1 без онлайн-попытки.
# 4. Скиллы из набора (Hermes → формат OpenClaw) кладутся в ~/.openclaw/skills/<категория>/<имя> БЕЗ перезаписи:
#    каталог скилла уже есть или скилл с таким именем уже лежит где-то в skills — оставляем как есть.
# 5. ~/.openclaw/openclaw.json создаётся, только если его нет: Gateway слушает только этот компьютер (loopback).
# 6. Итог — по диску: ~/.local/bin/openclaw, версия пакета 2026.11.12, ~/.local/bin в PATH новых терминалов.
# Тест: HM_TEST_SANDBOX=1 — HOME обязан физически лежать внутри HM_SANDBOX_DIR, в сеть скрипт не ходит, скрипты
# установки пакетов не исполняются (npm всегда с --ignore-scripts — как на сборочной машине). Только в песочнице:
# HM_OPENCLAW_MOCK_NPM=1 заменяет npm заглушкой команды, HM_OPENCLAW_TEST_SKIP_NODE_GATE=1 пропускает проверку
# версии Node.js.
set -euo pipefail
DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"; source "$DIR/_lib.sh"
DRY="${HM_DRY_RUN:-}"
# HM_REPAIR — «1» (починить всё) или список id через запятую («openclaw,gh»): починка одного компонента
# не переставляет соседние.
REPAIR=""
case ",${HM_REPAIR:-}," in *,1,*|*,openclaw,*) REPAIR=1 ;; esac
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
MOCK=""
if [ -n "$TEST" ] && [ "${HM_OPENCLAW_MOCK_NPM:-}" = "1" ]; then MOCK=1; fi

CLAW_VER="2026.11.12"
CLAW_PKG="openclaw@$CLAW_VER"
# dist.integrity пакета openclaw@2026.11.12 в реестре npm (registry.npmjs.org), без префикса «sha512-».
CLAW_SHA512_B64="YI/DYLQ3t59tMQoWcePggR0X56QUu7odOQf1wj4uNUURjPqdMuUktnxr+E/JKD3zM9NVlgOZwXNubyzGqv+3Hg=="
NPM_PREFIX="$HOME/.local"
CLAW_BIN="$NPM_PREFIX/bin/openclaw"
CLAW_PKG_JSON="$NPM_PREFIX/lib/node_modules/openclaw/package.json"
STATE_DIR="$HOME/.openclaw"
SKILLS_DIR="$STATE_DIR/skills"
CFG_FILE="$STATE_DIR/openclaw.json"
OWNED_SKILLS="$HOME/.ai-driverpack/owned/openclaw-skills"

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
guard_profile_dirs "$HOME" "$NPM_PREFIX" "$NPM_PREFIX/bin" "$NPM_PREFIX/lib" "$NPM_PREFIX/lib/node_modules" \
  "$NPM_PREFIX/lib/node_modules/openclaw" "$STATE_DIR" "$SKILLS_DIR" "$HOME/.ai-driverpack" "$HOME/.ai-driverpack/owned"
guard_profile_files "$OWNED_SKILLS" "$HOME/.zprofile" "$HOME/.zshrc" "$HOME/.bash_profile"
export PATH="/usr/local/bin:/opt/homebrew/bin:$HOME/.local/bin:$PATH"

# ~/.local/bin в PATH новых терминалов. Общие помощники _lib.sh: строка с меткой HAMIDUN_LOCAL_BIN
# дописывается один раз (в ~/.zprofile — всегда, в ~/.zshrc — если её там ещё нет).
persist_bin_path() {
  guard_profile_files "$HOME/.zprofile" "$HOME/.zshrc" "$HOME/.bash_profile" || return 1
  persist_local_bin_zprofile
  persist_local_bin_path \
    || echo "  [warn] не удалось дописать ~/.local/bin в ~/.zshrc — добавь вручную: export PATH=\"\$HOME/.local/bin:\$PATH\""
}

if [ -n "$DRY" ]; then
  echo "  [dry-run] WOULD: проверить Node.js (>=24.16.0 <25 или >=26.1.0) и поставить $CLAW_PKG в npm-префикс $NPM_PREFIX: из офлайн-набора openclaw-bundle (HM_REMOTE_CACHE / HM_VENDOR; npm-cache.tar сверяется по SHA256SUMS и распаковывается во временный каталог, архив пакета — с закреплённой суммой sha512) командой npm install -g --offline --cache, иначе онлайн из реестра npm"
  echo "  [dry-run] WOULD: положить адаптированные скиллы Hermes в $SKILLS_DIR (существующие скиллы не перезаписываю), создать $CFG_FILE (Gateway только на этом компьютере), если его нет, и прописать ~/.local/bin в ~/.zprofile и ~/.zshrc"
  exit 0
fi

# Набор: каталог с bundle-manifest.json ("component": "openclaw") и SHA256SUMS.
find_bundle() {
  local root cand
  for root in "${HM_REMOTE_CACHE:-}" "${HM_VENDOR:-}"; do
    [ -n "$root" ] || continue
    cand="$root/openclaw-bundle"
    if [ -e "$cand" ] || [ -L "$cand" ]; then printf '%s\n' "$cand"; return 0; fi
    if [ -e "$root/bundle-manifest.json" ] || [ -L "$root/bundle-manifest.json" ] || [ "${root##*/}" = openclaw-bundle ]; then
      printf '%s\n' "$root"; return 0
    fi
  done
  return 0
}

# Authenticate the exact index bytes once. Skill copies use that private snapshot and the verified file bytes.
bundle_files() {
  local pin_vendor="${HM_VENDOR_BUNDLED:-${HM_VENDOR:-$DIR/../../vendor}}"
  node - "$1" "$BUNDLE" "$HOME" "$SUMS_FILE" "$CLAW_VER" "${HM_VENDOR:-}" "$pin_vendor" "$TEST" "${sb_s:-}" <<'NODE'
const fs = require('fs');
const path = require('path');
const {createHash} = require('crypto');
const [mode, root, home, snapshot, version, vendor, pinVendor, test, sandbox] = process.argv.slice(2);
const sha = bytes => createHash('sha256').update(bytes).digest('hex');
const stat = p => fs.lstatSync(p, {throwIfNoEntry: false});
const fail = msg => { throw new Error(msg); };
const valid = rel => rel.split('/').every(s => s && !/[. ]$|[\\:<>"|?*\x00-\x1f\x7f]/.test(s) &&
  !/^(CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])(?:\.|$)/i.test(s));

function directory(p) {
  if (!stat(p)?.isDirectory()) fail('missing or linked directory: ' + p);
}
function bytes(p) {
  const st = fs.lstatSync(p, {bigint: true, throwIfNoEntry: false});
  if (!st?.isFile() || st.nlink !== 1n) fail('missing or linked file: ' + p);
  const fd = fs.openSync(p, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0));
  try {
    const opened = fs.fstatSync(fd, {bigint: true});
    // libuv may report dev=0 for a Windows pathname and a volume number for its open handle.
    if (!opened.isFile() || opened.nlink !== 1n || st.ino !== opened.ino ||
        (process.platform !== 'win32' && st.dev !== opened.dev)) fail('file changed: ' + p);
    return fs.readFileSync(fd);
  } finally { fs.closeSync(fd); }
}
function child(base, rel) {
  if (!valid(rel)) fail('invalid relative path: ' + rel);
  const target = path.resolve(base, ...rel.split('/'));
  if (path.relative(base, target).split(path.sep).join('/') !== rel) fail('path outside root: ' + rel);
  const realBase = stat(base) ? fs.realpathSync(base) : undefined;
  let p = base;
  for (const part of rel.split('/')) {
    const parent = stat(p);
    if (parent && !parent.isDirectory()) fail('linked or invalid parent: ' + p);
    p = path.join(p, part);
    const entry = stat(p);
    if (entry?.isSymbolicLink()) fail('linked path: ' + p);
    if (entry && realBase) {
      const physical = path.relative(realBase, fs.realpathSync(p));
      if (!physical || path.isAbsolute(physical) || physical.split(path.sep)[0] === '..') fail('path outside root: ' + p);
    }
  }
  return target;
}
function verifyPins(manifest, index) {
  const manifestSha = sha(manifest);
  const envPin = process.env.HM_OPENCLAW_MANIFEST_SHA256;
  if (envPin && envPin.toLowerCase() !== manifestSha) fail('HM_OPENCLAW_MANIFEST_SHA256 mismatch');
  let pinned = Boolean(envPin);
  function inside(base, candidate) {
    const rel = path.relative(fs.realpathSync(base), fs.realpathSync(candidate));
    return !path.isAbsolute(rel) && rel.split(path.sep)[0] !== '..';
  }
  const roots = new Set([pinVendor, vendor, path.dirname(root), root].filter(Boolean).map(p => path.resolve(p)));
  for (const dir of roots) {
    const pinFile = path.join(dir, 'checksums.json');
    if (!stat(pinFile)) continue;
    const doc = JSON.parse(bytes(pinFile).toString('utf8').replace(/^\uFEFF/, ''));
    if (!doc || typeof doc !== 'object' || Array.isArray(doc) ||
        ('files' in doc && (!doc.files || typeof doc.files !== 'object' || Array.isArray(doc.files)))) fail('invalid ' + pinFile);
    for (const pins of [doc, doc.files].filter(Boolean)) {
      for (const [name, content] of [['bundle-manifest.json', manifest], ['SHA256SUMS', index]]) {
        for (const key of ['openclaw-bundle/' + name, name]) {
          if (!Object.hasOwn(pins, key)) continue;
          const expected = pins[key]?.sha256;
          if (typeof expected === 'string' && expected.toLowerCase() === sha(content)) {
            if (name === 'bundle-manifest.json' && dir === path.resolve(pinVendor) && !inside(root, dir)) pinned = true;
            continue;
          }
          // The legacy Hermes builder uses the bare manifest name in the shared vendor index.
          if (key === 'bundle-manifest.json' && dir !== path.resolve(root)) {
            const hermes = path.join(dir, 'hermes-bundle', key);
            if (stat(hermes)?.isFile()) {
              const legacy = bytes(hermes);
              if (sha(legacy) === expected && JSON.parse(legacy.toString('utf8')).kind === 'hermes-bundle') continue;
            }
          }
          fail('checksums.json SHA-256 mismatch: ' + key);
        }
      }
    }
  }
  if (!pinned && !(test === '1' && sandbox && inside(sandbox, root))) {
    fail('OpenClaw bundle-manifest.json requires an independent SHA-256 pin');
  }
}
function parseIndex(data) {
  const sums = new Map(), names = new Set();
  const lines = data.toString('utf8').split(/\r?\n/);
  if (lines.at(-1) === '') lines.pop();
  for (const line of lines) {
    const m = /^([a-f0-9]{64})  (.+)$/.exec(line);
    if (!m || !valid(m[2]) || !/^(?:skills\/[a-z0-9-]+\/[a-z0-9-]+\/.+|npm-cache\/.+|npm-cache\.tar)$/.test(m[2]))
      fail('invalid SHA256SUMS entry');
    const key = m[2].normalize('NFC').toLowerCase();
    if (names.has(key)) fail('duplicate SHA256SUMS path: ' + m[2]);
    names.add(key);
    sums.set(m[2], m[1]);
  }
  if (!sums.size) fail('empty SHA256SUMS');
  return sums;
}
function verifyIndex() {
  directory(root);
  const manifest = bytes(path.join(root, 'bundle-manifest.json'));
  const data = bytes(path.join(root, 'SHA256SUMS'));
  verifyPins(manifest, data);
  const meta = JSON.parse(manifest.toString('utf8'));
  const sums = parseIndex(data);
  if (meta.component !== 'openclaw' || meta.version !== version || meta.sha256sums?.file !== 'SHA256SUMS' ||
      meta.sha256sums.sha256 !== sha(data) || meta.sha256sums.entries !== sums.size) fail('bundle-manifest.json / SHA256SUMS mismatch');
  for (const dir of ['skills', 'npm-cache']) {
    const present = [...sums.keys()].some(rel => rel.startsWith(dir + '/'));
    const st = stat(path.join(root, dir));
    if (st ? !st.isDirectory() || !present : present) fail('missing, unlisted or linked ' + dir);
  }
  const tar = stat(path.join(root, 'npm-cache.tar'));
  if (tar ? !tar.isFile() || !sums.has('npm-cache.tar') || stat(path.join(root, 'npm-cache')) : sums.has('npm-cache.tar'))
    fail('invalid npm cache layout');
  fs.writeFileSync(snapshot, data, {flag: 'wx', mode: 0o600});
}
function installSkills() {
  const sums = parseIndex(bytes(snapshot));
  const groups = new Map();
  const source = path.join(root, 'skills');
  const dest = child(home, '.openclaw/skills');
  const ledger = child(home, '.ai-driverpack/owned/openclaw-skills');
  const found = new Set();
  function scan(rel) {
    const dir = rel ? child(source, rel) : source;
    directory(dir);
    for (const name of fs.readdirSync(dir)) {
      const sub = rel ? rel + '/' + name : name;
      const file = child(source, sub);
      if (stat(file).isDirectory()) { scan(sub); continue; }
      const key = 'skills/' + sub;
      const data = bytes(file);
      if (sha(data) !== sums.get(key)) fail('skill SHA-256 mismatch or unlisted file: ' + key);
      found.add(key);
      const destFile = child(dest, sub);
      const existingFile = stat(destFile);
      if (existingFile && !existingFile.isFile()) fail('invalid skill destination: ' + destFile);
      const [category, skill, ...rest] = sub.split('/');
      const id = category + '/' + skill;
      if (!groups.has(id)) groups.set(id, []);
      groups.get(id).push({rel: rest.join('/'), data, mode: stat(file).mode & 0o777});
    }
  }
  scan('');
  for (const key of sums.keys()) if (key.startsWith('skills/') && !found.has(key)) fail('missing skill file: ' + key);
  for (const [id, files] of groups) {
    if (!files.some(f => f.rel === 'SKILL.md')) fail('missing SKILL.md: ' + id);
  }
  fs.mkdirSync(dest, {recursive: true});
  directory(dest);
  const existing = new Set();
  function existingSkills(dir, depth) {
    if (depth > 6) return;
    for (const e of fs.readdirSync(dir, {withFileTypes: true})) {
      if (!e.isDirectory()) continue;
      const p = path.join(dir, e.name);
      existing.add(e.name);
      existingSkills(p, depth + 1);
    }
  }
  existingSkills(dest, 1);
  fs.mkdirSync(path.dirname(ledger), {recursive: true});
  child(home, '.ai-driverpack/owned/openclaw-skills');
  const old = stat(ledger);
  if (old && (!old.isFile() || old.nlink !== 1)) fail('linked ownership ledger: ' + ledger);
  const fd = fs.openSync(ledger, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_APPEND |
    (fs.constants.O_NOFOLLOW || 0) | (fs.constants.O_NONBLOCK || 0), 0o600);
  let added = 0, kept = 0;
  try {
    const checkedLedger = () => {
      const st = fs.fstatSync(fd);
      if (!st.isFile() || st.nlink !== 1) fail('linked ownership ledger: ' + ledger);
    };
    checkedLedger();
    for (const [id, files] of groups) {
      const target = child(dest, id), name = path.basename(target);
      if (stat(target) || existing.has(name)) { kept++; continue; }
      fs.mkdirSync(path.dirname(target), {recursive: true});
      child(dest, id);
      const stage = fs.mkdtempSync(path.join(path.dirname(target), '.openclaw-'));
      try {
        for (const file of files) {
          const to = child(stage, file.rel);
          fs.mkdirSync(path.dirname(to), {recursive: true});
          const executable = /^scripts\/.*\.(sh|py|command)$/.test(file.rel);
          fs.writeFileSync(to, file.data, {flag: 'wx', mode: executable ? 0o755 : file.mode});
        }
        checkedLedger();
        if (stat(child(dest, id))) { kept++; continue; }
        fs.renameSync(stage, target);
        fs.writeSync(fd, id + '\n');
        existing.add(name);
        added++;
      } finally { fs.rmSync(stage, {recursive: true, force: true}); }
    }
  } finally { fs.closeSync(fd); }
  console.log('  скиллы OpenClaw: добавлено ' + added + ', оставлено без изменений ' + kept);
}
try {
  if (mode === 'index') verifyIndex(); else installSkills();
} catch (err) {
  console.error('БЕЗОПАСНОСТЬ: ' + err.message);
  process.exitCode = 1;
}
NODE
}

# Сверка части набора со списком SHA256SUMS: каждый файл списка под $2 совпал, лишних файлов и ссылок на диске нет.
# Проверка идёт одним вызовом shasum -c (или sha256sum -c) из корня набора. 0 — совпало; 1 — причина напечатана.
verify_bundle_part() {
  local root="$1" prefix="$2" list listed disk
  [ -d "$root/$prefix" ] || { echo "  в наборе нет каталога $prefix"; return 1; }
  if [ -n "$(find "$root/$prefix" -type l 2>/dev/null | head -n 1)" ]; then echo "  в наборе есть ссылка: $prefix"; return 1; fi
  list="$(mktemp "${TMPDIR:-/tmp}/hm-sums.XXXXXX")" || { echo "  не удалось создать временный файл"; return 1; }
  grep -E "^[0-9a-f]{64}  $prefix/" "$SUMS_FILE" > "$list" 2>/dev/null || true
  if grep -qE '(^|/)\.\.(/|$)|  /|\\' "$list" 2>/dev/null; then rm -f "$list"; echo "  SHA256SUMS: недопустимый путь"; return 1; fi
  listed="$(wc -l < "$list" | tr -d ' ')"
  disk="$(find "$root/$prefix" -type f 2>/dev/null | wc -l | tr -d ' ')"
  if [ "$listed" = "0" ] || [ "$listed" != "$disk" ]; then
    rm -f "$list"; echo "  состав $prefix не совпал со списком SHA256SUMS (в списке $listed, на диске $disk)"; return 1
  fi
  if command -v shasum >/dev/null 2>&1; then
    ( cd "$root" && shasum -a 256 --status -c "$list" ) || { rm -f "$list"; echo "  НЕ СОВПАЛ SHA-256 файлов $prefix"; return 1; }
  elif command -v sha256sum >/dev/null 2>&1; then
    ( cd "$root" && sha256sum --status -c "$list" ) || { rm -f "$list"; echo "  НЕ СОВПАЛ SHA-256 файлов $prefix"; return 1; }
  else
    rm -f "$list"; echo "  нет shasum/sha256sum — проверить набор нечем"; return 1
  fi
  rm -f "$list"
  VERIFIED_COUNT="$listed"
  return 0
}

# Архив самого пакета в кеше — ровно тот, что в реестре npm: блоб content-v2/sha512/<hex> с закреплённой суммой.
verify_root_tarball() {
  local cache="$1" hex blob got
  hex="$(printf '%s' "$CLAW_SHA512_B64" | openssl base64 -d -A 2>/dev/null | xxd -p -c 256 2>/dev/null | tr -d '\n')"
  [ "${#hex}" = "128" ] || { echo "  не удалось разобрать закреплённую сумму sha512"; return 1; }
  blob="$cache/_cacache/content-v2/sha512/${hex:0:2}/${hex:2:2}/${hex:4}"
  [ -f "$blob" ] && [ ! -L "$blob" ] || { echo "  в кеше набора нет архива $CLAW_PKG с закреплённой суммой sha512"; return 1; }
  got="$(openssl dgst -sha512 -binary "$blob" 2>/dev/null | openssl base64 -A 2>/dev/null)"
  [ "$got" = "$CLAW_SHA512_B64" ] || { echo "  архив $CLAW_PKG в кеше набора не совпал с закреплённой суммой sha512 из реестра npm"; return 1; }
  return 0
}

install_config() {
  local tmp
  mkdir -p "$STATE_DIR" 2>/dev/null || { echo "  [warn] каталог $STATE_DIR не создан."; return 0; }
  if [ -e "$CFG_FILE" ] || [ -L "$CFG_FILE" ]; then
    echo "  Настройки $CFG_FILE уже есть — оставляю как есть."
    return 0
  fi
  # Только безопасный минимум: локальный режим, Gateway слушает один этот компьютер. Остальное задаёт openclaw onboard.
  tmp="$(mktemp "$STATE_DIR/.openclaw-json.XXXXXX" 2>/dev/null)" || tmp=""
  if [ -n "$tmp" ] && printf '{\n  "gateway": {\n    "mode": "local",\n    "bind": "loopback"\n  }\n}\n' > "$tmp" && chmod 600 "$tmp" && mv -n "$tmp" "$CFG_FILE" 2>/dev/null; then
    echo "  Настройки OpenClaw созданы: $CFG_FILE (Gateway только на этом компьютере)"
  fi
  [ -n "$tmp" ] && rm -f "$tmp" 2>/dev/null
  return 0
}

# Скиллы и настройки — общий хвост для «уже установлен» и для свежей установки. 1 — набор не прошёл проверку.
install_extras() {
  local bundle="$1"
  if [ -n "$bundle" ] && [ -d "$bundle/skills" ]; then
    bundle_files skills || return 1
  else
    echo "  Набора openclaw-bundle нет — адаптированные скиллы Hermes не ставлю (сам OpenClaw несёт свои встроенные)."
  fi
  install_config
}

claw_installed() {
  [ -x "$CLAW_BIN" ] || return 1
  [ -n "$MOCK" ] && return 0
  grep -qE "\"version\"[[:space:]]*:[[:space:]]*\"$CLAW_VER\"" "$CLAW_PKG_JSON" 2>/dev/null
}

VERIFIED_COUNT=0
BUNDLE="$(find_bundle)"
SUMS_FILE=""
if [ -n "$BUNDLE" ]; then
  INDEX_DIR="$(umask 077; mktemp -d "${TMPDIR:-/tmp}/hm-openclaw-sums.XXXXXX")"
  SUMS_FILE="$INDEX_DIR/SHA256SUMS"
  trap 'rm -f "$SUMS_FILE"; rmdir "$INDEX_DIR"' EXIT
  bundle_files index || exit 1
fi

# --- 1. Уже установлен ---------------------------------------------------------------------------------------------
if [ -z "$REPAIR" ] && have openclaw; then
  echo "OpenClaw уже установлен ($(command -v openclaw)) — сохраняю существующую установку. Пропускаю."
  install_extras "$BUNDLE" || exit 1
  exit 120
fi

# --- 2. Node.js и npm ----------------------------------------------------------------------------------------------
if [ -z "$MOCK" ]; then
  if ! have npm || ! have node; then
    echo "ОШИБКА: npm не найден — сначала установи компонент Node.js LTS."
    exit 1
  fi
  NODE_VER="$(node --version 2>/dev/null || true)"
  NODE_MAJ="$(printf '%s' "$NODE_VER" | sed -n 's/^v\([0-9][0-9]*\)\.\([0-9][0-9]*\)\..*/\1/p')"
  NODE_MIN="$(printf '%s' "$NODE_VER" | sed -n 's/^v\([0-9][0-9]*\)\.\([0-9][0-9]*\)\..*/\2/p')"
  NODE_OK=""
  if [ -n "$NODE_MAJ" ] && [ -n "$NODE_MIN" ]; then
    if { [ "$NODE_MAJ" -eq 24 ] && [ "$NODE_MIN" -ge 16 ]; } || { [ "$NODE_MAJ" -eq 26 ] && [ "$NODE_MIN" -ge 1 ]; } || [ "$NODE_MAJ" -gt 26 ]; then NODE_OK=1; fi
  fi
  if [ -z "$NODE_OK" ] && [ -n "$TEST" ] && [ "${HM_OPENCLAW_TEST_SKIP_NODE_GATE:-}" = "1" ]; then
    echo "  [sandbox] HM_OPENCLAW_TEST_SKIP_NODE_GATE=1 — Node.js ${NODE_VER} ниже требуемого, проверку версии пропускаю (только в тесте)."
    NODE_OK=1
  fi
  if [ -z "$NODE_OK" ]; then
    echo "ОШИБКА: OpenClaw $CLAW_VER нужен Node.js 24.16+ (или 26.1+), а найден ${NODE_VER:-неизвестной версии} ($(command -v node)). Обнови компонент Node.js LTS и нажми «Повторить»."
    exit 1
  fi
fi

mkdir -p "$NPM_PREFIX/bin"
INSTALLED=0

# npm install из готового каталога кеша: со скриптами установки, а если не вышло — без них (сам пакет и зависимости
# те же). В песочнице теста скрипты установки пакетов не исполняются никогда: --ignore-scripts сразу.
npm_offline_install() {
  local cache="$1"
  if [ -n "$TEST" ]; then
    npm install -g --prefix "$NPM_PREFIX" "$CLAW_PKG" --offline --cache "$cache" --no-audit --no-fund --ignore-scripts && claw_installed
    return $?
  fi
  if npm install -g --prefix "$NPM_PREFIX" "$CLAW_PKG" --offline --cache "$cache" --no-audit --no-fund && claw_installed; then
    return 0
  fi
  # Скрипт установки пакета мог попросить сеть: тот же кеш, но без скриптов.
  echo "  Офлайн-установка не подтвердилась — повторяю без скриптов установки (--ignore-scripts)."
  npm install -g --prefix "$NPM_PREFIX" "$CLAW_PKG" --offline --cache "$cache" --no-audit --no-fund --ignore-scripts && claw_installed
}

# --- 3. Установка: офлайн-набор → онлайн ---------------------------------------------------------------------------
if [ -n "$MOCK" ]; then
  echo "  [sandbox] HM_OPENCLAW_MOCK_NPM=1 — npm не запускаю, кладу заглушку команды openclaw."
  rm -f "$CLAW_BIN"
  printf '#!/bin/sh\necho "openclaw %s (sandbox mock)"\n' "$CLAW_VER" > "$CLAW_BIN"
  chmod 755 "$CLAW_BIN"
  INSTALLED=1
elif [ -n "$BUNDLE" ] && [ -f "$BUNDLE/npm-cache.tar" ] && [ ! -L "$BUNDLE/npm-cache.tar" ]; then
  # --- набор с кешем одним файлом (npm-cache.tar) -------------------------------------------------------------------
  echo "Ставлю OpenClaw $CLAW_VER из офлайн-набора ($BUNDLE)..."
  WANT="$(sed -n 's/^\([0-9a-f]\{64\}\)  npm-cache\.tar$/\1/p' "$SUMS_FILE" 2>/dev/null | head -n 1)"
  GOT="$(hm_sha256 "$BUNDLE/npm-cache.tar" | tr 'A-Z' 'a-z')"
  if [ -z "$WANT" ] || [ "$GOT" != "$WANT" ]; then
    echo "БЕЗОПАСНОСТЬ: офлайн-набор OpenClaw не прошёл проверку — НЕ СОВПАЛ SHA-256 файла npm-cache.tar. Установка остановлена."
    echo "  ожидалось: ${WANT:-записи в SHA256SUMS нет}"
    echo "  получено:  ${GOT:-не удалось вычислить}"
    exit 1
  fi
  echo "  Целостность подтверждена (SHA-256): npm-cache.tar"
  # npm ТРЕБУЕТ записываемый кеш (логи, локи, _cacache/tmp) даже в режиме --offline, а набор лежит на образе только
  # для чтения: кеш распаковывается во временный каталог.
  NPMTMP="$(mktemp -d "${TMPDIR:-/tmp}/hm-npmcache.XXXXXX" 2>/dev/null || echo '')"
  if [ -n "$NPMTMP" ] && cp "$BUNDLE/npm-cache.tar" "$NPMTMP/cache.tar"; then
    if [ "$(hm_sha256 "$NPMTMP/cache.tar")" != "$WANT" ]; then
      rm -rf "$NPMTMP"; echo "ОШИБКА: SHA-256 рабочей копии npm-cache.tar не совпал." >&2; exit 1
    fi
  fi
  if [ -n "$NPMTMP" ] && mkdir -p "$NPMTMP/npm-cache" && tar -xf "$NPMTMP/cache.tar" -C "$NPMTMP/npm-cache"; then
    if ! verify_root_tarball "$NPMTMP/npm-cache"; then
      rm -rf "$NPMTMP"
      echo "БЕЗОПАСНОСТЬ: офлайн-набор OpenClaw не прошёл проверку. Установка остановлена."
      exit 1
    fi
    echo "  Архив пакета в кеше совпал с закреплённой суммой sha512 из реестра npm."
    chmod -R u+w "$NPMTMP/npm-cache" 2>/dev/null || true
    if npm_offline_install "$NPMTMP/npm-cache"; then INSTALLED=1; fi
  else
    echo "  Не удалось распаковать npm-cache.tar во временный каталог."
  fi
  [ -n "$NPMTMP" ] && rm -rf "$NPMTMP"
  [ "$INSTALLED" -eq 1 ] || echo "Офлайн-установка OpenClaw не удалась — пробую онлайн из реестра npm."
elif [ -n "$BUNDLE" ] && [ -d "$BUNDLE/npm-cache/_cacache" ]; then
  # --- набор с кешем каталогом (сборка с --cache-layout dir) --------------------------------------------------------
  echo "Ставлю OpenClaw $CLAW_VER из офлайн-набора ($BUNDLE, кеш каталогом)..."
  if ! verify_bundle_part "$BUNDLE" npm-cache; then
    echo "БЕЗОПАСНОСТЬ: офлайн-набор OpenClaw не прошёл проверку. Установка остановлена."
    exit 1
  fi
  echo "  Целостность подтверждена (SHA-256, файлов: $VERIFIED_COUNT): npm-кеш набора"
  # npm ТРЕБУЕТ записываемый кеш (логи, локи, _cacache/tmp) даже в режиме --offline, а набор лежит на образе только
  # для чтения: ставим из копии во временном каталоге.
  NPMTMP="$(mktemp -d "${TMPDIR:-/tmp}/hm-npmcache.XXXXXX" 2>/dev/null || echo '')"
  if [ -n "$NPMTMP" ] && cp -R "$BUNDLE/npm-cache" "$NPMTMP/npm-cache" 2>/dev/null; then
    if ! verify_bundle_part "$NPMTMP" npm-cache || ! verify_root_tarball "$NPMTMP/npm-cache"; then
      rm -rf "$NPMTMP"; echo "ОШИБКА: рабочая копия npm-кеша не прошла проверку SHA-256." >&2; exit 1
    fi
    chmod -R u+w "$NPMTMP/npm-cache" 2>/dev/null || true
    if npm_offline_install "$NPMTMP/npm-cache"; then INSTALLED=1; fi
  else
    echo "  Не удалось подготовить временный npm-кеш."
  fi
  [ -n "$NPMTMP" ] && rm -rf "$NPMTMP"
  [ "$INSTALLED" -eq 1 ] || echo "Офлайн-установка OpenClaw не удалась — пробую онлайн из реестра npm."
fi

if [ "$INSTALLED" -eq 0 ]; then
  if [ -n "$TEST" ]; then
    echo "ОШИБКА: [sandbox] офлайн-набор не дал openclaw, а в сеть тестовый режим не ходит — OpenClaw не установлен."
    exit 1
  fi
  NET_OK=0
  for t in 3 5; do
    if curl -sI --connect-timeout "$t" --max-time 8 https://registry.npmjs.org >/dev/null 2>&1; then NET_OK=1; break; fi
  done
  if [ "$NET_OK" != "1" ]; then
    echo "ОШИБКА: OpenClaw не установлен — офлайн-набора нет (или он не подошёл), а реестр npm недоступен. Проверь интернет и нажми «Повторить»."
    exit 1
  fi
  echo "Устанавливаю OpenClaw ($CLAW_PKG) из реестра npm в $NPM_PREFIX (обычно 2-6 минут, вывода в это время нет)..."
  if ! hm_run_with_timeout 1800 npm install -g --prefix "$NPM_PREFIX" "$CLAW_PKG" --no-audit --no-fund || ! claw_installed; then
    echo "ОШИБКА: не удалось установить $CLAW_PKG — npm не оставил $CLAW_BIN версии $CLAW_VER."
    exit 1
  fi
fi

# --- 4. Скиллы, настройки, PATH -------------------------------------------------------------------------------------
EXTRAS_RC=0
install_extras "$BUNDLE" || EXTRAS_RC=1
persist_bin_path

# --- 5. Итог — по диску ---------------------------------------------------------------------------------------------
if ! claw_installed; then
  echo "ОШИБКА: после установки нет $CLAW_BIN версии $CLAW_VER — OpenClaw не подтверждён."
  exit 1
fi
[ "$EXTRAS_RC" -eq 0 ] || exit 1
echo "OpenClaw $CLAW_VER установлен: $CLAW_BIN (команда openclaw в новом окне Терминала; первый запуск — openclaw onboard, панель управления — http://127.0.0.1:18789)"
exit 0
