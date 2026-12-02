'use strict';
/**
 * nomad-key.js — запись облачного ключа Nomad в `config.yaml` ПОСЛЕ установки.
 *
 * ЗАЧЕМ ОТДЕЛЬНЫМ ФАЙЛОМ. Логика жила внутри `ipcMain.handle('nomad-set-key')` в
 * `src/main.js`, а `main.js` требует `electron` — то есть из теста не грузится
 * вовсе. Поэтому у фичи не было ни одного теста, и это стоит отдельной строкой в
 * реестре рисков (4.2): блок пишется ТЕМИ ЖЕ тремя регулярками, что и
 * `scripts/windows/nomad.ps1:275`, и при расхождении ключ ляжет в файл криво —
 * агент не заведётся, а человек увидит «неверный ключ».
 *
 * ГЛАВНЫЙ ИНВАРИАНТ: повторная запись ЗАМЕНЯЕТ прежний управляемый блок, а не
 * добавляет второй. Два блока `model:` в одном YAML — валидный файл, в котором
 * парсер возьмёт ПОСЛЕДНИЙ, то есть старый ключ молча победит новый.
 *
 * КУДА ПИШЕМ. Только в каталог Nomad: `NOMAD_HOME`, иначе `%LOCALAPPDATA%\\nomad`
 * (Windows) / `~/.nomad` (macOS, Linux) — ровно туда, где его читает сам Nomad
 * (`nomad_constants.py`). Раньше ключ ложился в каталог Hermes (`%LOCALAPPDATA%\\hermes`,
 * `~/.hermes`): Nomad его там не видел («Готово: ключ записан», а агент без ключа), а
 * настоящий Hermes человека получал чужой блок `model:` поверх своего. Каталог Hermes
 * этот модуль не пишет и его содержимое не читает; переменную `HERMES_HOME` не смотрит.
 */
const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const profileEnv = require('./profile-env');
const linkGuard = require('./link-guard');

// Управляемый блок и «голый» model: — те же выражения, что в nomad.ps1:275.
const MANAGED_BLOCK = /^# >>> nomad-cloud[\s\S]*?# <<< nomad-cloud <<<\r?\n?/m;
const BARE_MODEL = /^model:[ \t]*\r?\n(?:(?:[ \t].*\r?\n)|(?:[ \t]*\r?\n))*/m;

// Порты Nomad. Nomad — форк Hermes, и порты по умолчанию у них одни и те же (дашборд 9119, API-сервер 8642):
// запущенные рядом, они делят порт — второй не стартует либо браузер открывает чужой дашборд. Nomad получает свои.
// API-сервер переводится ключом в config.yaml (его Nomad читает: platforms.api_server.extra.port). Порт дашборда в
// этой версии Nomad задаётся ТОЛЬКО флагом — `nmd dashboard --port 9120`; ключа в конфиге для него нет, поэтому в
// блоке он назван комментарием, а не мёртвой настройкой.
// Блок совпадает с тем, что пишут scripts/windows/nomad.ps1 и scripts/macos/nomad.sh (те же маркеры и числа).
const NOMAD_DASHBOARD_PORT = 9120;
const NOMAD_API_PORT = 8652;
const PORTS_BLOCK = /^# >>> nomad-ports[\s\S]*?# <<< nomad-ports <<<\r?\n?/m;
// Свой раздел platforms: человека: рядом с ним второй такой же ключ верхнего уровня писать нельзя — порт вписывается
// ВНУТРЬ этого раздела (injectApiPort ниже). Ключ узнаётся и в кавычках, и с пробелом перед двоеточием: иначе раздел
// «"platforms":» не опознавался, рядом дописывался второй platforms:, и парсер (последний побеждает) терял настройки.
const OWN_PORT_KEYS = /^(?:platforms|"platforms"|'platforms')[ \t]*:/m;
// Строка-пометка перед вписанным портом: по ней видно, кто и зачем его добавил (и повторный проход ничего не дублирует:
// порт к этому моменту уже есть в разделе).
const PORT_NOTE = '# nomad-ports (managed by installer): keeps the Nomad API server off the Hermes port 8642';

// Каталог Nomad: { dir, explicit, message, log }. dir === '' — писать НЕЛЬЗЯ: причина для человека в message,
// для install.log в log. Путь из окружения идёт только в log (там он очищен от управляющих символов); на экран
// он не попадает. explicit — каталог назван переменной NOMAD_HOME, а не взят по умолчанию.
//
// NOMAD_HOME — переменная окружения, а на Windows её читает ЭЛЕВИРОВАННЫЙ main-процесс (обработчик
// nomad-set-key): mkdir -p и замена файла идут под администратором. Переменную же пишет любой процесс
// того же пользователя (HKCU\\Environment), так что без проверки она выбирала бы корень админской записи —
// каталог, куда пользователь писать не может, или чужой config.yaml (тот же класс, что USERPROFILE в
// src/profile-env.js; для Codex в этом репозитории CODEX_HOME не читается вовсе). Поэтому на Windows
// NOMAD_HOME принимается, только если лежит СТРОГО ВНУТРИ профиля (profile-env.isInside: граница по
// разделителю, `..` свёрнуты, чужой диск/UNC/относительный путь не проходят). Вне профиля — ОТКАЗ, а не
// молчаливая подмена каталогом по умолчанию: человек с настоящим NOMAD_HOME вне профиля получил бы
// «готово», а агент читал бы другой файл. «Внутри профиля» — по тексту пути: связи (junction) внутри
// профиля этим не закрываются, это отдельный слой защиты. На macOS/Linux установщик не элевирован,
// граница привилегий отсутствует — значение переменной главнее.
//
// HERMES_HOME здесь НЕ читается: это каталог другого агента. И каталог Hermes не может стать каталогом Nomad
// даже по явному NOMAD_HOME — такое значение отклоняется (isHermesHome ниже).
// home — профиль (в проде os.homedir() ПОСЛЕ замка профиля = профиль токена); подменяется в тестах.
function resolveNomadHome(env, platform, home) {
  const e = env || process.env;
  const p = platform || process.platform;
  const requested = e.NOMAD_HOME == null ? '' : String(e.NOMAD_HOME).trim();
  let h = home || '';
  if (!h) { try { h = os.homedir(); } catch (err) { h = ''; } }
  const refuse = (message, log) => ({ dir: '', explicit: !!requested, message, log });
  let dir = '';
  if (p !== 'win32') {
    dir = requested || (h ? path.join(h, '.nomad') : '');
    if (!dir) {
      // домашний каталог не определился: относительный .nomad (от cwd) писать нельзя
      return refuse('Не удалось определить домашний каталог, куда писать config.yaml агента. Ключ НЕ записан.',
        'Nomad: домашний каталог определить не удалось — ключ не записан.');
    }
  } else {
    const W = path.win32;
    if (requested) {
      if (!(h && profileEnv.isInside(h, requested))) {
        return refuse('Переменная NOMAD_HOME указывает вне твоего профиля, а в каталоги за его пределами установщик ' +
          'не пишет. Ключ НЕ записан. Убери переменную NOMAD_HOME (или перенеси каталог агента внутрь профиля) и повтори.',
          'Nomad: NOMAD_HOME («' + profileEnv.cleanForLog(requested) + '») указывает вне профиля («' +
          profileEnv.cleanForLog(h) + '») — ключ не записан.');
      }
      dir = W.join(requested);
    } else {
      const local = e.LOCALAPPDATA || (h ? W.join(h, 'AppData', 'Local') : '');
      if (!local || !W.isAbsolute(local)) {
        return refuse('Не удалось определить каталог профиля, куда писать config.yaml агента. Ключ НЕ записан.',
          'Nomad: профиль и LOCALAPPDATA определить не удалось — ключ не записан.');
      }
      dir = W.join(local, 'nomad');
    }
  }
  if (isHermesHome(dir, e, p, h)) {
    return refuse('Переменная NOMAD_HOME указывает на каталог Hermes, а это другой агент со своими настройками: ' +
      'ключ Nomad туда не пишется. Ключ НЕ записан. Убери переменную NOMAD_HOME (Nomad возьмёт свой каталог) и повтори.',
      'Nomad: NOMAD_HOME («' + profileEnv.cleanForLog(dir) + '») — каталог Hermes; ключ не записан.');
  }
  return { dir, explicit: !!requested, message: '', log: '' };
}

// Каталоги данных Hermes на этой платформе: %LOCALAPPDATA%\\hermes и <профиль>\\.hermes (Windows), ~/.hermes (остальные).
function hermesHomes(env, platform, home) {
  const e = env || process.env;
  const p = platform || process.platform;
  const P = p === 'win32' ? path.win32 : path;
  const out = [];
  if (p === 'win32') {
    const local = e.LOCALAPPDATA || (home ? P.join(home, 'AppData', 'Local') : '');
    if (local && P.isAbsolute(local)) out.push(P.join(local, 'hermes'));
  }
  if (home) out.push(P.join(home, '.hermes'));
  return out;
}

// dir — каталог Hermes или лежит внутри него? По тексту пути (на Windows — без учёта регистра и написания слэшей).
function isHermesHome(dir, env, platform, home) {
  const p = platform || process.platform;
  const P = p === 'win32' ? path.win32 : path;
  const norm = (x) => {
    let v = P.normalize(String(x));
    while (v.length > 1 && /[\\/]$/.test(v) && !/^[A-Za-z]:[\\/]$/.test(v)) v = v.slice(0, -1);
    return p === 'win32' ? v.toLowerCase() : v;
  };
  if (!dir) return false;
  const d = norm(dir);
  return hermesHomes(env, platform, home).some((hh) => {
    const n = norm(hh);
    return d === n || d.startsWith(n + P.sep);
  });
}

// Путь к config.yaml Nomad: { file, message, log }. file === '' — писать НЕЛЬЗЯ (см. resolveNomadHome).
function resolveConfigPath(env, platform, home) {
  const r = resolveNomadHome(env, platform, home);
  if (!r.dir) return { file: '', message: r.message, log: r.log };
  const P = (platform || process.platform) === 'win32' ? path.win32 : path;
  return { file: P.join(r.dir, 'config.yaml'), message: '', log: '' };
}

/** Путь к config.yaml агента или null, когда писать нельзя (см. resolveConfigPath). */
function nomadConfigPath(env, platform, home) {
  return resolveConfigPath(env, platform, home).file || null;
}

/**
 * Санитайз ключа. Кавычки и переводы строк сломали бы YAML — вырезаем.
 * Формат НЕ валидируем строго: у кабинета он может смениться, а ложный отказ
 * хуже попытки. Ловим только явный промах — вставили не то поле целиком.
 * @returns {{ok: true, key: string} | {ok: false, reason: 'empty'|'malformed'}}
 */
function sanitizeKey(key) {
  const raw = String(key == null ? '' : key).trim();
  if (!raw) return { ok: false, reason: 'empty' };
  const keySan = raw.replace(/["\r\n]/g, '');
  if (keySan.length < 8 || /\s/.test(keySan)) return { ok: false, reason: 'malformed' };
  return { ok: true, key: keySan };
}

/** Текст управляемого блока. Вынесен, чтобы тест сверял ФОРМУ, а не пересказ. */
function buildBlock(keySan, url, model, nl) {
  return '# >>> nomad-cloud (managed by installer -- do not edit inside markers) >>>' + nl +
    'model:' + nl +
    '  provider: "custom"' + nl +
    '  base_url: "' + url + '"' + nl +
    '  api_key: "' + keySan + '"' + nl +
    '  default: "' + model + '"' + nl +
    '# <<< nomad-cloud <<<' + nl;
}

/** Текст блока портов Nomad (тот же, что пишут nomad.ps1 и nomad.sh). */
function buildPortsBlock(nl) {
  return '# >>> nomad-ports (managed by installer -- keeps Nomad off the Hermes ports 9119 / 8642) >>>' + nl +
    '# API server port is read from here. Dashboard port is a command-line flag: nmd dashboard --port ' +
    NOMAD_DASHBOARD_PORT + nl +
    'platforms:' + nl +
    '  api_server:' + nl +
    '    extra:' + nl +
    '      port: ' + NOMAD_API_PORT + nl +
    '# <<< nomad-ports <<<' + nl;
}

/**
 * Запись в фигурных скобках (flow-запись YAML, `platforms: {telegram: {...}}`) — разбор ровно настолько, насколько
 * нужно, чтобы дописать порт внутрь, не трогая остального: ключи верхнего уровня этой записи, где у каждого значение и
 * где закрывающая скобка. Строки в кавычках, вложенные { } и [ ], комментарии и переводы строк внутри записи
 * учитываются. null — запись не из тех, что здесь надёжно разбираются (якорь, тег, ссылка *, сложный ключ, скобки не
 * сходятся): тогда файл остаётся как есть. Тот же разбор — в scripts/windows/nomad.ps1 и scripts/macos/nomad.sh.
 * @param {string} t    весь текст файла
 * @param {number} open индекс «{»
 * @returns {{entries: Array<{key: string, keyEnd: number, colon: number, valStart: number, valEnd: number}>, close: number}|null}
 */
function scanFlowMap(t, open) {
  const n = t.length;
  if (t[open] !== '{') return null;
  const ws = (c) => c === ' ' || c === '\t' || c === '\r' || c === '\n';
  // Пробелы, переводы строк и комментарии («#» после пробела или в начале строки).
  const skip = (i) => {
    for (;;) {
      while (i < n && ws(t[i])) i++;
      if (i < n && t[i] === '#' && (i === 0 || ws(t[i - 1]))) { while (i < n && t[i] !== '\n') i++; continue; }
      return i;
    }
  };
  // Конец (индекс за последним символом) строки в кавычках; -1 — кавычка не закрыта.
  const quoted = (i) => {
    const q = t[i];
    for (let j = i + 1; j < n; j++) {
      if (q === '"' && t[j] === '\\') { j++; continue; }
      if (t[j] === q) {
        if (q === "'" && t[j + 1] === "'") { j++; continue; }
        return j + 1;
      }
    }
    return -1;
  };
  // Конец вложенной записи { } или списка [ ]; -1 — скобки не сходятся.
  const nested = (i) => {
    const want = [];
    for (let j = i; j < n; j++) {
      const c = t[j];
      if (c === '"' || c === "'") { const q = quoted(j); if (q < 0) return -1; j = q - 1; continue; }
      if (c === '#' && ws(t[j - 1])) { while (j < n && t[j] !== '\n') j++; continue; }
      if (c === '{' || c === '[') want.push(c === '{' ? '}' : ']');
      else if (c === '}' || c === ']') { if (want.pop() !== c) return -1; if (!want.length) return j + 1; }
      else if (c === '&' || c === '!') {
        while (j + 1 < n && !ws(t[j + 1]) && !',{}[]'.includes(t[j + 1])) j++;
      } else if (!ws(c) && c !== ',' && c !== ':') {
        // Quotes inside a plain scalar are ordinary characters.
        j = Math.max(j, plain(j) - 1);
      }
    }
    return -1;
  };
  // Конец ключа или значения без кавычек: до «,» «{» «}» «[» «]», до «: » (двоеточие с пробелом или скобкой) и до « #».
  const plain = (i) => {
    let j = i;
    while (j < n) {
      const c = t[j];
      if (',{}[]'.includes(c)) break;
      if (c === ':' && (j + 1 >= n || ws(t[j + 1]) || ',{}[]'.includes(t[j + 1]))) break;
      if (c === '#' && j > i && ws(t[j - 1])) break;
      j++;
    }
    while (j > i && ws(t[j - 1])) j--;
    return j;
  };
  const entries = [];
  let i = skip(open + 1);
  for (;;) {
    if (i >= n) return null;
    if (t[i] === '}') return { entries, close: i };
    if ('{[]&*!?|>,:%@`'.includes(t[i])) return null;
    let keyEnd;
    let key;
    if (t[i] === '"' || t[i] === "'") {
      keyEnd = quoted(i);
      if (keyEnd < 0) return null;
      key = t.slice(i + 1, keyEnd - 1);
    } else {
      keyEnd = plain(i);
      if (keyEnd === i) return null;
      key = t.slice(i, keyEnd);
    }
    i = skip(keyEnd);
    let colon = -1;
    let valStart = -1;
    let valEnd = -1;
    if (t[i] === ':') {
      colon = i;
      i = skip(i + 1);
      valStart = i;
      if (i < n && (t[i] === ',' || t[i] === '}')) {
        valEnd = i;
      } else {
        if (i >= n || '&*!|>%@`'.includes(t[i])) return null;
        if (t[i] === '{' || t[i] === '[') valEnd = nested(i);
        else if (t[i] === '"' || t[i] === "'") valEnd = quoted(i);
        else valEnd = plain(i);
        if (valEnd <= i) return null;
      }
      i = skip(valEnd);
    }
    entries.push({ key, keyEnd, colon, valStart, valEnd });
    if (t[i] === ',') { i = skip(i + 1); continue; }
    if (t[i] === '}') return { entries, close: i };
    return null;
  }
}

/**
 * Дописать в запись { … } (t[open] === '{') цепочку keys → … → `port: 8652`, ничего чужого не меняя: недостающий ключ
 * встаёт сразу за «{» (с запятой, если в записи что-то есть), пустое значение (ничего, ~, null) заменяется записью
 * { … }, вложенная запись { … } дополняется так же. Ключи и значения человека остаются байт в байт.
 * @returns {{text: string, why: ''|'has-port'|'inline'}} why '' — дописано; 'has-port' — порт уже задан; 'inline' —
 *          значение не запись в скобках (строка, список, якорь) либо запись не разобралась (text тогда прежний).
 */
function flowEnsurePort(t, open, keys) {
  const m = scanFlowMap(t, open);
  if (!m) return { text: t, why: 'inline' };
  const snippet = (ks) => (ks.length === 1 ? ks[0] + ': ' + NOMAD_API_PORT : ks[0] + ': {' + snippet(ks.slice(1)) + '}');
  const e = m.entries.find((x) => x.key === keys[0]);
  if (!e) {
    // Перед первым ключом человека — запятая (и пробел, если запись продолжается на той же строке).
    const sep = !m.entries.length ? '' : (t[open + 1] === '\n' || t[open + 1] === '\r' ? ',' : ', ');
    return { text: t.slice(0, open + 1) + snippet(keys) + sep + t.slice(open + 1), why: '' };
  }
  if (keys.length === 1) return { text: t, why: 'has-port' };
  const inner = '{' + snippet(keys.slice(1)) + '}';
  if (e.colon === -1) return { text: t.slice(0, e.keyEnd) + ': ' + inner + t.slice(e.keyEnd), why: '' };
  const v = t.slice(e.valStart, e.valEnd);
  if (v === '' || /^(?:~|null)$/i.test(v)) {
    const lead = /[ \t\r\n]/.test(t[e.valStart - 1] || '') ? '' : ' ';
    return { text: t.slice(0, e.valStart) + lead + inner + t.slice(e.valEnd), why: '' };
  }
  if (t[e.valStart] === '{') return flowEnsurePort(t, e.valStart, keys.slice(1));
  return { text: t, why: 'inline' };
}

/**
 * Вписать порт API-сервера Nomad в СУЩЕСТВУЮЩИЙ раздел `platforms:` человека.
 *
 * Раньше такой раздел означал «порт не трогаю»: API-сервер Nomad оставался на 8642 и делил порт с Hermes. Второй ключ
 * `platforms:` рядом дописать нельзя (парсер возьмёт последний и потеряет настройки человека), поэтому недостающее
 * вписывается внутрь: `api_server:` → `extra:` → `port: 8652`, с отступами, которые уже приняты в этом разделе.
 * Раздел (или `api_server` / `extra`) в фигурных скобках — `platforms: {telegram: {...}}`, в том числе на нескольких
 * строках, — дополняется внутри скобок (flowEnsurePort): `platforms: {api_server: {extra: {port: 8652}}, telegram: …}`,
 * с пометкой строкой выше. Раньше такая запись оставалась как есть, и Nomad молча садился на 8642.
 * Порт, который человек задал сам, не меняется. Значение, в которое порт не вписать (строка, список, якорь), — файл
 * остаётся как есть (why: 'inline'). Тот же разбор — в scripts/windows/nomad.ps1 и scripts/macos/nomad.sh.
 * @returns {{text: string, changed: boolean, why: ''|'no-section'|'inline'|'has-port'}}
 */
function injectApiPort(text) {
  const t = String(text == null ? '' : text);
  const lines = t.split('\n');
  const bare = (i) => lines[i].replace(/\r$/, '');
  const blank = (i) => /^[ \t]*(#.*)?$/.test(bare(i));
  const indent = (i) => /^ */.exec(bare(i))[0].length;
  const sp = (n) => ' '.repeat(n);
  // Значение после «ключ:» без комментария: '' — блочная запись (значение ниже), 'empty' — пустое ({} / ~ / null),
  // 'flow' — запись в фигурных скобках, иначе 'inline' (строка, список, якорь: порт туда не вписать).
  const valueKind = (rest) => {
    const v = String(rest).replace(/(^|[ \t])#.*$/, '').trim();
    if (!v) return '';
    if (/^(\{[ \t]*\}|~|null)$/i.test(v)) return 'empty';
    return v[0] === '{' ? 'flow' : 'inline';
  };
  // Значение блочного ключа на следующей строке: «{» — запись в скобках, «[» или «- » — список.
  const nextKind = (i) => {
    const s = bare(i).replace(/^[ \t]+/, '');
    if (s[0] === '{') return 'flow';
    return (s[0] === '[' || /^-(?:[ \t]|$)/.test(s)) ? 'inline' : '';
  };
  const keyRe = (name) => new RegExp('^( *)(?:' + name + '|"' + name + '"|\'' + name + '\')[ \\t]*:(.*)$');
  const none = (why) => ({ text: t, changed: false, why });

  let p = -1;
  const pRe = keyRe('platforms');
  for (let i = 0; i < lines.length; i++) { const pm = pRe.exec(bare(i)); if (pm && pm[1] === '') { p = i; break; } }
  if (p === -1) return none('no-section');
  const eol = /\r$/.test(lines[p]) ? '\r' : '';
  const put = (at, texts) => { lines.splice(at, 0, ...texts.map((s) => s + eol)); };
  // Запись в скобках, «{» которой стоит на строке L в колонке col: порт дописывается внутрь, строкой выше (с отступом
  // строки L) — пометка, кто и зачем его вписал.
  const viaFlow = (L, col, keys) => {
    let off = 0;
    for (let i = 0; i < L; i++) off += lines[i].length + 1;
    const r = flowEnsurePort(lines.join('\n'), off + col, keys);
    if (r.why) return none(r.why);
    const lineEol = /\r$/.test(lines[L]) ? '\r' : '';
    return { text: r.text.slice(0, off) + sp(indent(L)) + PORT_NOTE + lineEol + '\n' + r.text.slice(off), changed: true, why: '' };
  };
  // Колонка «{» значения на строке ключа: первая скобка после двоеточия.
  const braceAfterKey = (L, rest) => bare(L).indexOf('{', bare(L).length - rest.length);
  const API_KEYS = ['api_server', 'extra', 'port'];

  const pRest = pRe.exec(bare(p))[2];
  const pKind = valueKind(pRest);
  if (pKind === 'inline') return none('inline');
  if (pKind === 'flow') return viaFlow(p, braceAfterKey(p, pRest), API_KEYS);
  if (pKind === 'empty') lines[p] = 'platforms:' + eol;

  // Конец раздела: первая строка с нулевым отступом, которая не пустая и не комментарий.
  let e = lines.length;
  for (let i = p + 1; i < lines.length; i++) { if (!blank(i) && indent(i) === 0) { e = i; break; } }
  // Последний элемент после split('\n') у текста с завершающим переводом строки — пустая строка: вставлять за неё нельзя.
  if (e === lines.length && lines.length > p + 1 && lines[lines.length - 1] === '') e = lines.length - 1;
  const firstReal = (from, to) => { for (let i = from; i < to; i++) { if (!blank(i)) return i; } return -1; };
  const sectionEnd = (from, to, level) => { for (let i = from; i < to; i++) { if (!blank(i) && indent(i) <= level) return i; } return to; };
  const findKey = (from, to, level, name) => {
    const re = keyRe(name);
    for (let i = from; i < to; i++) { if (!blank(i) && indent(i) === level && re.test(bare(i))) return i; }
    return -1;
  };

  const f1 = firstReal(p + 1, e);
  if (f1 !== -1 && nextKind(f1) === 'inline') return none('inline');
  if (f1 !== -1 && nextKind(f1) === 'flow') return viaFlow(f1, bare(f1).indexOf('{'), API_KEYS);
  const ind1 = f1 === -1 ? 2 : indent(f1);
  const a = findKey(p + 1, e, ind1, 'api_server');
  if (a === -1) {
    put(p + 1, [sp(ind1) + PORT_NOTE, sp(ind1) + 'api_server:', sp(ind1 + 2) + 'extra:', sp(ind1 + 4) + 'port: ' + NOMAD_API_PORT]);
    return { text: lines.join('\n'), changed: true, why: '' };
  }
  const aRest = keyRe('api_server').exec(bare(a))[2];
  const aKind = valueKind(aRest);
  if (aKind === 'inline') return none('inline');
  if (aKind === 'flow') return viaFlow(a, braceAfterKey(a, aRest), API_KEYS.slice(1));
  if (aKind === 'empty') lines[a] = sp(ind1) + 'api_server:' + eol;
  const ae = sectionEnd(a + 1, e, ind1);
  const f2 = firstReal(a + 1, ae);
  if (f2 !== -1 && nextKind(f2) === 'inline') return none('inline');
  if (f2 !== -1 && nextKind(f2) === 'flow') return viaFlow(f2, bare(f2).indexOf('{'), API_KEYS.slice(1));
  const ind2 = f2 === -1 ? ind1 + 2 : indent(f2);
  const x = findKey(a + 1, ae, ind2, 'extra');
  if (x === -1) {
    put(a + 1, [sp(ind2) + PORT_NOTE, sp(ind2) + 'extra:', sp(ind2 + 2) + 'port: ' + NOMAD_API_PORT]);
    return { text: lines.join('\n'), changed: true, why: '' };
  }
  const xRest = keyRe('extra').exec(bare(x))[2];
  const xKind = valueKind(xRest);
  if (xKind === 'inline') return none('inline');
  if (xKind === 'flow') return viaFlow(x, braceAfterKey(x, xRest), API_KEYS.slice(2));
  if (xKind === 'empty') lines[x] = sp(ind2) + 'extra:' + eol;
  const xe = sectionEnd(x + 1, ae, ind2);
  const f3 = firstReal(x + 1, xe);
  if (f3 !== -1 && nextKind(f3) === 'inline') return none('inline');
  if (f3 !== -1 && nextKind(f3) === 'flow') return viaFlow(f3, bare(f3).indexOf('{'), API_KEYS.slice(2));
  const ind3 = f3 === -1 ? ind2 + 2 : indent(f3);
  if (findKey(x + 1, xe, ind3, 'port') !== -1) {
    // Порт задан самим человеком — не меняем (пустые «{}» выше при этом не переписывались: менять было нечего).
    return none('has-port');
  }
  put(x + 1, [sp(ind3) + PORT_NOTE, sp(ind3) + 'port: ' + NOMAD_API_PORT]);
  return { text: lines.join('\n'), changed: true, why: '' };
}

/**
 * Порт API-сервера Nomad в тексте config.yaml. Раздела `platforms:` нет — управляемый блок дописывается в КОНЕЦ.
 * Раздел есть (свой раздел человека) — второй такой же ключ верхнего уровня писать нельзя (парсер взял бы последний и
 * затёр настройки человека), поэтому порт 8652 вписывается ВНУТРЬ существующего раздела (injectApiPort), если своего
 * порта у api_server там нет. Управляемый блок уже на месте — ничего.
 */
function ensurePortsBlock(text, nl) {
  const t = String(text == null ? '' : text);
  if (PORTS_BLOCK.test(t)) return t;
  if (OWN_PORT_KEYS.test(t)) return injectApiPort(t).text;
  const sep = t.length === 0 || /\n$/.test(t) ? '' : nl;
  return t + sep + buildPortsBlock(nl);
}

/**
 * Nomad старой раскладки (до 0.21.7) хранил данные в каталоге Hermes, если рядом лежит его клон (`nomad-agent`
 * или `hermes-agent/nomad_cli`), а своего каталога ещё нет. Создать ему каталог Nomad — значит переключить его на
 * пустой: Nomad при следующем запуске перестанет видеть свои сессии и настройки. Здесь только проверка, существуют
 * ли два пути; содержимое каталога Hermes не читается.
 */
function legacyNomadInHermesHome(nomadDir, env, platform, home) {
  try {
    if (fs.existsSync(nomadDir)) return false;
    return hermesHomes(env, platform, home).some((hh) =>
      fs.existsSync(path.join(hh, 'nomad-agent')) || fs.existsSync(path.join(hh, 'hermes-agent', 'nomad_cli')));
  } catch (e) { return false; }
}

/**
 * Физический путь: ближайший существующий предок раскрывается через realpath (все ссылки на пути), несуществующий
 * хвост дописывается как есть. '' — раскрыть не удалось (тогда вызывающий отказывает: не знаем, куда ведёт путь).
 */
function physicalPath(p) {
  let cur = path.resolve(String(p || ''));
  const tail = [];
  for (let i = 0; i < 64; i++) {
    try {
      const real = fs.realpathSync.native(cur);
      return tail.length ? path.join(real, ...tail.reverse()) : real;
    } catch (e) {
      const code = e && e.code;
      if (code !== 'ENOENT' && code !== 'ENOTDIR') return '';
      const up = path.dirname(cur);
      if (up === cur) return '';
      tail.push(path.basename(cur));
      cur = up;
    }
  }
  return '';
}

/**
 * Каталог Nomad ФИЗИЧЕСКИ совпадает с каталогом Hermes, лежит в нём или содержит его? Сравнение по тексту пути
 * (isHermesHome) ссылку не видит: ~/.nomad → ~/.hermes написан «как каталог Nomad», а запись легла бы в Hermes.
 * Возвращает путь каталога Hermes, с которым нашлось пересечение, либо ''. Не раскрылся путь самого каталога Nomad —
 * возвращается его же запись (отказ: неизвестно, куда он ведёт).
 */
function overlapsHermesHome(nomadDir, env, platform, home) {
  const p = platform || process.platform;
  const fold = (s) => (p === 'win32' || p === 'darwin' ? String(s).toLowerCase() : String(s));
  const inside = (root, x) => { const r = fold(root), v = fold(x); return v === r || v.startsWith(r + path.sep); };
  const real = physicalPath(nomadDir);
  if (!real) return String(nomadDir);
  for (const hh of hermesHomes(env, platform, home)) {
    let rh = '';
    try { if (fs.existsSync(hh)) rh = physicalPath(hh); } catch (e) { rh = ''; }
    if (!rh) continue;
    if (inside(rh, real) || inside(real, rh)) return hh;
  }
  return '';
}

/**
 * Записать ключ. Зависимости передаются снаружи — тест не поднимает Electron.
 * @param {string} key            ключ из кабинета
 * @param {object} opts
 * @param {object} opts.config    разобранный config.json (для nomad.cloud.*)
 * @param {string} [opts.file]    путь к config.yaml (по умолчанию resolveConfigPath())
 * @param {string} [opts.newline] перевод строки ('\r\n' на win32)
 * @param {object} [opts.env]     окружение для разрешения каталога (по умолчанию process.env)
 * @param {string} [opts.platform] платформа для разрешения каталога (по умолчанию process.platform)
 * @param {string} [opts.home]    профиль, внутри которого обязан лежать NOMAD_HOME на Windows (по умолчанию os.homedir())
 * @returns при отказе выбрать каталог (NOMAD_HOME вне профиля или в каталоге Hermes) ответ {ok:false, reason:'io', message, log}:
 *          message — человеку, log — строка для install.log (её пишет вызывающий)
 */
// Переименование временного файла поверх config.yaml на Windows спорадически падает с EPERM/EBUSY/EACCES:
// антивирус или индексатор на миг держит только что записанный файл. Замер: 23 отказа из 800 записей
// даже на свободной машине — человек видел «Не удалось записать ключ» там, где вторая попытка проходит.
// Повторяем только эти три кода, с растущей паузой (30, 120, 270, 480, 750 мс — до ~1,7 с в самом плохом
// случае); любой другой сбой (нет каталога, диск полон) пробрасываем сразу. rename/sleep подменяются в тесте.
const RENAME_RETRY_CODES = ['EPERM', 'EBUSY', 'EACCES'];
function renameWithRetry(from, to, opts) {
  const o = opts || {};
  const rename = o.rename || fs.renameSync;
  const sleep = o.sleep || ((ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms));
  let last = null;
  for (let i = 1; i <= 6; i++) {
    try { rename(from, to); return; }
    catch (e) {
      last = e;
      if (!e || RENAME_RETRY_CODES.indexOf(e.code) === -1 || i === 6) throw e;
      sleep(30 * i * i);
    }
  }
  throw last;
}

function writeNomadKey(key, opts) {
  const o = opts || {};
  const san = sanitizeKey(key);
  if (!san.ok) return san;

  const cfg = o.config || {};
  const cloud = (cfg.nomad && cfg.nomad.cloud) || {};
  const url = String(cloud.baseUrl || 'https://cp.nomadnet.ai/v1').replace(/["\r\n]/g, '');
  // В config.json поле называется defaultModel (не model) — зеркалит nomad.ps1:284.
  const model = String(cloud.defaultModel || 'nomadnet-auto').replace(/["\r\n]/g, '');

  let cfgY = o.file;
  if (!cfgY) {
    // Каталог выбирает окружение (NOMAD_HOME) — до mkdir и записи проверяем его; отказ не создаёт ничего.
    const nh = resolveNomadHome(o.env, o.platform, o.home);
    if (!nh.dir) return { ok: false, reason: 'io', message: nh.message, log: nh.log };
    let h0 = o.home || '';
    if (!h0) { try { h0 = os.homedir(); } catch (err) { h0 = ''; } }
    if (!nh.explicit && legacyNomadInHermesHome(nh.dir, o.env, o.platform, h0)) {
      return { ok: false, reason: 'io',
        message: 'Твой Nomad старой версии хранит настройки в каталоге Hermes. Ключ НЕ записан: новый каталог Nomad ' +
          'переключил бы агента на пустые настройки. Обнови Nomad командой «nmd update» и нажми кнопку ещё раз ' +
          '(или подключи облако сам: nmd model).',
        log: 'Nomad: в каталоге Hermes лежит клон Nomad старой раскладки, каталога Nomad ещё нет — ключ не записан.' };
    }
    cfgY = resolveConfigPath(o.env, o.platform, o.home).file;
    // Каталог выбран по ТЕКСТУ пути; куда он ведёт физически — проверяем отдельно (все платформы, macOS в том числе):
    // каталог Nomad, который ссылкой приходит в каталог Hermes (или содержит его), ключ не получает.
    const clash = overlapsHermesHome(path.dirname(cfgY), o.env, o.platform, h0);
    if (clash) {
      return { ok: false, reason: 'io',
        message: 'Каталог Nomad ведёт (по ссылке) в каталог Hermes, а это другой агент со своими настройками: ключ Nomad ' +
          'туда не пишется. Ключ НЕ записан. Убери ссылку на каталоге Nomad (или переменную NOMAD_HOME) и повтори.',
        log: 'Nomad: каталог агента («' + profileEnv.cleanForLog(path.dirname(cfgY)) + '») физически пересекается с каталогом Hermes («' +
          profileEnv.cleanForLog(clash) + '») — ключ не записан.' };
    }
  }
  const nl = o.newline || (process.platform === 'win32' ? '\r\n' : '\n');
  // Ссылки на пути (u10a, F16). Запись идёт из процесса с правами администратора, а NOMAD_HOME/LOCALAPPDATA
  // проверены лишь ПО ТЕКСТУ пути (строго внутри профиля, см. resolveNomadHome): каталог-связка (junction)
  // внутри профиля, ведущая в чужую учётку, этим не ловится. Поэтому цепочка от профиля до config.yaml
  // проверяется на ссылки (src/link-guard.js) до любых действий, после создания каталога и сразу после создания
  // временного файла. Ключ — секрет, поэтому отказ жёсткий: ничего не записано, человек видит причину.
  let home = o.home || '';
  if (!home) { try { home = os.homedir(); } catch (err) { home = ''; } }
  // Явный `file` без `home` (тестовый шов; main.js его не передаёт) — корнем служит каталог файла.
  // Проверка СТРОГАЯ (strict): на macOS и Linux цепочка проходится так же, как на Windows. Без неё ~/.nomad (или
  // config.yaml в нём), подменённый ссылкой, приводил запись ключа в чужой каталог — в том числе в каталог Hermes.
  // Вне Windows каталог из NOMAD_HOME может лежать вне домашнего (там это разрешено): тогда корнем служит родитель
  // каталога агента, и ссылкой не могут быть ни сам каталог, ни config.yaml.
  const isWinTarget = (o.platform || process.platform) === 'win32';
  let anchor = o.anchor || (o.file && !o.home ? path.dirname(cfgY) : home);
  if (!o.anchor && !isWinTarget && !(o.file && !o.home)) {
    const relHome = home ? path.relative(path.resolve(home), path.resolve(cfgY)) : '';
    const insideHome = !!relHome && relHome !== '..' && !relHome.startsWith('..' + path.sep) && !path.isAbsolute(relHome);
    if (!insideHome) anchor = path.dirname(path.dirname(path.resolve(cfgY)));
  }
  const guard = () => linkGuard.assertNoLinkInChain(cfgY, anchor, { platform: o.platform, strict: true }, 'файлу настроек агента (config.yaml)');
  try {
    guard();                                    // до mkdir: он тоже идёт по ссылке
    fs.mkdirSync(path.dirname(cfgY), { recursive: true });
    guard();                                    // каталог мог стать ссылкой между проверкой и созданием
    let text = '';
    try {
      text = fs.readFileSync(cfgY, 'utf8');
    } catch (e) {
      // НЕ ПРОЧИТАЛИ — НЕ ПИШЕМ. Тот же инвариант, что в credentials-merge.js:12-16.
      // «Файла нет» — это ENOENT/ENOTDIR, и только тогда создавать с нуля безопасно.
      // Любая другая ошибка (EBUSY — конфиг открыт запущенным агентом, EACCES, EIO,
      // облачный placeholder OneDrive) значит «файл, возможно, ЕСТЬ, но мы его не
      // увидели». Прежний код глотал их все: text оставался пустым, и запись ниже
      // заменяла ВЕСЬ config.yaml человека одним нашим блоком — а кнопку «Ключ из
      // кабинета» жмут на финише, когда агентом уже пользовались и настройки в нём
      // накоплены. Потеря молчаливая: ответ приходил ok.
      if (!(e && (e.code === 'ENOENT' || e.code === 'ENOTDIR'))) {
        return { ok: false, reason: 'io',
          message: 'Не удалось прочитать текущий config.yaml (' + ((e && e.code) || String(e)) +
            '). Ключ НЕ записан, чтобы не потерять твои настройки агента. Закрой Nomad и попробуй снова.' };
      }
    }
    text = text.replace(MANAGED_BLOCK, '');
    text = text.replace(BARE_MODEL, '');
    // Без BOM: BOM ломает YAML-парсер (тот же вывод, что в nomad.ps1:311).
    // Запись через временный файл: падение посреди writeFileSync (диск полон,
    // антивирус) оставило бы ОБРЕЗАННЫЙ конфиг агента — то есть сломало бы то,
    // что мы пришли настроить.
    const tmpY = cfgY + '.' + crypto.randomBytes(8).toString('hex') + '.tmp';
    const fd = fs.openSync(tmpY, 'wx', 0o600);
    // Сразу после создания временного файла: подмена ПОСЛЕ этого уже не уведёт rename (временный файл остался по эту
    // сторону ссылки), подмена ДО — видна здесь; тогда убираем свой временный файл и отказываем (ключ в него НЕ пишем).
    try { guard(); }
    catch (e2) {
      try { fs.closeSync(fd); } catch (e3) { /* ignore */ }
      try { fs.rmSync(tmpY, { force: true }); } catch (e3) { /* ignore */ }
      throw e2;
    }
    try {
      // Вместе с ключом — блок портов: config.yaml мог родиться прямо здесь, раньше шаблона установочного скрипта.
      fs.writeFileSync(fd, buildBlock(san.key, url, model, nl) + ensurePortsBlock(text, nl), { encoding: 'utf8' });
      try { fs.fsyncSync(fd); } catch (e2) { /* fsync не везде обязателен */ }
    } finally {
      try { fs.closeSync(fd); } catch (e2) { /* ignore */ }
    }
    try { renameWithRetry(tmpY, cfgY, o); }
    catch (e2) { try { fs.rmSync(tmpY, { force: true }); } catch (e3) { /* ignore */ } throw e2; }
    return { ok: true, path: cfgY, model };
  } catch (e) {
    // Форма ответа — ровно как была в ipcMain.handle: renderer её уже читает.
    if (e && e.code === 'EHMLINK') return { ok: false, reason: 'io', message: e.message + '. Ключ НЕ записан.' };
    return { ok: false, reason: 'io', message: String((e && e.message) || e) };
  }
}

module.exports = {
  MANAGED_BLOCK, BARE_MODEL, PORTS_BLOCK, PORT_NOTE, NOMAD_DASHBOARD_PORT, NOMAD_API_PORT,
  resolveNomadHome, isHermesHome, nomadConfigPath, resolveConfigPath, sanitizeKey, buildBlock,
  buildPortsBlock, ensurePortsBlock, injectApiPort, physicalPath, overlapsHermesHome, renameWithRetry, writeNomadKey,
};
