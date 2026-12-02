'use strict';

const CHECK_SVG =
  '<svg width="12" height="12" viewBox="0 0 12 12" fill="none"><path d="M2.5 6.2l2.3 2.3 4.7-5" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/></svg>';

let STATE = {
  platform: 'win32',
  homedir: '',
  lang: 'ru',
  theme: 'light',
  categoryFilter: 'all',
  config: {},
  groups: [],
  byId: {},        // id -> component
  selected: {},    // id -> bool
  // Опции компонента — галочки ВНУТРИ карточки ("<id компонента>.<id опции>" -> bool).
  // Объявляются в components.json полем options[]; значение по умолчанию — options[].default.
  // Едут в install-скрипт отдельным env-ключом (см. envForRun), и только пока сам
  // компонент выбран: снятая карточка не должна ничего разрешать за человека.
  options: {},
  logPath: '',     // ~/.hamidun-setup/install.log (из bootstrap)
  freeGB: null,    // свободное место на диске в ГБ (preflight, из bootstrap)
  checks: [],      // результаты "CHECK ok/fail/skip <ярлык>" от компонента verify
  resourcesRoot: '', // абсолютный путь к ресурсам (для оффлайн START-HERE)
  userWarning: '',   // предупреждение, если установщик запущен под другим пользователем
  detected: {},      // id -> {installed, detectedVersion, installedVersion, currentVersion, updateAvailable, receipted}
  repair: {},        // id -> bool: переустановить начисто (форс — отключает аддитивность)
  repairConfirmed: {}, // id -> bool: перезапись ~/.claude ОТДЕЛЬНО подтверждена диалогом (P0-1)
  detectDone: false,   // P0-1: кнопка установки выключена, пока детекция не завершилась
  edition: 'offline',  // 'lite' = стриминг-издание (докачка с S3); из bootstrap (main решает)
  remoteSizes: {},     // componentId -> ТОЧНЫЙ sizeBytes докачки (реестр; НЕ рукописный sizeHint)
  netProbeDone: true,  // lite: false, пока main пробует сервер докачки (гейт «Установить»)
  netOnline: true,     // lite: false = сервер докачки недоступен (жёлтый баннер + «Проверить снова»)
  runActive: false,    // идёт прогон установки (гейт inline-кнопок «Повторить» на шагах)
  // id → {id, stage, error}: почему компонент не встал. Едет в телеметрию, чтобы бот
  // мог сказать «упало на шаге X, причина Y», а не «что-то не получилось». Кумулятивная
  // (как badEver): inline-«Повторить» одного шага не должен стирать картину остальных.
  errorDigest: new Map(),
};

// Компоненты, которые деинсталлятор умеет безопасно удалить целиком (самодостаточные
// артефакты вне ~/.claude). Для остального «Удалить» в UI не показываем.
// v1: Nomad ИСКЛЮЧЁН из авто-удаления (TOCTOU/data-loss риск в сносе venv/шимов —
// Codex P0). Nomad по-прежнему СТАВИТСЯ, но кнопку «Удалить» для него не показываем
// и удаление не выполняем. Полноценный Nomad-uninstall вернём позже отдельной фазой.
const REMOVABLE = new Set(['course', 'uv', 'mascot', 'bridge', 'ai-memory', 'local-decision', 'openclaw', 'opencode', 'deepseek-harness', 'kimi-harness', 'hermes', 'gh', 'ripgrep', 'ffmpeg']);

// A18: Обязательные базовые шаги — при их провале конвейер установки немедленно останавливается,
// а оставшиеся шаги помечаются как пропущенные из-за базовой зависимости.
const MANDATORY_BASE_IDS = new Set(['git', 'node', 'claude']);

// B11: Набор компонентов пресета «Минимум (только Claude Code + конфиг)».
const MINIMAL_PRESET_IDS = new Set(['git', 'node', 'claude', 'config']);

const $ = (sel) => document.querySelector(sel);

const CATEGORY_GROUPS = {
  core: new Set(['editor', 'config']),
  harnesses: new Set(['ai-harnesses', 'agent']),
  memory: new Set(['ai-memory-group']),
  utilities: new Set(['dev-tools', 'vpn']),
  extras: new Set(['course', 'mascot-group', 'desktop-apps']),
};

function tUi(key, params, fallback) {
  if (typeof window !== 'undefined' && window.HMI18n && typeof window.HMI18n.t === 'function') {
    const val = window.HMI18n.t(key, params, STATE.lang || 'ru');
    if (val && val !== key) return val;
  }
  return fallback !== undefined ? fallback : key;
}

function localizeComponent(comp) {
  if (!comp || !comp.id || !STATE.lang || STATE.lang === 'ru') return comp;
  const name = tUi(`comps.${comp.id}.name`, null, comp.name);
  const desc = tUi(`comps.${comp.id}.desc`, null, comp.desc);
  const brief = comp.brief ? tUi(`comps.${comp.id}.brief`, null, comp.brief) : comp.brief;
  return Object.assign({}, comp, { name, desc, brief, why: comp.why ? tUi(`comps.${comp.id}.why`, null, comp.why) : comp.why });
}

function setNomadTheme(nextTheme) {
  const theme = nextTheme === 'dark' ? 'dark' : 'light';
  STATE.theme = theme;
  if (typeof document !== 'undefined' && document.documentElement) {
    document.documentElement.setAttribute('data-nd-theme', theme);
  }
  try {
    if (typeof localStorage !== 'undefined') localStorage.setItem('hm_nomad_theme', theme);
  } catch (_) {}
  syncThemeToggleLabels();
}

function syncThemeToggleLabels() {
  if (typeof document === 'undefined') return;
  const labelKey = STATE.theme === 'dark' ? 'theme.light' : 'theme.dark';
  const fallback = STATE.theme === 'dark' ? 'Светлая' : 'Тёмная';
  const text = tUi(labelKey, null, fallback);
  const titleText = tUi('theme.toggle_title', null, 'Переключить светлую / тёмную тему Nomad');
  document.querySelectorAll('.theme-toggle-btn').forEach((btn) => {
    btn.title = titleText;
    const lbl = btn.querySelector('.theme-toggle-label');
    if (lbl) {
      lbl.setAttribute('data-i18n', labelKey);
      lbl.textContent = text;
    }
  });
}

function initThemeToggle() {
  let saved = 'light';
  try {
    if (typeof localStorage !== 'undefined') {
      const v = localStorage.getItem('hm_nomad_theme');
      if (v === 'dark' || v === 'light') saved = v;
    }
  } catch (_) {}
  setNomadTheme(saved);
  document.querySelectorAll('[data-theme-toggle]').forEach((btn) => {
    if (btn.dataset.boundTheme === '1') return;
    btn.dataset.boundTheme = '1';
    btn.addEventListener('click', () => {
      setNomadTheme(STATE.theme === 'dark' ? 'light' : 'dark');
    });
  });
}

function initDriverPackFilter() {
  const bar = document.getElementById('driverpack-filter-bar');
  if (!bar) return;
  bar.querySelectorAll('.dp-filter-pill').forEach((pill) => {
    pill.addEventListener('click', () => {
      const cat = pill.dataset.cat || 'all';
      STATE.categoryFilter = cat;
      bar.querySelectorAll('.dp-filter-pill').forEach((b) => {
        b.classList.toggle('active', b.dataset.cat === cat);
      });
      renderGroups();
      refreshDerived();
    });
  });
}

function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, (ch) => (
    { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch]
  ));
}

// Хэндл бота-спутника из конфига (links.bot = https://t.me/<handle>) — ЕДИНЫЙ источник,
// без хардкода «@vibecodeguidebot» по коду. Пустой конфиг → нейтральный фолбэк.
function botHandle() {
  const bot = (STATE.config && STATE.config.links && STATE.config.links.bot) || '';
  const m = String(bot).match(/t\.me\/([A-Za-z0-9_]+)/i);
  return m ? '@' + m[1] : 'бота-помощника';
}

async function init() {
  // Крошку прошлой попытки самолечения читаем БЕЗУСЛОВНО при старте: иначе она
  // лежит на диске до первого заблокированного запуска и всплывает как свежая.
  try { await loadPrevSelfHealFailure(); } catch (e) { /* диагностика необязательна */ }
  const boot = await window.installer.bootstrap();
  STATE.platform = boot.platform;
  STATE.homedir = boot.homedir;
  STATE.config = boot.config || {};
  STATE.logPath = boot.logPath || '';
  STATE.freeGB = (typeof boot.freeGB === 'number') ? boot.freeGB : null;
  STATE.homeRoot = boot.homeRoot || '';   // «C:\» — на каком томе меряли место
  STATE.resourcesRoot = boot.resourcesRoot || '';
  STATE.userWarning = boot.userWarning || '';
  STATE.vendorAvailable = boot.vendorAvailable !== false;
  STATE.vendorBlock = boot.vendorBlock || { blocked: false };
  STATE.vendorBlocked = !!STATE.vendorBlock.blocked;
  // Лёгкое (стриминг) издание + превью размеров докачки — авторитетно из main.
  STATE.edition = boot.edition === 'lite' ? 'lite' : 'offline';
  STATE.remoteSizes = boot.remoteSizes || {};
  // PREFLIGHT LITE: до завершения probe-remote «Установить» не активируем.
  STATE.netProbeDone = STATE.edition !== 'lite';
  STATE.groups = (boot.components && boot.components.groups) || [];
  STATE.packsData = boot.packs || { core: [], packs: [] };
  STATE.selectedPacks = {};
  STATE.selectedSkills = {};  // имя скилла -> bool; по умолчанию включены все
  STATE.expandedPack = null;  // id пака с раскрытой панелью выбора скиллов
  STATE.packsData.packs.forEach((p) => {
    STATE.selectedPacks[p.id] = true;
    (p.skills || []).forEach((s) => (STATE.selectedSkills[s] = true));
  });

  STATE.groups.forEach((g) =>
    g.components.forEach((c) => {
      STATE.byId[c.id] = c;
      STATE.selected[c.id] = !!c.default;
      // Галочки внутри карточки. Значение ВСЕГДА инициализируем явно, чтобы optionOn()
      // мог сравнивать строго (=== true) и «нет ключа» никогда не читалось как «включено».
      (c.options || []).forEach((o) => { STATE.options[optKey(c.id, o.id)] = o.default === true; });
    })
  );

  // Хэндл бота на приветственном экране — из конфига (без хардкода в статике).
  const wcBot = $('#wc-bot-handle');
  if (wcBot) wcBot.textContent = botHandle();
  renderGroups();
  renderPacks();
  renderPreflight();
  // userWarning считается в main асинхронно (tasklist на Windows медленный) — не блокируем
  // первую отрисовку: дорисуем баннер, когда детект вернётся.
  if (window.installer.detectUserWarning) {
    window.installer.detectUserWarning()
      .then((w) => { STATE.userWarning = w || ''; renderUserWarning(); })
      .catch(() => {});
  } else {
    renderUserWarning();
  }
  renderVendorBlock();
  renderProgressBotBanner();
  refreshDerived();
  // Приветственный экран показываем ПЕРВЫМ — но только после renderVendorBlock,
  // чтобы стоп-экран App-Translocation имел приоритет (STATE.vendorBlocked уже выставлен).
  showInitialScreen();

  $('#btn-install').addEventListener('click', startInstall);
  const repairBtn = $('#btn-repair');
  if (repairBtn) repairBtn.addEventListener('click', () => startInstall({ repair: true }));
  const presetFullBtn = $('#preset-full');
  if (presetFullBtn) presetFullBtn.addEventListener('click', () => applyPreset('full'));
  const presetMinBtn = $('#preset-minimal');
  if (presetMinBtn) presetMinBtn.addEventListener('click', () => applyPreset('minimal'));
  const uninstallAllBtn = $('#btn-uninstall-all');
  if (uninstallAllBtn) uninstallAllBtn.addEventListener('click', openUninstallAllModal);
  const uninstallAllCancel = $('#uninstall-all-cancel');
  if (uninstallAllCancel) uninstallAllCancel.addEventListener('click', closeUninstallAllModal);
  const uninstallAllConfirm = $('#uninstall-all-confirm');
  if (uninstallAllConfirm) uninstallAllConfirm.addEventListener('click', runUninstallAll);
  const uninstallAllModal = $('#uninstall-all-modal');
  if (uninstallAllModal) {
    uninstallAllModal.addEventListener('click', (e) => {
      if (e.target === uninstallAllModal) closeUninstallAllModal();
    });
  }
  $('#btn-welcome-go').addEventListener('click', goToSelect);
  const wcWhatBtn = $('#btn-wc-what');
  if (wcWhatBtn) wcWhatBtn.addEventListener('click', showWhatInstalls);
  const whatBtn = $('#btn-what-installs');
  if (whatBtn) {
    // Подпись должна быть верна для КАЖДОГО издания: офлайн-установщик не качает
    // НИЧЕГО — всё уже внутри файла, который человек скачал. Старое «Что скачается
    // на мой ПК?» в офлайне обещало несуществующую загрузку.
    whatBtn.textContent = STATE.edition === 'lite'
      ? tUi('select.btn_what_installs_lite', null, 'Что скачается на мой ПК?')
      : tUi('select.btn_what_installs', null, 'Что попадёт на мой ПК?');
    whatBtn.addEventListener('click', showWhatInstalls);
  }
  // «Что будет дальше?» — встроенный просмотр памятки в окне установщика;
  // внешний браузер — только по явной соседней кнопке (у части людей дефолтный
  // браузер «холодный» и его онбординг пугает сильнее самой памятки).
  const nextBtn = $('#btn-what-next');
  if (nextBtn) nextBtn.addEventListener('click', () => showStartHereInline());
  const nextExtBtn = $('#btn-what-next-ext');
  if (nextExtBtn) nextExtBtn.addEventListener('click', () => openStartHereMemo());
  $('#btn-finish').addEventListener('click', async () => {
    const auto = $('#ns-autovscode');
    if (auto && auto.checked) {
      let r = false;
      try { r = await window.installer.launchVsCode(); } catch (_) {}
      // true = поднялся редактор; 'explorer'/'finder' = открылась только папка;
      // false = не открылось ничего. Считать успехом любое truthy нельзя: тогда за
      // «дошёл до редактора» засчитывалось открытие Проводника.
      if (r === true) sendOpenEditorTelemetry();
      // #7: не закрываемся МОЛЧА, если редактор не открылся (нет в сборке / не встал) —
      // иначе установщик исчезает, а новичок остаётся на пустом рабочем столе.
      if (r !== true) {
        const cta = $('#ns-vscode');
        // Клик по CTA работает, только пока она включена. Когда редактора нет, она
        // намеренно disabled — и клик не доставляется: раньше на этом всё и обрывалось.
        if (cta && !cta.disabled) { cta.click(); return; }
        showEditorHint(r === 'explorer' || r === 'finder'
          ? 'Открылась папка с файлами, а не редактор — запустить его не удалось. Открой редактор сам и выбери в нём эту папку.'
          : 'Редактор не открылся — похоже, он не установлен. Запусти установщик ещё раз с компонентом «VS Code» либо спроси бота-помощника.');
        return;
      }
    }
    window.installer.quit();
  });
  $('#packs-all').addEventListener('click', () => setAllPacks(true));
  $('#packs-none').addEventListener('click', () => setAllPacks(false));
  // Сторож молчания из main: «шаг молчит N мин» → кнопка «Пропустить шаг» у
  // необязательного шага; «ожил» → кнопку убрать.
  if (window.installer.onStepStall) window.installer.onStepStall(onStepStall);
  setupMascots();
  // Детекция состояния — best-effort, после первичного рендера (не блокирует UI).
  detectAndApply();
  // PREFLIGHT LITE: пробуем сервер докачки (через main-IPC — CSP запрещает сеть
  // renderer'у). Нет сети → жёлтый баннер + «Проверить снова» (мягче vendorBlock).
  runNetProbe();

  // M4: Nomad Theme, AI DriverPack Filter, Embedded Nika Copilot & Language Switcher
  initThemeToggle();
  initDriverPackFilter();
  initSelectNikaDrawer();
  initNikaCopilot();
  const switcher = document.getElementById('lang-switcher');
  if (switcher && window.HMI18nUI && typeof window.HMI18nUI.mountLanguageSwitcher === 'function') {
    window.HMI18nUI.mountLanguageSwitcher(switcher);
  }
  const selectSwitcher = document.getElementById('lang-switch-container');
  if (selectSwitcher && window.HMI18nUI && typeof window.HMI18nUI.mountLanguageSwitcher === 'function') {
    window.HMI18nUI.mountLanguageSwitcher(selectSwitcher);
  }
  window.addEventListener('locale-changed', (e) => {
    const loc = (e.detail && e.detail.locale) || 'ru';
    STATE.lang = loc;
    syncThemeToggleLabels();
    if (whatBtn) {
      whatBtn.textContent = STATE.edition === 'lite'
        ? tUi('select.btn_what_installs_lite', null, 'Что скачается на мой ПК?')
        : tUi('select.btn_what_installs', null, 'Что попадёт на мой ПК?');
    }
    if (typeof renderGroups === 'function') renderGroups();
    if (typeof renderPacks === 'function') renderPacks();
    if (typeof renderProgressBotBanner === 'function') renderProgressBotBanner();
    if (typeof refreshDerived === 'function') refreshDerived();
    if (typeof updateNikaCopilotLocale === 'function') updateNikaCopilotLocale(loc);
    if (window.HMI18nUI && typeof window.HMI18nUI.localizeDOM === 'function') {
      window.HMI18nUI.localizeDOM(document.body);
    }
    syncThemeToggleLabels();
  });
}

// PREFLIGHT LITE: доступность сервера докачки ДО активации «Установить». Сеть
// пробует ТОЛЬКО main (probe-remote); сбой самого IPC — fail-open (не запираем
// установку по ошибке пробы), честный offline от main → баннер runNetProbe→
// renderLiteNetBanner. В офлайн-издании — no-op (качать нечего).
async function runNetProbe() {
  if (STATE.edition !== 'lite' || !window.installer.probeRemote) {
    STATE.netProbeDone = true;
    refreshDerived();
    return;
  }
  STATE.netProbeDone = false;
  refreshDerived();
  let online = true;
  try {
    const r = await window.installer.probeRemote();
    online = !(r && r.online === false);
  } catch (e) { online = true; } // fail-open: ошибка пробы ≠ «сети нет»
  STATE.netOnline = online;
  STATE.netProbeDone = true;
  renderLiteNetBanner();
  refreshDerived();
}

// Жёлтый баннер лёгкой версии: сервер докачки недоступен. НЕ жёсткий стоп (в
// отличие от mac-vendorBlock): установку не запираем, но честно предупреждаем и
// даём «Проверить снова». Перерисовывается на каждый вызов (сброс кнопки).
function renderLiteNetBanner() {
  const existing = document.getElementById('lite-net-warn');
  if (existing) existing.remove();
  if (STATE.netOnline) return;
  const el = document.createElement('div');
  el.id = 'lite-net-warn';
  el.className = 'preflight-warn';
  el.innerHTML = '⚠️ Лёгкой версии нужен интернет для скачивания компонентов, а сервер загрузки ' +
    'сейчас недоступен. Проверь подключение (Wi-Fi/кабель, VPN может мешать) и нажми ' +
    '«Проверить снова» — иначе установка оборвётся на докачке. ' +
    '<button type="button" id="lite-net-retry" class="btn-sm">Проверить снова</button>';
  const hero = document.querySelector('#view-select .hero');
  if (hero) hero.insertAdjacentElement('afterend', el);
  const rb = document.getElementById('lite-net-retry');
  if (rb) rb.addEventListener('click', () => {
    rb.disabled = true;
    rb.textContent = 'Проверяю…';
    runNetProbe();
  });
}

// Определяем, что УЖЕ установлено (грунд-труть из main), помечаем «уже установлено» и
// по умолчанию СНИМАЕМ галку: аддитивно ставим только НЕДОСТАЮЩЕЕ. Пользователь может
// вручную включить компонент для доустановки/обновления, или «Переустановить начисто».
async function detectAndApply() {
  // P0-1: до завершения детекции кнопка установки выключена (refreshDerived смотрит
  // на detectDone). При сбое детекции кнопку всё равно включаем: режим конфига
  // авторитетно решает MAIN живой детекцией (fail-safe → additive), а не renderer.
  try {
    let r;
    try { r = await window.installer.detectState(); }
    catch (e) { return; } // детекция best-effort — не ломаем установку
    if (!r || !r.ok) return;
    STATE.detected = r.state || {};
    STATE.manifestPath = r.manifestPath || '';
    // pathReadOk===false → системный PATH прочитать не удалось (EDR/политика
    // заблокировали powershell.exe и т.п.), и «не установлено» ниже может быть
    // ложным. Честно предупреждаем, а не молча предлагаем переустановить рабочее.
    STATE.pathReadFailed = (r.pathReadOk === false);
    Object.keys(STATE.detected).forEach((id) => {
      const c = STATE.byId[id];
      if (STATE.detected[id].installed && c && !c.hidden && !STATE.repair[id]) {
        STATE.selected[id] = false; // установленное по умолчанию не переустанавливаем
      }
    });
    renderGroups();
    renderInstalledBanner();
    renderPathReadWarning();
  } finally {
    STATE.detectDone = true;
    refreshDerived();
  }
}

// Жёлтый баннер: обнаружены установленные компоненты — аддитивная доустановка.
function renderInstalledBanner() {
  const anyInstalled = Object.keys(STATE.detected || {}).some(
    (id) => STATE.detected[id].installed && STATE.byId[id] && !STATE.byId[id].hidden
  );
  const existing = document.getElementById('installed-banner');
  if (!anyInstalled) { if (existing) existing.remove(); return; }
  if (existing) return;
  const el = document.createElement('div');
  el.id = 'installed-banner';
  el.className = 'preflight-warn';
  el.innerHTML = '✓ Часть компонентов уже установлена — они помечены «уже установлено» и по ' +
    'умолчанию сняты. Доустановка добавит только НЕДОСТАЮЩЕЕ и не затронет то, что уже стоит ' +
    '(твои скиллы и настройки в ~/.claude в безопасности). Чтобы поставить заново — включи ' +
    'компонент или нажми «Переустановить начисто».';
  const hero = document.querySelector('#view-select .hero');
  if (hero) hero.insertAdjacentElement('afterend', el);
}

// Красный баннер: системный PATH прочитать не удалось, детекция ненадёжна.
// Без него человек видел бы «не установлено» на реально установленных компонентах
// (EDR/политика заблокировали powershell.exe) и переустанавливал бы поверх рабочего.
function renderPathReadWarning() {
  const existing = document.getElementById('pathread-warn');
  if (!STATE.pathReadFailed) { if (existing) existing.remove(); return; }
  if (existing) return;
  const el = document.createElement('div');
  el.id = 'pathread-warn';
  el.className = 'preflight-warn';
  el.innerHTML = '⚠️ Не удалось прочитать системный PATH (возможно, антивирус или политика ' +
    'блокируют системные команды). Список ниже может ошибочно показывать уже установленные ' +
    'программы как отсутствующие — проверь по факту, прежде чем ставить их заново.';
  const hero = document.querySelector('#view-select .hero');
  if (hero) hero.insertAdjacentElement('afterend', el);
}

// Омлетон-«пасхалка»: клик по маскоту → прыжок + смена позы. Чисто визуально,
// на установку не влияет (finish/retry потом всё равно ставят свою позу).
function setupMascots() {
  const poses = ['watching', 'thinking', 'success', 'loading'];
  document.querySelectorAll('.mascot, .tips-mascot').forEach((img) => {
    img.style.cursor = 'pointer';
    if (!img.title) img.title = 'Омлетон';
    let i = poses.indexOf((img.getAttribute('src') || '').replace(/.*\/(\w+)\.webp/, '$1'));
    img.addEventListener('click', () => {
      img.classList.remove('jump'); void img.offsetWidth; img.classList.add('jump');
      i = (i + 1) % poses.length;
      img.src = 'mascot/' + poses[i] + '.webp';
    });
    img.addEventListener('animationend', () => img.classList.remove('jump'));
  });
}

// ---- screen navigation (welcome → select → progress) ---------------

// Какой экран показать при старте. Приветствие (view-welcome) — первым, ДО выбора
// компонентов. Исключение и приоритет: App-Translocation / оторванный офлайн-vendor
// (STATE.vendorBlocked, решает main). В этом случае приветствие пропускаем и сразу
// показываем экран выбора — поверх него renderVendorBlock уже поднял блокирующее
// окно-стоп («Установить» погашен), и бодрый welcome под ним был бы неуместен.
function showInitialScreen() {
  const welcome = $('#view-welcome');
  const select = $('#view-select');
  if (STATE.vendorBlocked) {
    if (welcome) welcome.classList.add('hidden');
    if (select) select.classList.remove('hidden');
    return;
  }
  if (welcome) welcome.classList.remove('hidden');
  if (select) select.classList.add('hidden');
}

// Кнопка «Поехали →» — переход с приветствия на экран выбора компонентов.
function goToSelect() {
  const welcome = $('#view-welcome');
  const select = $('#view-select');
  if (welcome) welcome.classList.add('hidden');
  if (select) select.classList.remove('hidden');
}

// ---- selection / dependency logic ----------------------------------

// Dependency resolution lives in deps.js (window.HMDeps) — shared with tests.
function enableWithDeps(id) { window.HMDeps.enableWithDeps(STATE.selected, STATE.byId, id); }
function disableDependents(id) { window.HMDeps.disableDependents(STATE.selected, STATE.byId, id); }

function toggle(id) {
  if (STATE.selected[id]) disableDependents(id);
  else enableWithDeps(id);
  renderGroups();
  syncPresetBar();
  refreshDerived();
}

// B11: Пресеты выбора комплектации («Полный комплект» / «Минимум»).
// «Минимум» оставляет только базовую цепочку Claude Code + конфиг (git, node, claude, config),
// учитывая уже установленные компоненты (если компонент уже стоит и не помечен на repair, не включаем).
function applyPreset(mode) {
  const isMin = mode === 'minimal';
  STATE.groups.forEach((g) => {
    (g.components || []).forEach((c) => {
      if (c.hidden) {
        STATE.selected[c.id] = !!c.default;
        return;
      }
      const det = STATE.detected && STATE.detected[c.id];
      const installed = !!(det && det.installed && !STATE.repair[c.id]);
      if (isMin) {
        STATE.selected[c.id] = MINIMAL_PRESET_IDS.has(c.id) && !installed;
      } else {
        STATE.selected[c.id] = !!c.default && !installed;
      }
    });
  });
  renderGroups();
  syncPresetBar();
  refreshDerived();
}

function syncPresetBar() {
  const fullBtn = $('#preset-full');
  const minBtn = $('#preset-minimal');
  if (!fullBtn || !minBtn) return;
  let matchesMin = true;
  let matchesFull = true;
  STATE.groups.forEach((g) => {
    (g.components || []).forEach((c) => {
      if (!c || c.hidden) return;
      const det = STATE.detected && STATE.detected[c.id];
      const installed = !!(det && det.installed && !STATE.repair[c.id]);
      const sel = !!STATE.selected[c.id];
      const wantMin = MINIMAL_PRESET_IDS.has(c.id) && !installed;
      const wantFull = !!c.default && !installed;
      if (sel !== wantMin) matchesMin = false;
      if (sel !== wantFull) matchesFull = false;
    });
  });
  minBtn.classList.toggle('active', matchesMin && !matchesFull);
  fullBtn.classList.toggle('active', matchesFull);
}

// ---- опции компонента (галочки внутри карточки) ----------------------

// Ключ состояния одной опции. Плоская карта, а не вложенный объект: её удобно
// целиком отдавать в тесты и невозможно случайно «потерять» при перерендере.
function optKey(compId, optId) { return String(compId) + '.' + String(optId); }

// Строго === true: опция считается включённой ТОЛЬКО если её явно включили
// (инициализацией из options[].default или кликом). Любое «значения нет» = выключена,
// потому что эти галочки разрешают действия от имени человека.
function optionOn(compId, optId) { return STATE.options[optKey(compId, optId)] === true; }

function selectedIds() {
  return Object.keys(STATE.selected).filter((id) => STATE.selected[id]);
}

// Topological order so deps install before dependents (logic in deps.js).
function installOrder() { return window.HMDeps.installOrder(STATE.selected, STATE.byId); }

// Компонент проверки "verify" (hidden, авто-включён) всегда идёт последним —
// он проверяет всё, что поставили остальные.
function ensureVerifyLast(ids) {
  if (ids.indexOf('verify') === -1) return ids;
  return ids.filter((id) => id !== 'verify').concat('verify');
}

// ---- rendering ------------------------------------------------------

function renderGroups() {
  const root = $('#groups');
  if (!root) return;
  root.innerHTML = '';
  const activeCat = STATE.categoryFilter || 'all';
  const allowedSet = activeCat !== 'all' ? CATEGORY_GROUPS[activeCat] : null;
  STATE.groups.forEach((g) => {
    if (allowedSet && !allowedSet.has(g.id)) return;
    // Скрытые (служебные) компоненты вроде "verify" не показываем в выборе,
    // но они остаются в STATE.byId/STATE.selected и участвуют в установке.
    const visible = g.components.filter((c) => !c.hidden);
    if (!visible.length) return;
    const gd = document.createElement('div');
    gd.className = 'group';
    const titleText = (STATE.lang && STATE.lang !== 'ru')
      ? tUi(`groups.${g.id}`, null, g.title)
      : g.title;
    gd.innerHTML = `<div class="group-title">${escapeHtml(titleText)}</div>`;
    visible.forEach((c) => gd.appendChild(renderCard(c)));
    root.appendChild(gd);
  });
  syncPresetBar();
}

// Компонент, которому для РАБОТЫ нужен адрес сервиса из config.json. Объявляется в
// components.json полем `needsConfig` — путь через точку («bridge.enrollEndpoint»), а
// текст предупреждения — соседним `needsConfigNote`.
//
// ЗАЧЕМ. AI-мост просит права администратора, ставит прокси, PAC и автозапуск, а без
// адреса сервера в config.json встаёт и простаивает. Пока адрес пуст, такой компонент
// из выбора убирает и запускать не даёт MAIN (components.json → `hideWhileUnconfigured`,
// src/component-visibility.js). До экрана доходит только мост, уже поставленный нашим
// установщиком (квитанция): на его карточке живут «уже установлено» и «Удалить». Для
// него карточка и говорит правду — бейдж «не настроен» и подпись ниже. Заполнил адрес в
// config.json — компонент вернулся в выбор, бейдж и подпись пропали сами.
function configValueByPath(pathStr) {
  return String(pathStr || '').split('.').reduce(
    (obj, key) => (obj && typeof obj === 'object' ? obj[key] : undefined),
    STATE.config || {}
  );
}

function componentUnconfigured(c) {
  if (!c || !c.needsConfig) return false;
  const v = configValueByPath(c.needsConfig);
  if (Array.isArray(v)) return v.length === 0;
  return String(v == null ? '' : v).trim() === '';
}

// Текст предупреждения. Фолбэк на случай, если `needsConfigNote` забыли: молчать
// нельзя — именно молчание и было дефектом.
function unconfiguredNoteText(c) {
  return (c && c.needsConfigNote) ||
    'Адрес сервиса для этого компонента в сборке не заполнен — он установится, но работать не начнёт.';
}

function renderCard(rawComp) {
  const c = localizeComponent(rawComp);
  const checked = STATE.selected[c.id];
  const det = (STATE.detected && STATE.detected[c.id]) || null;
  const installed = !!(det && det.installed);
  const updateAvail = !!(det && det.updateAvailable);
  const el = document.createElement('div');
  el.className = 'card' + (checked ? ' checked' : '') + (installed ? ' installed' : '');
  el.dataset.id = c.id;   // якорь для GUI-автотестов (test/e2e-gui.js); в UI не виден
  const reqNames = (c.requires || []).map((r) => {
    const dep = STATE.byId[r];
    return dep ? localizeComponent(dep).name : null;
  }).filter(Boolean);
  const installedLabel = tUi('badges.installed', null, 'уже установлено');
  const okBadge = installed
    ? `<span class="badge ok">✓ ${escapeHtml(installedLabel)}${det.detectedVersion ? ' · ' + escapeHtml(det.detectedVersion) : ''}</span>`
    : '';
  const updBadge = updateAvail ? `<span class="badge upd">${escapeHtml(tUi('badges.update', null, 'обновление доступно'))}</span>` : '';
  const recBadge = c.recommended ? `<span class="badge rec">${escapeHtml(tUi('badges.recommended', null, 'рекомендуется'))}</span>` : '';
  // Сервис для компонента в этой сборке не прописан — говорим об этом на самой карточке,
  // до выбора, а не в логе после того, как человек отдал права администратора.
  // Стили инлайновые (жёлтый, как у бейджа «админ») — новых классов в styles.css не заводим.
  const unconf = componentUnconfigured(c);
  const unconfBadge = unconf
    ? `<span class="badge" style="color:var(--h-yellow);border-color:rgba(245,213,71,.3)">не настроен</span>`
    : '';
  const unconfNote = unconf
    ? `<div class="card-desc" style="margin-top:4px;color:var(--h-yellow)">⚠ ${escapeHtml(unconfiguredNoteText(c))}</div>`
    : '';
  const onlineLabel = tUi('badges.online', null, 'онлайн');
  const adminLabel = tUi('badges.admin', null, 'админ');
  const reqLabel = reqNames.length
    ? tUi('badges.requires', { list: reqNames.join(', ') }, `требует: ${reqNames.join(', ')}`)
    : '';
  el.innerHTML = `
    <div class="checkbox">${CHECK_SVG}</div>
    <div class="card-body">
      <div class="card-name">
        ${escapeHtml(c.name)}
        ${recBadge}
        ${c.why ? `<span class="info" tabindex="0" role="button" aria-label="Что это?">?<span class="tip">${escapeHtml(c.why || c.desc)}</span></span>` : ''}
        ${sizeBadgeHtml(c)}
        ${c.online ? `<span class="badge online" title="Скачивается онлайн во время установки">${escapeHtml(onlineLabel)}</span>` : ''}
        ${c.needsAdmin ? `<span class="badge admin">${escapeHtml(adminLabel)}</span>` : ''}
        ${unconfBadge}
        ${reqNames.length ? `<span class="badge dep">${escapeHtml(reqLabel)}</span>` : ''}
        ${okBadge}
        ${updBadge}
      </div>
      <div class="card-desc">${escapeHtml(c.desc)}</div>
      ${c.brief ? `<div class="card-brief">${escapeHtml(c.brief)}</div>` : ''}
      ${unconfNote}
      ${checked ? renderComponentOptions(c) : ''}
      ${installed ? renderInstalledActions(c) : ''}
    </div>`;
  el.addEventListener('click', () => toggle(c.id));
  wireComponentOptions(el, c);
  if (installed) wireInstalledActions(el, c);
  // Клик по «?» показывает подсказку и НЕ должен переключать карточку.
  const info = el.querySelector('.info');
  if (info) {
    info.addEventListener('pointerdown', (e) => e.stopPropagation());
    info.addEventListener('click', (e) => e.stopPropagation());
    // У нижней кромки скролл-зоны пузырь снизу обрезается — переворачиваем вверх.
    const flip = () => {
      const sc = document.querySelector('#view-select .scroll');
      const bounds = sc ? sc.getBoundingClientRect() : { bottom: window.innerHeight };
      info.classList.toggle('tip-up', info.getBoundingClientRect().bottom + 150 > bounds.bottom);
    };
    info.addEventListener('mouseenter', flip);
    info.addEventListener('focus', flip);
  }
  return el;
}

// Галочки-опции внутри карточки (components.json → options[]). Показываем их ТОЛЬКО
// у выбранного компонента: у снятой карточки опция ничего не значит и лишь путает.
// Стили инлайновые — новых классов в styles.css эта фича не заводит.
function renderComponentOptions(c) {
  const opts = c.options || [];
  if (!opts.length) return '';
  return `<div class="comp-options" data-id="${escapeHtml(c.id)}">` + opts.map((o) => `
      <label style="display:flex;align-items:flex-start;gap:7px;margin-top:6px;font-size:12px;color:var(--text-muted);cursor:pointer">
        <input type="checkbox" data-opt="${escapeHtml(o.id)}" ${optionOn(c.id, o.id) ? 'checked' : ''}
               style="width:13px;height:13px;flex:0 0 auto;margin-top:2px;accent-color:var(--h-primary);cursor:pointer" />
        <span>${escapeHtml(o.label || o.id)}${o.hint ? `<br><span style="opacity:.8">${escapeHtml(o.hint)}</span>` : ''}</span>
      </label>`).join('') + '</div>';
}

// Клик по опции НЕ должен снимать саму карточку (иначе галочка «разрешить» выключала бы
// компонент). Состояние пишем без перерендера — чекбокс не теряет фокус.
function wireComponentOptions(el, c) {
  const row = el.querySelector('.comp-options');
  if (!row) return;
  ['pointerdown', 'click'].forEach((ev) => row.addEventListener(ev, (e) => e.stopPropagation()));
  row.querySelectorAll('input[data-opt]').forEach((cb) =>
    cb.addEventListener('change', (e) => {
      e.stopPropagation();
      STATE.options[optKey(c.id, cb.dataset.opt)] = cb.checked;
    })
  );
}

// Ряд действий для УЖЕ установленного компонента: доустановка (аддитивно, по умолчанию),
// «Переустановить начисто» (форс) и «Удалить» (для самодостаточных артефактов).
function renderInstalledActions(c) {
  const isConfig = c.id === 'config';
  // P0-4: «Удалить» — ТОЛЬКО для компонентов с квитанцией установки (installer-owned),
  // а не для всего, что просто «обнаружено на диске» (могло быть поставлено не нами).
  const det = (STATE.detected && STATE.detected[c.id]) || null;
  const removable = REMOVABLE.has(c.id) && !!(det && det.receipted);
  const repairOn = !!STATE.repair[c.id];
  if (STATE.lang && STATE.lang !== 'ru') {
    const noteText = isConfig
      ? tUi('select.additive_note', null, 'Additive update adds only missing files — your skills and settings in ~/.claude stay untouched.')
      : '';
    const noteHtml = noteText ? `<div class="card-note">${escapeHtml(noteText)}</div>` : '';
    const repairText = repairOn
      ? '✓ ' + tUi('select.reinstall_clean_on', null, 'clean reinstall')
      : tUi('select.reinstall_clean', null, 'Clean reinstall');
    const removeText = tUi('select.remove_btn', null, 'Remove');
    return `<div class="installed-actions" data-id="${escapeHtml(c.id)}">
      ${noteHtml}
      <button type="button" class="linkbtn act-repair${repairOn ? ' on' : ''}">${escapeHtml(repairText)}</button>
      ${removable ? `<button type="button" class="linkbtn act-uninstall">${escapeHtml(removeText)}</button>` : ''}
      <span class="installed-status"></span>
    </div>`;
  }
  const note = isConfig
    ? `<div class="card-note">Доустановка добавит только НЕДОСТАЮЩЕЕ — твои скиллы и настройки в ~/.claude не тронет.</div>`
    : '';
  return `<div class="installed-actions" data-id="${escapeHtml(c.id)}">
      ${note}
      <button type="button" class="linkbtn act-repair${repairOn ? ' on' : ''}">${repairOn ? '✓ переустановить начисто' : 'Переустановить начисто'}</button>
      ${removable ? `<button type="button" class="linkbtn act-uninstall">Удалить</button>` : ''}
      <span class="installed-status"></span>
    </div>`;
}

function wireInstalledActions(el, c) {
  const row = el.querySelector('.installed-actions');
  if (!row) return;
  // Клики внутри ряда не должны переключать саму карточку.
  ['pointerdown', 'click'].forEach((ev) => row.addEventListener(ev, (e) => e.stopPropagation()));
  const rep = row.querySelector('.act-repair');
  if (rep) rep.addEventListener('click', (e) => {
    e.stopPropagation();
    const turningOn = !STATE.repair[c.id];
    // P0-1: перезапись ~/.claude свежей базой требует ЯВНОГО отдельного подтверждения.
    // Без него main всё равно не даст clean-install (авторитетная детекция + флаг).
    if (turningOn && c.id === 'config') {
      const yes = window.confirm(
        'Переустановить конфиг начисто?\n\n' +
        'Общая база ~/.claude будет перезаписана свежей версией. Перед началом будет сделана ' +
        'полная резервная копия ~/.claude, а ключи, память и история сессий будут сохранены ' +
        'и возвращены. Твои собственные скиллы и правки общих файлов при этом будут заменены ' +
        'свежей базой.\n\nПродолжить?');
      if (!yes) return;
      STATE.repairConfirmed[c.id] = true;
    }
    STATE.repair[c.id] = turningOn;
    if (!turningOn) STATE.repairConfirmed[c.id] = false;
    // «Переустановить начисто» = форс: выбираем компонент (и его зависимости) на установку.
    if (STATE.repair[c.id]) enableWithDeps(c.id);
    renderGroups();
    refreshDerived();
  });
  const un = row.querySelector('.act-uninstall');
  if (un) un.addEventListener('click', (e) => { e.stopPropagation(); uninstallComponent(c.id, row); });
}

// Деинсталляция одного компонента. Удаляет только артефакты установщика — данные
// пользователя (~/.claude/.credentials*, memory, projects, todos, скиллы) не трогаются.
async function uninstallComponent(id, row) {
  const name = (STATE.byId[id] && STATE.byId[id].name) || id;
  const status = row ? row.querySelector('.installed-status') : null;
  if (!window.confirm(`Удалить «${name}»?\n\nТвои данные и настройки (~/.claude, ключи, память, история) НЕ будут затронуты.`)) return;
  if (status) status.textContent = ' Удаляю…';
  let res;
  try { res = await window.installer.uninstallComponent(id, envForRun()); }
  catch (e) { res = { ok: false, error: String(e) }; }
  if (status) {
    if (res && res.ok) { status.textContent = ' Удалено ✓'; }
    else { status.textContent = ' Не удалось удалить' + ((res && res.error) ? ': ' + res.error : ''); }
  }
  STATE.repair[id] = false;
  STATE.selected[id] = false;
  await detectAndApply(); // пере-детекция: карточка обновит бейджи
}

// A27: «Удалить всё» — есть ли на машине установленные компоненты стека или квитанции.
function anyUninstallablePresent() {
  if (!STATE.detectDone) return false;
  return Object.keys(STATE.detected || {}).some((id) => {
    const d = STATE.detected[id];
    return !!(d && (d.installed || d.receipted));
  });
}

function openUninstallAllModal() {
  const modal = $('#uninstall-all-modal');
  if (!modal) return;
  const cb = $('#uninstall-all-include-claude');
  if (cb) cb.checked = false;
  const st = $('#uninstall-all-status');
  if (st) st.textContent = '';
  const confirmBtn = $('#uninstall-all-confirm');
  if (confirmBtn) { confirmBtn.disabled = false; confirmBtn.textContent = 'Удалить выбранное'; }
  modal.classList.remove('hidden');
}

function closeUninstallAllModal() {
  const modal = $('#uninstall-all-modal');
  if (modal) modal.classList.add('hidden');
}

async function runUninstallAll() {
  const cb = $('#uninstall-all-include-claude');
  const includeClaude = !!(cb && cb.checked);
  const st = $('#uninstall-all-status');
  const confirmBtn = $('#uninstall-all-confirm');
  if (confirmBtn) { confirmBtn.disabled = true; confirmBtn.textContent = 'Удаляю…'; }
  if (st) {
    st.textContent = includeClaude
      ? 'Создаю резервную копию секретов ~/.claude и удаляю компоненты…'
      : 'Удаляю управляемые компоненты установщика…';
  }
  let res;
  try {
    res = await window.installer.uninstallAll({ includeClaude, env: envForRun() });
  } catch (e) {
    res = { ok: false, error: String(e) };
  }
  if (res && res.ok) {
    if (st) {
      st.textContent = '✓ Все выбранные компоненты удалены.' +
        (res.backupDir ? ' Резервная копия секретов сохранена в: ' + res.backupDir : '');
    }
    Object.keys(STATE.repair || {}).forEach((k) => { STATE.repair[k] = false; });
    await detectAndApply();
    setTimeout(() => closeUninstallAllModal(), 1400);
  } else {
    if (confirmBtn) { confirmBtn.disabled = false; confirmBtn.textContent = 'Удалить выбранное'; }
    if (st) {
      st.textContent = '⚠ Не удалось завершить удаление: ' + ((res && res.error) || 'ошибка');
    }
    await detectAndApply();
  }
}

// Сколько скиллов пака сейчас выбрано (по умолчанию все включены).
function packSelectedCount(p) {
  return (p.skills || []).filter((s) => STATE.selectedSkills[s] !== false).length;
}

function packBadgeText(p) {
  const total = (p.skills || []).length;
  const n = packSelectedCount(p);
  if (STATE.lang && STATE.lang !== 'ru') {
    return n === total
      ? tUi('packs_ui.skills_all', { total }, `${total} skills`)
      : tUi('packs_ui.skills_of', { selected: n, total }, `${n} of ${total} skills`);
  }
  return n === total ? `${total} скиллов` : `${n} из ${total} скиллов`;
}

function renderPacks() {
  const root = $('#packs');
  if (!root) return;
  root.innerHTML = '';
  const chooseLabel = (STATE.lang && STATE.lang !== 'ru')
    ? tUi('packs_ui.choose_skills', null, 'Select skills')
    : 'Выбрать скиллы';
  (STATE.packsData.packs || []).forEach((p) => {
    const checked = STATE.selectedPacks[p.id];
    const pName = (STATE.lang && STATE.lang !== 'ru')
      ? tUi(`pack_items.${p.id}.name`, null, p.name)
      : p.name;
    const pDesc = (STATE.lang && STATE.lang !== 'ru')
      ? tUi(`pack_items.${p.id}.desc`, null, p.desc || '')
      : (p.desc || '');
    const el = document.createElement('div');
    el.className = 'pack-card' + (checked ? ' checked' : '');
    el.innerHTML = `
      <div class="checkbox">${CHECK_SVG}</div>
      <div class="pack-emoji">${p.emoji || ''}</div>
      <div class="pack-body">
        <div class="pack-name">${escapeHtml(pName)} <span class="badge">${escapeHtml(packBadgeText(p))}</span></div>
        <div class="pack-desc">${escapeHtml(pDesc)}</div>
        <button type="button" class="linkbtn pack-skills-toggle">${escapeHtml(chooseLabel)}</button>
      </div>`;
    el.addEventListener('click', () => togglePack(p.id));
    // Раскрытие панели скиллов не должно переключать сам пак.
    const tg = el.querySelector('.pack-skills-toggle');
    tg.addEventListener('pointerdown', (e) => e.stopPropagation());
    tg.addEventListener('click', (e) => {
      e.stopPropagation();
      // Одновременно раскрыт только один пак: открытие другого закрывает прежний.
      STATE.expandedPack = STATE.expandedPack === p.id ? null : p.id;
      renderPacks();
    });
    root.appendChild(el);
    if (STATE.expandedPack === p.id) root.appendChild(renderPackSkills(p, el));
  });
}

// Панель drill-down по скиллам пака — сосед карточки на всю ширину грида.
function renderPackSkills(p, cardEl) {
  const skills = p.skills || [];
  const panel = document.createElement('div');
  panel.className = 'pack-skills';
  panel.innerHTML = `
    <div class="pack-skills-head">
      <span class="pack-skills-count">${packSelectedCount(p)} из ${skills.length} выбрано</span>
      <button type="button" class="linkbtn" data-act="all">Все</button>
      <button type="button" class="linkbtn" data-act="none">Ничего</button>
    </div>
    <div class="pack-skills-grid">
      ${skills.map((s) => `
        <label class="skill-chip">
          <input type="checkbox" data-skill="${s}" ${STATE.selectedSkills[s] !== false ? 'checked' : ''} />
          <span>${s}</span>
        </label>`).join('')}
    </div>`;
  // Обновляем счётчики без полного перерендера — чтобы чекбокс не терял фокус.
  const syncCounts = () => {
    const badge = cardEl.querySelector('.pack-name .badge');
    if (badge) badge.textContent = packBadgeText(p);
    const head = panel.querySelector('.pack-skills-count');
    if (head) head.textContent = `${packSelectedCount(p)} из ${skills.length} выбрано`;
    refreshDerived();
  };
  panel.querySelectorAll('[data-act]').forEach((b) =>
    b.addEventListener('click', () => {
      const on = b.dataset.act === 'all';
      skills.forEach((s) => (STATE.selectedSkills[s] = on));
      panel.querySelectorAll('input[data-skill]').forEach((cb) => (cb.checked = on));
      syncCounts();
    })
  );
  panel.querySelectorAll('input[data-skill]').forEach((cb) =>
    cb.addEventListener('change', () => {
      STATE.selectedSkills[cb.dataset.skill] = cb.checked;
      syncCounts();
    })
  );
  return panel;
}

function togglePack(id) {
  STATE.selectedPacks[id] = !STATE.selectedPacks[id];
  renderPacks();
  refreshDerived();
}

function setAllPacks(on) {
  Object.keys(STATE.selectedPacks).forEach((id) => (STATE.selectedPacks[id] = on));
  renderPacks();
  refreshDerived();
}

// Сколько места нужно под ВЫБРАННОЕ — оценка с запасом, а не прежние «~4 ГБ на всё».
// Берутся те же точные размеры, что в окне «что попадёт на мой ПК» (вес дистрибутива в
// офлайне, размер докачки в lite), и умножаются на DISK_FACTOR: распакованная программа
// больше своего архива, а пока шаг идёт, на диске лежат и архив, и распаковка. Сверху —
// DISK_BASE_BYTES на то, что компоненты тянут сами (браузер для скиллов, кэши, журнал).
// Число — оценка, поэтому на экране оно со знаком «≈» и округлено вверх до 0,5 ГБ.
const DISK_FACTOR = 2.5;
const DISK_BASE_BYTES = 0.5 * 1024 * 1024 * 1024;
function diskNeedGB() {
  const bytes = selectedIds().reduce((sum, id) => sum + componentSizeBytes(STATE.byId[id]), 0);
  if (!(bytes > 0)) return 0;
  const gb = (bytes * DISK_FACTOR + DISK_BASE_BYTES) / (1024 * 1024 * 1024);
  return Math.ceil(gb * 2) / 2;
}
// «на C:» — том, на котором main мерил свободное место (там же профиль, куда всё ставится).
function diskVolumeLabel() {
  const m = /^([A-Za-z]:)/.exec(String(STATE.homeRoot || ''));
  return m ? 'на ' + m[1].toUpperCase() : 'на диске';
}

// Preflight: строка «нужно ≈X ГБ, свободно Y ГБ на C:» под заголовком; при нехватке —
// жёлтое предупреждение (не блокирует установку, но «Установить» переспросит). Зовётся
// из refreshDerived — пересчитывается на каждый клик по галочке.
function renderPreflight() {
  const old = document.getElementById('preflight-warn');
  if (old) old.remove();
  const oldLine = document.getElementById('disk-line');
  if (oldLine) oldLine.remove();
  const need = diskNeedGB();
  // Не смогли измерить или нечего считать — молчим: пугать человека на догадке нельзя.
  if (STATE.freeGB === null || !(need > 0)) return;
  const where = diskVolumeLabel();
  // Где всё окажется — людям нужно знать до старта (выбора диска нет, и «а можно на D:?» спрашивали):
  // программы и настройки идут в профиль на системном диске, а свои проекты хранятся где угодно —
  // Claude Code работает в той папке, которую откроешь.
  const diskNote = 'Всё ставится в твой профиль на этом диске, а свои проекты можно хранить где угодно.';
  const el = document.createElement('div');
  if (STATE.freeGB < need) {
    el.id = 'preflight-warn';
    el.className = 'preflight-warn';
    if (STATE.lang && STATE.lang !== 'ru') {
      el.textContent = tUi('hardware.disk_warning', { needGB: need, freeGB: STATE.freeGB }, `Low disk space: ~${need} GB needed, ${STATE.freeGB} GB free.`);
    } else {
      el.innerHTML = `Места может не хватить: для выбранного нужно ≈${need} ГБ, а свободно всего <b>${STATE.freeGB} ГБ</b> ${where}. ` +
        `Освободи место или сними тяжёлые компоненты (Python-пакеты, Nomad, Cursor) — иначе установка может прерваться. ${diskNote}`;
    }
  } else {
    el.id = 'disk-line';
    el.className = 'disk-line';
    if (STATE.lang && STATE.lang !== 'ru') {
      el.textContent = `${tUi('hardware.disk_required', { needGB: need }, `Required: ~${need} GB`)} · ${tUi('hardware.disk_free', { freeGB: STATE.freeGB }, `Free: ${STATE.freeGB} GB`)}`;
    } else {
      el.textContent = `Понадобится ≈${need} ГБ, свободно ${STATE.freeGB} ГБ ${where}. ${diskNote}`;
    }
  }
  const hero = document.querySelector('#view-select .hero');
  if (hero) hero.insertAdjacentElement('afterend', el);
}

// Жёлтый баннер, если установщик запущен под другим пользователем, чем
// интерактивный (детект в main.js; на Windows пока пусто — см. TODO там).
function renderUserWarning() {
  if (!STATE.userWarning) return;
  if (document.getElementById('userwarn')) return;
  const el = document.createElement('div');
  el.id = 'userwarn';
  el.className = 'preflight-warn'; // переиспользуем жёлтый стиль preflight
  el.innerHTML = '⚠️ ' + escapeHtml(STATE.userWarning);
  const hero = document.querySelector('#view-select .hero');
  if (hero) hero.insertAdjacentElement('afterend', el);
}

// macOS App Translocation / оторванный sibling-vendor (main решает авторитетно —
// vendorBlock.blocked). Жёсткий стоп ДО установки: блокирующее окно (не warning),
// «Установить» гасится (refreshDerived видит STATE.vendorBlocked). Если не заблокировано
// — обычная мягкая подсветка renderVendorWarning (dev / config-pack отсутствует).
function renderVendorBlock() {
  const vb = STATE.vendorBlock || {};
  if (!vb.blocked) { renderVendorWarning(); return; }
  STATE.vendorBlocked = true;
  openModal({
    id: 'vendor-block',
    emoji: '⚠️',
    title: 'Запусти установщик из окна DMG',
    bodyHtml:
      '<p>macOS поставил приложению «карантин» и запускает его из защищённой копии — офлайн-компоненты рядом с ним недоступны, установка заблокирована.</p>' +
      '<p><b>Почему «просто открыть из окна DMG» часто НЕ помогает:</b> если образ уже смонтирован, снятие карантина на него не подействует — образ надо ЗАКРЫТЬ (отмонтировать) и открыть заново. Команда ниже делает всё это сама.</p>' +
      '<ol style="margin:6px 0 6px 18px;line-height:1.55">' +
      // Порядок важен: кнопка живёт ЭТОМ ЖЕ окне, поэтому «закрой окно» не может стоять раньше неё —
      // человек закрывал установщик и оставался без кнопки. Сначала кнопка, закрывать окно — только
      // если она не помогла.
      '<li><b>Проще всего — нажми кнопку ниже</b>, закрывать это окно не нужно: установщик всё сделает сам — найдёт образ, снимет карантин, закроет старые окна образа, откроет свежее и перезапустится из него.<br>' +
      '<button type="button" id="mac-selfheal" class="btn" style="margin-top:8px">Исправить автоматически</button>' +
      '<div id="mac-selfheal-status" style="font-size:12px;opacity:.85;margin-top:6px"></div></li>' +
      '<li><b>Если кнопка не помогла</b> — закрой это окно установщика (перетащил приложение в «Программы» — удали его оттуда), открой <b>Терминал</b> (⌘+Пробел → «Терминал» → Enter) и вставь <b>ОДНОЙ строкой</b>:<br>' +
      '<code style="-webkit-user-select:all;user-select:all;font-size:11px;display:block;margin-top:4px;white-space:normal;word-break:break-all">DMG=$(find ~ -maxdepth 4 -iname &quot;Hamidun-Setup-Mac*.dmg&quot; 2&gt;/dev/null | head -1); echo &quot;Нашёл: $DMG&quot;; for v in /Volumes/Hamidun*; do hdiutil detach &quot;$v&quot; -force 2&gt;/dev/null; done; xattr -dr com.apple.quarantine &quot;$DMG&quot;; open &quot;$DMG&quot;</code>' +
      '<br><span style="font-size:12px;opacity:.82">Она сама найдёт образ (даже если он не в «Загрузках»), ЗАКРОЕТ все ранее открытые окна образа и откроет свежий — это ключевой шаг. Если после «Нашёл:» пусто — файла на маке нет, скачай заново.</span></li>' +
      '<li>В открывшемся <b>свежем</b> окне DMG запусти «Hamidun Setup» двойным кликом. Кнопка «Установить» станет активной.</li>' +
      '</ol>' +
      '<p style="font-size:12px;opacity:.82">Не получилось — пришли боту-помощнику скрин Терминала целиком: @vibecodeguidebot.</p>',
    closeLabel: 'Понятно',
    blocking: true,
  });
  // #8: модалку можно закрыть кнопкой «Понятно» — но «Установить» останется погашенной
  // без единого объяснения (повторный показ зашит только в startInstall, а он не стреляет
  // по disabled-кнопке) → глухой тупик до перезапуска приложения. Рисуем НЕсмываемый
  // баннер с той же командой xattr и кнопкой «Показать инструкцию» (re-open модалки).
  if (!document.getElementById('vendorblock-banner')) {
    const b = document.createElement('div');
    b.id = 'vendorblock-banner';
    b.className = 'preflight-warn';
    b.style.cssText = 'border-color:#e5484d;background:rgba(229,72,77,.08)';
    b.innerHTML = '🛑 Установка заблокирована: macOS запускает приложение из карантинной копии. ' +
      '<button type="button" id="mac-selfheal-banner" class="btn-sm" style="margin:6px 8px 6px 0">Исправить автоматически</button>' +
      '<span id="mac-selfheal-banner-status" style="font-size:12px;opacity:.85"></span><br>' +
      'Если кнопка не помогла — выполни ОДНОЙ строкой и запусти из СВЕЖЕГО окна DMG:<br>' +
      '<code style="-webkit-user-select:all;user-select:all;font-size:11px;display:block;margin-top:4px;white-space:normal;word-break:break-all">DMG=$(find ~ -maxdepth 4 -iname &quot;Hamidun-Setup-Mac*.dmg&quot; 2&gt;/dev/null | head -1); echo &quot;Нашёл: $DMG&quot;; for v in /Volumes/Hamidun*; do hdiutil detach &quot;$v&quot; -force 2&gt;/dev/null; done; xattr -dr com.apple.quarantine &quot;$DMG&quot;; open &quot;$DMG&quot;</code><br>' +
      '<button type="button" id="vendorblock-reopen" class="btn-sm" style="margin-top:6px">Показать инструкцию</button>';
    const hero = document.querySelector('#view-select .hero');
    if (hero) hero.insertAdjacentElement('afterend', b);
    const rb = document.getElementById('vendorblock-reopen');
    if (rb) rb.addEventListener('click', () => renderVendorBlock());
  }
  bindMacSelfHeal('mac-selfheal', 'mac-selfheal-status');
  bindMacSelfHeal('mac-selfheal-banner', 'mac-selfheal-banner-status');
  showPrevSelfHealFailure('mac-selfheal-status', 'mac-selfheal-banner-status');
}

// Если прошлая починка провалилась УЖЕ ПОСЛЕ нашего выхода, человек до сих пор
// не узнавал об этом ничего: окно исчезало, а новое не появлялось. Помощник
// оставляет крошку — показываем её причину при следующем запуске.
// Текст держим в модуле: крошка читается ОДИН раз (чтение её и удаляет), а модалку
// можно переоткрыть кнопкой «Показать инструкцию» — раньше сообщение при этом
// исчезало навсегда.
let PREV_SELFHEAL_TEXT = '';

// Читаем крошку ПРИ СТАРТЕ, а не внутри отрисовки блокирующей модалки. Раньше её
// читали только в сеансе, который сам заблокирован, — значит отказ мог пролежать
// на диске неделями и всплыть уже с другим, свежескачанным образом.
async function loadPrevSelfHealFailure() {
  if (!window.installer || !window.installer.macSelfHealStatus) return;
  let st = '';
  try { st = ((await window.installer.macSelfHealStatus()) || {}).status || ''; } catch (e) { return; }
  if (!st || st === 'ok' || st === 'started') return;
  PREV_SELFHEAL_TEXT = st === 'mount-failed'
    ? 'Прошлая попытка починки не смогла открыть образ — возможно, файл повреждён. Скачай установщик заново или выполни команду ниже в Терминале.'
    : st === 'verify-failed'
      ? 'Прошлая попытка починки остановилась: приложение в образе не прошло проверку подписи, поэтому я его не запускал. Скачай установщик заново с официальной страницы — команда ниже для этого случая не нужна.'
      : st === 'relaunch-not-seen'
        ? 'Прошлая попытка починки открыла образ, но установщик из него не запустился. Открой приложение из окна образа вручную или выполни команду ниже в Терминале.'
        : 'Прошлая попытка починки не смогла перезапустить установщик. Выполни команду ниже в Терминале.';
}

function showPrevSelfHealFailure(...statusIds) {
  if (!PREV_SELFHEAL_TEXT) return;
  for (const id of statusIds) {
    const el = document.getElementById(id);
    if (el) el.textContent = PREV_SELFHEAL_TEXT;
  }
}

// Кнопка «Исправить автоматически»: установщик сам снимает карантин с образа,
// перемонтирует его и перезапускается из свежего тома. Просить человека копировать
// команду в Терминал — плохой путь: живой случай показал, что там ошибаются (образ
// лежал не в «Загрузках», команда падала, и человек упирался в тупик).
// Защёлка самолечения. Кнопок ДВЕ (в модалке и в несмываемом баннере), и раньше,
// пока шла первая попытка, со второй кнопки можно было запустить починку ещё раз —
// а вторая попытка force-отцепляет том, с которого уже стартует новый установщик.
// Флаг общий на модуль: пока вызов идёт, повторный клик с ЛЮБОЙ кнопки невозможен.
// disabled на кнопках — только видимая часть; сама защита — этот флаг.
let SELF_HEAL_BUSY = false;
// Обе кнопки разом: блокируем и показываем, что починка уже идёт.
function setSelfHealButtonsBusy(busy) {
  ['mac-selfheal', 'mac-selfheal-banner'].forEach((bid) => {
    const b = document.getElementById(bid);
    if (!b) return;
    b.disabled = busy;
    if (busy) {
      if (!b.dataset.idleLabel) b.dataset.idleLabel = b.textContent;
      b.textContent = 'Чиню…';
    } else if (b.dataset.idleLabel) {
      b.textContent = b.dataset.idleLabel;
    }
  });
}
function bindMacSelfHeal(btnId, statusId) {
  const btn = document.getElementById(btnId);
  if (!btn || btn.dataset.bound === '1') return;
  btn.dataset.bound = '1';
  btn.addEventListener('click', async () => {
    if (SELF_HEAL_BUSY) return; // починка уже идёт — второй запуск невозможен
    SELF_HEAL_BUSY = true;
    const st = document.getElementById(statusId);
    const say = (s) => { if (st) st.textContent = s; };
    setSelfHealButtonsBusy(true);
    say('Ищу образ, проверяю подпись и снимаю карантин…');
    let res = null;
    try { res = await window.installer.macSelfHeal(); } catch (e) { res = { ok: false, error: String(e) }; }
    if (res && res.ok) {
      // Защёлку НЕ отпускаем: приложение сейчас перезапустится из свежего тома,
      // и повторная починка в этот момент отцепила бы том у него из-под ног.
      // Говорим ровно то, что уже произошло. Раньше здесь было «открыл свежее
      // окно образа и запускаю установщик оттуда» — заведомо неверно: остальное
      // делается уже после нашего выхода, и если у помощника не выйдет, человек
      // увидит только исчезнувшее окно. Поэтому и команда для Терминала остаётся
      // на экране: она — запасной путь, а не признак ошибки.
      say('Карантин снят. Сейчас закрою это окно — через несколько секунд установщик '
        + 'откроется заново из свежего образа. Если этого не произошло за полминуты, '
        + 'выполни команду ниже в Терминале.');
      // Выход НЕ отсюда: таймер в окне умирает вместе с окном, а модалка прямо
      // просит его закрыть. Закрытие окна человеком отменяло выход, процесс
      // оставался жив и держал замок единственного экземпляра — свежий установщик
      // закрывался сам, и человек оставался ни с чем. Теперь выход инициирует
      // главный процесс, и закрыть окно можно когда угодно.
      return;
    }
    SELF_HEAL_BUSY = false;
    setSelfHealButtonsBusy(false);
    const why = (res && res.error) || 'неизвестно';
    if (why === 'dmg-not-found') {
      say('Не нашёл файл образа (Hamidun-Setup-Mac.dmg) — похоже, он удалён. Скачай установщик заново.');
    } else if (why === 'verify-failed') {
      // Образ с нашим именем нашёлся, но приложение в нём подписано не так, как этот установщик:
      // карантин с него НЕ снят, ничего не отцеплено и не запущено. Команду из Терминала здесь не
      // советуем — она сняла бы карантин именно с такого файла.
      say('Нашёл образ, но подпись приложения внутри не совпала с подписью этого установщика — я не стал его запускать и ничего не менял. Скачай установщик заново с официальной страницы. Если файл точно оттуда, а сообщение повторяется, напиши боту-помощнику @vibecodeguidebot.');
    } else if (why === 'busy') {
      say('Проверка образа уже идёт — подожди несколько секунд и нажми ещё раз.');
    } else if (why === 'identity-unknown' || why === 'preflight-failed') {
      say('Не смог проверить подпись запущенного установщика, поэтому автоматическое исправление отключено — ничего не менял. Выполни команду ниже в Терминале.');
    } else if (why === 'quarantine-not-cleared') {
      say('Автоматически не вышло (quarantine-not-cleared): не удалось снять атрибут карантина с образа. Закрой окно и выполни команду ниже в Терминале.');
    } else if (why === 'helper-failed') {
      say('Автоматически не вышло (helper-failed): не удалось запустить фоновый процесс обновления образа. Закрой окно и выполни команду ниже в Терминале.');
    } else if (why === 'volume-not-ready' || why === 'open-failed') {
      say('Образ не открылся сам. Выполни команду ниже в Терминале — она делает то же самое.');
    } else {
      say('Автоматически не вышло (' + why + '). Выполни команду ниже в Терминале.');
    }
  });
}

// На macOS офлайн-ресурсы (vendor) лежат в dmg РЯДОМ с приложением. Если .app
// перетащили в /Applications и запустили без dmg — vendor не найден: жёсткое
// предупреждение запускать из окна установщика (иначе офлайн-установка не сработает).
function renderVendorWarning() {
  if (STATE.vendorAvailable) return;
  if (STATE.platform !== 'darwin') return;
  if (document.getElementById('vendorwarn')) return;
  const el = document.createElement('div');
  el.id = 'vendorwarn';
  el.className = 'preflight-warn';
  // Текст ОБЯЗАН быть верным для ОБОИХ изданий. «офлайн-файлы» звучало как речь про
  // офлайн-издание, и лёгкое (стриминговое) издание выглядело так, будто плашка не про
  // него — хотя рядом с .app на томе dmg у него тоже лежит нужное (uv, курс,
  // checksums.json), и перетаскивание в «Программы» отрывает именно это.
  el.innerHTML = '⚠️ Запусти установщик из окна, которое открылось при монтировании DMG ' +
    '(двойным кликом по «Hamidun Setup» там), а не из «Программы». Иначе файлы, ' +
    'лежащие рядом с приложением в этом окне, не подхватятся и установка может не пройти.';
  const hero = document.querySelector('#view-select .hero');
  if (hero) hero.insertAdjacentElement('afterend', el);
}

// ---- модальные окна (блокирующий стоп + инфо-попапы) ----------------
// Универсальное модальное окно поверх всего экрана. blocking=true → закрыть можно
// только кнопкой (App-Translocation стоп); иначе — ещё и кликом по затемнённому фону.
// title — доверенный литерал; bodyHtml собирается вызывающим (пользовательские
// значения экранируются на его стороне).
function openModal(opts) {
  const id = opts.id;
  if (id && document.getElementById(id)) return null;
  const ov = document.createElement('div');
  if (id) ov.id = id;
  ov.className = 'modal-overlay';
  ov.innerHTML =
    '<div class="modal-card" role="' + (opts.blocking ? 'alertdialog' : 'dialog') + '" aria-modal="true">' +
      (opts.emoji ? '<div class="modal-emoji" aria-hidden="true">' + opts.emoji + '</div>' : '') +
      '<h2 class="modal-title">' + opts.title + '</h2>' +
      '<div class="modal-body">' + opts.bodyHtml + '</div>' +
      '<div class="modal-actions">' +
        '<button type="button" class="btn btn-primary modal-close">' +
          escapeHtml(opts.closeLabel || 'Понятно') + '</button>' +
      '</div>' +
    '</div>';
  document.body.appendChild(ov);
  const close = () => ov.remove();
  const btn = ov.querySelector('.modal-close');
  if (btn) btn.addEventListener('click', close);
  if (!opts.blocking) {
    ov.addEventListener('click', (e) => { if (e.target === ov) close(); });
  }
  return ov;
}

// Task 3 (страх вируса): попап «что попадёт на мой ПК» — реальный список из
// components.json (имя + описание + измеренный размер). Служебные (hidden, напр.
// verify) не показываем. Ничего не выдумываем — только данные конфига.
//
// ПОДПИСЬ ВАЖНЕЕ ЧИСЛА. Заголовок «Что скачается на мой ПК» был верен лишь для
// лёгкого издания: офлайн-установщик не качает НИЧЕГО — всё уже внутри exe. И сама
// цифра — это вес дистрибутива, а не место на диске после установки; человек же читает
// её как «столько займёт». Поэтому и заголовок, и единицу измерения проговариваем
// словами, а не оставляем на догадку (см. componentSizeText).
function showWhatInstalls() {
  const lite = STATE.edition === 'lite';
  const rows = [];
  let unknown = 0;
  (STATE.groups || []).forEach((g) => {
    (g.components || []).forEach((c) => {
      if (!c || c.hidden) return;
      const sizeText = componentSizeText(c);
      if (!sizeText) unknown++;
      const size = sizeText ? ' <span class="wi-size">' + escapeHtml(sizeText) + '</span>' : '';
      // То же предупреждение, что и на карточке: в этом окне человек читает описание
      // компонента отдельно от карточки, и обещание «стабильный адрес» без оговорки
      // здесь было бы ровно таким же молчанием.
      const unconf = componentUnconfigured(c)
        ? '<div class="wi-desc" style="color:var(--h-yellow)">⚠ ' + escapeHtml(unconfiguredNoteText(c)) + '</div>'
        : '';
      rows.push(
        '<li><div class="wi-name">' + escapeHtml(c.name) + size + '</div>' +
        '<div class="wi-desc">' + escapeHtml(c.desc || '') + '</div>' + unconf + '</li>'
      );
    });
  });
  // Итог по ВЫБРАННЫМ компонентам: в lite — сколько скачается, в офлайн — сколько
  // весит внутри установщика (там же объясняем, почему сам файл установщика меньше
  // суммы: внутри всё сжато).
  const dlBytes = downloadTotalBytes();
  const bundledBytes = bundledTotalBytes();
  let totalLead = '';
  if (dlBytes > 0) {
    totalLead = '<p class="wi-lead"><b>Скачается: ~' + escapeHtml(fmtBytesRu(dlBytes)) + '</b> — лёгкая ' +
      'версия докачивает выбранные компоненты с сервера во время установки (с проверкой целостности).</p>';
  } else if (bundledBytes > 0) {
    totalLead = '<p class="wi-lead"><b>Внутри установщика: ~' + escapeHtml(fmtBytesRu(bundledBytes)) + '</b> — ' +
      'выбранные компоненты уже лежат в файле, который ты скачал, и качать их из интернета не нужно. ' +
      'Сам файл установщика меньше этой суммы: внутри всё сжато.</p>';
  }
  const unit = lite
    ? 'Цифра рядом с пунктом — сколько он весит при загрузке.'
    : 'Цифра рядом с пунктом — вес самого дистрибутива внутри установщика.';
  // Пустое место вместо числа объясняем прямо: не знаем — не пишем. Придуманная
  // цифра в этом окне вреднее отсутствующей.
  const unknownNote = unknown ? ' Там, где цифры нет, мы её заранее не знаем — и не придумываем.' : '';
  const body =
    '<p class="wi-lead">Ставится только то, что ты выбрал. Основное — офлайн из самого ' +
    'установщика; компоненты с пометкой «онлайн» докачиваются с официальных источников ' +
    'с проверкой целостности.</p>' +
    '<p class="wi-lead">' + unit + ' После установки программа занимает на диске больше: ' +
    'установщик распаковывается.' + unknownNote + '</p>' + totalLead +
    '<ul class="wi-list">' + rows.join('') + '</ul>';
  openModal({
    id: 'what-installs',
    emoji: '📦',
    title: lite ? 'Что скачается на мой ПК' : 'Что попадёт на мой ПК',
    bodyHtml: body,
    closeLabel: 'Закрыть',
    blocking: false,
  });
}

// Task 4: памятка «Что дальше» (START-HERE.html) — общий вход для кнопки на экране
// выбора, прогресса и финиша. Вшита в ресурсы; на финише копируется на рабочий стол.
// Копию кэшируем в STATE.startHerePath только при успехе; при неудаче открываем
// вшитую из ресурсов. Повторный клик во время открытия игнорируем (memoBusy).
async function openStartHereMemo() {
  const fin = (STATE.config && STATE.config.finish) || {};
  const startHtmlRel = fin.startHtmlRelPath || '';
  if (!startHtmlRel) return false;
  const isWin = STATE.platform === 'win32';
  const sep = isWin ? '\\' : '/';
  const startRel = isWin ? startHtmlRel.replace(/\//g, '\\') : startHtmlRel.replace(/\\/g, '/');
  const resPath = STATE.resourcesRoot ? STATE.resourcesRoot + sep + startRel : '';
  if (STATE.memoBusy) return false;
  STATE.memoBusy = true;
  try {
    let dest = STATE.startHerePath || '';
    if (!dest) {
      try {
        const r = await window.installer.saveStartHere();
        if (r && r.ok && r.dest) { dest = r.dest; STATE.startHerePath = r.dest; }
      } catch (e) { /* копия на стол не удалась — откроем вшитую */ }
    }
    const target = dest || resPath;
    if (target) {
      const r = await window.installer.openPath(target);
      if (r && r.ok) return true;
      if (target === STATE.startHerePath) STATE.startHerePath = '';
    }
    if (resPath && resPath !== target) {
      const r2 = await window.installer.openPath(resPath);
      return !!(r2 && r2.ok);
    }
    return false;
  } finally {
    STATE.memoBusy = false;
  }
}

// Тихая копия памятки на рабочий стол (без открытия чего-либо). На финише зовётся
// вместо прежнего авто-открытия браузера: артефакт «Что дальше — Hamidun.html» на
// столе остаётся, а браузер больше не выскакивает сам. Результат кэшируем как в
// openStartHereMemo; неудача не критична — вшитая копия всегда на месте.
async function saveStartHereQuiet() {
  if (STATE.startHerePath) return;
  try {
    const r = await window.installer.saveStartHere();
    if (r && r.ok && r.dest) STATE.startHerePath = r.dest;
  } catch (e) { /* копия на стол не удалась — не мешаем финишу */ }
}

// ---- встроенный просмотр памятки «Что дальше» (в окне установщика) ----------
// Раньше на финише памятка АВТОМАТИЧЕСКИ открывалась во внешнем браузере — у части
// людей дефолтный браузер стартует «с нуля» (холодный запуск с онбордингом), это
// раздражает и выглядит, будто установщик запускает что-то постороннее. Теперь
// памятка читается прямо здесь, в оверлее; браузер — только по явной кнопке.
// Памятка — статичный документ: <script> вырезаем целиком (его checklist-интерактив
// в оверлее не нужен, а CSP окна всё равно не дала бы ему исполниться).
function stripMemoScripts(html) {
  return String(html)
    .replace(/<script\b[^>]*>[\s\S]*?<\/script\s*>/gi, '')
    .replace(/<script\b[^>]*>/gi, ''); // незакрытый хвостовой <script …> тоже гасим
}

// CSS памятки писан для отдельного документа (:root / body / html). Внутри Shadow DOM
// эти селекторы не матчатся НИЧЕМУ — пропали бы все CSS-переменные (весь цвет памятки
// на var(--…)) и базовая типографика. Переписываем на :host / .memo-doc (обёртка).
function adaptMemoCss(css) {
  return String(css)
    .replace(/:root(\[data-theme="[a-z]+"\])/g, ':host($1), .memo-doc$1').replace(/:root\b/g, ':host')
    .replace(/(^|[\s,{}])body\b/g, '$1.memo-doc')
    .replace(/(^|[\s,{}])html\b/g, '$1.memo-doc');
}

// Оверлей с памяткой поверх текущего экрана: заголовок, «Открыть в браузере»,
// крестик/Esc, прокрутка. Контент — в Shadow DOM, чтобы стили памятки и установщика
// не подрались. Содержимое отдаёт main (read-start-here, путь считает сам).
async function showStartHereInline() {
  if (document.getElementById('memo-overlay')) return; // уже открыта
  const fin = (STATE.config && STATE.config.finish) || {};
  if (!fin.startHtmlRelPath) return; // памятки в этой сборке нет — кнопки и не рисуем

  const ov = document.createElement('div');
  ov.id = 'memo-overlay';
  ov.className = 'modal-overlay memo-overlay';
  ov.innerHTML =
    '<div class="memo-card" role="dialog" aria-modal="true" aria-label="Памятка «Что дальше»">' +
      '<div class="memo-head">' +
        '<div class="memo-title">📌 Что дальше — памятка</div>' +
        '<button type="button" id="memo-ext" class="btn-sm">Открыть в браузере</button>' +
        '<button type="button" id="memo-close" class="memo-close" aria-label="Закрыть" title="Закрыть (Esc)">✕</button>' +
      '</div>' +
      '<div class="memo-body"><div id="memo-host"></div></div>' +
    '</div>';
  document.body.appendChild(ov);
  const onKey = (e) => { if (e.key === 'Escape') close(); };
  const close = () => { document.removeEventListener('keydown', onKey); ov.remove(); };
  document.addEventListener('keydown', onKey);
  ov.addEventListener('click', (e) => { if (e.target === ov) close(); });
  ov.querySelector('#memo-close').addEventListener('click', close);
  // «Открыть в браузере» — прежний путь целиком: копия на стол + системное открытие.
  ov.querySelector('#memo-ext').addEventListener('click', () => openStartHereMemo());

  const sh = ov.querySelector('#memo-host').attachShadow({ mode: 'open' });
  const fallback = (msg) => {
    // Честный отказ БЕЗ innerHTML с текстом ошибки (textContent) + путь наружу.
    sh.textContent = '';
    const box = document.createElement('div');
    box.className = 'memo-fallback';
    box.style.cssText = 'padding:28px 22px;font-size:14.5px;line-height:1.6';
    const p1 = document.createElement('p');
    p1.textContent = 'Не получилось показать памятку в этом окне' + (msg ? ' (' + msg + ')' : '') + '.';
    const p2 = document.createElement('p');
    p2.style.marginTop = '8px';
    p2.textContent = 'Нажми «Открыть в браузере» вверху — это та же памятка.';
    box.appendChild(p1); box.appendChild(p2);
    sh.appendChild(box);
  };

  let res = null;
  try { res = await window.installer.readStartHere(); } catch (e) { res = { ok: false, error: e.message }; }
  if (!res || !res.ok || !res.html) { fallback((res && res.error) || 'нет данных'); return; }

  const doc = new DOMParser().parseFromString(stripMemoScripts(res.html), 'text/html');
  const wrap = document.createElement('div');
  wrap.className = 'memo-doc';
  // Стили памятки: и из <head>, и из <body> (сейчас они в body) — адаптируем под shadow.
  Array.from(doc.querySelectorAll('style')).forEach((st) => { st.textContent = adaptMemoCss(st.textContent); });
  Array.from(doc.head.querySelectorAll('style')).forEach((st) => wrap.appendChild(st));
  while (doc.body.firstChild) wrap.appendChild(doc.body.firstChild);
  const base = document.createElement('style');
  base.textContent = ':host{display:block;min-height:100%} .memo-doc{min-height:100%}';
  sh.appendChild(base);
  sh.appendChild(wrap); hmMemoPolish(ov, sh, wrap);   // тема, язык и направление письма — помощник в конце файла

  // Ссылки: дефолтную навигацию давим ВСЕГДА (иначе клик увёл бы само окно установщика
  // с app.js). Якоря скроллим внутри shadow; внешние — через main-IPC openExternal,
  // где уже стоит allowlist схем (web/почта/telegram).
  wrap.addEventListener('click', (e) => {
    const a = e.target && e.target.closest ? e.target.closest('a[href]') : null;
    if (!a) return;
    e.preventDefault();
    const href = a.getAttribute('href') || '';
    if (href.startsWith('#')) {
      const t = href.length > 1 ? sh.getElementById(href.slice(1)) : null;
      if (t && t.scrollIntoView) t.scrollIntoView({ behavior: 'smooth', block: 'start' });
    } else if (href) {
      window.installer.openExternal(href);
    }
  });
}

// Task 4b: заметная плашка помощи на экране прогресса (и финиша — это тот же view). Раньше
// она просила «кинь скриншот» и вела на голую ссылку бота: скриншот до бота доходил не
// всегда, а у застрявшего посреди установки отчёта под рукой не было вовсе (кнопка жила
// только на финише). Теперь «Скопировать отчёт» работает и ВО ВРЕМЯ установки, а ссылка на
// бота несёт тот же payload, что и финишная кнопка: адрес собирается В МОМЕНТ клика
// (botUrlForState), поэтому плашку не нужно перерисовывать после каждого сбоя.
function renderProgressBotBanner() {
  const el = $('#progress-bot-banner');
  if (!el) return;
  const links = (STATE.config && STATE.config.links) || {};
  const botBase = links.bot || '';
  if (!botBase) return; // нет бота в конфиге — плашку не показываем
  if (STATE.lang && STATE.lang !== 'ru') {
    const bannerTxt = tUi('progress.bot_banner_text', null, 'Need help? Copy the diagnostic report and send it to the support bot — it will guide you step by step.');
    const copyLbl = tUi('actions.copy_support_report', null, 'Copy report');
    const botLbl = tUi('progress.ask_bot_btn', null, 'Message support bot');
    el.innerHTML =
      '<span class="progress-bot-ico" aria-hidden="true">💬</span>' +
      '<span class="progress-bot-text">' + escapeHtml(bannerTxt) + ' <span id="pb-report-status" class="progress-bot-status"></span></span>' +
      '<button type="button" class="btn-sm progress-bot-btn" id="pb-report">📋 ' + escapeHtml(copyLbl) + '</button>' +
      '<button type="button" class="btn-sm progress-bot-btn" id="pb-bot">' + escapeHtml(botLbl) + '</button>';
  } else {
    el.innerHTML =
      '<span class="progress-bot-ico" aria-hidden="true">💬</span>' +
      '<span class="progress-bot-text">Не едет? Нажми «Скопировать отчёт» и вставь его в чат с ботом — ' +
      'он увидит, на каком шаге ты застрял, и проведёт за руку. <span id="pb-report-status" class="progress-bot-status"></span></span>' +
      '<button type="button" class="btn-sm progress-bot-btn" id="pb-report">📋 Скопировать отчёт</button>' +
      '<button type="button" class="btn-sm progress-bot-btn" id="pb-bot">Написать боту</button>';
  }
  el.classList.remove('hidden');
  const rb = el.querySelector('#pb-report');
  if (rb) rb.addEventListener('click', () => copySupportReport());
  const bb = el.querySelector('#pb-bot');
  if (bb) bb.addEventListener('click', () => window.installer.openExternal(botUrlForState()));
}

// Байты → человекочитаемо: до ~1 ГБ — «N МБ», дальше — «N,N ГБ». Суммируются ТОЛЬКО
// точные sizeBytes из реестра докачки (рукописный sizeHint для математики не годится).
function fmtBytesRu(bytes) {
  const mb = Number(bytes || 0) / (1024 * 1024);
  if (mb >= 1000) {
    return String(Math.round((mb / 1024) * 10) / 10).replace('.', ',') + ' ГБ';
  }
  return String(Math.max(1, Math.round(mb))) + ' МБ';
}

function fmtBytesUi(bytes) {
  if (!STATE.lang || STATE.lang === 'ru') return fmtBytesRu(bytes);
  const mb = Number(bytes || 0) / (1024 * 1024);
  const isFrOrPtOrEs = STATE.lang === 'fr' || STATE.lang === 'pt' || STATE.lang === 'es';
  const gbUnit = STATE.lang === 'fr' ? 'Go' : (STATE.lang === 'ar' ? 'غيغابايت' : 'GB');
  const mbUnit = STATE.lang === 'fr' ? 'Mo' : (STATE.lang === 'ar' ? 'ميغابايت' : 'MB');
  if (mb >= 1000) {
    const num = String(Math.round((mb / 1024) * 10) / 10);
    return (isFrOrPtOrEs ? num.replace('.', ',') : num) + ' ' + gbUnit;
  }
  return String(Math.max(1, Math.round(mb))) + ' ' + mbUnit;
}

// РАЗМЕР КОМПОНЕНТА — что именно обещает цифра.
//
// Она отвечает на вопрос «сколько весит этот пункт», и ответ зависит от издания:
//   • lite   — точный размер архива докачки (remote-components.json → bootstrap.remoteSizes);
//   • офлайн — вес вшитого дистрибутива (components.json sizeBytes[платформа]; считает
//              его tools/sync-sizes.js по РЕАЛЬНОМУ vendor, руками цифру больше не пишут).
//
// Это НЕ место на диске после установки: распакованная программа занимает заметно
// больше, чем её установщик (git-setup.exe — 62 МБ, установленный Git кратно больше).
// Поэтому единица измерения подписана словами в попапе, а не оставлена на догадку.
//
// ПОЧЕМУ В LITE НЕ ПОКАЗЫВАЕМ ВШИТЫЙ РАЗМЕР: lite везёт лишь малую часть vendor
// (tools/build-lite.js LITE_KEEP_WIN/LITE_KEEP_MAC — uv + курс), и components.json не
// знает, какой именно кусок доехал. Показать там «X МБ внутри установщика» значило бы
// снова угадывать. Нет точного числа для ЭТОГО издания и ЭТОЙ платформы — не показываем
// ничего: выдуманная цифра в окне «что попадёт на мой ПК» страшнее отсутствующей.
function componentSizeBytes(c) {
  if (!c) return 0;
  if (STATE.edition === 'lite') {
    const dl = Number((STATE.remoteSizes || {})[c.id]);
    return dl > 0 ? dl : 0;
  }
  const b = c.sizeBytes && Number(c.sizeBytes[STATE.platform]);
  return b > 0 ? b : 0;
}

// Короткая форма для бейджа на карточке: число + подсказка при наведении. Развёрнуто
// единица объясняется в попапе, но карточка — первый экран, и голое «~222 МБ» человек
// по привычке читает как «столько займёт на диске». Поэтому title говорит прямо.
function sizeBadgeHtml(c) {
  const b = componentSizeBytes(c);
  if (!(b > 0)) return '';
  if (STATE.lang && STATE.lang !== 'ru') {
    const tipEn = STATE.edition === 'lite'
      ? tUi('badges.size_tip_lite', null, 'Downloaded during installation')
      : tUi('badges.size_tip_offline', null, 'Bundled archive size; unpacked size on disk is larger');
    return '<span class="badge" title="' + escapeHtml(tipEn) + '">~' + escapeHtml(fmtBytesUi(b)) + '</span>';
  }
  const tip = STATE.edition === 'lite'
    ? 'Столько скачается с сервера во время установки'
    : 'Вес дистрибутива внутри установщика; на диске после установки будет больше';
  return '<span class="badge" title="' + escapeHtml(tip) + '">~' + escapeHtml(fmtBytesRu(b)) + '</span>';
}

// Приписка про то, чего в установщике НЕТ: модель Handy, Chromium для Playwright,
// Python для Nomad — их тянет сам компонент, и на Windows/macOS это по-разному
// (браузеры на маке вшиты, на Windows докачиваются). Поэтому строка может быть
// платформенной: sizeNote = "текст" | { win32: "...", darwin: "..." }.
function componentSizeNote(c) {
  const n = c && c.sizeNote;
  if (!n) return '';
  if (typeof n === 'string') return n;
  return (typeof n === 'object' && typeof n[STATE.platform] === 'string') ? n[STATE.platform] : '';
}

// Развёрнутая форма для попапа: число + ЧТО оно значит + честная приписка о том,
// что докачивает не установщик, а сам компонент (sizeNote из components.json).
function componentSizeText(c) {
  if (!c) return '';
  const parts = [];
  const b = componentSizeBytes(c);
  if (b > 0) parts.push('~' + fmtBytesRu(b) + (STATE.edition === 'lite' ? ' · скачается' : ' · внутри установщика'));
  const note = componentSizeNote(c);
  if (note) parts.push(note);
  return parts.join(' · ');
}

// Сумма ТОЧНЫХ размеров докачки по ВЫБРАННЫМ remote-компонентам (превью «Скачается:
// ~X»). Только lite-издание: в офлайн всё вшито — качать нечего, превью не показываем.
function downloadTotalBytes() {
  if (STATE.edition !== 'lite') return 0;
  const sizes = STATE.remoteSizes || {};
  return selectedIds().reduce((sum, id) => sum + (Number(sizes[id]) || 0), 0);
}

// Офлайн-издание: сколько байт ВЫБРАННЫЕ компоненты весят внутри самого установщика.
// Нужно ровно для доверия: человек скачал файл на 1,9 ГБ и хочет увидеть, что цифры
// внутри с ним сходятся. Считаем только измеренное — компоненты без числа в сумму не
// попадают (и об этом сказано в попапе), лишь бы не подгонять итог.
function bundledTotalBytes() {
  if (STATE.edition === 'lite') return 0;
  return selectedIds().reduce((sum, id) => sum + componentSizeBytes(STATE.byId[id]), 0);
}

function refreshDerived() {
  // Скрытые компоненты не считаем в сводке — пользователь их не выбирал.
  const n = selectedIds().filter((id) => !(STATE.byId[id] && STATE.byId[id].hidden)).length;
  const np = Object.values(STATE.selectedPacks || {}).filter(Boolean).length;
  const total = (STATE.packsData.packs || []).length;
  // Тематические скиллы из выбранных паков. База (core + некатегоризированные)
  // ставится всегда вместе с «Конфигом» — её в счётчик не мешаем, а без
  // «Конфига» скиллы не ставятся вовсе, поэтому хвост гасим.
  let nSkills = 0;
  (STATE.packsData.packs || []).forEach((p) => {
    if (STATE.selectedPacks[p.id]) nSkills += packSelectedCount(p);
  });
  const skillsPart = STATE.selected['config'] ? ` · тематических скиллов: ${nSkills}` : '';
  // Лёгкое издание: честное превью докачки по ТОЧНЫМ sizeBytes выбранных remote-
  // компонентов (реестр). В офлайн-издании dlBytes=0 — ничего не показываем.
  const dlBytes = downloadTotalBytes();
  const dlPart = dlBytes > 0 ? ` · Скачается: ~${fmtBytesRu(dlBytes)}` : '';
  // Нечего ставить (всё уже стоит) — «Установить» погашена, но есть что проверить и починить:
  // без этой подсказки человек видел глухую серую кнопку и не знал, что делать дальше.
  const repairable = repairAvailable();
  const repairPart = repairable ? ' · ничего не выбрано — можно «Проверить и починить» (установленное не тронем)' : '';
  const summaryEl = $('#summary');
  if (summaryEl) {
    if (STATE.lang && STATE.lang !== 'ru') {
      summaryEl.textContent = tUi('select.summary_details', { components: n, packs: np, totalPacks: total }, `Selected: ${n} components · ${np}/${total} packs`);
    } else {
      summaryEl.textContent = `Выбрано: ${n} компонентов · наборов скиллов: ${np}/${total}${skillsPart}${dlPart}${repairPart}`;
    }
  }
  const btnInstall = $('#btn-install');
  btnInstall.disabled = n === 0 || !STATE.detectDone || !STATE.netProbeDone || !!STATE.vendorBlocked;
  if (STATE.lang && STATE.lang !== 'ru') {
    const baseInstall = tUi('select.btn_install', null, 'Install');
    btnInstall.textContent = dlBytes > 0 ? `${baseInstall} (~${fmtBytesRu(dlBytes)})` : baseInstall;
  } else {
    btnInstall.textContent = dlBytes > 0 ? `Установить · скачается ~${fmtBytesRu(dlBytes)}` : 'Установить';
  }
  const btnRepair = $('#btn-repair');
  if (btnRepair) {
    btnRepair.classList.toggle('hidden', !repairable);
    btnRepair.classList.toggle('primary', repairable);   // когда ставить нечего — это главное действие
  }
  const btnUninstallAll = $('#btn-uninstall-all');
  if (btnUninstallAll) {
    btnUninstallAll.classList.toggle('hidden', !anyUninstallablePresent());
  }

  // Наборы скиллов имеют смысл только если ставится Конфиг — иначе гасим секцию.
  const configOn = !!STATE.selected['config'];
  const pw = $('#packs-wrap');
  if (pw) {
    const catAllowsPacks = !STATE.categoryFilter || STATE.categoryFilter === 'all' || STATE.categoryFilter === 'core';
    pw.classList.toggle('hidden', !catAllowsPacks);
    pw.classList.toggle('disabled', !configOn);
  }
  // Место на диске зависит от выбора — пересчитываем строку на каждый клик.
  renderPreflight();
}

// ---- install flow ---------------------------------------------------

function envForRun() {
  const cfg = STATE.config || {};

  // Skill packs -> which skill dirs to keep / which belong to any pack.
  const core = (STATE.packsData && STATE.packsData.core) || [];
  const allPacks = (STATE.packsData && STATE.packsData.packs) || [];
  const keep = new Set(core);
  const allPackSkills = new Set();
  allPacks.forEach((p) =>
    (p.skills || []).forEach((s) => {
      allPackSkills.add(s);
      // Ставим скилл, только если выбран и пак, и сам скилл внутри пака.
      if (STATE.selectedPacks[p.id] && STATE.selectedSkills[s] !== false) keep.add(s);
    })
  );

  return {
    HM_CONFIG_REPO_URL: cfg.configRepoUrl || '',
    HM_CONFIG_REPO_BRANCH: cfg.configRepoBranch || 'main',
    HM_CLAUDE_EXT_ID: cfg.claudeCodeExtensionId || 'anthropic.claude-code',
    HM_HOME: STATE.homedir || '',
    HM_KEEP_SKILLS: Array.from(keep).join(','),
    HM_ALL_PACK_SKILLS: Array.from(allPackSkills).join(','),
    HM_BRIDGE_ENDPOINT: (cfg.bridge && cfg.bridge.enrollEndpoint) || '',
    HM_BRIDGE_PACDOMAINS: ((cfg.bridge && cfg.bridge.pacDomains) || []).join(','),
    // Список выбранных компонентов (id через запятую). verify печатает "skip"
    // для компонентов, которых тут нет, чтобы снятые не давали ложных крестиков.
    HM_SELECTED: selectedIds().join(','),
    // Аддитивная доустановка конфига — ПОДСКАЗКА для UI-логики. Авторитетное решение
    // принимает MAIN (P0-1): живая детекция ФС, fail-safe → additive; clean только
    // при подтверждённом repair. Renderer это значение переопределить не может.
    HM_ADDITIVE: (STATE.selected['config'] &&
                  STATE.detected['config'] && STATE.detected['config'].installed &&
                  !STATE.repair['config']) ? '1' : '',
    // Компоненты, отмеченные «Переустановить начисто» (форс — игнорировать «installed»).
    HM_REPAIR: Object.keys(STATE.repair || {}).filter((id) => STATE.repair[id]).join(','),
    // P0-1: перезапись ~/.claude отдельно подтверждена диалогом (main требует ОБА флага).
    HM_REPAIR_CONFIRMED: Object.keys(STATE.repairConfirmed || {})
      .filter((id) => STATE.repairConfirmed[id] && STATE.repair[id]).join(','),
    // Опции компонентов (components.json → options[]). Ключи перечислены ЯВНО, а не
    // собраны циклом по данным: каждый обязан быть в allowlist src/install-env.js, и
    // явный список — единственный способ увидеть расхождение тестом, а не в проде.
    // «1» только если И компонент выбран, И галочка стоит.
    HM_HANDY_MIC: (STATE.selected['handy'] && optionOn('handy', 'mic')) ? '1' : ''
  };
}

// Журнал установки. Раньше здесь было `log.textContent += line + '\n'` плюс чтение
// scrollHeight на КАЖДОЙ строке — и это разгоняло приложение до нескольких ядер.
// Живой случай: на Mac процесс съел 523% процессора и перегрел ноутбук.
// Почему так дорого:
//   • `textContent +=` читает ВЕСЬ накопленный текст и записывает заново — то есть
//     пересоздаёт текстовый узел целиком. При 40 000 строках (обычный объём для pip,
//     uv и npm) это мегабайты, скопированные десятки тысяч раз;
//   • чтение scrollHeight — принудительный синхронный пересчёт вёрстки этого же
//     мегабайтного блока, тоже на каждой строке.
// Теперь: кольцо из последних строк + одна перерисовка на кадр. ПОЛНЫЙ журнал
// никуда не девается — главный процесс пишет его в install.log целиком.
const LOG_MAX_LINES = 800;
const LOG_LINES = [];
let LOG_DIRTY = false;

function flushLog() {
  LOG_DIRTY = false;
  const log = $('#log');
  if (!log) return;
  // Прилипание к низу — только если человек и так внизу. Иначе автопрокрутка
  // вырывала бы у него из рук журнал, который он читает.
  const atBottom = (log.scrollHeight - log.scrollTop - log.clientHeight) < 40;
  log.textContent = LOG_LINES.join('\n') + '\n';
  if (atBottom) log.scrollTop = log.scrollHeight;
}

function appendLog(line) {
  const s = String(line == null ? '' : line);
  // Полоски прогресса (pip, uv, curl) перерисовывают строку возвратом каретки.
  // Главный процесс уже режет вывод на ПОЛНЫЕ логические строки (split /\r?\n/),
  // поэтому пришедший сюда \r — это перерисовка ВНУТРИ одной строки: видимым
  // остаётся её последний сегмент.
  // РАНЬШЕ здесь было `LOG_LINES[last] = ...`, то есть замена ПРЕДЫДУЩЕЙ строки —
  // и каждая полоска прогресса стирала стоявшее перед ней сообщение, в том числе
  // строку ошибки. Строка, оканчивающаяся на \r, уничтожала сразу две: предыдущую
  // заменяла пустой. Своя строка — своя запись, чужую не трогаем.
  const parts = s.split('\r');
  let last = parts[parts.length - 1];
  // Хвостовой \r («100%\r») даёт пустой сегмент — берём последний непустой,
  // иначе в журнале появлялись пустые строки вместо содержательных.
  if (last === '' && parts.length > 1) {
    for (let i = parts.length - 2; i >= 0; i--) {
      if (parts[i] !== '') { last = parts[i]; break; }
    }
  }
  LOG_LINES.push(last);
  while (LOG_LINES.length > LOG_MAX_LINES) LOG_LINES.shift();

  if (typeof handleIncomingCopilotLog === 'function') handleIncomingCopilotLog(last);

  if (LOG_DIRTY) return;                 // перерисовка уже запланирована на этот кадр
  LOG_DIRTY = true;
  if (typeof requestAnimationFrame === 'function') requestAnimationFrame(flushLog);
  else setTimeout(flushLog, 16);
}

// Часы на ИДУЩЕМ шаге. Просьба живых пользователей: «он крутит эту штуку и непонятно,
// что-то поломалось или процесс идёт». Настоящих процентов у установочных скриптов нет
// (они не сообщают прогресс), и рисовать выдуманную полосу — врать. Честный минимум:
// показать, СКОЛЬКО этот шаг уже идёт. Стоящие часы = завис, растущие = живой.
// Подпись докачки (там проценты настоящие) не трогаем: она перерисовывается своим
// обработчиком прогресса.
let STEP_TIMER = null;
// Фаза внутри шага ПОСЛЕ конца докачки («Устанавливаю»). Пока фаза пуста, часы
// уступают подписи докачки (там настоящие проценты). Раньше уступали ВСЕГДА по
// признаку «%» в тексте — и после «Скачиваю 100%» замирали навсегда: вся установка
// шла под замершей подписью, ровно то, на что жаловались живые пользователи.
let STEP_CLOCK_PHASE = '';
function setStepClockPhase(phase) { STEP_CLOCK_PHASE = phase || ''; }
function startStepClock(id, baseLabel) {
  stopStepClock();
  const t0 = Date.now();
  const tick = () => {
    const step = document.querySelector(`.step[data-id="${id}"]`);
    if (!step || !step.classList.contains('running')) { stopStepClock(); return; }
    const spans = step.querySelectorAll('span');
    const el = spans.length ? spans[spans.length - 1] : null;
    if (!el) return;
    // Пока докачка рисует НАСТОЯЩИЕ проценты — не мешаем ей. Но когда докачка
    // дошла до конца (фаза установки, см. handleRemoteProgress) — часы снова
    // главные и обязаны тикать до реального завершения шага.
    if (!STEP_CLOCK_PHASE) {
      if (/%/.test(el.textContent || '')) return;
    }
    const s = Math.floor((Date.now() - t0) / 1000);
    const phase = STEP_CLOCK_PHASE ? STEP_CLOCK_PHASE + ', ' : '';
    el.textContent = baseLabel + ' — ' + phase + 'идёт ' + Math.floor(s / 60) + ':' + String(s % 60).padStart(2, '0');
  };
  STEP_TIMER = setInterval(tick, 1000);
}
function stopStepClock() {
  if (STEP_TIMER) { clearInterval(STEP_TIMER); STEP_TIMER = null; }
  STEP_CLOCK_PHASE = '';
}

// Общий прогресс прогона в ПРОЦЕНТАХ. Проценты настоящие — доля пройденных
// компонентов от выбранных; внутри шага скрипты прогресс не сообщают, поэтому там
// идут секунды (startStepClock), а выдуманную полосу мы не рисуем.
function setRunProgress(done, total, currentName, bad, okCount, skippedCount) {
  const box = document.getElementById('run-progress');
  const fill = document.getElementById('run-progress-fill');
  const label = document.getElementById('run-progress-label');
  if (!box || !fill || !label) return;
  box.classList.remove('hidden');
  const pct = window.HMFinishLink.runProgressPct(done, total);
  fill.style.width = pct + '%';
  // «100% · 15 из 15» при двух упавших компонентах — так было, и человек читал это
  // как «всё установилось». В числитель шло ЧИСЛО ОБРАБОТАННЫХ (ok + упавшие +
  // пропущенные), то есть полоса заполнялась одинаково при успехе и при провале.
  // Живой пример: у ученика внизу стояло «Готово: 12 · Ошибок: 2 · Пропущено: 1»,
  // а полоса сверху рапортовала 100% и 15 из 15 — две строки на одном экране
  // противоречили друг другу, и верили верхней.
  // Числитель «установлено» — РЕАЛЬНО прошедшие, а не «всё, кроме упавших». Полосу выше
  // уже чинили от того же обмана, но подпись осталась считать `total − failedN`: на
  // пятнадцати шагах, где третий упал, она объявляла «установлено 14 из 15», хотя встали
  // два, а двенадцать даже не запускались. Пропущенные называем отдельно — они не
  // установлены и не сломаны, и молча приписывать их к любой из двух групп нельзя.
  const failedN = Number(bad) || 0;
  const okN = Number.isFinite(okCount) ? okCount : Math.max(0, (Number(done) || 0) - failedN);
  const skipN = Number(skippedCount) || 0;
  fill.classList.toggle('warn', failedN > 0);
  if (STATE.lang && STATE.lang !== 'ru') {
    const baseEn = failedN > 0 || skipN > 0
      ? `${pct}% · ${okN}/${total} ok`
        + (failedN > 0 ? ` · ${failedN} err` : '')
        + (skipN > 0 ? ` · ${skipN} skip` : '')
      : `${pct}% · ${done}/${total}`;
    label.textContent = currentName ? `${baseEn} · ${currentName}` : baseEn;
    return;
  }
  const base = failedN > 0 || skipN > 0
    ? `${pct}% пройдено · установлено ${okN} из ${total}`
      + (failedN > 0 ? ` · с ошибкой ${failedN}` : '')
      + (skipN > 0 ? ` · пропущено ${skipN}` : '')
    : `${pct}% · ${done} из ${total}`;
  label.textContent = currentName ? `${base} · сейчас: ${currentName}` : base;
}

function setStep(id, status) {
  const step = document.querySelector(`.step[data-id="${id}"]`);
  if (step) step.className = 'step ' + status;
}

// Подменяет текст шага (последний <span>) — для прогресса докачки
// remote-компонента («Скачиваю uv… 45%»), не трогая класс/статус.
function setStepLabel(id, text) {
  const step = document.querySelector(`.step[data-id="${id}"]`);
  if (!step) return;
  const spans = step.querySelectorAll('span');
  if (spans.length) spans[spans.length - 1].textContent = text;
}

let LAST_ENV = null;

function buildSteps(ids) {
  const list = $('#step-list');
  list.innerHTML = '';
  ids.forEach((id) => {
    const li = document.createElement('li');
    li.className = 'step';
    li.dataset.id = id;
    const stepName = (STATE.lang && STATE.lang !== 'ru')
      ? localizeComponent(STATE.byId[id]).name
      : STATE.byId[id].name;
    li.innerHTML = `<span class="dot"></span><span>${escapeHtml(stepName)}</span>`;
    list.appendChild(li);
  });
}

// Does any (transitive) requirement of id sit in the failed/skipped sets?
// Returns the offending dependency id, or null.
// A18: если упал обязательный базовый шаг (git, node, claude), для всех последующих
// рабочих шагов (кроме финальной диагностики verify) он возвращает id упавшего базового шага,
// останавливая конвейер установки и помечая оставшиеся шаги как пропущенные.
function firstBrokenDep(id, badSet) {
  if (id !== 'verify' && STATE.abortedByMandatoryId && STATE.abortedByMandatoryId !== id && badSet && badSet.has(STATE.abortedByMandatoryId)) {
    return STATE.abortedByMandatoryId;
  }
  const reqs = (STATE.byId[id] && STATE.byId[id].requires) || [];
  for (const r of reqs) {
    if (badSet.has(r)) return r;
    const deeper = firstBrokenDep(r, badSet);
    if (deeper) return deeper;
  }
  return null;
}

// ---- ЧЕСТНЫЙ КАСКАД ----
// Раньше зависимый компонент печатал ровно одну строку: «Пропущено: не установлена
// зависимость «VS Code»». Формально правда, но человеку она не даёт НИЧЕГО: он видит
// шесть таких строк подряд и не понимает, что случилось на самом деле, что чинить
// первым и не сломан ли его компьютер. Причина при этом ИЗВЕСТНА — она лежит в
// badWhy, куда её кладёт ветка провала (вид ошибки + человеческое объяснение из
// main). Собираем из этого одно понятное предложение.
//
// badWhy: id → { kind: 'net'|'integrity'|'env'|'fail'|'skip', hint?: строка }
const DEP_WHY_TEXT = {
  net: 'не удалось скачать — оборвалось соединение',
  integrity: 'скачанный файл не прошёл проверку подлинности',
  env: 'не подготовилась защищённая папка загрузки — часто мешает антивирус',
  skip: 'его нет в этой сборке — ставить было нечего',
  fail: 'установка не удалась',
};
function depSkipMessage(id, depId, badWhy) {
  const me = (STATE.byId[id] && STATE.byId[id].name) || id;
  const dep = (STATE.byId[depId] && STATE.byId[depId].name) || depId;
  const why = badWhy && badWhy.get ? badWhy.get(depId) : null;
  const reason = (why && why.hint) || (why && DEP_WHY_TEXT[why.kind]) || DEP_WHY_TEXT.fail;
  return [
    `[~] «${me}» пропущен — он работает только вместе с «${dep}», а «${dep}» не установился (${reason}).`,
    `    Это не отдельная поломка: почини «${dep}» — и «${me}» встанет сам.`,
    `    Как: нажми «Повторить» на шаге «${dep}» (или общую кнопку повтора внизу).`,
  ].join('\n');
}

// Провал ДОКАЧКИ бывает двух РАЗНЫХ природ, а main отдаёт для обеих stage:'fetch':
//   СЕТЬ         — обрыв/таймаут/зеркало не ответило: лечится ретраем;
//   ЦЕЛОСТНОСТЬ  — SHA-256 не совпал, распаковка fail-closed, нет валидного SHA в
//                  реестре, нет сборки для платформы. Это ДЕТЕРМИНИРОВАННО: авто-ретрай
//                  бесполезен (и стоит ещё ~1.5 ГБ трафика), а «проверь интернет»
//                  уводит пользователя не туда — чинить Wi-Fi при подменённом или
//                  устаревшем артефакте бессмысленно, это надо эскалировать.
// Признак: явный stage:'integrity' (если main его отдаёт) ИЛИ маркер в тексте ошибки.
// ТОЛЬКО подмена/расхождение содержимого. Раньше сюда попадали «нет прав администратора»
// и «не удалось создать защищённый кэш» — среда, а не атака: пользователю показывалось
// «Проверка целостности не пройдена» БЕЗ кнопки «Повторить», хотя повтор всё чинит.
// Стадию теперь авторитетно ставит main (stage:'integrity'); регекс — узкий фолбэк.
const INTEGRITY_ERR_RE = /SHA-?256|checksums\.json|не совпал|подмен/i;
function isIntegrityFail(res) {
  if (!res || res.ok) return false;
  if (res.stage === 'integrity') return true;
  if (res.stage !== 'fetch') return false;
  return INTEGRITY_ERR_RE.test(String(res.error || ''));
}
// Сетевой обрыв докачки = stage 'fetch' И НЕ провал целостности/среды.
// Отказ СРЕДЫ (не сеть и не подмена): не удалось подготовить защищённый каталог
// загрузки. Раньше это показывалось как «Сеть оборвалась», и пользователь бесконечно
// жал «Повторить», хотя чинится это запуском от администратора.
function isEnvFail(res) { return !!(res && !res.ok && res.stage === 'env'); }
// main сам распознаёт НЕсетевые провалы докачки («EPERM при публикации распаковки» —
// антивирус держит файл; «HTTP 403» — сервер отказал) и присылает их вид в hintKind.
// Такие — не «Сеть оборвалась»: авто-повтор их не лечит, а совет «проверь интернет»
// уводит не туда. Они идут в ветку с названной причиной (res.hint).
function isNetFail(res) {
  return !!(res && !res.ok && res.stage === 'fetch' && !isIntegrityFail(res) &&
    (!res.hintKind || res.hintKind === 'network'));
}
// Автоматический второй заход — на сетевом обрыве И на «файл держит антивирус» (EPERM при
// публикации распаковки): база повторяла любой нецелостный провал докачки, а после разбора причин
// file-locked остался без повтора, и тот, кому со второго раза обычно везёт, упирался в оранжевый
// шаг и кнопку «Повторить». 403, нехватка места и целостность повтора НЕ получают: результат тот же.
function isAutoRetryFail(res) {
  return isNetFail(res) || !!(res && !res.ok && res.stage === 'fetch' && res.hintKind === 'file-locked');
}

async function runComponents(ids, env) {
  STATE.runActive = true; // inline-«Повторить» на шагах заблокированы до конца прогона
  STATE.abortedByMandatoryId = '';
  const off = window.installer.onLog(({ line }) => {
    // Строки "CHECK ok <ярлык>" / "CHECK fail <ярлык>" от verify-скрипта не
    // сыпем в общий лог — собираем для чеклиста на финальном экране.
    if (line.startsWith('CHECK ')) {
      const m = line.match(/^CHECK (ok|fail|skip)\s+(.*)$/);
      if (m) { STATE.checks.push({ status: m[1], ok: m[1] === 'ok', label: m[2] }); return; }
    }
    if (STATE.repairMode) collectRepairLine(line);   // что напечатал verify — на финиш ремонта
    appendLog(line);
  });
  const failed = [];
  // Два РАЗНЫХ вида пропуска (см. ветки ниже):
  //   depSkipped      — не встала ЗАВИСИМОСТЬ (это проблема: идёт в retry, ломает okAll);
  //   gracefulSkipped — осознанный exit 120 «нечего ставить / не входит в сборку»
  //                     (это НЕ ошибка: не идёт в retry, НЕ ломает okAll, не шлётся в ok:false).
  const depSkipped = [];
  const gracefulSkipped = [];
  // Необязательные компоненты, которые не встали (components.json → optional): жёлтые,
  // идут в повтор, но ok прогона не роняют.
  const softFailed = [];
  // Частично вставшие (код 121): id → объяснение. Кумулятивно, как badEver.
  STATE.partialEver = STATE.partialEver || new Map();
  const bad = new Set();
  // Компоненты, пропущенные В ХОДЕ прогона (dep-провал ИЛИ осознанный exit-120-skip).
  // Их убираем из HM_SELECTED перед verify, иначе verify нарисует по ним красный крест.
  // КУМУЛЯТИВНО через прогоны (живёт в STATE, сбрасывается только новым startInstall):
  // на «Повторить» run1-пропуски (vscode/extension/nomad exit-120) обязаны остаться
  // исключёнными, иначе verify нарисует по ним ложные кресты на уже починенной сборке.
  STATE.installedEver = STATE.installedEver || new Set();
  STATE.skippedEver = STATE.skippedEver || new Set();
  const runtimeSkipped = STATE.skippedEver;
  // НЕРЕШЁННЫЕ проблемы — тоже КУМУЛЯТИВНО (id → 'net' | 'integrity' | 'fail' | 'dep').
  // Inline-«Повторить» на одном шаге запускает прогон ТОЛЬКО из этого id (+verify), и
  // per-прогонные failed/depSkipped после него пусты → финиш рапортовал бы «Готово!
  // Всё установлено», хотя остальные компоненты так и не встали, а кнопки повтора уже
  // нет. Карта переживает прогоны (сбрасывается только новым startInstall) и чистится
  // ровно тогда, когда компонент реально встал или осознанно пропущен.
  STATE.badEver = STATE.badEver || new Map();
  const badEver = STATE.badEver;
  // ПОЧЕМУ компонент оказался в bad — нужно зависимым, чтобы объяснить каскад
  // словами, а не строкой «не установлена зависимость». Кумулятивно, как badEver:
  // inline-«Повторить» одного шага не должен стирать причину, из-за которой
  // зависимые были пропущены в прошлом прогоне.
  STATE.badWhy = STATE.badWhy || new Map();
  const badWhy = STATE.badWhy;
  let ok = 0;
  for (const id of ids) {
    appendLog(`\n=== ${STATE.byId[id].name} ===`);
    // If a dependency failed, skip (don't run) — a cascade of reds would hide the root cause.
    const broken = firstBrokenDep(id, bad);
    if (broken) {
      setStep(id, 'skipped');
      depSkipped.push(id);
      bad.add(id);
      badEver.set(id, 'dep');
      runtimeSkipped.add(id);
      // Причина каскада наследуется: если зависимого пропустят дальше по цепочке,
      // он назовёт КОРНЕВУЮ причину, а не «упала зависимость зависимости».
      badWhy.set(id, badWhy.get(broken) || { kind: 'fail' });
      setStepLabel(id, `${STATE.byId[id].name} — ждёт «${STATE.byId[broken].name}»`);
      appendLog(depSkipMessage(id, broken, badWhy));
      $('#progress-summary').textContent = `Готово: ${ok} · Ошибок: ${failed.length} · Пропущено: ${depSkipped.length + gracefulSkipped.length} · Всего: ${ids.length}`;
      setRunProgress(ok + failed.length + softFailed.length + depSkipped.length + gracefulSkipped.length, ids.length, '', failed.length,
      ok, softFailed.length + depSkipped.length + gracefulSkipped.length);
      continue;
    }
    // Свежий прогон проверки — старые результаты чеклиста неактуальны.
    if (id === 'verify') STATE.checks = [];
    setStep(id, 'running');
    STATE.currentStepId = id;   // отчёт для поддержки посреди прогона называет этот шаг
    startStepClock(id, (STATE.byId[id] && STATE.byId[id].name) || id);
    setRunProgress(ok + failed.length + softFailed.length + depSkipped.length + gracefulSkipped.length,
      ids.length, (STATE.byId[id] && STATE.byId[id].name) || id, failed.length,
      ok, softFailed.length + depSkipped.length + gracefulSkipped.length);
    // Компонент реально ЗАПУСКАЕТСЯ → больше НЕ «осознанно пропущенный» из прошлого
    // прогона: снимаем из кумулятивного skippedEver. Снова graceful-skip (res.skipped
    // ниже) — вернётся; упадёт КРАСНЫМ — останется снятым, и verify обязан проверить
    // его и нарисовать честный крест, а не «– (не выбрано)».
    runtimeSkipped.delete(id);

    // Remote-компонент: докачку+проверку+распаковку+запуск делает АТОМАРНО main
    // внутри runComponent (renderer не задаёт путь кэша и не вклинивается между
    // шагами — см. main.js). Здесь только показываем прогресс докачки в step-list;
    // логи докачки и «целостность подтверждена (SHA-256)» приходят из main по
    // тому же каналу component-log. Провал докачки → res.stage==='fetch'.
    // Remote = явный флаг components.json ИЛИ lite-авто-remote (bootstrap.remoteSizes —
    // карта из main по loadRemoteMaps; в lite components.json remote-флагов не несёт).
    const comp = STATE.byId[id];
    const isRemote = !!(comp && comp.remote) || (STATE.remoteSizes && STATE.remoteSizes[id] != null);
    let offP = null;
    if (comp && isRemote) {
      setStepLabel(id, `${comp.name} — Скачиваю…`);
      appendLog(`[↓] Докачка ${comp.name} из облака…`);
      offP = window.installer.onRemoteProgress((p) => handleRemoteProgress(id, comp.name, p));
    }

    // verify читает HM_SELECTED, чтобы печатать "skip" для НЕ выбранных. Компоненты,
    // осознанно пропущенные В ХОДЕ прогона (exit 120 — нечего ставить — или из-за
    // провала зависимости), из HM_SELECTED для verify убираем: иначе он нарисует по
    // ним красный крест, хотя их корректно не ставили.
    let runEnv = env;
    if (id === 'verify' && runtimeSkipped.size) {
      const sel = String((env && env.HM_SELECTED) || '').split(',')
        .filter((s) => s && !runtimeSkipped.has(s));
      runEnv = Object.assign({}, env, { HM_SELECTED: sel.join(',') });
    }

    let res;
    try { res = await window.installer.runComponent(id, runEnv); }
    catch (e) { res = { id, ok: false, code: -1, error: String(e) }; }

    // ERROR-NET: обрыв ДОКАЧКИ (stage 'fetch') — это сеть, не провал установки.
    // ОДИН авто-ретрай внутри прогона: повторный runComponent того же id (main
    // заново пробует зеркала). Сетевой сбой НИКОГДА не маппится в graceful-skip.
    // Авто-ретрай — ТОЛЬКО на сетевом обрыве. Провал целостности/среды детерминирован:
    // повтор дал бы тот же результат ценой ещё одной полной докачки.
    if (isAutoRetryFail(res)) {
      const locked = !isNetFail(res);
      appendLog(locked
        ? `[↻] ${STATE.byId[id].name}: система не дала записать файл (похоже на антивирус) — пробую ещё раз через несколько секунд…`
        : `[↻] ${STATE.byId[id].name}: сеть оборвалась при докачке (${res.error || 'нет соединения'}) — пробую ещё раз…`);
      setStepLabel(id, locked ? `${comp.name} — файл занят, повторяю…` : `${comp.name} — сеть оборвалась, повторяю…`);
      // Антивирусу нужна пара секунд, чтобы отпустить свежераспакованные файлы; сеть ждать не надо.
      if (locked) await new Promise((r) => setTimeout(r, STATE.fileLockRetryMs == null ? 5000 : STATE.fileLockRetryMs));
      try { res = await window.installer.runComponent(id, runEnv); }
      catch (e) { res = { id, ok: false, code: -1, stage: 'fetch', error: String(e) }; }
    }

    stopStepClock();
    if (offP) { offP(); setStepLabel(id, comp.name); } // вернуть обычную подпись
    else setStepLabel(id, (STATE.byId[id] && STATE.byId[id].name) || id);   // снять «идёт М:СС»
    removeStepSkip(id);   // шаг завершился — кнопка «Пропустить шаг» больше не нужна

    if (res && res.skipped) {
      // P1: осознанный пропуск (exit 120 — нечего ставить, напр. VS Code не вшит в
      // сборку И не установлен). НЕ успех и НЕ ошибка: skipped + в bad, чтобы зависимые
      // не запускались красным впустую. Из HM_SELECTED для verify компонент уже убираем.
      setStep(id, 'skipped');
      gracefulSkipped.push(id);
      bad.add(id);
      runtimeSkipped.add(id);
      // Причину пропуска сохраняем: код 120 приходит и от «не вшито в сборку», и от
      // «нет сети», и от fail-closed отказа по подписи. Без неё финиш подписывал все
      // случаи одинаково — «не входит в эту сборку, это не ошибка».
      const skipWhy = (res.skipReason || '').trim();
      badWhy.set(id, { kind: 'skip', hint: skipWhy });
      badEver.delete(id); // осознанный «нечего ставить» — НЕ нерешённая проблема
      STATE.errorDigest.delete(id);
      STATE.partialEver.delete(id);
      // Пропущен кнопкой «Пропустить шаг» (решение человека, а не «нечего ставить»):
      // подпись шага говорит об этом прямо, чтобы финиш не выглядел как «всё встало».
      if (res.userSkipped) setStepLabel(id, `${STATE.byId[id].name} — пропущен по твоей кнопке`);
      appendLog(`[~] Пропущено: ${STATE.byId[id].name}${skipWhy ? ' — ' + skipWhy : ' (нечего устанавливать)'}.`);
    } else if (res && res.partial) {
      // Код 121: компонент РАБОТАЕТ, а необязательная его часть не встала (например,
      // редактор и панель Claude на месте, панель Codex — нет). Признак и текст строки
      // «ЧАСТИЧНО: …» отдаёт main (res.partial / res.partialReason). Жёлтый шаг с
      // объяснением вместо красного «не установилось»: живой редактор, нарисованный
      // провалом, люди читали как «ничего не встало». В провалы не идёт, ok не роняет.
      setStep(id, 'partial'); ok++;
      badEver.delete(id);
      STATE.errorDigest.delete(id);
      STATE.installedEver.add(id);
      const why = window.HMRunStatus.partialText(res.partialReason);
      STATE.partialEver.set(id, why);
      const name = STATE.byId[id].name;
      const whyShort = why.length > 60 ? why.slice(0, 59).trim() + '…' : why;
      setStepLabel(id, `${name} — работает, но: ${whyShort}`);
      addStepRetry(id);   // повтор может доставить недостающую часть
      appendLog(`[~] ${name}: установлено частично — ${why}. Работать можно; недостающее можно доставить «Повторить».`);
    } else if (res && res.ok) {
      setStep(id, 'done'); ok++;
      badEver.delete(id); // встало — проблема закрыта
      STATE.errorDigest.delete(id);   // поставилось с ретрая — в отчёт ошибка не едет
      STATE.partialEver.delete(id);   // встало целиком — «частично» больше не про него
      // Ground-truth «реально встало» для финиша (nomad/course-карточки): не по
      // per-прогонным спискам, а по факту успеха. (Из skippedEver уже снят при запуске.)
      STATE.installedEver.add(id);
      // Скрепка: false — установщик её НЕ запустил (mascot.ps1: HM-MASCOT launched=0); строка финиша не врёт.
      if (id === 'mascot') STATE.mascotLaunched = res.mascotLaunched;
    }
    else {
      // Сетевой обрыв докачки (после авто-ретрая) — ОРАНЖЕВЫЙ error-net, не красный
      // провал: «Сеть оборвалась» + inline-«Повторить». В failed компонент ВХОДИТ
      // (общий retry/финиш его видят); в graceful-skip НЕ уходит никогда.
      const isNet = isNetFail(res);
      const isIntegrity = isIntegrityFail(res);
      const isEnv = isEnvFail(res);
      // НЕОБЯЗАТЕЛЬНЫЙ компонент (components.json → optional: Cursor, десктоп-приложения,
      // Handy, скрепка, Nomad…) не встал — жёлтый шаг, а не красный: Claude Code и
      // редактор без него работают, и ok прогона из-за него не падает. Причина и
      // «Повторить» — те же, что у обязательного.
      const optional = window.HMRunStatus.isOptional(STATE.byId[id]);
      setStep(id, optional ? 'warn' : ((isNet || isEnv) ? 'error-net' : 'error'));
      if (optional) softFailed.push(id); else failed.push(id);
      bad.add(id);
      // Человеческое объяснение из main (res.hint — «нет готовой версии под этот
      // компьютер», «закончилось место на диске», …). Оно уже напечатано в лог
      // главным процессом; здесь оно нужно, чтобы зависимые назвали КОРНЕВУЮ
      // причину, а не абстрактное «упала зависимость».
      badWhy.set(id, {
        kind: isNet ? 'net' : (isIntegrity ? 'integrity' : (isEnv ? 'env' : 'fail')),
        hint: (res && res.hint) ? String(res.hint) : '',
      });
      // Диагностика для бота: id + стадия + текст. Без стадии «упал git» не отличить от
      // «нет интернета», «нет прав» и «подменён файл», а совет человеку в этих случаях
      // РАЗНЫЙ. Текст чистится от ПД в главном процессе (scrubText) перед отправкой.
      STATE.errorDigest.set(id, {
        id,
        stage: isNet ? 'net' : (isIntegrity ? 'integrity' : (isEnv ? 'env' : 'fail')),
        // Опознанный вид причины (hintKind) кладём В ТЕКСТ ошибки: без него бот
        // видит «код 1» и не может отличить «нет сборки под эту машину» (чинится
        // только новой сборкой) от «оборвалась сеть» (чинится повтором). Схему
        // события в main не трогаем — она валидируется по allowlist полей.
        error: (res && res.hintKind ? '[' + res.hintKind + '] ' : '')
          + String((res && res.error) || ('код ' + (res ? res.code : '?'))),
      });
      badEver.set(id, optional ? 'optional' : (isNet ? 'net' : (isIntegrity ? 'integrity' : (isEnv ? 'env' : 'fail'))));
      const name = STATE.byId[id].name;
      if (optional) appendLog(`[~] «${name}» — необязательный компонент: Claude Code и редактор работают и без него.`);
      if (typeof handleCopilotStepFailure === 'function') {
        handleCopilotStepFailure(id, res, LOG_LINES.slice(-10));
      }
      if (isEnv) {
        // Не сеть, не подмена и не нехватка прав (установщик и так запущен от
        // администратора): защищённый каталог загрузки не успел подготовиться — чаще всего
        // его задерживает антивирус или занятый диск. Повтор через пару минут обычно
        // проходит; повторится — нужен отчёт для поддержки (кнопка на финише).
        setStepLabel(id, `${name} — не подготовилась защищённая папка загрузки (часто мешает антивирус): ` +
          'нажми «Повторить»; повторится — «Скопировать отчёт для поддержки» на финише');
        addStepRetry(id);
        appendLog(`[!] ${name}: ${res.error || 'не удалось подготовить защищённый каталог для загрузки'}`);
      } else if (isNet) {
        setStepLabel(id, `${name} — Сеть оборвалась`);
        addStepRetry(id);
        appendLog(`[!] ${name}: докачка не удалась — ${res.error || 'нет соединения'}. Проверь интернет и нажми «Повторить».`);
      } else if (isIntegrity) {
        // Скачанный файл не совпал с эталоном / среда не даёт защитить кэш: КРАСНЫЙ шаг,
        // БЕЗ кнопки «Повторить» (повтор детерминированно даст то же) и без «проверь интернет».
        setStepLabel(id, `${name} — Проверка целостности не пройдена`);
        appendLog(`[!] ${name}: файл не прошёл проверку подлинности — ${res.error || 'нет деталей'}. Повтор не поможет: нажми «Скопировать отчёт» и вставь текст в чат с ботом.`);
      } else if (res && res.hint) {
        // Причина опознана: на шаге пишем ЕЁ, а не «код 1». Подробное объяснение
        // («что произошло / что делать») main уже вывел в лог сразу после падения.
        setStepLabel(id, `${name} — ${res.hint}`);
        // Причины, которые повтор НЕ чинит: кнопка «Повторить» на них — приглашение
        // к бесконечному циклу. Провал сверки подлинности из той же породы: он
        // детерминирован (тот же файл, тот же эталон), чинится только новой сборкой.
        if (res.hintKind !== 'no-prebuilt-binary' && res.hintKind !== 'no-distribution'
          && res.hintKind !== 'artifact-integrity') addStepRetry(id);
        appendLog(`[!] ${name}: ${res.hint} (подробности выше).`);
      } else {
        // Причина не опознана словарём — но голый код возврата человеку не говорит
        // НИЧЕГО: ни что случилось, ни что делать. main теперь всегда присылает этап
        // (последний заголовок шага из вывода скрипта), и подпись строится по нему.
        const ph = (res && res.phase) ? String(res.phase).replace(/\s*\([^)]*\)\s*$/, '').trim() : '';
        const phShort = ph.length > 46 ? ph.slice(0, 45).trim() + '…' : ph;
        setStepLabel(id, phShort ? `${name} — не удалось: ${phShort}` : `${name} — не удалось`);
        addStepRetry(id);
        appendLog(`[!] ${name}: не удалось${ph ? ' на этапе «' + ph + '»' : ''}`
          + '. Что именно не получилось — в строках выше. Попробуй «Повторить»; '
          + 'если снова не выйдет — нажми «Скопировать отчёт» и вставь текст в чат с ботом поддержки.');
      }
      // A18: при провале обязательного базового шага (git, node, claude) останавливаем
      // выполнение остальных шагов конвейера — следующие итерации цикла уйдут в ветку broken.
      if (MANDATORY_BASE_IDS.has(id)) {
        STATE.abortedByMandatoryId = id;
        appendLog(`[СТОП] Обязательный базовый шаг «${name}» завершился с ошибкой — остальные шаги остановлены.`);
      }
    }
    $('#progress-summary').textContent = `Готово: ${ok} · Ошибок: ${failed.length}`
      + (softFailed.length ? ` · Не встало необязательное: ${softFailed.length}` : '')
      + ` · Пропущено: ${depSkipped.length + gracefulSkipped.length} · Всего: ${ids.length}`;
    setRunProgress(ok + failed.length + softFailed.length + depSkipped.length + gracefulSkipped.length, ids.length, '', failed.length,
      ok, softFailed.length + depSkipped.length + gracefulSkipped.length);
  }
  if (typeof off === 'function') off();   // мост без функции отписки не должен отменять финиш
  STATE.runActive = false;
  STATE.currentStepId = '';
  // Финиш строится по КУМУЛЯТИВНОЙ карте нерешённых проблем (badEver), а НЕ по
  // per-прогонным спискам: inline-«Повторить» одного шага запускает прогон только
  // из него (+verify), per-прогонные failed/depSkipped после него пусты — финиш
  // рапортовал бы «Готово! Всё установлено», хотя остальные провалы никуда не
  // делись, и кнопки повтора на них уже не было бы. Карта чистится ровно тогда,
  // когда компонент реально встал (res.ok) или осознанно пропущен (res.skipped).
  const unresolved = Array.from(badEver);
  return {
    // failed — только ОБЯЗАТЕЛЬНОЕ: именно оно решает исход прогона.
    failed: unresolved.filter(([, k]) => k !== 'dep' && k !== 'optional').map(([i]) => i),
    // Необязательное, что не встало: жёлтым на финише, в повтор — да, в провал — нет.
    softFailed: unresolved.filter(([, k]) => k === 'optional').map(([i]) => i),
    depSkipped: unresolved.filter(([, k]) => k === 'dep').map(([i]) => i),
    fetchFailed: unresolved.filter(([, k]) => k === 'net').map(([i]) => i),
    integrityFailed: unresolved.filter(([, k]) => k === 'integrity').map(([i]) => i),
    partial: Array.from(STATE.partialEver.keys()),
    gracefulSkipped,
  };
}

// Событие прогресса докачки для идущего шага (вынесено из runComponents, чтобы
// тестироваться без Electron). Пока идут байты — рисуем настоящие проценты и часы
// молчат. Когда докачка ДОШЛА ДО КОНЦА (100% или received==total) — у КАЖДОГО
// докачиваемого компонента дальше начинается собственно установка, и событий
// прогресса больше не будет: если подпись не сменить, на всю самую долгую фазу
// экран замирает на «Скачиваю 100%» (жалоба живых пользователей). Поэтому здесь
// подпись переключается на «Устанавливаю…», а часам возвращается право тикать
// (setStepClockPhase) до реального завершения шага.
function handleRemoteProgress(id, name, p) {
  if (!p || p.id !== id) return;
  const doneDl = (p.pct != null && p.pct >= 100) || (p.total > 0 && p.received >= p.total);
  if (doneDl) {
    setStepClockPhase('Устанавливаю');
    setStepLabel(id, `${name} — Устанавливаю…`);
    return;
  }
  // Сеть могла оборваться и докачка началась заново (ретрай) — проценты снова главные.
  setStepClockPhase('');
  setStepLabel(id, remoteProgressLabel(name, p));
}

// «Скачиваю 45% · 12 из 27 МБ» — подпись шага докачки (received/total шлёт main).
function remoteProgressLabel(name, p) {
  const mb = (n) => Math.max(0, Math.round(Number(n || 0) / (1024 * 1024)));
  if (p.pct != null && p.total) {
    return `${name} — Скачиваю ${p.pct}% · ${mb(p.received)} из ${mb(p.total)} МБ`;
  }
  if (p.received) return `${name} — Скачиваю… ${mb(p.received)} МБ`;
  return `${name} — Скачиваю…`;
}

// Inline-кнопка «Повторить» на шаге с оборванной докачкой (error-net). Повтор — через
// СУЩЕСТВУЮЩИЙ механизм retryFailed([id]) (runComponent того же id + verify в конце).
// До конца текущего прогона кнопка выключена (finishInstall включает) — второй
// параллельный прогон не запускаем.
function addStepRetry(id) {
  const step = document.querySelector(`.step[data-id="${id}"]`);
  if (!step || step.querySelector('.step-retry')) return;
  const b = document.createElement('button');
  b.type = 'button';
  b.className = 'btn-sm step-retry';
  b.textContent = (STATE.lang && STATE.lang !== 'ru')
    ? tUi('actions.retry_step', null, 'Retry')
    : 'Повторить';
  b.disabled = true;
  b.addEventListener('click', () => { if (!STATE.runActive) retryFailed([id]); });
  step.appendChild(b);
}

// Карусель советов на время установки: то, что спасает новичка в первый день
// (сжато из памятки «Что дальше»). Общие для обоих установщиков — без курса.
const TIPS = [
  '<kbd>Esc</kbd> мгновенно останавливает Claude. Писать «стой» в чат бесполезно — сообщение просто встанет в очередь.',
  'Испортил файл? <code>/rewind</code> откатит правки: Claude сам делает точку сохранения перед каждым изменением.',
  'Открывая папку, VS Code (или Cursor) спросит «Do you trust the authors?» — жми <b>Yes</b>, иначе панель Claude молча не заработает.',
  'Твой чат — панель Claude со значком <b>✳</b>. В Cursor не перепутай с его встроенным чатом (<kbd>Ctrl</kbd>+<kbd>L</kbd>) — это отдельный платный продукт.',
  '<kbd>Ctrl</kbd>+<kbd>Esc</kbd> открывает панель Claude из любого места VS Code (и Cursor).',
  'Квота подписки общая: переписка на claude.ai и работа в Claude Code тратят один лимит. Остаток покажет <code>/usage</code>.',
  '«Limit reached» — не поломка. Время сброса написано прямо в сообщении, ничего не теряется.',
  'Скриншот в чат: Windows — <kbd>Alt</kbd>+<kbd>V</kbd>, Mac — <kbd>Ctrl</kbd>+<kbd>V</kbd>. Или перетащи файл, зажав <kbd>Shift</kbd>.',
  'Одна задача — один разговор. Закончил — <code>/clear</code>, и следующая задача пойдёт быстрее и точнее.',
  'Правый клик по файлу → <b>Open Timeline</b>: VS Code хранит прошлые версии каждого файла, даже без git.',
  'Claude спрашивает разрешение перед каждой правкой. Это твоя страховка — не отключай её.',
  'Claude «только рассказывает», но не делает? Ты случайно включил режим плана — нажми <kbd>Shift</kbd>+<kbd>Tab</kbd>.',
  'Что-то сломалось — набери <code>/doctor</code>: он сам проверит установку и предложит починить.',
  'Говори целями, а не шагами: «сделай сайт-визитку с прайсом и формой» работает лучше пошаговых команд.',
  'Попроси Claude вести файл <code>NOTES.md</code> — и новый разговор продолжит ровно с того места.',
  'После установки на рабочем столе появится памятка «Что дальше» — в ней ответы на весь первый день.',
];
let TIPS_TIMER = null;
function startTips() {
  const box = $('#tips'), txt = $('#tips-text');
  if (!box || !txt) return;
  // Второй старт без стопа затирал бы дескриптор, и первый setInterval остался бы
  // крутиться навсегда: stopTips гасит только последний. Сегодня пути двойного
  // старта нет (start/stop парные), но цена страховки — одна строка, а цена
  // осиротевшего таймера — советы, мигающие вдвое быстрее до конца установки.
  if (TIPS_TIMER) { clearInterval(TIPS_TIMER); TIPS_TIMER = null; }
  let i = Math.floor(Math.random() * TIPS.length);
  const show = () => {
    txt.classList.remove('tips-in');
    txt.innerHTML = TIPS[i % TIPS.length];
    // reflow, чтобы анимация появления срабатывала на каждом совете
    void txt.offsetWidth;
    txt.classList.add('tips-in');
    i++;
  };
  show();
  box.classList.remove('hidden');
  TIPS_TIMER = setInterval(show, 12000);
}
function stopTips() {
  if (TIPS_TIMER) { clearInterval(TIPS_TIMER); TIPS_TIMER = null; }
  const box = $('#tips');
  if (box) box.classList.add('hidden');
}

// opts.repair === true — режим «Проверить и починить»: в прогоне ТОЛЬКО скрытый verify
// (см. repairEnv). Обработчик клика передаёт сюда Event, поэтому режим включается строго
// по `repair === true`, а не по самому факту аргумента.
async function startInstall(opts) {
  const repair = !!(opts && opts.repair === true);
  // Жёсткий стоп при App-Translocation / оторванном vendor: даже если кнопку как-то
  // нажали — установку не начинаем, повторно показываем блокирующее окно.
  if (STATE.vendorBlocked) { renderVendorBlock(); return; }
  if (repair && !STATE.byId.verify) return;
  const order = repair ? ['verify'] : ensureVerifyLast(installOrder());
  if (!order.length) return;
  // Места мало — переспрашиваем ДО начала, а не обрываемся на середине (не блокируем:
  // оценка с запасом, и человек вправе рискнуть). Ремонт ничего не ставит — не спрашиваем.
  const needGB = repair ? 0 : diskNeedGB();
  if (STATE.freeGB !== null && needGB > 0 && STATE.freeGB < needGB) {
    const go = window.confirm('Места может не хватить.\n\nДля выбранного нужно примерно ' + needGB +
      ' ГБ, а свободно ' + STATE.freeGB + ' ГБ ' + diskVolumeLabel() + '. Установка может оборваться посередине.\n\n' +
      'Лучше освободить место или снять тяжёлые компоненты. Всё равно начать?');
    if (!go) return;
  }
  // Свежая установка — сбрасываем КУМУЛЯТИВНЫЕ (кросс-прогонные) наборы статусов:
  // installedEver (что реально встало хоть раз) и skippedEver (что осознанно
  // пропущено, exit 120). retryFailed их НЕ сбрасывает — иначе теряется, что
  // vscode/nomad/course не входили в сборку, и после «Повторить» verify рисует
  // ложные красные кресты, а финиш врёт «Агент Nomad уже установлен».
  STATE.repairMode = repair;   // true только у «Проверить и починить»
  STATE.repairLines = [];
  STATE.installedEver = new Set();
  STATE.skippedEver = new Set();
  // Карта НЕРЕШЁННЫХ проблем (id → 'net'|'integrity'|'fail'|'dep') — тоже кумулятивная
  // (retryFailed её НЕ сбрасывает): по ней финиш видит ВЕСЬ остаточный набор провалов,
  // а не только результат последнего (возможно, одношагового inline-)прогона.
  STATE.badEver = new Map();
  // Причины провалов (для объяснения каскада) живут ровно столько же, сколько badEver:
  // сбрасываются новой установкой, переживают inline-«Повторить».
  STATE.badWhy = new Map();
  STATE.errorDigest = new Map();
  STATE.partialEver = new Map();   // частично вставшие (код 121) — тоже на весь прогон
  // Защёлки телеметрии сбрасываем вместе с остальным состоянием прогона: иначе вторая
  // попытка (человек починил интернет и запустил установку заново) не отчитается ВООБЩЕ —
  // ни стартом, ни финишем, — а это как раз тот, кому нужна помощь.
  STATE.telemetrySent = false;
  STATE.telemetryStartSent = false;
  // Телеметрия: момент старта (для duration_sec) и согласие — снимаем ДО ухода
  // с экрана выбора (чекбокс #telemetry-opt; нет элемента = считаем согласием,
  // как и было бы по умолчанию).
  STATE.installStartedAt = Date.now();
  const telOpt = $('#telemetry-opt');
  STATE.telemetryConsent = !telOpt || !!telOpt.checked;
  $('#view-select').classList.add('hidden');
  $('#view-progress').classList.remove('hidden');
  // Повтор ремонта запускают и с финиша того же экрана: прячем прежний итог.
  const prevFinish = $('#next-steps');
  if (prevFinish) prevFinish.classList.add('hidden');
  const finishBtn = $('#btn-finish');
  if (finishBtn) finishBtn.classList.add('hidden');
  buildSteps(order);
  if (repair) {
    $('#progress-title').textContent = 'Проверяю и чиню…';
    $('#progress-sub').textContent = 'Установленное не переустанавливаю — смотрю настройки в твоём профиле. Это быстро.';
  } else {
    startTips();
  }
  LAST_ENV = repair ? repairEnv() : envForRun();
  sendStartTelemetry(order);
  const res = await runComponents(order, LAST_ENV);
  finishInstall(res);
}

async function retryFailed(ids) { if (STATE.runActive) return;
  // Всегда доганяем verify последним, даже если его не было в failed/skipped —
  // иначе чеклист останется со старыми крестиками у уже починенных компонентов
  // (ensureVerifyLast отфильтрует дубликат и поставит verify в конец).
  ids = ensureVerifyLast(ids.concat('verify'));
  // Свежий прогон проверки: сбрасываем накопленный чеклист, чтобы он
  // перерисовался по свежему запуску verify, а не по старым результатам.
  STATE.checks = [];
  $('#next-steps').classList.add('hidden');
  $('#btn-finish').classList.add('hidden');
  // Маскот обратно в «готовит» — иначе на весь повтор останется грустный/праздничный.
  const m = document.querySelector('#view-progress .mascot');
  if (m) { m.src = 'mascot/loading.webp'; m.alt = 'Омлетон готовит окружение'; }
  buildSteps(ids);
  startTips();
  appendLog(`\n— Повторная установка: ${ids.map((i) => STATE.byId[i].name).join(', ')} —`);
  const res = await runComponents(ids, LAST_ENV || envForRun());
  finishInstall(res);
}

function finishInstall(res) {
  stopTips();
  const failed = res.failed || [];
  // Обрывы докачки (stage 'fetch') — подмножество failed с сетевой формулировкой.
  const fetchFailed = res.fetchFailed || [];
  // Провалы ЦЕЛОСТНОСТИ (SHA-256 mismatch / fail-closed) — подмножество failed:
  // детерминированны, «проверь интернет» и ретрай не помогут — эскалация в бота.
  const integrityFailed = res.integrityFailed || [];
  // depSkipped (упала зависимость) = проблема; gracefulSkipped (exit 120, «не входит
  // в сборку») = НЕ проблема и на исход установки не влияет.
  const depSkipped = res.depSkipped || [];
  const gracefulSkipped = res.gracefulSkipped || [];
  // Необязательное, что не встало, и частично вставшее (код 121) — жёлтым, без провала.
  const softFailed = res.softFailed || [];
  const partial = res.partial || [];
  // Прогон завершён — inline-«Повторить» на error-net-шагах теперь можно нажимать.
  document.querySelectorAll('.step-retry').forEach((b) => { b.disabled = false; });
  // Итог прогона — ОДНОЙ функцией для экрана и для отчёта боту (run-status.js): так
  // экран не может сказать «Готово», пока отчёт уходит с ok=False, и наоборот.
  // Независимая проверка (verify) может найти проблему, даже когда все шаги «прошли»:
  // красный крестик чеклиста = провал, и компонент проверки называется в отчёте.
  // Осознанный exit-120-skip, необязательный провал и код 121 okAll НЕ ломают.
  const report = window.HMRunStatus.installReport({
    failed, softFailed, depSkipped, partial, gracefulSkipped,
    checks: STATE.checks, byId: STATE.byId,
    errors: Array.from(STATE.errorDigest.values()),
    partialWhy: Object.fromEntries(STATE.partialEver || new Map()),
  });
  STATE.lastReport = report;   // «Скопировать отчёт для поддержки» берёт итог отсюда
  const checkFailed = report.checkFailedIds.length > 0;
  const okAll = report.ok;
  let title, sub;
  if (STATE.repairMode) {
    // «Проверить и починить»: праздника «Всё установлено» нет — ничего не ставилось.
    const t = repairTitles(report);
    title = t.title; sub = t.sub;
  } else if (okAll) {
    title = 'Готово!';
    sub = (softFailed.length || partial.length)
      ? 'Главное установлено. Пара необязательных пунктов не встала — подробности ниже, работать это не мешает.'
      : 'Всё установлено. Ниже — три шага до первого результата.';
  } else if (report.hardFailed.length === 0 && report.hardDepSkipped.length === 0) {
    // Все компоненты встали, но verify нашёл проблему — направляем в лог и бота.
    title = 'Установка завершена, но проверка нашла проблемы';
    sub = 'Нажми «Скопировать отчёт для поддержки» ниже и вставь текст в чат с ботом — поможем разобраться.';
  } else if (integrityFailed.length && failed.every((id) => integrityFailed.indexOf(id) !== -1)) {
    // ВСЕ провалы — целостность: НЕ сеть. «Проверь интернет» увёл бы не туда —
    // подменённый/устаревший артефакт надо эскалировать, а не ретраить.
    title = 'Файл не прошёл проверку подлинности';
    sub = 'Скачанный компонент не совпал с эталоном — установка остановлена. Нажми «Скопировать отчёт для поддержки» ниже и вставь текст в чат с ботом.';
  } else if (fetchFailed.length && failed.every((id) => fetchFailed.indexOf(id) !== -1)) {
    // ВСЕ провалы — обрывы докачки: это сеть, а не установка. Говорим прямо.
    title = 'Сеть оборвалась при скачивании';
    sub = 'Часть компонентов не докачалась. Проверь интернет и нажми «Повторить» — установка продолжится.';
  } else {
    title = 'Установка завершена с предупреждениями';
    sub = 'Часть компонентов не установилась — можно повторить ниже.';
  }
  if (STATE.lang && STATE.lang !== 'ru' && !STATE.repairMode) {
    if (okAll) {
      title = tUi('progress.title_done', null, 'Done!');
      sub = tUi('progress.sub_done', null, 'Everything is installed. Follow the steps below to get started.');
    } else {
      title = tUi('progress.title_warn', null, 'Completed with warnings');
      sub = tUi('progress.sub_warn', null, 'Some components need attention — see details or retry below.');
    }
  }
  $('#progress-title').textContent = title;
  $('#progress-sub').textContent = sub;
  // Омлетон реагирует на исход: всё встало — радуется, есть проблемы — задумался.
  const mascot = document.querySelector('#view-progress .mascot');
  if (mascot) {
    mascot.src = okAll ? 'mascot/success.webp' : 'mascot/thinking.webp';
    mascot.alt = okAll ? (STATE.repairMode ? 'Омлетон доволен — проверка прошла' : 'Омлетон доволен — всё установилось') : 'Омлетон задумался — есть проблемы';
  }
  if (STATE.repairMode) renderRepairFinish(report);
  else renderNextSteps(failed, depSkipped, gracefulSkipped, checkFailed, fetchFailed, integrityFailed, softFailed, partial);
  sendInstallTelemetry(report);
  $('#btn-finish').classList.remove('hidden');
  renderProgressBotBanner();   // плашка помощи на финише несёт итоговый payload (C09)
}

// Телеметрия установки: ОДИН POST по завершении (повторные финиши после
// «Повторить неустановленное» не шлют — guard telemetrySent). Opt-out — чекбоксом
// на экране выбора. Везёт исход, id упавших компонентов с ПРИЧИНОЙ и длительность; uid
// добавляет main, если установка пришла по персональной ссылке (renderer его не знает).
// Сам POST делает MAIN (CSP renderer'а запрещает сеть; URL зашит в config.json,
// renderer его не задаёт); там таймаут 5с и все ошибки глотаются — установка от
// телеметрии не зависит ни в каком исходе.
function sendInstallTelemetry(report) {
  if (STATE.telemetrySent || STATE.telemetryConsent === false) return;
  STATE.telemetrySent = true;
  const durationSec = STATE.installStartedAt
    ? Math.max(0, Math.round((Date.now() - STATE.installStartedAt) / 1000))
    : 0;
  const r = report || {};
  try {
    // Поля собирает run-status.js (installReport): ok=False ВСЕГДА с названным
    // компонентом (раньше пять отчётов ушли ok=False с пустым failed — проверка нашла
    // проблему, а шаги «прошли»). Необязательное, что не встало, едет в skipped вместе
    // с осознанными пропусками (exit 120) и ok не роняет; его причина — в errors.
    const p = window.installer.sendTelemetry({
      event: 'installed',
      ok: !!r.ok,
      failed: (r.failed || []).slice(),
      skipped: (r.skipped || []).slice(),
      // Почему именно упало — без этого помощь человеку сводится к «пришли лог».
      errors: (r.errors || []).slice(),
      durationSec,
      // «repair» — прогон «Проверить и починить» (только verify): бот отличает его от
      // установки, иначе «ничего не встало» читалось бы как провал установки.
      mode: STATE.repairMode ? 'repair' : 'install',
    });
    if (p && p.catch) p.catch(() => { /* молча */ });
  } catch (e) { /* телеметрия никогда не ломает финиш */ }
}

// Событие ОТДЕЛЬНО от завершения: кто начал ставить и что выбрал. Без него не видно
// людей, у которых установка не дошла до финиша (закрыл окно, упало намертво,
// перезагрузился) — а это как раз те, кому нужна помощь. Шлётся один раз за прогон.
function sendStartTelemetry(order) {
  if (STATE.telemetryStartSent || STATE.telemetryConsent === false) return;
  STATE.telemetryStartSent = true;
  try {
    const p = window.installer.sendTelemetry({ event: 'install_started', selected: (order || []).slice(),
      mode: STATE.repairMode ? 'repair' : 'install' });
    if (p && p.catch) p.catch(() => { /* молча */ });
  } catch (e) { /* телеметрия никогда не ломает установку */ }
}

// «Открыл редактор» — единственный сигнал, что человек реально пошёл работать, а не
// просто получил зелёные галочки и закрыл окно.
// Ошибки записи — человеческим языком, а не сырым текстом Node.
//
// Наружу шли строки вида «Error: EACCES: permission denied, open 'C:\Users\…\.claude\
// .credentials.master.env'». Новичку, ради которого весь этот установщик и написан, они
// не говорят ничего — зато выкладывают на экран путь к файлу ключей. Ниже — те коды,
// что реально сюда доходят; всё прочее сворачиваем в общий совет, а технический текст
// оставляем в логе (он уже там), не на экране.
function humanIoError(raw) {
  const s = String(raw || '');
  if (!s) return 'неизвестная ошибка. Попробуй ещё раз или нажми «Скопировать отчёт для поддержки» и вставь текст в чат с ботом.';
  if (/EACCES|EPERM/.test(s)) {
    return 'нет прав на запись. Закрой Claude Code и редактор, потом попробуй снова; если не поможет — '
      + 'запусти установщик правым кликом → «Запуск от имени администратора».';
  }
  if (/ENOSPC/.test(s)) return 'на диске кончилось место. Освободи немного и попробуй снова.';
  if (/EBUSY|ETXTBSY/.test(s)) return 'файл занят другой программой. Закрой Claude Code и Cursor, потом попробуй снова.';
  if (/EROFS/.test(s)) return 'диск доступен только для чтения.';
  if (/EISDIR|ENOTDIR/.test(s)) return 'по этому пути лежит папка вместо файла — так бывает после сбоя. Нажми «Скопировать отчёт для поддержки» и вставь текст в чат с ботом.';
  if (/EMFILE|ENFILE/.test(s)) return 'система исчерпала лимит открытых файлов. Перезагрузи компьютер и повтори.';
  // Своё осмысленное сообщение (например, из credentials-merge) пропускаем как есть:
  // оно уже написано для человека. Признак — отсутствие «Error:» и кода в верхнем регистре.
  if (!/^Error:|\b[A-Z]{4,}\b/.test(s)) return s;
  return 'ошибка записи. Нажми «Скопировать отчёт для поддержки» и вставь текст в чат с ботом — там полный текст.';
}

function sendOpenEditorTelemetry() {
  // Защёлка на прогон: кнопок, ведущих сюда, три (финиш с автозапуском, «Открыть VS
  // Code», «Открыть Cursor»), а обратной связи у них нет — человек жмёт повторно, пока
  // окно не появится. Без защёлки один прогон давал бы несколько одинаковых событий и
  // воронка считала бы их разными людьми.
  if (STATE.telemetryConsent === false || STATE.telemetryEditorSent) return;
  STATE.telemetryEditorSent = true;
  try {
    const p = window.installer.sendTelemetry({ event: 'open_editor', ok: true });
    if (p && p.catch) p.catch(() => { /* молча */ });
  } catch (e) { /* никогда не мешаем запуску редактора */ }
}

// Подсказка под кнопкой «Открыть VS Code» — одним местом для всех, кто её показывает.
// Раньше «Готово» звало эту подсказку через cta.click(), а браузер клик по КНОПКЕ С
// disabled не доставляет вовсе. Кнопка же ровно в этом случае и стоит отключённой —
// когда редактора нет. Получалось: галка автозапуска отмечена по умолчанию, человек
// жмёт «Готово», установщик не закрывается, не открывает ничего и молчит.
function showEditorHint(text) {
  const cta = document.querySelector('#ns-vscode');
  if (!cta || !cta.parentElement) return false;
  let hint = cta.parentElement.querySelector('.ns-vscode-err');
  if (!hint) {
    hint = document.createElement('div');
    hint.className = 'ns-course-err ns-vscode-err';
    cta.parentElement.appendChild(hint);
  }
  hint.textContent = text;
  return true;
}

function renderNextSteps(failed, depSkipped, gracefulSkipped, checkFailed, fetchFailed, integrityFailed, softFailed, partial) {
  failed = failed || [];
  depSkipped = depSkipped || [];
  gracefulSkipped = gracefulSkipped || [];
  checkFailed = !!checkFailed;
  fetchFailed = fetchFailed || [];
  integrityFailed = integrityFailed || [];
  softFailed = softFailed || [];
  partial = partial || [];
  const links = (STATE.config && STATE.config.links) || {};
  const fin = (STATE.config && STATE.config.finish) || {};
  const botH = botHandle();
  const isWin = STATE.platform === 'win32';
  // Cursor опционален: кнопку «Открыть Cursor» показываем ТОЛЬКО если пользователь его выбрал.
  const cursorSelected = !!(STATE.selected && STATE.selected.cursor);
  const relRaw = fin.credentialsRelPath || '.claude/.credentials.master.env';
  const sep = isWin ? '\\' : '/';
  const rel = isWin ? relRaw.replace(/\//g, '\\') : relRaw.replace(/\\/g, '/');
  const credPath = STATE.homedir ? STATE.homedir + sep + rel : rel;

  // Retry только реальные провалы и dep-skip (перезапуск зависимости может их
  // разблокировать). gracefulSkipped (exit 120) в retry НЕ идёт — там нечего ставить.
  // Необязательное и частично вставшее — идёт: повтор может их доставить, а исход
  // прогона они не портят ни до, ни после.
  const retryList = failed.concat(depSkipped).concat(softFailed).concat(partial);
  const depSkipHtml = depSkipped.length
    ? `<div class="ns-fail">Пропущено (не встала зависимость): <b>${depSkipped.map((i) => STATE.byId[i].name).join(', ')}</b>.</div>`
    : '';
  // Обрывы докачки — сетевая формулировка (не generic-ошибка): «проверь интернет
  // и нажми Повторить». Имена компонентов — из components.json (доверенный конфиг).
  const netHint = fetchFailed.length
    ? `<div class="ns-fail-hint">Сеть оборвалась при докачке: <b>${fetchFailed.map((i) => STATE.byId[i].name).join(', ')}</b>. Проверь интернет и нажми «Повторить неустановленное».</div>`
    : '';
  // Провал целостности — НЕ сетевая формулировка: «проверь интернет» тут вреден,
  // повтор детерминированно даст то же — направляем в лог и бота (эскалация).
  const integrityHint = integrityFailed.length
    ? `<div class="ns-fail-hint">Не прошли проверку подлинности: <b>${integrityFailed.map((i) => STATE.byId[i].name).join(', ')}</b>. Повтор не поможет — нажми «Скопировать отчёт для поддержки» и вставь текст в чат с ${botH}.</div>`
    : '';
  // Названная причина по КАЖДОМУ упавшему компоненту. Без неё финиш говорил только
  // «не установилось: VS Code» — то есть ровно столько же, сколько «код 1»: человек
  // не знает, мешает ли антивирус, нет ли интернета или дело в его редакторе сборки.
  // Тексты — из нашего словаря причин (failure-explain.js), имена — из components.json;
  // и то и другое наши, поэтому подставляются как есть. Сетевые провалы и провалы
  // подлинности здесь НЕ повторяем: у них свои строки выше.
  const whyMap = (STATE.badWhy && STATE.badWhy.get) ? STATE.badWhy : null;
  const whyLines = whyMap
    ? failed.map((i) => {
      const w = whyMap.get(i);
      if (!w || !w.hint || w.kind === 'net' || w.kind === 'integrity') return '';
      return '<b>' + STATE.byId[i].name + '</b> — ' + w.hint;
    }).filter(Boolean)
    : [];
  const whyHint = whyLines.length
    ? `<div class="ns-fail-hint">Что случилось: ${whyLines.join('; ')}. Подробнее — в логе для поддержки.</div>`
    : '';
  // Редактор — не рядовой компонент: ПЕРВЫЙ шаг инструкции целиком про него, и главная
  // кнопка экрана открывает именно его. Пока это не учитывалось, экран при упавшем
  // VS Code продолжал говорить «Открой VS Code — синяя кнопка ниже» и предлагал
  // активную кнопку, которая ничего не открывала. Человек жал и не понимал, почему
  // «ничего не происходит», а причина — редактора на диске нет.
  //
  // Считать это по одному лишь `failed.includes('vscode')` нельзя: кнопка открывает НЕ
  // только VS Code. launchVsCodeOn (main.js) при отсутствии VS Code берёт Cursor —
  // установщик оба редактора и предлагает на выбор. Человек, который снял VS Code и
  // оставил Cursor (или у которого VS Code упал, а Cursor встал), получал отключённую
  // кнопку и требование «доустанови редактор», хотя рабочий редактор у него на диске.
  // Поэтому «редактора нет» = нет НИ ОДНОГО из двух, а «есть» считается по тем же
  // данным, что и галки на экране выбора: упал сейчас / пропущен → нет; выбран и не
  // упал → поставился; не выбирали → смотрим, был ли обнаружен до установки.
  const editorReady = (id) => {
    if (failed.indexOf(id) !== -1) return false;
    if (gracefulSkipped.indexOf(id) !== -1 || depSkipped.indexOf(id) !== -1) return false;
    if (STATE.selected && STATE.selected[id]) return true;
    const d = STATE.detected && STATE.detected[id];
    return !!(d && d.installed);
  };
  const editorReadyId = ['vscode', 'cursor'].find(editorReady) || '';
  const editorMissing = !editorReadyId;
  const nameOf = (id, dflt) => ((STATE.byId[id] && STATE.byId[id].name) || dflt);
  // В тексте «доустанови» называем VS Code: он рекомендуемый и именно его чинит
  // «Повторить неустановленное». Имя рабочего редактора нужно для обратного случая —
  // когда открывать есть чем, но это Cursor, и звать его «VS Code» было бы ложью.
  const editorMissingName = editorMissing ? nameOf('vscode', 'VS Code') : '';
  const editorReadyName = editorReadyId === 'cursor' ? nameOf('cursor', 'Cursor') : 'VS Code';
  // Красный блок — только при ЖЁСТКОМ провале: не встало обязательное или его зависимость.
  // Если не встало лишь необязательное или частичное, красного нет вовсе, а «Повторить» живёт
  // в жёлтом блоке: красная плашка прямо под «Готово!» противоречила заголовку, а её подсказка
  // посылала к кнопке, спрятанной в «Ещё инструменты».
  const hardProblem = failed.length > 0 || depSkipped.length > 0;
  const retryBtnHtml = '<button type="button" id="ns-retry" class="btn-sm">Повторить неустановленное</button>';
  const failHtml = hardProblem
    ? `<div class="ns-fail">${failed.length ? 'Не установилось: <b>' + failed.map((i) => STATE.byId[i].name).join(', ') + '</b>. ' : ''}
         ${retryBtnHtml}${whyHint}${netHint}${integrityHint}
         <div class="ns-fail-hint">Если повтор не помогает — нажми «Скопировать отчёт для поддержки» ниже и вставь текст в чат с ${botH}.</div></div>` + depSkipHtml
    : '';
  // Осознанный пропуск (не входит в эту сборку) — нейтральная строка, НЕ ошибка и БЕЗ кнопки повтора.
  // Пропущенные — С ПРИЧИНОЙ у каждого. Прежняя строка объявляла ЛЮБОЙ exit 120
  // «не входит в эту сборку», а этот код выдают 74 места скриптов по несовместимым
  // поводам: нет сети, не найден winget, уже стоит чужая установка — и fail-closed
  // отказы безопасности («установщик не прошёл проверку подписи — НЕ запускаю»).
  // Последнее объявлять «не ошибкой» нельзя: человек как раз должен об этом узнать.
  // Текст берём тот, что скрипт напечатал перед выходом (см. skipReason в main.js).
  const skipLines = gracefulSkipped.map((i) => {
    const w = (whyMap && whyMap.get(i)) || null;
    const why = (w && w.hint) ? String(w.hint) : '';
    // Экранируем обязательно: текст пришёл из вывода скрипта и несёт пути, имена
    // файлов и системные сообщения — то есть данные машины пользователя, а не наш
    // литерал. Имена компонентов рядом свои, из components.json.
    return '<b>' + STATE.byId[i].name + '</b>' + (why ? ' — ' + escapeHtml(why) : '');
  });
  const gracefulSkipHtml = gracefulSkipped.length
    ? `<div class="ns-note">Пропущено (устанавливать не стали): ${skipLines.join('; ')}.</div>`
    : '';
  // Необязательное, что не встало, — жёлтым и С ПРИЧИНОЙ, но не как «установка не
  // удалась»: Claude Code и редактор работают и без этого. Причина — наш словарь
  // (failure-explain.js) или этап из вывода скрипта, поэтому экранируем.
  const softLines = softFailed.map((i) => {
    const w = (whyMap && whyMap.get(i)) || null;
    return '<b>' + escapeHtml(nameOfId(i)) + '</b>' + ((w && w.hint) ? ' — ' + escapeHtml(String(w.hint)) : '');
  });
  // Кнопка «Повторить» — в первом из жёлтых блоков, и только если красного нет (см. hardProblem).
  const softHtml = softFailed.length
    ? `<div class="ns-warn">Не встало необязательное: ${softLines.join('; ')}. Claude Code и редактор работают и без этого — можно поставить позже или попробовать ещё раз. ${hardProblem ? '' : retryBtnHtml}</div>`
    : '';
  // Код 121: компонент работает, но без необязательной части. Текст — из строки
  // «ЧАСТИЧНО: …» скрипта, то есть данные машины: только через escapeHtml.
  const partialWhy = STATE.partialEver || new Map();
  const partialHtml = partial.length
    ? `<div class="ns-warn">Установлено частично: ${partial.map((i) => '<b>' + escapeHtml(nameOfId(i)) + '</b>' +
        (partialWhy.get(i) ? ' — ' + escapeHtml(String(partialWhy.get(i))) : '')).join('; ')}. Работать можно уже сейчас. ${hardProblem || softFailed.length ? '' : retryBtnHtml}</div>`
    : '';

  // Deep-link в бота — по РЕЗУЛЬТАТУ установки (pure-логика в finish-link.js, шарится
  // с тестами): всё ок → ?start=installed_win|installed_mac; есть упавшие компоненты →
  // ?start=failed_<первый-упавший-id>_win|_mac (напр. failed_cursor_win). «Упавшие» берём
  // из итога прогона (botFailedIds): verify всегда выходит с 0, и красная ТОЛЬКО проверка
  // после установки раньше давала installed_<os> при ok=False в телеметрии.
  const startPayload = window.HMFinishLink.botStartPayload(botFailedIds(failed), isWin, fin.botStartPayload || 'installed');
  const botUrl = window.HMFinishLink.botUrl(links.bot || '', startPayload);
  // Заметная CTA-карточка бота академии: новичок должен сразу видеть, куда бежать
  // за помощью. Открытие ссылки — через тот же механизм data-ext → openExternal,
  // что и остальные внешние кнопки (обработчик вешается ниже одним querySelectorAll).
  const botCta = botUrl
    ? `<div class="ns-bot">
         <div class="ns-bot-icon" aria-hidden="true"><svg width="20" height="20" viewBox="0 0 24 24" fill="none"><path d="M21.5 3.6 2.9 10.8c-1 .4-1 1.8.1 2.1l4.6 1.5 1.7 5.2c.3 1 1.6 1.2 2.2.4l2.4-2.9 4.7 3.4c.8.6 2 .2 2.2-.9l2.5-14.2c.2-1.1-.8-2-1.8-1.6Z" fill="#fff"/></svg></div>
         <div class="ns-bot-body">
           <div class="ns-bot-title">Застрял или что-то непонятно?</div>
           <div class="ns-bot-text">Спроси бота-помощника — живого ИИ в Telegram: пиши своими словами, он ответит и проведёт по шагам. Это нормально в первый день.</div>
         </div>
         <button type="button" class="ns-bot-btn" data-ext="${botUrl}">Спросить бота ${botH}</button>
       </div>`
    : '';
  const videoBtn = links.video ? `<button type="button" class="btn-sm" data-ext="${links.video}">▶ Видео: что дальше</button>` : '';
  // Памятка «Что дальше»: START-HERE.html вшит (finish.startHtmlRelPath). На финише
  // копируем её на рабочий стол (постоянная, всегда доступна) и один раз показываем
  // ВСТРОЕННЫЙ просмотр — внешний браузер сам не открываем (холодный дефолтный
  // браузер со своим онбордингом пугает и выглядит как посторонний запуск).
  // Кнопки ниже: переоткрыть встроенный просмотр / явно открыть в браузере.
  const startHtmlRel = fin.startHtmlRelPath || '';
  const startBtn = startHtmlRel
    ? `<button type="button" id="ns-start" class="btn-sm">📌 Памятка «Что дальше»</button>
       <button type="button" id="ns-start-ext" class="btn-sm">Открыть памятку в браузере</button>`
    : '';
  const logBtn = STATE.logPath ? `<button type="button" id="ns-log" class="btn-sm">Показать лог для поддержки</button>` : '';

  // Чеклист из verify-скрипта ("CHECK ok/fail/skip <ярлык>").
  const checks = STATE.checks || [];
  // Ярлык проверки → id компонента.
  //
  // Нужен, чтобы отличить «не выбирал» от «выбрал, но не встала зависимость».
  // Различить их по самому чеклисту нельзя: verify печатает для обоих случаев
  // одинаковый «skip» — dep-пропущенные осознанно вычищаются из HM_SELECTED
  // перед его запуском, чтобы он не рисовал красный крест по тому, что
  // корректно не ставили (см. подготовку runEnv выше).
  //
  // Из-за этого экран противоречил сам себе двумя соседними строками:
  // «Расширение (не выбрано)», а строкой ниже — «Пропущено (не встала
  // зависимость): Расширение Claude Code». Человек на записи ровно на этом
  // блоке и усомнился, стоит ли жать «Повторить неустановленное».
  //
  // Карта дословная и короткая (проверок пять). Разъедется ярлык — вернётся
  // сегодняшнее поведение, а не ошибка: неизвестный ярлык просто не найдётся.
  const CHECK_LABEL_TO_ID = {
    'Git': 'git',
    'Node': 'node',
    'Claude CLI': 'claude',
    'Конфиг': 'config',
    'Расширение': 'extension',
    'Память ИИ': 'ai-memory', 'Память ИИ (ai-decide)': 'ai-memory',
    'Codex CLI': 'codex', 'Hermes Harness': 'hermes', 'Nomad': 'nomad', 'OpenClaw': 'openclaw', 'OpenCode': 'opencode',
    'DeepSeek Harness': 'deepseek-harness', 'GitHub CLI': 'gh',
    'Kimi Harness': 'kimi-harness', 'ripgrep': 'ripgrep', 'FFmpeg': 'ffmpeg',
  };
  const depSkippedIds = new Set(depSkipped);
  const checkLi = (c) => {
    const st = c.status || (c.ok ? 'ok' : 'fail');
    // skip = компонент не ставили: рисуем нейтрально (серым), НЕ как провал.
    if (st === 'skip') {
      // Протокол CHECK трёхзначный, а не двузначный. Скрипт может прислать skip с
      // СОБСТВЕННЫМ уточнением в скобках — «Claude CLI (установлен, запуск не
      // проверен)»: это не «не ставили», а «поставили, но запуск подтвердить не вышло».
      // Прежний код брал часть до скобки только для сопоставления id, а причину дописывал
      // свою — и на экране выходило «Claude CLI (установлен, запуск не проверен) (не
      // выбрано)»: дубль скобок и прямая ложь про невыбранный компонент.
      // Если уточнение пришло от скрипта — оно и есть причина; своё дописываем, только
      // когда скрипт молчит.
      const label = String(c.label || '');
      const m = label.match(/^([^(]+)\((.+)\)\s*$/);
      const base = (m ? m[1] : label).trim();
      const own = m ? m[2].trim() : '';
      const cid = CHECK_LABEL_TO_ID[base];
      const why = own || (cid && depSkippedIds.has(cid)
        ? 'не ставили: не встала зависимость'
        : 'не выбрано');
      return `<li class="skip" style="opacity:.5"><span class="mark">–</span><span>${escapeHtml(base)} <span style="font-size:11px">(${escapeHtml(why)})</span></span></li>`;
    }
    return checkLiHtml(st, c.label);   // строка чеклиста и пояснение под красной — в конце файла
  };
  const checksHtml = checks.length
    ? `<div class="ns-checks">
         <div class="ns-checks-title">Проверка установки</div>
         <ul class="ns-check-list">${checks.map(checkLi).join('')}</ul>
       </div>`
    : '';

  // Мини-визард ключей: пишутся merge'ем в .credentials.master.env.
  const keysHtml = `
    <div class="ns-keys">
      <div class="ns-keys-title">API-ключи для доп. сервисов (необязательно — можно добавить позже)</div>
      <div class="ns-keys-grid">
        <input id="key-GOOGLE_API_KEY" type="text" placeholder="GOOGLE_API_KEY — Gemini: картинки, видео" autocomplete="off" spellcheck="false" />
        <input id="key-OPENAI_API_KEY" type="text" placeholder="OPENAI_API_KEY — GPT, DALL-E" autocomplete="off" spellcheck="false" />
        <input id="key-ELEVENLABS_API_KEY" type="text" placeholder="ELEVENLABS_API_KEY — озвучка" autocomplete="off" spellcheck="false" />
      </div>
      <div class="ns-keys-row">
        <button type="button" id="ns-save-keys" class="btn-sm">Сохранить ключи</button>
        <span id="ns-keys-status" class="ns-keys-status"></span>
      </div>
    </div>`;

  // Третий шаг ведёт на бота; если ссылки на бота в конфиге нет — на памятку.
  const step3 = botUrl
    ? `<li><b>Застрял</b> — спроси бота-помощника: кнопка ниже. Это живой ИИ в Telegram, он проведёт по шагам.</li>`
    : `<li><b>Если что-то не получается</b> — открой памятку «Что дальше»: в ней ответы на весь первый день.</li>`;

  // ── Доступ к нейросети (CJM: главный барьер воронки «скачал → Claude заработал») ──
  // Два пути: своя подписка Claude ИЛИ Nomad для РФ (без VPN/зарубежной карты, рубли).
  // Nomad closed beta (29.09.2026): the Nomad card is shown ONLY if Nomad is really installed.
  // Текст карточки — по РЕАЛЬНОМУ статусу установки (не по галочке
  // выбора): компонент прошёл успешно в этом прогоне ИЛИ уже стоял на машине (детект)
  // → «уже установлен»; упал / пропущен (exit 120, lite-сборка) / не выбирался →
  // честное «можно доустановить» (повторный запуск установщика с галочкой Nomad).
  // Ground-truth (кросс-прогонный): «уже установлен» ТОЛЬКО если nomad реально встал
  // в этой сессии (installedEver) ИЛИ был найден на машине детектом. НЕ по per-прогонным
  // спискам — иначе после «Повторить» (где nomad не перезапускался и его нет ни в
  // failed/skipped текущего прогона) карточка ложно звала регистрироваться и вставлять
  // ключ, хотя агента на машине нет (тупик на платном шаге воронки).
  const nomadInstalled =
    !!(STATE.installedEver && STATE.installedEver.has('nomad')) ||
    !!(STATE.detected && STATE.detected.nomad && STATE.detected.nomad.installed);
  const cloud = (STATE.config && STATE.config.nomad && STATE.config.nomad.cloud) || {};
  const claudeUrl = links.claude || 'https://claude.ai/login';
  const nomadText = nomadInstalled
    ? 'Закрытая бета — только для участников теста. Агент Nomad установлен: ключ из кабинета вставь в поле ниже.'
    : 'Nomad сейчас в закрытом тесте у команды.';
  // Поле ввода ключа показываем, только если Nomad реально встал: вписывать ключ в
  // конфиг несуществующего агента — обещание, которое не сработает. Раньше поля не
  // было вовсе, и фраза «получи ключ и вставь его» вела человека в тупик: ключ на
  // руках, вставлять некуда (nmd model — консоль, о ней на экране ни слова).
  const nomadKeyBox = nomadInstalled
    ? `<div class="ns-key">
         <label class="ns-key-lbl" for="ns-nomad-key">Ключ из кабинета (начинается с <code>nmd_</code>):</label>
         <div class="ns-key-row">
           <input type="text" id="ns-nomad-key" class="ns-key-input" spellcheck="false" autocomplete="off" placeholder="nmd_..." />
           <button type="button" id="ns-nomad-save" class="ns-access-btn primary">Сохранить ключ</button>
         </div>
         <div class="ns-key-msg" id="ns-nomad-msg"></div>
       </div>`
    : '';
  const nomadCard = (cloud.registerUrl && nomadInstalled)
    ? `<div class="ns-access-card ns-access-card--hl">
         <div class="ns-access-h">🇷🇺 Из России — через Nomad</div>
         <div class="ns-access-t">${nomadText}</div>
         <div class="ns-access-btns">
           <button type="button" class="ns-access-btn primary" data-ext="${cloud.registerUrl}">Регистрация в кабинете</button>
           ${cloud.keysUrl ? `<button type="button" class="ns-access-btn" data-ext="${cloud.keysUrl}">Получить ключ</button>` : ''}
         </div>
         ${nomadKeyBox}
       </div>`
    : '';
  const accessHtml = `
    <div class="ns-access">
      <div class="ns-access-title">При первом запросе Claude попросит войти — это нормально. Выбери способ:</div>
      <div class="ns-access-grid">
        <div class="ns-access-card">
          <div class="ns-access-h">💳 Своя подписка Claude</div>
          <div class="ns-access-t">Claude Pro от $20/мес, нужна зарубежная карта. Заранее платить не нужно.</div>
          <div class="ns-access-btns"><button type="button" class="ns-access-btn" data-ext="${claudeUrl}">Войти на claude.ai</button></div>
        </div>
        ${nomadCard}
      </div>
    </div>`;

  // Явный (НЕ автоматический) вход в курс-симулятор. Тестер-фидбек + решение
  // Жемала: по умолчанию симулятор не открывается, но должен быть чёткий путь и
  // команда активации. Показываем блок только если курс реально установлен.
  // Курс-симулятор бандлится всегда (не всегда попадает в STATE.selected). Блок
  // показываем, если курс в этой сборке НЕ упал и НЕ пропущен (exit 120 у
  // lite/partial-сборки без vendor/course-архива); финальную гарантию — что папка
  // курса реально на месте — даёт main-хендлер launch-course (иначе no-op).
  // Ground-truth (как у nomad): блок курса показываем, только если курс реально
  // встал в этой сессии ИЛИ найден на машине — не по per-прогонным спискам (после
  // «Повторить» они пусты и блок всплывал бы даже на сборке без курса).
  const courseInstalled =
    !!(STATE.installedEver && STATE.installedEver.has('course')) ||
    !!(STATE.detected && STATE.detected.course && STATE.detected.course.installed);
  const courseHtml = courseInstalled
    ? `<div class="ns-course">
         <div class="ns-course-h">🎓 Хочешь учиться по шагам? Включи курс-симулятор</div>
         <div class="ns-course-t">Отдельный режим: ИИ-наставник ведёт тебя за руку по миссиям на ТВОём проекте. Не знаешь, с чего начать — начни отсюда, это самый простой первый час. Есть своя задача — иди по шагам 1–2 выше, курс никуда не денется. Сам по себе не открывается — включаешь так:</div>
         <ol class="ns-course-steps">
           <li>Нажми «Открыть курс-симулятор» ниже — папка курса (<code>HamidunCourse</code>) откроется в VS Code. Это <b>не та же</b> папка, что стартовый проект <code>HamidunStart</code> из шага 1 — они лежат рядом и называются похоже.</li>
           <li>В панели Claude (значок <b>✳</b>) напиши <b>«начать»</b> — наставник поздоровается и поведёт по первой миссии.</li>
         </ol>
         <button type="button" id="ns-course" class="btn-sm">🎓 Открыть курс-симулятор</button>
       </div>`
    : '';

  // «Скопировать отчёт для поддержки»: когда что-то не так — среди главных кнопок, иначе
  // в «Ещё инструменты». Текст собирает main (хвост журнала, ОС, издание, uid).
  const hasProblems = !!(failed.length || checkFailed || softFailed.length || partial.length || depSkipped.length);
  const reportBtn = `<button type="button" id="ns-report" class="btn-sm">📋 Скопировать отчёт для поддержки</button>`;
  // Связь с Anthropic из консоли — проверяется ПОСЛЕ отрисовки (runNetCheck) и ничего
  // не блокирует; блок заполняется сам.
  const netHtml = `<div class="ns-net" id="ns-net">Проверяю, дойдёт ли Claude Code до серверов Anthropic…</div>`;
  // Скрепка: что это, как запустить и как убрать — одной строкой (иначе её принимали за чужую
  // программу). Только если скрепку поставил ЭТОТ прогон: у найденной на диске установщик её
  // не запускал, и «запустил её один раз после установки» было бы неправдой.
  const mascotInstalled = !!(STATE.installedEver && STATE.installedEver.has('mascot'));
  const mascotHtml = mascotInstalled ? `<div class="ns-note ns-mascot">📎 ${escapeHtml(mascotNoteText())}</div>` : '';
  // Сводка пака («Установлено N скиллов, M агентов» + каталог) — заполняется после отрисовки.
  const packHtml = `<div class="ns-note ns-pack hidden" id="ns-pack"></div>`;
  const ns = $('#next-steps');
  ns.innerHTML = `
    <div class="ns-title">Что дальше — три простых шага</div>
    <ol class="ns-steps">
      ${editorMissing ? `<li><b>Сначала доустанови редактор</b> — ${editorMissingName} не установился. Нажми <b>«Повторить неустановленное»</b>; не помогло — запусти установщик от имени администратора.</li>`
      : `<li><b>Открой ${editorReadyName}</b> — главная кнопка ниже. Установщик больше не нужен: Claude Code теперь живёт в ${editorReadyName}.</li>`}
      <li><b>Напиши первый запрос в панели Claude</b> — по-русски, своими словами: «сделай мне сайт-визитку». Пиши в панель со значком <b>✳</b>, а не в чат Copilot или PowerShell.</li>
      ${step3}
    </ol>
    ${accessHtml}
    ${netHtml}
    ${courseHtml}
    ${mascotHtml}
    ${packHtml}
    ${checksHtml}
    ${failHtml}
    ${gracefulSkipHtml}
    ${partialHtml}
    ${softHtml}
    <div class="ns-actions">
      ${editorMissing
        ? `<button type="button" id="ns-vscode" class="btn-sm ns-main" disabled title="${editorMissingName} не установился — сначала доустанови его кнопкой «Повторить неустановленное»">▶ Открыть VS Code — сначала доустанови редактор</button>`
        : `<button type="button" id="ns-vscode" class="btn-sm primary ns-main">▶ Открыть ${editorReadyName} — начать здесь</button>`}
      ${videoBtn}
      ${(failed.length || checkFailed) ? logBtn : ''}
      ${hasProblems ? reportBtn : ''}
    </div>
    <div class="ns-report-status" id="ns-report-status"></div>
    ${botCta}
    <details class="ns-more">
      <summary>Ещё инструменты ▾</summary>
      <div class="ns-actions ns-actions-more">
        ${cursorSelected ? `<button type="button" id="ns-cursor" class="btn-sm">Открыть Cursor</button>` : ''}
        <button type="button" id="ns-claude" class="btn-sm">Запустить Claude в терминале (для продвинутых)</button>
        <button type="button" id="ns-keys" class="btn-sm">Показать файл ключей</button>
        ${startBtn}
        ${(failed.length || checkFailed) ? '' : logBtn}
        ${hasProblems ? '' : reportBtn}
      </div>
    </details>
    ${keysHtml}
    <label class="ns-auto"><input type="checkbox" id="ns-autovscode" ${fin.autoOpenCursorDefault ? 'checked' : ''}/> Открыть VS Code на папке проекта при нажатии «Готово»</label>`;
  ns.classList.remove('hidden');

  // #3: не молчим на false — Терминал мог не открыться (TCC-отказ на macOS / нет cmd).
  const claudeBtnEl = $('#ns-claude');
  claudeBtnEl.addEventListener('click', async () => {
    // Ответ main приходит через пару секунд (он ждёт, не упало ли окно): пока идёт — кнопка выключена,
    // повторное нажатие не открывало бы второе окно.
    if (claudeBtnEl.disabled) return;
    claudeBtnEl.disabled = true;
    let ok = false;
    try { ok = await window.installer.openClaudeTerminal(); } catch (_) {}
    claudeBtnEl.disabled = false;
    if (!ok) {
      let hint = claudeBtnEl.parentElement.querySelector('.ns-claude-err');
      if (!hint) {
        hint = document.createElement('div');
        hint.className = 'ns-course-err ns-claude-err'; // стиль ns-course-err + уникальный якорь для дедупа
        claudeBtnEl.parentElement.appendChild(hint);
      }
      hint.textContent = STATE.platform === 'darwin'
        ? 'Не удалось открыть Терминал (macOS не дал разрешение управлять Терминалом). Открой Терминал сам: ⌘+Пробел → «Терминал» → набери claude.'
        : 'Не удалось открыть терминал. Открой командную строку (Пуск → cmd) и набери claude.';
    }
  });
  // #7: не молчим на false. VS Code мог не войти в сборку / не установиться (lite,
  // антивирус, сеть), а на macOS launchVsCodeOn раньше врал true даже без .app.
  // Теперь ждём реальный результат и показываем подсказку про доустановку — как у курса.
  const vscodeBtnEl = $('#ns-vscode');
  vscodeBtnEl.addEventListener('click', async () => {
    let r = false;
    try { r = await window.installer.launchVsCode(); } catch (_) {}
    // Различаем «открылся редактор» и «открылась только папка». main отдаёт
    // 'explorer'/'finder', когда редактора запустить не вышло и показан проводник:
    // раньше любое truthy считалось успехом, человек читал, что редактор открыт, глядя
    // на окно с файлами, а в телеметрию уходило open_editor — то есть и метрика
    // «дошёл до редактора» считала эти случаи успешными.
    const openedEditor = r === true;
    const openedFolder = r === 'explorer' || r === 'finder';
    if (openedEditor) sendOpenEditorTelemetry();
    if (openedFolder) {
      showEditorHint('Открылась папка с файлами, а не редактор — запустить его не удалось. '
        + 'Открой ' + editorReadyName + ' сам (ярлык на рабочем столе / в меню Пуск) и выбери в нём эту папку: '
        + 'без редактора панель Claude не появится.');
    }
    if (!openedEditor && !openedFolder) {
      let hint = vscodeBtnEl.parentElement.querySelector('.ns-vscode-err');
      if (!hint) {
        hint = document.createElement('div');
        hint.className = 'ns-course-err ns-vscode-err'; // стиль ns-course-err + уникальный якорь для дедупа
        vscodeBtnEl.parentElement.appendChild(hint);
      }
      hint.textContent = editorReadyName + ' не открылся — похоже, он не установлен в этой сборке. ' +
        'Запусти установщик ещё раз с компонентом «VS Code», ' +
        (cursorSelected ? 'или открой Cursor кнопкой в «Ещё инструменты», ' : '') +
        'либо спроси бота-помощника.';
    }
  });
  // Сохранение ключа Nomad. Ответ показываем ВСЕГДА — молчащая кнопка на этом экране
  // уже один раз стоила тестировщику минуты растерянности (кнопка «Открыть VS Code»
  // при отсутствующем редакторе не давала никакого отклика).
  const nomadSaveBtn = $('#ns-nomad-save');
  const nomadKeyEl = $('#ns-nomad-key');
  const nomadMsgEl = $('#ns-nomad-msg');
  if (nomadSaveBtn && nomadKeyEl && nomadMsgEl) {
    const setMsg = (text, kind) => {
      nomadMsgEl.textContent = text;
      nomadMsgEl.className = 'ns-key-msg' + (kind ? ' ' + kind : '');
    };
    const save = async () => {
      const key = nomadKeyEl.value.trim();
      if (!key) { setMsg('Сначала вставь ключ из кабинета.', 'bad'); return; }
      nomadSaveBtn.disabled = true;
      setMsg('Сохраняю…', '');
      let res = null;
      try { res = await window.installer.nomadSetKey(key); } catch (e) { res = { ok: false, reason: 'io' }; }
      nomadSaveBtn.disabled = false;
      if (res && res.ok) {
        // Ключ на экран не возвращаем и в поле не оставляем.
        nomadKeyEl.value = '';
        setMsg('Готово: ключ записан, Nomad подключён к облаку (модель ' + (res.model || 'по умолчанию') +
               '). Теперь пиши запросы в панели Claude.', 'good');
      } else if (res && res.reason === 'malformed') {
        setMsg('Это не похоже на ключ: в нём пробелы или он слишком короткий. Скопируй строку целиком из кабинета.', 'bad');
      } else if (res && res.reason === 'empty') {
        setMsg('Поле пустое — вставь ключ из кабинета.', 'bad');
      } else {
        // Сообщение из nomad-key может быть уже человеческим («Ключ НЕ записан, чтобы не
        // потерять твои настройки агента») — humanIoError такие пропускает как есть и
        // переводит только сырые коды Node.
        setMsg('Не удалось записать ключ' + (res && res.message ? ': ' + humanIoError(res.message) : '') +
               ' Покажи эту строку боту-помощнику.', 'bad');
      }
    };
    nomadSaveBtn.addEventListener('click', save);
    nomadKeyEl.addEventListener('keydown', (e) => { if (e.key === 'Enter') save(); });
  }

  const courseBtn = $('#ns-course');
  if (courseBtn) courseBtn.addEventListener('click', async () => {
    // M2: не молчим на false — папки курса нет (не входил в сборку / снесли).
    let res = null;
    try { res = await window.installer.launchCourse(); } catch (_) {}
    // Совместимость со старым контрактом (голый boolean) — на случай рассинхрона версий.
    if (res === true) res = { ok: true, how: 'editor' };
    if (res === false || res == null) res = { ok: false, reason: 'no-dir' };

    const show = (text) => {
      let hint = courseBtn.parentElement.querySelector('.ns-course-err');
      if (!hint) {
        hint = document.createElement('div');
        hint.className = 'ns-course-err';
        courseBtn.parentElement.appendChild(hint);
      }
      hint.textContent = text;
    };

    if (res.ok) {
      // Папка открылась в проводнике, а не в редакторе: файлы человек видит, но
      // наставник подхватится только из редактора — говорим об этом прямо, иначе
      // он напишет «начать» в пустоту и решит, что курс сломан.
      if (res.how === 'explorer' || res.how === 'finder') {
        show('Редактор не найден, поэтому открыл папку курса в проводнике: ' + (res.dir || '') +
             '. Чтобы заработал наставник — открой эту папку в VS Code или Cursor ' +
             '(File → Open Folder) и напиши «начать» в панели Claude.');
      }
      return;
    }
    // Три РАЗНЫЕ причины — три разных совета. Раньше на любую печаталось «папка курса
    // не найдена», и человек с целой папкой шёл переустанавливать курс впустую.
    if (res.reason === 'no-editor') {
      show('Курс на месте (' + (res.dir || '') + '), но не нашёлся редактор — ни VS Code, ни Cursor. ' +
           'Поставь любой из них (можно этим же установщиком), потом открой в нём эту папку ' +
           'и напиши «начать» в панели Claude.');
    } else if (res.reason === 'no-mentor') {
      show('Папка курса есть (' + (res.dir || '') + '), но в ней нет файла CLAUDE.md с наставником — ' +
           'распаковка прошла не до конца. Запусти установщик ещё раз с компонентом «Курс».');
    } else {
      show('Папка курса не найдена — курс не входил в эту сборку или папку удалили. ' +
           'Запусти установщик ещё раз с компонентом «Курс», либо спроси бота-помощника.');
    }
  });
  const cursorBtn = $('#ns-cursor');
  if (cursorBtn) {
    // Результат ЖДЁМ: кнопка рисуется по ВЫБОРУ компонента, а не по факту установки —
    // если Cursor не встал, окно не откроется, и слать «открыл редактор» было бы враньём
    // (бот на этом сигнале решает, что человек пошёл работать). Симметрично VS Code.
    cursorBtn.addEventListener('click', async () => {
      let ok = false;
      try { ok = await window.installer.launchCursor(); } catch (_) { ok = false; }
      if (ok) sendOpenEditorTelemetry();
    });
  }
  // reveal in Explorer/Finder — openPath on a .env silently fails on macOS.
  //
  // Результат IPC ЧИТАЕМ. Обе ручки честно возвращают статус: reveal-path отдаёт false,
  // когда файла нет (а на финише с упавшим конфигом ключей и не будет), open-path —
  // {ok:false,error}. Раньше оба вызова стояли однострочными стрелками без обработки:
  // человек жал кнопку, не происходило ничего, и понять, что не так, было неоткуда —
  // тот же «пустой клик», который уже ловили на кнопке редактора.
  const sayNear = (btn, text) => {
    if (!btn || !btn.parentElement) return;
    let note = btn.parentElement.querySelector('.ns-reveal-err');
    if (!note) {
      note = document.createElement('div');
      note.className = 'ns-course-err ns-reveal-err';
      btn.parentElement.appendChild(note);
    }
    note.textContent = text;
  };
  const keysBtnEl = $('#ns-keys');
  keysBtnEl.addEventListener('click', async () => {
    let ok = false;
    try { ok = await window.installer.revealPath(credPath); } catch (_) { ok = false; }
    if (!ok) {
      sayNear(keysBtnEl, 'Файл ключей пока не создан — он появится, когда сохранишь хотя бы один ключ '
        + 'кнопкой «Сохранить ключи» выше. Путь: ' + credPath);
    }
  });
  const logBtnEl = $('#ns-log');
  if (logBtnEl) {
    logBtnEl.addEventListener('click', async () => {
      let res = null;
      try { res = await window.installer.openPath(STATE.logPath); } catch (_) { res = null; }
      if (!res || res.ok !== true) {
        sayNear(logBtnEl, 'Не удалось открыть лог. Нажми «Скопировать отчёт для поддержки» и вставь текст в чат с ботом — '
          + 'хвост лога уже в нём. Сам файл лежит здесь: ' + STATE.logPath);
      }
    });
  }
  const startBtnEl = $('#ns-start');
  if (startBtnEl && startHtmlRel) {
    // Авто-показ ОДИН раз — встроенный просмотр (Shadow DOM-оверлей), НЕ браузер.
    // Копию на рабочий стол кладём по-прежнему сразу, но тихо (без открытия).
    if (!STATE.startHereOpened) {
      STATE.startHereOpened = true;
      saveStartHereQuiet();   // «Что дальше — Hamidun.html» на столе — как раньше
      showStartHereInline();  // памятка читается прямо в окне установщика
    }
    startBtnEl.addEventListener('click', () => showStartHereInline());
    // Браузер — осознанная ВОЗМОЖНОСТЬ: прежний путь openStartHereMemo целиком
    // (копия на стол + системное открытие с фолбэком на вшитую).
    const startExtEl = $('#ns-start-ext');
    if (startExtEl) startExtEl.addEventListener('click', () => openStartHereMemo());
  }
  const saveKeysBtn = $('#ns-save-keys');
  if (saveKeysBtn) saveKeysBtn.addEventListener('click', saveCredentialKeys);
  ns.querySelectorAll('[data-ext]').forEach((b) => b.addEventListener('click', () => window.installer.openExternal(b.dataset.ext)));
  const retry = $('#ns-retry');
  if (retry) retry.addEventListener('click', () => retryFailed(retryList));
  const reportBtnEl = $('#ns-report');
  if (reportBtnEl) reportBtnEl.addEventListener('click', () => copySupportReport());
  // После отрисовки и без ожидания: связь с Anthropic и сводка пака.
  runNetCheck();
  renderPackSummary();
}

const CRED_KEY_NAMES = ['GOOGLE_API_KEY', 'OPENAI_API_KEY', 'ELEVENLABS_API_KEY'];

async function saveCredentialKeys() {
  const status = $('#ns-keys-status');
  const keys = {};
  CRED_KEY_NAMES.forEach((k) => {
    const el = document.getElementById('key-' + k);
    const v = el ? el.value.trim() : '';
    if (v) keys[k] = v; // пустые поля игнорируем
  });
  if (!Object.keys(keys).length) {
    if (status) status.textContent = 'Заполни хотя бы одно поле.';
    return;
  }
  if (status) status.textContent = 'Сохраняю…';
  const res = await window.installer.saveCredentials(keys);
  if (status) {
    status.textContent = res && res.ok
      ? `Сохранено (${(res.saved || []).length}) в .credentials.master.env ✓`
      : 'Не удалось сохранить: ' + humanIoError(res && res.error);
  }
}

// ---- после установки и во время неё: сторож, отчёт поддержке, связь, сводка ----
// Функции новые и стоят в конце файла намеренно: вставка в середину сдвинула бы
// ссылки «файл:строка» из docs/specs на код ниже.

// Имя компонента для текста (сырое; в HTML — только через escapeHtml).
function nameOfId(id) { return (STATE.byId[id] && STATE.byId[id].name) || String(id); }

// «1 скилл / 3 скилла / 5 скиллов».
function ruPlural(n, one, few, many) {
  const a = Math.abs(Number(n) || 0) % 100;
  const b = a % 10;
  if (a > 10 && a < 20) return many;
  if (b > 1 && b < 5) return few;
  if (b === 1) return one;
  return many;
}

// Скрепка появлялась без объяснений: её принимали за чужую программу. Одна строка на
// финише: что это, что установщик запустил её один раз и как запустить снова. Про
// автозапуск здесь ни слова намеренно — решение владельца 06.10: скрепка больше не
// ставится в автозагрузку (правит mascot.ps1 / mascot.sh отдельно). Путь к exe — тот же,
// что в mascot.ps1 ($destDir = %LOCALAPPDATA%\Programs\ClaudeMascot).
function mascotNoteText() {
  const again = STATE.platform === 'darwin'
    ? '⌘+Пробел → «Claude Mascot» (или Finder → домашняя папка → «Программы»).'
    : 'Пуск → «Claude Mascot» (или файл %LOCALAPPDATA%\\Programs\\ClaudeMascot\\claude-mascot.exe).';
  // Установщик мог её НЕ запустить (нет оболочки обычного уровня, UAC выключен…): mascot.ps1 говорит об этом
  // маркером HM-MASCOT launched=0 → STATE.mascotLaunched === false. Тогда ни «запустил», ни «на рабочем столе».
  const notLaunched = STATE.mascotLaunched === false;
  // Как убрать — карточка «Скрепка Claude (маскот)» → «Удалить» (скрепка в REMOVABLE). И честно:
  // сама она больше не стартует, а хуки Claude Code к ней остаются в настройках, поэтому, пока
  // скрепка не запущена, они упираются в закрытый порт и притормаживают работу.
  return 'Скрепка ' + (notLaunched ? '' : 'на рабочем столе ') + '— помощник Claude: показывает, что он сейчас делает, и даёт кнопки ' +
    '«Разрешить / Отклонить» прямо на экране. ' +
    (notLaunched ? 'Установщик не смог запустить её сам, поэтому на экране её пока нет. Запустить: '
      : 'Установщик запустил её один раз после установки. Запустить снова: ') + again +
    ' Убрать совсем: карточка «Скрепка Claude (маскот)» в этом установщике → «Удалить». ' +
    'Пока скрепка не запущена, Claude Code напрасно обращается к ней и из-за этого может притормаживать: ' +
    'запусти её или удали.';
}

// ---- «Пропустить шаг» ------------------------------------------------------
// main шлёт step-stall: 'stalled' — необязательный шаг молчит STALL_SKIP_MIN минут
// (кнопку можно показать), 'alive' — шаг снова пишет вывод (кнопку убрать). Решение о
// пропуске всё равно за main: кнопка лишь просит (skip-step), и отказ показываем честно.
function onStepStall(p) {
  if (!p || !p.id) return;
  if (p.state === 'alive') {
    removeStepSkip(p.id);
    if (typeof handleCopilotStepStall === 'function') handleCopilotStepStall(p);
    return;
  }
  if (p.state === 'stalled') {
    addStepSkip(p.id, p.mins);
    if (typeof handleCopilotStepStall === 'function') handleCopilotStepStall(p);
  }
}

function addStepSkip(id, mins) {
  const step = document.querySelector(`.step[data-id="${id}"]`);
  if (!step || step.querySelector('.step-skip')) return;
  const b = document.createElement('button');
  b.type = 'button';
  b.className = 'btn-sm step-skip';
  b.textContent = 'Пропустить шаг';
  b.title = 'Шаг молчит ' + (Number(mins) || 8) + ' мин. При медленном интернете большая загрузка идёт молча — тогда лучше подождать. ' +
    'Ничего не качается — нажми: компонент необязательный, установка продолжится без него, поставить его можно позже.';
  b.addEventListener('click', async () => {
    b.disabled = true;
    b.textContent = 'Останавливаю…';
    let r = null;
    try { r = await window.installer.skipStep(id); } catch (e) { r = null; }
    if (r && r.ok) {
      appendLog(`[~] «${nameOfId(id)}» — останавливаю шаг по кнопке «Пропустить шаг», установка пойдёт дальше…`);
      return;
    }
    removeStepSkip(id);
    const why = (r && r.reason === 'alive') ? 'шаг снова ожил — пропускать не стал, установка идёт дальше'
      : (r && r.reason === 'required') ? 'это обязательный компонент — его пропустить нельзя'
        : 'шаг уже закончился';
    appendLog(`[~] «${nameOfId(id)}»: ${why}.`);
  });
  step.appendChild(b);
}

function removeStepSkip(id) {
  const step = document.querySelector(`.step[data-id="${id}"]`);
  const b = step ? step.querySelector('.step-skip') : null;
  if (b) b.remove();
}

// ---- «Скопировать отчёт для поддержки» ---------------------------------------
// Что не встало и почему — из того же итога, что ушёл в телеметрию (STATE.lastReport):
// упавшее, необязательное, частичное, жалоба проверки. Текст собирает и чистит MAIN.
function supportSteps() {
  // Посреди прогона прежний итог устарел (повтор идёт) — смотрим на живую карту причин.
  const rep = STATE.runActive === true ? null : STATE.lastReport;
  const errs = (rep && Array.isArray(rep.errors)) ? rep.errors : Array.from((STATE.errorDigest || new Map()).values());
  return errs.slice(0, 10).map((e) => ({ id: e.id, name: nameOfId(e.id), stage: e.stage || '', error: e.error || '' }));
}

async function copySupportReport() {
  // Кнопка живёт и на финише (#ns-report-status), и в плашке помощи во время установки.
  const st = document.getElementById('ns-report-status') || document.getElementById('pb-report-status');
  const say = (t) => { if (st) st.textContent = t; };
  let r = null;
  try {
    r = await window.installer.supportReport({ outcome: supportOutcome(), running: STATE.runActive === true, steps: supportSteps() });
  } catch (e) { r = null; }
  if (r && r.ok) {
    // Не обещаем «ключей нет»: чистка находит известные виды секретов и ПД, а не все возможные.
    say('Отчёт скопирован — вставь его в чат с ботом-помощником (Ctrl+V, на Mac — ⌘+V). ' +
      'Имя пользователя, пути и ключи из текста убраны автоматически; всё равно просмотри его перед отправкой.');
    // Человек вправе видеть, что именно он отправит: показываем скопированный текст.
    openModal({
      id: 'report-preview',
      emoji: '📋',
      title: 'Отчёт скопирован в буфер обмена',
      bodyHtml: '<p class="wi-lead">Вставь его боту-помощнику одним сообщением. Вот что в нём:</p>' +
        '<pre class="report-pre">' + escapeHtml(r.text || '') + '</pre>',
      closeLabel: 'Понятно',
      blocking: false,
    });
  } else {
    say('Скопировать не получилось' + (r && r.error ? ' (' + r.error + ')' : '') +
      '. Открой лог кнопкой «Показать лог для поддержки» и пришли боту файл журнала.');
  } return !!(r && r.ok);
}

// ---- связь с Anthropic из консоли ------------------------------------------
// Браузер через VPN открывает claude.ai, а Claude Code — консольная программа и
// системный прокси Windows не видит: «403», «Unable to connect». main проверяет связь
// тем же сетевым путём, каким пойдёт Claude Code, и находит прокси VPN-клиента. Здесь —
// только рассказ и кнопка с согласием; установку это не блокирует никогда.
async function runNetCheck() {
  const box = document.getElementById('ns-net');
  if (!box) return;
  if (!window.installer.netCheck) { box.remove(); return; }
  let r = null;
  try { r = await window.installer.netCheck(); } catch (e) { r = null; }
  renderNetCheck(r);
}

function tunStepsHtml() {
  return '<ol class="ns-net-steps">' +
    '<li>Открой свой VPN-клиент (Happ, v2rayN, Throne, Hiddify — какой есть).</li>' +
    '<li>Включи режим <b>TUN</b> — в разных клиентах он называется «TUN», «VPN-режим» или «весь трафик». ' +
    'Режима «системный прокси» мало: через него ходит только браузер.</li>' +
    '<li>Перезапусти VS Code (или терминал) и открой Claude снова — он подключится.</li>' +
    '</ol><div class="ns-net-note">Для самой установки VPN не нужен (кроме необязательных Claude Desktop, ChatGPT и Cursor — их сайты без VPN могут не открыться) — он нужен для входа и работы Claude.</div>';
}

function renderNetCheck(r) {
  const box = document.getElementById('ns-net');
  if (!box) return;
  const res = r || {};
  if (res.kind === 'skipped') { box.remove(); return; }   // пробный прогон: в сеть не ходили
  box.className = 'ns-net';
  if (res.kind === 'reachable') {
    box.classList.add('ok');
    box.textContent = '✓ Связь с серверами Claude из консоли есть — Claude Code сможет подключиться.';
    return;
  }
  if (res.configuredKind === 'reachable') {
    box.classList.add('ok');
    box.textContent = '✓ Напрямую серверы Claude не отвечают, но Claude Code настроен ходить через прокси ' +
      (res.configured || '') + ' — через него связь есть.';
    return;
  }
  box.classList.add('warn');
  const detail = escapeHtml(res.detail || 'проверить не удалось');
  const note = (t) => '<div class="ns-net-note">' + t + '</div>';
  // Совет — по ВИДУ ответа, а не один на все случаи: раньше «нужен VPN на весь компьютер» говорилось
  // и когда нет интернета, и когда соединение подменяет антивирус, и когда упала сама проверка.
  if (res.kind === 'unknown') {
    box.innerHTML = '<b>Связь с серверами Anthropic проверить не удалось</b> (' + detail + '). ' +
      'Это не значит, что связи нет: открой Claude Code и посмотри, подключится ли он. Если нет — включи VPN на весь компьютер (режим TUN).';
    return;
  }
  if (res.kind === 'offline') {
    box.innerHTML = '<b>Похоже, нет выхода в интернет</b> (' + detail + '). Установку это не портит, но без сети Claude Code не заработает.' +
      note('Проверь подключение (Wi-Fi или кабель). Когда сеть появится, просто открой Claude Code — заново ставить ничего не нужно.');
    return;
  }
  if (res.kind === 'tls') {
    box.innerHTML = '<b>Соединение с серверами Anthropic кто-то подменяет</b> (' + detail + '). Установку это не портит, но входу и работе Claude Code это мешает.' +
      note('Чаще всего это антивирус с проверкой защищённых соединений (HTTPS) или корпоративный прокси. Отключи проверку HTTPS («веб-защиту») ' +
        'в антивирусе и перезапусти VS Code. На рабочем компьютере спроси администратора про корневой сертификат — его указывают в переменной NODE_EXTRA_CA_CERTS.');
    return;
  }
  let html = '<b>Claude Code пока не достучится до серверов Anthropic</b> (' + detail + '). ' +
    'Установку это не портит, но для входа и работы нужен VPN на весь компьютер.';
  if (res.configuredUnreadable) {
    // Значение прокси на экран не выводим (в адресе бывает пароль) и заменить его не предлагаем.
    html += note('В настройках Claude Code уже прописан прокси, но разобрать его адрес не получилось, поэтому заменить его я не предлагаю. ' +
      'Проверь строки HTTPS_PROXY и HTTP_PROXY в файле settings.json в папке .claude твоего профиля — или включи в VPN-клиенте режим TUN.') + tunStepsHtml();
  } else if (res.configured && res.configuredKind) {
    html += note('В настройках Claude Code прописан прокси <code>' + escapeHtml(res.configured) +
      '</code>, но через него связи нет — включи VPN-клиент. Не пользуешься им больше — убери строки HTTPS_PROXY и ' +
      'HTTP_PROXY из файла settings.json в папке .claude твоего профиля.');
  } else if (res.proxy && res.proxy.kind === 'geo') {
    // Прокси VPN-клиента отвечает, но Anthropic отказывает уже ему: дело в стране выходного адреса.
    html += note('VPN-клиент включён (системный прокси <code>' + escapeHtml(res.proxy.url || '') + '</code>), но Anthropic отказывает и через него: ' +
      'выходной адрес VPN — в стране, которую он не пускает. Смени сервер или страну в VPN-клиенте и проверь снова.');
  } else if (res.proxy && res.proxy.works && res.proxy.url) {
    html += note('Похоже, VPN-клиент включён в режиме «системный прокси» (<code>' +
      escapeHtml(res.proxy.url) + '</code>): браузер через него ходит, а Claude Code — нет. Могу прописать этот ' +
      'прокси в настройки Claude Code — тогда он тоже пойдёт через VPN.') +
      '<button type="button" id="ns-proxy" class="btn-sm">Прописать прокси для Claude Code</button>';
  } else {
    html += tunStepsHtml();
  }
  box.innerHTML = html;
  const pb = document.getElementById('ns-proxy');
  if (pb) pb.addEventListener('click', () => applyProxyClick(res.proxy.url));
}

const PROXY_FAIL_TEXT = {
  'existing-proxy': 'в настройках Claude Code уже прописан другой прокси — заменять его не стал',
  'no-local-proxy': 'системный прокси уже выключен или сменился — проверь VPN-клиент и нажми ещё раз',
  'proxy-not-working': 'через прокси серверы Claude сейчас не отвечают — ничего не записал',
  'invalid-json': 'файл ~/.claude/settings.json повреждён (это не JSON) — не трогал его',
  'env-not-object': 'в ~/.claude/settings.json поле env устроено необычно — не трогал файл',
  'not-object': 'файл ~/.claude/settings.json устроен необычно — не трогал его',
  'not-regular-file': 'файл настроек — ссылка или папка, а не обычный файл — не трогал его',
  'link-in-path': 'папка .claude (или путь к ней) — ссылка (junction/symlink), а не обычная папка — писать через ссылку не стал, ничего не изменил',
  'read-failed': 'не получилось прочитать ~/.claude/settings.json — ничего не записал',
  'write-failed': 'не получилось записать ~/.claude/settings.json',
};

async function applyProxyClick(url) {
  const yes = window.confirm('Прописать прокси VPN-клиента в настройки Claude Code?\n\n' +
    'В файл ~/.claude/settings.json (блок "env") добавятся HTTPS_PROXY и HTTP_PROXY = ' + url +
    ' и NO_PROXY для локальных адресов. Остальные настройки не меняются, рядом сохранится копия файла.\n\n' +
    'Важно: пока прокси прописан, Claude Code работает только при ВКЛЮЧЁННОМ VPN-клиенте. ' +
    'Выключишь клиент — Claude Code перестанет подключаться, пока не включишь его снова или не уберёшь эти строки.\n\n' +
    'Прописать?');
  if (!yes) return { ok: false, reason: 'declined' };
  const pb = document.getElementById('ns-proxy');
  if (pb) { pb.disabled = true; pb.textContent = 'Записываю…'; }
  let r = null;
  try { r = await window.installer.applyProxy(); } catch (e) { r = null; }
  const box = document.getElementById('ns-net');
  if (!box) return r || { ok: false };
  if (r && r.ok) {
    box.className = 'ns-net ok';
    box.textContent = '✓ Прокси ' + (r.url || '') + ' прописан в ' + (r.path || '~/.claude/settings.json') +
      (r.backup ? ' (копия прежнего файла: ' + r.backup + ')' : '') +
      '. Перезапусти VS Code или терминал — Claude Code пойдёт через VPN.';
    return r;
  }
  if (pb) { pb.disabled = false; pb.textContent = 'Прописать прокси для Claude Code'; }
  const why = (r && PROXY_FAIL_TEXT[r.reason]) || 'не получилось';
  const note = document.createElement('div');
  note.className = 'ns-net-note';
  note.textContent = 'Не прописал: ' + why + '. Надёжнее — включить в VPN-клиенте режим TUN («весь трафик»).';
  box.appendChild(note); return r || { ok: false };
}

// ---- сводка пака -------------------------------------------------------------
// «Что встало и где список»: люди не находили, что за скиллы им поставили и сколько
// их. Число берём из сводки, которую пишет config-скрипт; нет сводки — молчим.
async function renderPackSummary() {
  const box = document.getElementById('ns-pack');
  if (!box || !window.installer.packSummary) return;
  const configHere = !!(STATE.installedEver && STATE.installedEver.has('config')) ||
    !!(STATE.detected && STATE.detected.config && STATE.detected.config.installed);
  if (!configHere) return;
  let r = null;
  try { r = await window.installer.packSummary(); } catch (e) { return; }
  if (!r || !r.ok) return;
  const parts = [];
  if (Number.isFinite(r.skills)) parts.push(r.skills + ' ' + ruPlural(r.skills, 'скилл', 'скилла', 'скиллов'));
  if (Number.isFinite(r.agents)) parts.push(r.agents + ' ' + ruPlural(r.agents, 'агент', 'агента', 'агентов'));
  if (!parts.length) return;
  // Где они работают — людям это не очевидно (искали скиллы в приложении Claude и на claude.ai).
  box.innerHTML = '🧩 Из конфига в Claude Code установлено ' + parts.join(' и ') + '. ' +
    'Работают они в Claude Code — в панели ✳ в VS Code или после команды <code>claude</code> в терминале; ' +
    'в обычном чате приложения Claude, на claude.ai и в телефоне их нет. ' +
    (r.catalog
      ? 'Что каждый умеет — в каталоге <code>~/.claude/CATALOG.md</code>. ' +
        '<button type="button" id="ns-catalog" class="btn-sm">Показать каталог</button>'
      : 'Они лежат в папке <code>~/.claude/skills</code>.');
  box.classList.remove('hidden');
  const cb = document.getElementById('ns-catalog');
  if (cb) cb.addEventListener('click', async () => {
    let ok = false;
    try { ok = await window.installer.revealCatalog(); } catch (e) { ok = false; }
    if (!ok) cb.textContent = 'Каталог не найден';
  });
}

// Строка чеклиста «Проверка установки» на финише (её зовёт renderNextSteps): ✓ или ✕ и
// ярлык проверки. Под КРАСНОЙ строкой — пояснение «что это и что делать», но только для
// ярлыков, которые сами этого не говорят (HMRunStatus.checkFailWhy): «Запуск claude в
// PowerShell» без него читается как «Claude Code не установился», хотя в cmd он работает.
// Ярлык печатает скрипт, а пояснение живёт в run-status.js, поэтому оба — через escapeHtml.
// Сбой помощника не должен гасить финишный экран: без пояснения строка рисуется как раньше.
function checkLiHtml(st, label) {
  const good = st === 'ok';
  let why = null;
  try {
    const rs = window.HMRunStatus;
    if (!good && rs && typeof rs.checkFailWhy === 'function') why = rs.checkFailWhy(label);
  } catch (e) { why = null; }
  const whyHtml = why ? `<span class="ns-check-why">${escapeHtml(why.hint)}</span>` : '';
  return `<li class="${good ? 'ok' : 'fail'}${why ? ' has-why' : ''}"><span class="mark">${good ? '✓' : '✕'}</span><span>${escapeHtml(label)}${whyHtml}</span></li>`;
}

// ---- «Проверить и починить» -----------------------------------------------------
// У человека, у которого всё уже стоит, «Установить» погашена: детект снял галочки, ставить
// нечего, и ни одна починка, спрятанная в скрипты компонентов, до него не доезжала. Починки
// профиля (настройки Claude Code, PATH, политика PowerShell, первый запуск VS Code, старый
// автозапуск скрепки) живут в скрытом шаге verify: он идёт последним в КАЖДОМ прогоне и
// чинит то, чего в этом прогоне нет в HM_SELECTED. Кнопка запускает ровно его одного.
function repairAvailable() {
  const n = selectedIds().filter((id) => !(STATE.byId[id] && STATE.byId[id].hidden)).length;
  return n === 0 && !!STATE.detectDone && !STATE.vendorBlocked && !!(STATE.byId && STATE.byId.verify);
}

// Окружение прогона ремонта. HM_SELECTED = только verify: для verify «выбран» значит «этот
// прогон поставил компонент сам и починил его в своём скрипте», а здесь не ставится ничего —
// иначе он пропустил бы починки по компонентам, которых мы не трогали.
function repairEnv() {
  const env = envForRun();
  env.HM_SELECTED = 'verify';
  return env;
}

// Строки, которые verify напечатал в прогоне ремонта (CHECK-строки сюда не попадают — они
// идут в чеклист). Из них на финише складывается «что сделала проверка».
function collectRepairLine(line) {
  const t = String(line == null ? '' : line).replace(/\s+/g, ' ').trim().slice(0, 300);
  if (!t || /^\[debug\]/i.test(t) || /^Финальная проверка/i.test(t)) return;
  if (!STATE.repairLines) STATE.repairLines = [];
  if (STATE.repairLines.length < 80 && STATE.repairLines.indexOf(t) === -1) STATE.repairLines.push(t);
}

// Строки verify о неудаче («починка не удалась», «не удалось»): ok прогона они не роняют
// (verify по замыслу идёт дальше), но «всё починено» про такой прогон сказать нельзя.
const REPAIR_TROUBLE_RE = /не удал|ошибк|не смог|пропущен|не нашл/i;

function repairTitles(report) {
  const lines = STATE.repairLines || [];
  if (!report.ok) {
    return {
      title: 'Проверка нашла проблемы',
      sub: 'Ничего не переустанавливалось. Что нашлось — ниже. Нажми «Скопировать отчёт для поддержки» и вставь текст в чат с ботом-помощником.',
    };
  }
  if (lines.some((l) => REPAIR_TROUBLE_RE.test(l))) {
    return {
      title: 'Проверка завершена, но кое-что не починилось',
      sub: 'Что именно — ниже. Работать это обычно не мешает; если что-то не запускается, нажми «Скопировать отчёт для поддержки».',
    };
  }
  return lines.length
    ? { title: 'Проверка и починка завершены', sub: 'Установленное не переустанавливалось. Что именно сделала проверка — ниже.' }
    : { title: 'Проверка завершена: всё на месте', sub: 'Чинить было нечего. Установленное не переустанавливалось.' };
}

// Финиш ремонта: не «Всё установлено, три шага», а «что сделала проверка» + чеклист +
// связь с Anthropic + помощь. Тексты скриптов (строки verify, ярлыки) — только через escapeHtml.
function renderRepairFinish(report) {
  const ns = $('#next-steps');
  const links = (STATE.config && STATE.config.links) || {};
  const fin = (STATE.config && STATE.config.finish) || {};
  const botH = botHandle();
  const lines = STATE.repairLines || [];
  const shown = lines.slice(0, 12);
  const more = lines.length - shown.length;
  const didHtml = shown.length
    ? '<div class="ns-note ns-repair"><b>Что сделала проверка</b><ul class="ns-repair-list">' +
      shown.map((l) => '<li>' + escapeHtml(l) + '</li>').join('') + '</ul>' +
      (more > 0 ? '<div class="ns-repair-more">…и ещё ' + more + ' ' + ruPlural(more, 'строка', 'строки', 'строк') + ' — в журнале.</div>' : '') +
      '</div>'
    : '<div class="ns-note ns-repair"><b>Что сделала проверка:</b> менять ничего не пришлось — известных неполадок в настройках профиля не нашлось. Установленное не переустанавливалось.</div>';
  const restartHint = shown.length
    ? '<div class="ns-note">Если проверка что-то поменяла (PATH, политику PowerShell, настройки Claude Code), закрой VS Code и все терминалы и открой заново: уже запущенные окна изменений не увидят.</div>'
    : '';
  // «skip» (компонент в прогоне не выбирался) в ремонте — это все проверки подряд: показывать
  // нечего. Остаются только ✓ и ✕, которые verify напечатал.
  const rows = (STATE.checks || []).filter((c) => (c.status || (c.ok ? 'ok' : 'fail')) !== 'skip');
  const checksHtml = rows.length
    ? '<div class="ns-checks"><div class="ns-checks-title">Проверка</div><ul class="ns-check-list">' +
      rows.map((c) => checkLiHtml(c.status || (c.ok ? 'ok' : 'fail'), c.label)).join('') + '</ul></div>'
    : '';
  const failIds = report.failed || [];
  const failHtml = report.ok ? '' :
    '<div class="ns-fail">Проверка нашла проблемы' +
    (failIds.length ? ': <b>' + failIds.map((i) => escapeHtml(nameOfId(i))).join(', ') + '</b>' : '') +
    '. Починить автоматически не вышло — нажми «Скопировать отчёт для поддержки» ниже и вставь текст в чат с ' + escapeHtml(botH) + ': разберёмся.</div>';
  const botBase = links.bot || '';
  const isWin = STATE.platform === 'win32';
  const botUrl = botBase
    ? (failIds.length ? window.HMFinishLink.botUrl(botBase, window.HMFinishLink.botStartPayload(failIds, isWin, 'installed')) : botBase)
    : '';
  const botBtn = botUrl ? '<button type="button" class="btn-sm" data-ext="' + escapeHtml(botUrl) + '">Спросить бота ' + escapeHtml(botH) + '</button>' : '';
  const startBtn = fin.startHtmlRelPath ? '<button type="button" id="ns-start" class="btn-sm">📌 Памятка «Что дальше»</button>' : '';
  const logBtn = STATE.logPath ? '<button type="button" id="ns-log" class="btn-sm">Показать лог для поддержки</button>' : '';
  ns.innerHTML =
    '<div class="ns-title">Проверка и починка</div>' +
    didHtml + restartHint + checksHtml + failHtml +
    '<div class="ns-net" id="ns-net">Проверяю, дойдёт ли Claude Code до серверов Anthropic…</div>' +
    '<div class="ns-note ns-pack hidden" id="ns-pack"></div>' +
    '<div class="ns-actions">' +
      '<button type="button" id="ns-repair-again" class="btn-sm' + (report.ok ? '' : ' primary') + '">Проверить ещё раз</button>' +
      '<button type="button" id="ns-report" class="btn-sm">📋 Скопировать отчёт для поддержки</button>' +
      logBtn + startBtn + botBtn +
    '</div>' +
    '<div class="ns-report-status" id="ns-report-status"></div>';
  ns.classList.remove('hidden');
  ns.querySelectorAll('[data-ext]').forEach((b) => b.addEventListener('click', () => window.installer.openExternal(b.dataset.ext)));
  const again = $('#ns-repair-again');
  if (again) again.addEventListener('click', () => startInstall({ repair: true }));
  const rep = $('#ns-report');
  if (rep) rep.addEventListener('click', () => copySupportReport());
  const logEl = $('#ns-log');
  if (logEl) logEl.addEventListener('click', async () => {
    let res = null;
    try { res = await window.installer.openPath(STATE.logPath); } catch (_) { res = null; }
    const st = $('#ns-report-status');
    if ((!res || res.ok !== true) && st) {
      st.textContent = 'Не удалось открыть лог. Нажми «Скопировать отчёт для поддержки» — хвост лога уже в нём. Файл лежит здесь: ' + STATE.logPath;
    }
  });
  const memo = $('#ns-start');
  if (memo) memo.addEventListener('click', () => showStartHereInline());
  runNetCheck();
  renderPackSummary();
}

// ---- помощь: payload для бота и итог для отчёта (C09) ------------------------------
// Финишная кнопка бота строилась из `res.failed`, а verify всегда выходит с кодом 0: когда
// красной была ТОЛЬКО проверка после установки, бот получал installed_<os>, хотя отчёт
// ушёл с ok=False. Берём итог прогона (run-status.js): упавшие обязательные + компонент,
// названный красной проверкой.
function botFailedIds(failed) {
  const rep = STATE.lastReport;
  if (rep && Array.isArray(rep.failed) && rep.failed.length) return rep.failed;
  return failed || [];
}

// Нерешённые обязательные провалы ПРЯМО СЕЙЧАС (идёт прогон): корневые причины из badEver,
// без «пропущен из-за зависимости» и без необязательных.
function failedIdsNow() {
  if (STATE.runActive !== true && STATE.lastReport && Array.isArray(STATE.lastReport.failed)) {
    return STATE.lastReport.failed.slice();
  }
  const out = [];
  if (STATE.badEver && typeof STATE.badEver.forEach === 'function') {
    STATE.badEver.forEach((kind, id) => { if (['net', 'integrity', 'env', 'fail'].indexOf(kind) !== -1) out.push(id); });
  }
  return out;
}

// Адрес бота для плашки помощи: тот же payload, что у финишной кнопки; ничего не упало —
// голая ссылка (как было), потому что «installed_*» посреди установки было бы враньём.
function botUrlForState() {
  const links = (STATE.config && STATE.config.links) || {};
  const base = links.bot || '';
  if (!base) return '';
  const ids = failedIdsNow();
  if (!ids.length) return base;
  const isWin = STATE.platform === 'win32';
  return window.HMFinishLink.botUrl(base, window.HMFinishLink.botStartPayload(ids, isWin, 'installed'));
}

// Одна строка «Итог» в отчёте для поддержки — по состоянию прогона: идёт / ремонт / установка.
function supportOutcome() {
  const rep = STATE.lastReport || {};
  if (STATE.runActive === true) {
    const cur = STATE.currentStepId ? nameOfId(STATE.currentStepId) : '';
    return 'установка идёт' + (cur ? ', сейчас шаг «' + cur + '»' : '');
  }
  const names = (rep.failed || []).map(nameOfId).join(', ');
  if (STATE.repairMode) return rep.ok ? 'проверка и починка прошли' : 'проверка нашла проблемы: ' + names;
  return rep.ok
    ? 'установка прошла' + (rep.errors && rep.errors.length ? ' (есть оговорки ниже)' : '')
    : 'не встало: ' + names;
}

// ==========================================================================
// Embedded Nika Diagnostics & Interactive Q&A Copilot Controller
// (100% Local Offline Knowledge Base + System One Decision Classifier, $0 API)
// ==========================================================================

const COPILOT_STATE = {
  messages: [],
  selectMessages: [],
  historyLines: [],
  collapsed: false,
  isActionRunning: false,
  online: typeof navigator !== 'undefined' ? navigator.onLine !== false : true,
  rafPending: false,
  latestActionCard: null
};

function initSelectNikaDrawer() {
  const trigger = document.getElementById('btn-ask-nika-select');
  const drawer = document.getElementById('select-nika-drawer');
  const closeBtn = document.getElementById('select-nika-close');
  const form = document.getElementById('select-nika-form');
  const input = document.getElementById('select-nika-input');
  const chips = document.getElementById('select-nika-chips');
  if (!drawer) return;

  if (trigger) {
    trigger.addEventListener('click', () => {
      const opening = drawer.classList.contains('hidden');
      drawer.classList.toggle('hidden');
      if (opening && COPILOT_STATE.selectMessages.length === 0) {
        COPILOT_STATE.selectMessages.push({
          role: 'nika',
          text: tUi('copilot.greeting', null, 'Привет! Я работаю локально прямо внутри установщика без облачных ключей. Спроси про выбор харнессов, 5-слойную память, VPN или ошибки.')
        });
        renderSelectNikaFeed();
      }
      if (opening && input) input.focus();
    });
  }
  if (closeBtn) {
    closeBtn.addEventListener('click', () => drawer.classList.add('hidden'));
  }
  if (chips) {
    chips.querySelectorAll('.copilot-chip').forEach((chip) => {
      chip.addEventListener('click', () => {
        const q = chip.textContent ? chip.textContent.trim() : '';
        const intent = (chip.dataset.qKey || '').replace(/^copilot\./, '');
        if (q) askNikaQuestion(q, 'select', intent);
      });
    });
  }
  if (form && input) {
    form.addEventListener('submit', (e) => {
      e.preventDefault();
      const q = input.value.trim();
      if (!q) return;
      input.value = '';
      askNikaQuestion(q, 'select');
    });
  }
}

function renderSelectNikaFeed() {
  const feed = document.getElementById('select-nika-feed');
  if (!feed) return;
  feed.innerHTML = COPILOT_STATE.selectMessages.map((m) => {
    if (m.role === 'user') {
      return `<div class="copilot-card copilot-card--user"><div class="copilot-summary">${escapeHtml(m.text)}</div></div>`;
    }
    return `<div class="copilot-card copilot-card--nika"><div class="copilot-card-head"><span class="severity-badge severity-nika">NIKA</span></div><div class="copilot-root-cause" style="margin:0;color:var(--nd-text)">${escapeHtml(m.text)}</div></div>`;
  }).join('');
  feed.scrollTop = feed.scrollHeight;
}

function localNikaFallbackAnswer(question, lang, intent) {
  const q = String(question || '').toLowerCase();
  const loc = String(lang || STATE.lang || 'ru').toLowerCase();
  // Тема быстрого вопроса (чип) приходит явно — q_vpn / q_memory / q_harnesses / q_safe. Тогда текст
  // вопроса разбирать не нужно; регулярки ниже — только для вопроса, набранного руками.
  const topic = String(intent || '').replace(/^copilot\./, '');
  const isVpn = /vpn|впн|tun|росси|рф|region|région|región|região|bloque|حجب|شبكة/.test(q);
  const isMem = /памят|memory|5-layer|5 сло|мемор|decide|decision|ذاكرة|mémoire|memória|memoria/.test(q);
  const isHar = /харнес|harness|harnais|arnes|openclaw|opencode|deepseek|дипсик|kimi|кими|hermes|гермес|codex|кодекс|وكلاء|محرك/.test(q);
  const isSafe = /затр|перезапиш|безопас|настройк|overwrite|safe|preserve|إعدادات|écras|préserv|réglages|paramètres|sobrescrev|sobrescrib|sobreescrib|configura|ajustes|conserv/.test(q);
  // Пути и имена файлов внутри арабского текста — в изоляции LRI…PDI: иначе «~/.claude» в строке
  // справа налево читается перевёрнутым («claude./~»).
  const ltr = (s) => '⁦' + s + '⁩';

  const answers = {
    ru: {
      vpn: 'Для самой установки VPN НЕ нужен: основные пакеты (Git, Node 24 LTS, Claude Code, конфиг с 330 скиллами, uv, Python) ставятся локально с проверкой SHA-256. Системный VPN в режиме TUN понадобится уже ПОСЛЕ установки при входе в аккаунт Claude из РФ.',
      mem: 'Компонент «5-слойная память ИИ + System One» развёртывает в ~/.ai-memory 5 слоёв (индекс MEMORY.md, заметки, JSON-граф связей, траектории отладки и журнал сессий) плюс локальную офлайн-модель решений ai-decide и MCP-сервер ($0 API, 0 байт наружу).',
      har: 'Codex, DeepSeek и Kimi Code помогают работать с кодом. Hermes выполняет задачи в своём профиле, OpenClaw запускает навыки через локальный шлюз, а OpenCode работает в терминале.',
      safe: 'Твои данные в безопасности: если ~/.claude, заметки памяти или Hermes уже установлены на компьютере, установщик работает строго аддитивно — докладывает только недостающее и никогда не затирает твои ключи, историю и конфиги.',
      def: 'Я слежу за логом установки локально (без внешних API-ключей). Если шаг столкнётся с блокировкой файла Python, кириллицей в пути Windows или карантином macOS Gatekeeper — здесь сразу появится кнопка исправления в 1 клик.'
    },
    en: {
      vpn: 'No VPN is needed during installation itself: core tools (Git, Node 24 LTS, Claude Code, 330-skill config, uv, Python) verify SHA-256 checksums locally. A system-wide TUN VPN is only needed after setup if signing in from restricted regions.',
      mem: 'The 5-Layer AI Memory + System One package sets up ~/.ai-memory (MEMORY.md hot index, notes, JSON graph, debug trajectories, session logs) plus the local offline ai-decide classifier CLI and stdio MCP server ($0 cloud API cost).',
      har: 'Codex, DeepSeek and Kimi Code help with coding. Hermes runs tasks in its own profile, OpenClaw runs skills through a local gateway, and OpenCode works in the terminal.',
      safe: 'Strictly non-destructive: existing ~/.claude configs, ~/.ai-memory notes, and host Hermes installations are preserved. Additive mode only adds missing files and never overwrites your keys or settings.',
      def: 'I monitor the installation log locally on your device with zero external API calls. If a Python venv lock, non-ASCII path issue, or macOS Gatekeeper quarantine appears, a 1-click fix button will show up right here.'
    },
    ar: {
      vpn: 'لا تحتاج إلى VPN أثناء التثبيت نفسه؛ يتم التحقق من الحزم محلياً عبر SHA-256. ستحتاج إلى VPN بوضع TUN بعد التثبيت فقط عند تسجيل الدخول من المناطق المقيدة.',
      mem: 'تُنشئ حزمة الذاكرة خماسية الطبقات مجلد ' + ltr('~/.ai-memory') + ' (الفهرس السريع، الملاحظات، الرسم البياني، مسارات التصحيح، سجلات الجلسات) مع مصنف القرارات المحلي ai-decide وخادم MCP دون أي اتصال سحابي.',
      har: 'تساعدك أدوات Codex وDeepSeek وKimi Code في البرمجة. ينفذ Hermes المهام في ملف تعريف مستقل، ويشغّل OpenClaw المهارات عبر بوابة محلية، ويعمل OpenCode في الطرفية.',
      safe: 'آمن تماماً: يعمل المثبّت بالوضع الإضافي ولا يستبدل ملفات ' + ltr('~/.claude') + ' أو ملاحظاتك أو تثبيت Hermes الموجود على جهازك.',
      def: 'أراقب سجل التثبيت محلياً بالكامل دون إرسال بيانات للخارج، وعند ظهور أي خطأ ستظهر أزرار الإصلاح الفوري بنقرة واحدة.'
    },
    fr: {
      vpn: 'Aucun VPN n’est requis pendant l’installation : les paquets principaux sont vérifiés par SHA-256. Un VPN système (mode TUN) n’est utile qu’après l’installation dans les régions restreintes.',
      mem: 'Le module Mémoire IA 5 couches + System One installe ~/.ai-memory (index, notes, graphe, trajectoires, sessions) ainsi que le classifieur local hors ligne ai-decide et son serveur MCP.',
      har: 'Codex, DeepSeek et Kimi Code vous aident à programmer. Hermes exécute des tâches dans son propre profil, OpenClaw lance des compétences via une passerelle locale et OpenCode s’utilise dans le terminal.',
      safe: 'Aucune donnée écrasée : le mode additif préserve vos clés, vos notes ~/.ai-memory, votre dossier ~/.claude et toute installation Hermes existante.',
      def: 'Je supervise le journal localement sans clé API externe et propose des correctifs en 1 clic dès qu’un blocage est détecté.'
    },
    pt: {
      vpn: 'Não é necessário VPN durante a instalação: os pacotes principais são validados via SHA-256 localmente. A VPN em modo TUN só é usada após a instalação em regiões restritas.',
      mem: 'O pacote Memória IA de 5 camadas + System One configura ~/.ai-memory (índice, notas, grafo, trajetórias, sessões) junto com o modelo local offline ai-decide e servidor MCP.',
      har: 'Codex, DeepSeek e Kimi Code ajudam na programação. O Hermes executa tarefas em um perfil próprio, o OpenClaw usa habilidades por meio de um gateway local e o OpenCode funciona no terminal.',
      safe: 'Totalmente seguro: o modo aditivo nunca sobrescreve suas chaves, arquivos em ~/.claude, notas de memória ou o Hermes já instalado.',
      def: 'Monitoro os logs localmente em tempo real sem usar APIs externas e exibo correções em 1 clique caso ocorra algum bloqueio.'
    },
    es: {
      vpn: 'No necesitas VPN durante la instalación: los paquetes principales se verifican localmente con SHA-256. La VPN en modo TUN solo se requiere después en regiones restringidas.',
      mem: 'El módulo Memoria IA de 5 capas + System One despliega ~/.ai-memory (índice, notas, grafo, trayectorias, sesiones) más el clasificador local offline ai-decide y servidor MCP.',
      har: 'Codex, DeepSeek y Kimi Code te ayudan a programar. Hermes ejecuta tareas en su propio perfil, OpenClaw usa habilidades a través de una pasarela local y OpenCode funciona en la terminal.',
      safe: 'Modo aditivo no destructivo: tus claves, notas, carpeta ~/.claude e instalación existente de Hermes nunca se sobrescriben.',
      def: 'Superviso el registro localmente sin claves en la nube y muestro botones de reparación en 1 clic ante cualquier fallo.'
    }
  };
  const pack = answers[loc] || answers.en;
  if (topic === 'q_vpn') return pack.vpn;
  if (topic === 'q_memory') return pack.mem;
  if (topic === 'q_harnesses') return pack.har;
  if (topic === 'q_safe') return pack.safe;
  if (isVpn) return pack.vpn;
  if (isMem) return pack.mem;
  if (isHar) return pack.har;
  if (isSafe) return pack.safe;
  return pack.def;
}

async function askNikaQuestion(question, target, intent) {
  const q = String(question || '').trim();
  if (!q) return;

  if (target === 'select') {
    COPILOT_STATE.selectMessages.push({ role: 'user', text: q });
    if (COPILOT_STATE.selectMessages.length > 20) COPILOT_STATE.selectMessages.shift();
    renderSelectNikaFeed();
  } else {
    pushCopilotCard({ severity: 'USER', summary: q, isUser: true });
  }

  const tailLines = LOG_LINES.slice(-25);
  const stepNow = STATE.currentStepId || STATE.lastFailedStepId || '';
  const failedList = (STATE.badEver && typeof STATE.badEver.forEach === 'function') ? Array.from(STATE.badEver) : [];
  const payload = {
    question: q,
    intent: intent || '',
    lang: STATE.lang || 'ru',
    platform: STATE.platform,
    currentStep: stepNow,
    currentStepId: stepNow,
    failedSteps: failedList,
    lastExitCode: STATE.lastExitCode,
    freeGB: STATE.freeGB,
    selectedIds: typeof selectedIds === 'function' ? selectedIds() : [],
    historyLines: tailLines,
    recentLogs: tailLines
  };

  let answerText = '';
  let actionId = null;
  let pillLabel = null;
  let memoryHint = '';

  try {
    const fn = (window.installer && typeof window.installer.askNika === 'function')
      ? window.installer.askNika
      : ((window.NikaDiagnostics && typeof window.NikaDiagnostics.askNika === 'function')
        ? window.NikaDiagnostics.askNika
        : ((window.NikaDiagnostics && typeof window.NikaDiagnostics.ask === 'function') ? window.NikaDiagnostics.ask : null));
    if (fn) {
      const res = await fn(payload);
      const ans = res && (res.answer || [res.summary, res.body].filter(Boolean).join('\n\n'));
      if (ans) {
        answerText = ans;
        actionId = res.actionId || res.suggestedActionId || null;
        pillLabel = res.pillLabel || res.suggestedPill || null;
        memoryHint = res.memoryHint || '';
      }
    }
  } catch (_) {}

  if (!answerText) {
    answerText = localNikaFallbackAnswer(q, STATE.lang || 'ru', intent);
  }

  if (target === 'select') {
    COPILOT_STATE.selectMessages.push({ role: 'nika', text: answerText });
    if (COPILOT_STATE.selectMessages.length > 20) COPILOT_STATE.selectMessages.shift();
    renderSelectNikaFeed();
  } else {
    pushCopilotCard({
      severity: actionId ? 'FIX_READY' : 'NIKA',
      summary: tUi('copilot.title', null, 'Ника Copilot'),
      rootCause: answerText,
      actionId: actionId || undefined,
      pillLabel: pillLabel || undefined,
      memoryHint: memoryHint || undefined,
      isNikaReply: true
    });
  }
}

function initNikaCopilot() {
  const panel = document.getElementById('nika-copilot');
  if (!panel) return;

  const toggleBtn = document.getElementById('copilot-toggle-btn');
  if (toggleBtn) {
    toggleBtn.addEventListener('click', toggleCopilotCollapse);
  }

  const quickBox = document.getElementById('copilot-quick-questions');
  if (quickBox) {
    quickBox.querySelectorAll('.copilot-chip').forEach((chip) => {
      chip.addEventListener('click', () => {
        const q = chip.textContent ? chip.textContent.trim() : '';
        const intent = (chip.dataset.qKey || '').replace(/^copilot\./, '');
        if (q) askNikaQuestion(q, 'progress', intent);
      });
    });
  }

  const chatForm = document.getElementById('copilot-chat-form');
  const chatInput = document.getElementById('copilot-chat-input');
  if (chatForm && chatInput) {
    chatForm.addEventListener('submit', (e) => {
      e.preventDefault();
      const q = chatInput.value.trim();
      if (!q) return;
      chatInput.value = '';
      askNikaQuestion(q, 'progress');
    });
  }

  window.addEventListener('online', () => updateCopilotNetwork(true));
  window.addEventListener('offline', () => updateCopilotNetwork(false));

  if (COPILOT_STATE.messages.length === 0) {
    pushCopilotCard({
      severity: 'INFO',
      summary: tUi('copilot.title', null, 'Ника Copilot'),
      rootCause: tUi('copilot.greeting', null, 'Привет! Я отслеживаю ход установки в реальном времени. Если что-то пойдёт не так, подскажу решение в один клик — или задай вопрос в поле ниже.')
    });
  } else {
    renderCopilotFeed();
  }
  watchCopilotRunState();
}

function updateCopilotNetwork(isOnline) {
  COPILOT_STATE.online = isOnline;
  const badge = document.getElementById('copilot-status-badge');
  if (badge) {
    badge.textContent = isOnline ? 'online' : 'offline';
    badge.className = `badge ${isOnline ? 'online badge-online' : 'badge-offline'}`;
  }
  if (!isOnline) {
    // Только сообщение, без кнопки: «офлайн-режима» у установщика нет (W4-04), а повторить
    // шаг, пока он идёт, нельзя (W4-01). Что не скачалось — повторяется штатной кнопкой шага.
    pushCopilotCard({
      severity: 'WARN',
      summary: tUi('copilot.net_lost', null, 'Соединение с сетью прервано'),
      rootCause: tUi('copilot.net_lost_cause', null, 'Когда сеть вернётся, шаг, который не скачался, можно будет повторить.')
    });
  }
}

function toggleCopilotCollapse() {
  COPILOT_STATE.collapsed = !COPILOT_STATE.collapsed;
  const layout = document.querySelector('.progress-layout');
  const panel = document.getElementById('nika-copilot');
  if (layout) layout.classList.toggle('copilot-collapsed', COPILOT_STATE.collapsed);
  if (panel) panel.classList.toggle('collapsed', COPILOT_STATE.collapsed);
}

// Имя компонента на языке интерфейса (в русском — как в components.json, дословно).
function nameOfIdUi(id) {
  const c = STATE.byId && STATE.byId[id];
  return c ? (localizeComponent(c).name || String(id)) : String(id);
}

// Действия Ники, которые НЕ запускают повтор шага и потому безопасны посреди идущего прогона.
// Всё остальное (retry_step, release_file_lock, close_vscode_and_retry, switch_to_offline_mode,
// retry_with_linksafe и любой незнакомый id) сводится к retryFailed и во время прогона запрещено:
// второй прогон поверх идущего стирал список шагов и рисовал финиш раньше времени (P0-7, W4-01, W6-01).
const COPILOT_PASSIVE_ACTIONS = new Set(['copy_support_report', 'open_settings', 'apply_system_proxy', 'open_start_here']);
const COPILOT_SELFHEAL_ACTIONS = new Set(['mac_gatekeeper_selfheal', 'detach_quarantine']);
const COPILOT_RETRY_ACTIONS = new Set([
  'retry_step', 'release_file_lock', 'close_vscode_and_retry',
  'switch_to_offline_mode', 'retry_with_linksafe', 'retry_download', 'request_binary_build'
]);

function copilotActionRetriesStep(actionId) {
  const id = String(actionId || '');
  return COPILOT_RETRY_ACTIONS.has(id);
}

// Кнопка недоступна, пока идёт прогон: повтор шага и самолечение образа (оно перезапускает установщик).
function copilotActionBlockedByRun(actionId) {
  const id = String(actionId || '');
  return STATE.runActive === true && (COPILOT_RETRY_ACTIONS.has(id) || COPILOT_SELFHEAL_ACTIONS.has(id));
}

// Подпись кнопки говорит то, что кнопка ДЕЛАЕТ. Раньше у объяснения сбоя она всегда звалась
// «Исправить автоматически», а делала обычный повтор шага (W4-04).
function copilotActionLabel(actionId) {
  const id = String(actionId || '');
  if (id === 'copy_support_report') return tUi('actions.copy_support_report', null, 'Скопировать отчёт для поддержки');
  if (id === 'open_settings') return tUi('actions_ext.open_settings', null, 'Настроить API-ключ');
  if (id === 'apply_system_proxy') return tUi('actions.apply_system_proxy', null, 'Прописать прокси для Claude Code');
  if (COPILOT_SELFHEAL_ACTIONS.has(id)) return tUi('actions.mac_gatekeeper_selfheal', null, 'Снять карантин Gatekeeper');
  return tUi('progress.btn_retry', null, 'Повторить шаг');
}

function applyCopilotDiagnosis(diag, line) {
  if (!diag) return;
  // W3-15 / W4-06: «ничего не нашлось» — не событие. Классификатор отвечает general_info / neutral /
  // unknown_normal на любую строку без совпавшего правила; карточка на каждую такую строку
  // вытесняла из ленты настоящее решение. Такие ответы не показываем НИКОГДА.
  const category = String(diag.category || '');
  if (!category || category === 'general_info' || category === 'neutral' || category === 'unknown_normal' ||
      diag.canonicalCategory === 'unknown_normal') return;
  const text = String(line == null ? '' : line);
  if (diag.requiresRemediation && diag.confidence >= 0.70) {
    const pushWithHint = (pastHint) => {
      pushCopilotCard({
        severity: 'FIX_READY',
        summary: diag.suggestedPill || tUi('copilot_ext.status_issue_detected', null, 'Обнаружена проблема'),
        rootCause: diag.rootCauseHint || category,
        rawLog: text,
        actionId: diag.actionId,
        pillKey: diag.pillKey || '',
        pillLabel: diag.suggestedPill,
        memoryHint: pastHint || ''
      });
    };
    try {
      if (window.NikaDiagnostics && typeof window.NikaDiagnostics.queryMemory === 'function') {
        const mem = window.NikaDiagnostics.queryMemory(category, 4);
        const pickHint = (obj) => {
          if (!obj || !obj.content || obj.content.includes('out of range')) return '';
          if (obj.confidence !== undefined && Number(obj.confidence) < 0.80) return '';
          return obj.content;
        };
        if (mem && typeof mem.then === 'function') {
          mem.then((resolved) => {
            pushWithHint(pickHint(resolved));
          }).catch(() => pushWithHint(''));
          return;
        }
        pushWithHint(pickHint(mem));
        return;
      }
    } catch (_) {}
    pushWithHint('');
  } else {
    pushCopilotCard({
      severity: 'DIAGNOSTIC',
      summary: category,
      rootCause: text.slice(0, 120),
      rawLog: text
    });
  }
}

// Предфильтр журнала: в классификатор идут только строки, похожие на сбой. Английские признаки —
// целыми словами; русские — те формулировки, которыми скрипты установки сообщают о беде.
const COPILOT_ERRISH_RE = /(?:^|\b)(?:error|fail(?:ed|ure)?|exception|denied|locked|ebusy|quarantine|spctl|timeout|refused|missing|enospc|eperm|eacces)\b|ошибка:|не удалось|не совпал sha-256|отказано в доступе|скрепка не заработает/i;
// Заведомо штатные фрагменты: «SHA-256 fail-closed», «0 errors», «0 failed», «0 vulnerabilities»,
// имена пакетов exceptiongroup и async-timeout. Вырезаются ДО проверки — «0 errors, 1 failed»
// всё равно дойдёт до классификатора из-за «1 failed».
const COPILOT_BENIGN_RE = /fail-closed|\b0 errors?\b|\b0 failed\b|\b0 vulnerabilities\b|exceptiongroup|async-timeout/gi;

function handleIncomingCopilotLog(line) {
  if (!line || typeof line !== 'string') return;
  COPILOT_STATE.historyLines.push(line);
  if (COPILOT_STATE.historyLines.length > 20) COPILOT_STATE.historyLines.shift();

  // Fast pre-filter: skip mundane log spam to avoid thrashing
  const probe = line.replace(COPILOT_BENIGN_RE, ' ');
  if (!COPILOT_ERRISH_RE.test(probe)) return;

  const historySnapshot = COPILOT_STATE.historyLines.slice();
  const diagOrPromise = (window.NikaDiagnostics && typeof window.NikaDiagnostics.diagnoseLogEntry === 'function')
    ? window.NikaDiagnostics.diagnoseLogEntry(line, historySnapshot, {
        lang: STATE.lang || 'ru',
        platform: STATE.platform
      })
    : null;

  if (diagOrPromise && typeof diagOrPromise.then === 'function') {
    diagOrPromise.then((d) => applyCopilotDiagnosis(d, line)).catch(() => {});
  } else {
    applyCopilotDiagnosis(diagOrPromise, line);
  }
}

function handleCopilotStepFailure(id, res, tail) {
  STATE.lastFailedStepId = id;
  const r = res || {};
  STATE.lastExitCode = (r.code !== undefined && r.code !== null) ? r.code : 1;
  const rawTail = Array.isArray(tail) ? tail.slice(-5).join('\n') : String(tail || '');
  const stepName = nameOfIdUi(id);
  const applyExpl = (explObj) => {
    const expl = explObj || { summary: r.hint || '', steps: [], quickActionId: 'retry_step' };
    // W5-02: в карточке и первопричина, и шаги «что делать». Раньше шаги показывались, только когда
    // первопричины не было, — то есть переведённое «что делать» человек не видел вовсе.
    const lines = [];
    const cause = String(expl.rootCause || r.hint || '').trim();
    if (cause && cause !== rawTail.trim() && cause !== String(r.error || '').trim()) lines.push(cause);
    (Array.isArray(expl.steps) ? expl.steps : []).filter(Boolean).forEach((s, i) => lines.push((i + 1) + '. ' + s));
    if (!lines.length) lines.push(String(cause || r.error || r.hint || ''));
    // Повтор бесполезен («нет сборки под эту машину», провал сверки подлинности) — основной кнопки
    // нет, только «Скопировать отчёт»: кнопка повтора под словами «повторять бесполезно» была ложью.
    const retryable = expl.retryable !== false;
    const quick = retryable ? String(expl.quickActionId || 'retry_step') : 'copy_support_report';
    pushCopilotCard({
      severity: retryable ? 'FIX_READY' : 'DIAGNOSTIC',
      summary: expl.summary || tUi('copilot.step_failed', { name: stepName }, `Сбой на шаге ${stepName}`),
      rootCause: lines.filter(Boolean).join('\n'),
      rawLog: rawTail || r.error,
      actionId: quick,
      pillLabel: copilotActionLabel(quick)
    });
  };

  const explOrPromise = (window.installer && typeof window.installer.explainFailure === 'function')
    ? window.installer.explainFailure({ code: r.code, rawLog: rawTail, platform: STATE.platform, lang: STATE.lang })
    : ((window.NikaDiagnostics && typeof window.NikaDiagnostics.explainFailure === 'function')
      ? window.NikaDiagnostics.explainFailure({ code: r.code, rawLog: rawTail, platform: STATE.platform, lang: STATE.lang })
      : null);

  if (explOrPromise && typeof explOrPromise.then === 'function') {
    explOrPromise.then(applyExpl).catch(() => applyExpl(null));
  } else {
    applyExpl(explOrPromise);
  }
}

function handleCopilotStepStall(p) {
  if (!p || !p.id) return;
  const name = nameOfIdUi(p.id);
  if (p.state === 'stalled') {
    const mins = p.mins || 5;
    pushCopilotCard({
      severity: 'WARN',
      summary: tUi('copilot.stall_summary', { name, mins }, `Шаг «${name}» молчит ${mins} мин`),
      rootCause: tUi('copilot.stall_cause', null, 'Возможен медленный сетевой канал или длительная распаковка архива.'),
      // Молчащий шаг всё ещё ИДЁТ: «Повторить шаг» запустил бы второй прогон поверх него (W4-01).
      // Пропустить необязательный шаг даёт кнопка на самом шаге; здесь — только отчёт для поддержки.
      actionId: 'copy_support_report',
      pillLabel: tUi('actions.copy_support_report', null, 'Скопировать отчёт для поддержки')
    });
  } else if (p.state === 'alive') {
    pushCopilotCard({
      severity: 'INFO',
      summary: tUi('copilot.alive_summary', { name }, `Шаг «${name}» возобновил активность`),
      rootCause: tUi('copilot.alive_cause', null, 'Процесс установки продолжается в штатном режиме.')
    });
  }
}

function updateNikaCopilotLocale(loc) {
  if (COPILOT_STATE.messages.length === 1 && COPILOT_STATE.messages[0] && COPILOT_STATE.messages[0].severity === 'INFO' && !COPILOT_STATE.messages[0].actionId) {
    COPILOT_STATE.messages[0].summary = tUi('copilot.title', null, 'Ника Copilot');
    COPILOT_STATE.messages[0].rootCause = tUi('copilot.greeting', null, 'Привет! Я отслеживаю ход установки в реальном времени. Если что-то пойдёт не так, подскажу решение в один клик — или задай вопрос в поле ниже.');
  }
  if (COPILOT_STATE.selectMessages.length === 1 && COPILOT_STATE.selectMessages[0] && COPILOT_STATE.selectMessages[0].role === 'nika') {
    COPILOT_STATE.selectMessages[0].text = tUi('copilot.greeting', null, 'Привет! Я работаю локально прямо внутри установщика без облачных ключей. Спроси про выбор харнессов, 5-слойную память, VPN или ошибки.');
  }
  renderCopilotFeed();
  renderSelectNikaFeed();
  syncCopilotPills();
}

function pushCopilotCard(card) {
  if (!card) return;
  if (card.actionId) {
    COPILOT_STATE.latestActionCard = card;
  }
  // Та же карточка второй раз подряд (тот же уровень, то же действие, тот же заголовок) — не дубль
  // в ленте: шумный шаг печатает одну и ту же ошибку десятками строк. Реплики человека и ответы
  // Ники не склеиваем — повторённый вопрос должен быть виден.
  const last = COPILOT_STATE.messages[COPILOT_STATE.messages.length - 1];
  const duplicate = !!last && !card.isUser && !card.isNikaReply && !last.isUser && !last.isNikaReply &&
    String(last.severity || '') === String(card.severity || '') &&
    String(last.actionId || '') === String(card.actionId || '') &&
    String(last.summary || '') === String(card.summary || '') &&
    String(last.rawLog || '') === String(card.rawLog || '');
  if (!duplicate) {
    COPILOT_STATE.messages.push(card);
    if (COPILOT_STATE.messages.length > 30) COPILOT_STATE.messages.shift();
  }
  if (!COPILOT_STATE.rafPending) {
    COPILOT_STATE.rafPending = true;
    const schedule = typeof requestAnimationFrame === 'function' ? requestAnimationFrame : (cb) => setTimeout(cb, 16);
    schedule(() => {
      COPILOT_STATE.rafPending = false;
      renderCopilotFeed();
      syncCopilotPills();
    });
  }
}

// Бейдж серьёзности — словами интерфейса (copilot_ext.badge_*), а не сырым FIX_READY / DIAGNOSTIC.
function copilotSeverityLabel(sev) {
  const key = { INFO: 'badge_info', WARN: 'badge_warn', DIAGNOSTIC: 'badge_diagnostic', FIX_READY: 'badge_fix_ready', CRITICAL: 'badge_critical' }[sev];
  return key ? tUi('copilot_ext.' + key, null, sev) : sev;
}

function renderCopilotFeed() {
  const feed = document.getElementById('copilot-feed');
  if (!feed) return;
  feed.innerHTML = COPILOT_STATE.messages.map(m => {
    if (m.isUser) {
      return `
        <div class="copilot-card copilot-card--user">
          <div class="copilot-summary">${escapeHtml(m.summary || '')}</div>
        </div>
      `;
    }
    const sev = (m.severity || 'INFO').toUpperCase();
    const extraCls = m.isNikaReply ? ' copilot-card--nika' : '';
    return `
      <div class="copilot-card${extraCls}">
        <div class="copilot-card-head">
          <span class="severity-badge severity-${sev.toLowerCase().replace(/_/g, '-')}">${escapeHtml(copilotSeverityLabel(sev))}</span>
        </div>
        <div class="copilot-summary">${escapeHtml(m.summary || '')}</div>
        ${m.rootCause ? `<div class="copilot-root-cause">${escapeHtml(m.rootCause)}</div>` : ''}
        ${m.rawLog ? `<pre class="stack-trace">${escapeHtml(m.rawLog)}</pre>` : ''}
        ${m.memoryHint ? `<div class="copilot-memory-hint">[Memory L4] ${escapeHtml(m.memoryHint)}</div>` : ''}
      </div>
    `;
  }).join('');
  feed.scrollTop = feed.scrollHeight;
}

function renderCopilotPill(card) {
  const dock = document.getElementById('copilot-pills');
  if (!dock || !card || !card.actionId) return;

  const actionId = String(card.actionId);
  const busy = !!COPILOT_STATE.isActionRunning;
  // Идёт прогон — кнопка, ведущая к повтору шага (или к самолечению образа), выключена и говорит
  // почему. Включается сама, когда прогон завершится (watchCopilotRunState).
  const blocked = copilotActionBlockedByRun(actionId);
  const label = (card.pillKey && tUi(card.pillKey, null, '')) || copilotActionLabel(actionId) || card.pillLabel;
  const reportLabel = tUi('actions.copy_support_report', null, 'Скопировать отчёт для поддержки');
  const waitTitle = blocked
    ? ` title="${escapeHtml(tUi('copilot.wait_step_finish', null, 'Дождись завершения текущей установки — затем можно повторить шаг.'))}"`
    : '';
  // Основное действие само «Скопировать отчёт» — второй такой же кнопки не рисуем.
  const reportPill = actionId === 'copy_support_report' ? '' : `
    <button type="button" class="action-pill" data-action="copy_support_report" ${busy ? 'disabled' : ''}>
      ${escapeHtml(reportLabel)}
    </button>`;
  dock.innerHTML = `
    <button type="button" class="action-pill action-pill--primary" data-action="${escapeHtml(actionId)}" ${(busy || blocked) ? 'disabled' : ''}${waitTitle}>
      ${escapeHtml(label)}
    </button>${reportPill}
  `;

  dock.querySelectorAll('.action-pill').forEach(btn => {
    btn.addEventListener('click', () => executeCopilotAction(btn.dataset.action));
  });
}

// Перерисовать кнопки Ники по текущему состоянию (идёт ли прогон, идёт ли действие).
function syncCopilotPills() {
  const card = COPILOT_STATE.latestActionCard || [...COPILOT_STATE.messages].reverse().find(m => m && m.actionId);
  if (card) renderCopilotPill(card);
}

// Прогон начался или закончился → кнопки Ники должны это отразить без нового сообщения в ленте.
// Признак — видимость «Готово» и блока «Что дальше»: finishInstall показывает их, а
// startInstall / retryFailed прячут. Наблюдаем за классом, а не правим сами функции прогона.
function watchCopilotRunState() {
  if (COPILOT_STATE.runWatch || typeof MutationObserver !== 'function') return;
  const targets = [document.getElementById('btn-finish'), document.getElementById('next-steps')].filter(Boolean);
  if (!targets.length) return;
  try {
    const mo = new MutationObserver(() => syncCopilotPills());
    targets.forEach((el) => mo.observe(el, { attributes: true, attributeFilter: ['class'] }));
    COPILOT_STATE.runWatch = mo;
  } catch (_) { /* кнопки всё равно синхронизируются при следующей карточке */ }
}

async function executeCopilotAction(actionId) {
  if (COPILOT_STATE.isActionRunning) return;
  const id = String(actionId || '');
  COPILOT_STATE.isActionRunning = true;
  document.querySelectorAll('.action-pill').forEach(b => { b.disabled = true; });

  const targetId = STATE.lastFailedStepId || STATE.currentStepId;
  // Что действие сделало НА САМОМ ДЕЛЕ: уходит в память решений. Раньше туда всегда писалось
  // success: true — даже когда действие было отклонено или упало (W4-04).
  let success = false;

  try {
    await Promise.resolve();
    if (id === 'copy_support_report') {
      success = (typeof copySupportReport === 'function') ? (await copySupportReport()) === true : false;
    } else if (id === 'open_start_here') {
      if (typeof showStartHereInline === 'function') { showStartHereInline(); success = true; }
    } else if (id === 'open_settings') {
      success = copilotShowKeyFields();
    } else if (id === 'apply_system_proxy') {
      success = await copilotApplySystemProxy();
    } else if (COPILOT_SELFHEAL_ACTIONS.has(id)) {
      success = await copilotMacSelfHeal();
    } else if (!COPILOT_RETRY_ACTIONS.has(id)) {
      success = (typeof copySupportReport === 'function') ? (await copySupportReport()) === true : false;
    } else if (STATE.runActive === true) {
      // Любое действие повтора посреди идущего прогона: второй прогон не запускаем (P0-7 / W4-01 / W6-01).
      pushCopilotCard({
        severity: 'INFO',
        summary: tUi('copilot.wait_step_finish', null, 'Дождись завершения текущей установки — затем можно повторить шаг.')
      });
    } else if (!targetId || !STATE.byId[targetId] || typeof retryFailed !== 'function') {
      pushCopilotCard({
        severity: 'INFO',
        summary: tUi('copilot.retry_nothing', null, 'Повторять нечего: нет шага, который не установился.')
      });
    } else {
      const status = {
        release_file_lock: ['actions.release_lock_status', 'Повтор после проверки блокировки файлов (при необходимости закрой открытый редактор)…'],
        close_vscode_and_retry: ['actions.release_lock_status', 'Повтор после проверки блокировки файлов (при необходимости закрой открытый редактор)…'],
        switch_to_offline_mode: ['actions.offline_retry_status', 'Повторяю шаг из локального кэша установщика…'],
        retry_with_linksafe: ['actions.linksafe_retry_status', 'Повторяю шаг с проверкой безопасного пути (NTFS Junction)…']
      }[id];
      if (status) pushCopilotCard({ severity: 'INFO', summary: tUi(status[0], null, status[1]) });
      if (id === 'release_file_lock' || id === 'close_vscode_and_retry') await new Promise(r => setTimeout(r, 600));
      // За время паузы прогон мог начаться с другой кнопки — retryFailed проверит это ещё раз сам.
      if (STATE.runActive !== true) {
        await retryFailed([targetId]);
        // Успех = шаг после повтора действительно встал, а не «повтор был запущен».
        success = !(STATE.badEver && typeof STATE.badEver.has === 'function' && STATE.badEver.has(targetId));
      }
    }
  } catch (err) {
    success = false;
    pushCopilotCard({ severity: 'WARN', summary: tUi('copilot.action_failed', null, 'Не удалось выполнить действие'), rootCause: String(err) });
  } finally {
    COPILOT_STATE.isActionRunning = false;
    syncCopilotPills();
  }

  try {
    if (window.NikaDiagnostics && typeof window.NikaDiagnostics.recordMemory === 'function') {
      const p = window.NikaDiagnostics.recordMemory({
        type: 'session',
        payload: { actionId: id, timestamp: Date.now(), success: success === true }
      });
      if (p && typeof p.then === 'function') p.catch(() => {});
    }
  } catch (_) {}
}

// «Настроить API-ключ»: поля ключей живут на финишном экране. Есть они на экране — показываем и
// ставим курсор; ещё нет (идёт установка) — честно говорим, где они появятся.
function copilotShowKeyFields() {
  const ns = document.getElementById('next-steps');
  const field = document.getElementById('key-GOOGLE_API_KEY');
  if (ns && field && !ns.classList.contains('hidden')) {
    try { if (typeof field.scrollIntoView === 'function') field.scrollIntoView({ block: 'center' }); } catch (_) {}
    try { field.focus(); } catch (_) {}
    pushCopilotCard({
      severity: 'INFO',
      summary: tUi('copilot.keys_here', null, 'Поля для ключей API — в блоке ниже. Впиши ключ и нажми «Сохранить ключи».')
    });
    return true;
  }
  pushCopilotCard({
    severity: 'INFO',
    summary: tUi('copilot.keys_later', null, 'Ключи API вписываются на финишном экране — блок «API-ключи для доп. сервисов» появится после установки.')
  });
  return false;
}

// «Прописать системный прокси» из чата Ники — ТОЛЬКО через штатный applyProxyClick: диалог
// согласия с предупреждением «Claude Code будет работать только при включённом VPN-клиенте» и
// честный итог. Шаг после этого НЕ повторяем: прокси Claude Code к установке шага отношения
// не имеет (W4-04). Адрес для текста диалога берём из той же проверки связи, что и финиш;
// сам адрес в настройки пишет main — renderer его не передаёт.
async function copilotApplySystemProxy() {
  pushCopilotCard({ severity: 'INFO', summary: tUi('actions.apply_proxy_status', null, 'Проверяю системный прокси VPN-клиента…') });
  let url = '';
  try {
    const nc = (window.installer && typeof window.installer.netCheck === 'function') ? await window.installer.netCheck() : null;
    url = (nc && nc.proxy && nc.proxy.url) ? String(nc.proxy.url) : '';
  } catch (_) { url = ''; }
  const r = await applyProxyClick(url || tUi('copilot.proxy_address_unknown', null, 'адрес системного прокси VPN-клиента'));
  if (r && r.ok) {
    pushCopilotCard({
      severity: 'INFO',
      summary: tUi('copilot.proxy_done', { url: r.url || url || '' },
        `Прокси ${r.url || url || ''} прописан в настройки Claude Code. Перезапусти VS Code или терминал — Claude Code пойдёт через VPN.`)
    });
    return true;
  }
  if (r && r.reason === 'declined') {
    pushCopilotCard({ severity: 'INFO', summary: tUi('copilot.proxy_declined', null, 'Прокси не прописан: запись отменена.') });
    return false;
  }
  const why = (r && PROXY_FAIL_TEXT[r.reason]) || 'не получилось';
  pushCopilotCard({
    severity: 'WARN',
    summary: tUi('copilot.proxy_failed', { why: copilotUiText(why) }, `Не прописал: ${why}. Надёжнее — включить в VPN-клиенте режим TUN («весь трафик»).`)
  });
  return false;
}

// Самолечение образа перезапускает установщик из свежего DMG: текущая сессия при этом теряется.
// Поэтому — только когда main сам сообщил о карантинной копии (vendorBlock), только на macOS и
// только пока установка не идёт (W4-03). Ответ читаем и отказ показываем словами.
async function copilotMacSelfHeal() {
  const allowed = STATE.runActive !== true && STATE.platform === 'darwin' && !!STATE.vendorBlocked &&
    !!(window.installer && typeof window.installer.macSelfHeal === 'function');
  if (!allowed) {
    pushCopilotCard({
      severity: 'WARN',
      summary: tUi('copilot.selfheal_unavailable', null,
        'Снимать карантин сейчас не нужно: эта кнопка работает только на macOS, когда установщик сам сообщил, что запущен из карантинной копии, и когда установка не идёт.')
    });
    return false;
  }
  if (SELF_HEAL_BUSY) {
    pushCopilotCard({ severity: 'INFO', summary: tUi('copilot.selfheal_busy', null, 'Проверка образа уже идёт — подожди несколько секунд.') });
    return false;
  }
  // Общая защёлка с кнопками «Исправить автоматически»: вторая попытка отцепила бы том, с которого
  // уже стартует свежий установщик.
  SELF_HEAL_BUSY = true;
  setSelfHealButtonsBusy(true);
  pushCopilotCard({ severity: 'INFO', summary: tUi('actions.mac_selfheal_status', null, 'Запускаю снятие карантина Gatekeeper…') });
  let res = null;
  try { res = await window.installer.macSelfHeal(); } catch (e) { res = { ok: false, error: String(e) }; }
  if (res && res.ok) {
    // Защёлку не отпускаем: установщик сейчас перезапустится из свежего образа.
    pushCopilotCard({
      severity: 'INFO',
      summary: tUi('copilot.selfheal_ok', null, 'Карантин снят. Через несколько секунд установщик откроется заново из свежего образа.')
    });
    return true;
  }
  SELF_HEAL_BUSY = false;
  setSelfHealButtonsBusy(false);
  const why = String((res && (res.error || res.reason)) || 'неизвестно');
  pushCopilotCard({
    severity: 'WARN',
    summary: tUi('copilot.selfheal_failed', { why: copilotUiText(why) },
      `Снять карантин автоматически не вышло (${why}). Открой инструкцию «Запусти установщик из окна DMG» и выполни команду из неё в Терминале.`)
  });
  return false;
}

// Русская вставка (причина из словаря renderer'а) на языке интерфейса; в русском — как есть.
function copilotUiText(text) {
  if (!STATE.lang || STATE.lang === 'ru') return text;
  try {
    const out = (typeof HM_L10N !== 'undefined' && HM_L10N) ? HM_L10N.translate(text) : null;
    return out == null ? text : out;
  } catch (_) { return text; }
}

// ==========================================================================
// Реактивный локализатор динамического DOM (P0-4, W5-01, W5-12, W5-13, W1-14, W6-09)
// ==========================================================================
// ЗАЧЕМ. Статическая разметка переводится атрибутами data-i18n, но почти всё, что человек видит
// после кнопки «Установить», рисует этот файл — русскими строками: статусы шагов, советы, итог,
// экран «Что дальше», баннеры, модалки, диалоги подтверждения. На любом из пяти неродных языков
// интерфейс возвращался в русский ровно в тот момент, когда начиналась установка.
//
// КАК. Код выше НЕ переписан на шесть языков (он привязан к docs/specs построчно и к тестам
// дословно): он по-прежнему производит русский текст. Локализатор смотрит на то, что реально попало
// в DOM, и переводит по каталогу src/locales/*.json:
//   • точная фраза                     → dyn.* и любой ключ каталога с тем же русским текстом;
//   • шаблон с {{параметрами}}         → «Шаг молчит {{mins}} мин», «{{n}} из {{total}} выбрано»;
//   • целый блок с разметкой           → dyn_html.* / tips.*: <b>, <code>, <kbd> остаются на месте, а
//                                         вложенные кнопки и блоки ([[1]], [[2]]) ПЕРЕНОСЯТСЯ теми же
//                                         узлами — обработчики и id не теряются;
//   • данные сборки                    → имя / описание / подсказка «?» / sizeNote компонента, группа,
//                                         набор скиллов — по id из components.json и packs.json;
//   • «<компонент> — <статус>», строки через « · », предложения по одному, размеры «62 МБ».
// Переведённое помнит свой русский исходник: при смене языка переводится заново из него, при
// возврате к русскому — восстанавливается дословно.
//
// ИНВАРИАНТ. Пока язык русский и ни разу не менялся, локализатор не делает НИЧЕГО: наблюдатель не
// создан, DOM не читается и не пишется. Он включается первой сменой языка на неродной и
// выключается, вернув русский текст на место. Без window.HMI18nUI (стенд тестов) он не ставится вовсе.
const HM_L10N = (function () {
  const CYR = /[А-Яа-яЁё]/;
  // Что не переводим никогда: журнал и сырые строки журнала, текст отчёта для бота, реплики самого
  // человека, имена скиллов, сам переключатель языка и документ памятки.
  const SKIP_SEL = '#log, .log, .stack-trace, .report-pre, script, style, .lang-selector-wrap, .copilot-card--user, .skill-chip, .memo-doc';
  // Строчная разметка без атрибутов — часть фразы; всё остальное внутри блока — «вложенный элемент».
  const INLINE = { B: 1, I: 1, EM: 1, STRONG: 1, U: 1, CODE: 1, KBD: 1, BR: 1 };
  const ATTRS = ['title', 'aria-label', 'placeholder', 'alt'];
  // Ключи, чьи значения на ДРУГОМ языке можно узнать в DOM и перевести дальше (текст, который tUi
  // отрисовал до смены языка и который никто не перерисует: заголовок финиша, «Повторить», карточки Ники).
  const STALE_PREFIXES = ['dyn.', 'progress.', 'actions.', 'actions_ext.', 'copilot.', 'copilot_ext.', 'explainer.', 'select.', 'modals.', 'messages.'];
  // Параметры-числа и параметры строгого вида: без этого шаблон «на {{vol}}» совпал бы с любой
  // фразой на «на …», а «{{done}} из {{total}}» — с любым «… из …».
  const NUM = '\\d+';
  const PARAM_RE = {
    n: NUM, total: NUM, ok: NUM, done: NUM, pct: NUM, got: NUM, mb: NUM, mins: NUM, selected: NUM, count: NUM,
    components: NUM, packs: NUM, totalPacks: NUM, percent: NUM, layer: NUM,
    need: '[\\d.,]+', free: '[\\d.,]+', freeGB: '[\\d.,]+', needGB: '[\\d.,]+',
    time: '\\d+:\\d\\d', vol: '[A-Za-z]:', size: '[\\d.,]+\\s?[^\\s\\d]+'
  };
  // Шаблоны, которые применяются только к параметрам других шаблонов (см. xlateParam).
  const PARAM_ONLY = { 'dyn.pk_and': 1 };

  let active = false;        // неродной язык применён (или только что был) — наблюдатель работает
  let observer = null;
  let cat = null;            // индексы каталога (строятся при первом включении)
  let data = null;           // индекс данных сборки
  let dataStamp = '';
  const shadowSeen = typeof WeakSet === 'function' ? new WeakSet() : null;
  const TEXT_REC = new WeakMap();   // Text    → { src, out }
  const ATTR_REC = new WeakMap();   // Element → { attr: { src, out } }
  const HTML_REC = new WeakMap();   // Element → { key, params, sig }

  function i18n() { return (typeof window !== 'undefined' && window.HMI18n) || null; }
  function ui() { return (typeof window !== 'undefined' && window.HMI18nUI) || null; }
  function target() { return STATE.lang || 'ru'; }
  function norm(s) { return String(s == null ? '' : s).replace(/\s+/g, ' ').trim(); }
  function escapeRe(s) { return String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&'); }

  function flatten(obj, prefix, out) {
    Object.keys(obj || {}).forEach((k) => {
      const v = obj[k];
      const key = prefix ? prefix + '.' + k : k;
      if (Array.isArray(v)) v.forEach((item, i) => { if (typeof item === 'string') out[key + '.' + i] = item; });
      else if (v && typeof v === 'object') flatten(v, key, out);
      else if (typeof v === 'string') out[key] = v;
    });
    return out;
  }

  // Русский шаблон каталога → регулярное выражение с именованными группами. Повтор того же
  // {{имени}} — обратная ссылка: «Открой {{editor}} … живёт в {{editor}}».
  function compileTemplate(text) {
    const names = [];
    let staticLen = 0;
    const src = String(text).split(/(\{\{\w+\}\})/).map((part) => {
      const m = /^\{\{(\w+)\}\}$/.exec(part);
      if (!m) { staticLen += part.length; return escapeRe(part); }
      if (names.indexOf(m[1]) !== -1) return '\\k<' + m[1] + '>';
      names.push(m[1]);
      return '(?<' + m[1] + '>' + (PARAM_RE[m[1]] || '.+?') + ')';
    }).join('');
    try { return { re: new RegExp('^' + src + '$'), names, staticLen }; } catch (e) { return null; }
  }

  // Подпись блока: текст + строчная разметка без атрибутов; вложенные элементы — метками [[n]],
  // соседние сливаются в одну группу. По подписи блок ищется в каталоге целиком.
  function sigOf(el, groups) {
    let out = '';
    let lastMarker = false;
    (function walk(node) {
      for (let c = node.firstChild; c; c = c.nextSibling) {
        if (c.nodeType === 3) {
          if (c.nodeValue.trim() !== '') lastMarker = false;
          out += c.nodeValue;
        } else if (c.nodeType === 1) {
          if (INLINE[c.tagName] && c.attributes.length === 0) {
            const tag = c.tagName.toLowerCase();
            lastMarker = false;
            if (tag === 'br') out += '<br>';
            else { out += '<' + tag + '>'; walk(c); out += '</' + tag + '>'; lastMarker = false; }
          } else if (lastMarker && groups.length) {
            groups[groups.length - 1].push(c);
          } else {
            groups.push([c]);
            out += '[[' + groups.length + ']]';
            lastMarker = true;
          }
        }
      }
    })(el);
    return norm(out).replace(/\s*(\[\[\d+\]\])\s*/g, '$1').replace(/\s*<br>\s*/g, '<br>');
  }

  function buildCatalogIndex() {
    const I = i18n();
    const cats = (I && I.catalogs) || {};
    const ru = flatten(cats.ru || {}, '', {});
    const exact = new Map();
    const templates = [];
    const htmlExact = new Map();
    const htmlTemplates = [];
    const keys = Object.keys(ru);
    // Ключи dyn.* — первыми: при одинаковом русском тексте побеждает перевод, написанный для экрана.
    keys.sort((a, b) => (a.indexOf('dyn.') === 0 ? 0 : 1) - (b.indexOf('dyn.') === 0 ? 0 : 1));
    const holder = document.createElement('div');
    keys.forEach((key) => {
      const val = ru[key];
      const isHtml = key.indexOf('dyn_html.') === 0 || key.indexOf('tips.') === 0;
      if (isHtml) {
        holder.innerHTML = val;
        const sig = sigOf(holder, []);
        if (sig.indexOf('{{') === -1) { if (!htmlExact.has(sig)) htmlExact.set(sig, key); }
        else { const t = compileTemplate(sig); if (t) htmlTemplates.push({ key, re: t.re, names: t.names, staticLen: t.staticLen }); }
        // Совет или блок без разметки приходит в DOM одним текстовым узлом — он же ищется как текст.
        if (val.indexOf('<') !== -1) return;
      }
      const n = norm(val);
      if (!n) return;
      if (n.indexOf('{{') === -1) { if (!exact.has(n)) exact.set(n, key); return; }
      if (PARAM_ONLY[key] || isHtml) return;
      const t = compileTemplate(n);
      if (t) templates.push({ key, re: t.re, names: t.names, staticLen: t.staticLen });
    });
    // Более конкретный шаблон (длиннее постоянная часть) — раньше.
    templates.sort((a, b) => b.staticLen - a.staticLen);
    htmlTemplates.sort((a, b) => b.staticLen - a.staticLen);
    const stale = new Map();
    Object.keys(cats).forEach((loc) => {
      if (loc === 'ru') return;
      const flat = flatten(cats[loc] || {}, '', {});
      Object.keys(flat).forEach((key) => {
        if (!STALE_PREFIXES.some((p) => key.indexOf(p) === 0)) return;
        const n = norm(flat[key]);
        if (!n || n.indexOf('{{') !== -1 || exact.has(n) || stale.has(n)) return;
        stale.set(n, key);
      });
    });
    return { exact, templates, htmlExact, htmlTemplates, stale };
  }

  // Данные сборки: русский текст из components.json / packs.json (как он есть В ЭТОЙ сборке) → ключ
  // каталога по id. Правка русского текста в components.json перевод не ломает: связь идёт по id.
  function buildDataIndex() {
    const map = new Map();
    const names = [];
    const I = i18n();
    const cats = (I && I.catalogs) || {};
    const reg = (text, key) => {
      const n = norm(text);
      if (!n || map.has(n)) return;
      map.set(n, { key, ru: String(text) });
    };
    (STATE.groups || []).forEach((g) => {
      if (g && g.id && g.title) reg(g.title, 'groups.' + g.id);
      ((g && g.components) || []).forEach((c) => {
        if (!c || !c.id) return;
        const base = 'comps.' + c.id + '.';
        if (c.name) { reg(c.name, base + 'name'); names.push(norm(c.name)); }
        ['desc', 'brief', 'why', 'needsConfigNote'].forEach((f) => { if (typeof c[f] === 'string') reg(c[f], base + f); });
        if (typeof c.sizeNote === 'string') reg(c.sizeNote, base + 'sizeNote');
        else if (c.sizeNote && typeof c.sizeNote === 'object') {
          Object.keys(c.sizeNote).forEach((plat) => {
            if (typeof c.sizeNote[plat] === 'string') reg(c.sizeNote[plat], base + (plat === 'win32' ? 'sizeNote' : 'sizeNote_' + plat));
          });
        }
        (c.options || []).forEach((o) => {
          if (!o || !o.id) return;
          if (o.label) reg(o.label, base + 'opt_' + o.id + '_label');
          if (o.hint) reg(o.hint, base + 'opt_' + o.id + '_hint');
        });
        // Имя на любом из языков интерфейса: шаг, отрисованный до смены языка, узнаётся и после неё.
        Object.keys(cats).forEach((loc) => {
          const nm = cats[loc] && cats[loc].comps && cats[loc].comps[c.id] && cats[loc].comps[c.id].name;
          if (typeof nm === 'string' && nm) {
            const n = norm(nm);
            if (!map.has(n)) map.set(n, { key: base + 'name', ru: String(c.name || nm) });
            names.push(n);
          }
        });
      });
    });
    ((STATE.packsData && STATE.packsData.packs) || []).forEach((p) => {
      if (!p || !p.id) return;
      if (p.name) reg(p.name, 'pack_items.' + p.id + '.name');
      if (p.desc) reg(p.desc, 'pack_items.' + p.id + '.desc');
    });
    const uniq = Array.from(new Set(names)).sort((a, b) => b.length - a.length);
    return { map, names: uniq };
  }

  function catalog() { if (!cat) cat = buildCatalogIndex(); return cat; }
  function dataIndex() {
    const stamp = (STATE.groups || []).length + ':' + Object.keys(STATE.byId || {}).length + ':' +
      ((STATE.packsData && STATE.packsData.packs) || []).length;
    if (!data || stamp !== dataStamp) { data = buildDataIndex(); dataStamp = stamp; }
    return data;
  }

  function render(key, params, lang) { return i18n().t(key, params || undefined, lang); }
  function dataValue(d, lang) {
    if (lang === 'ru') return d.ru;
    return i18n().has(d.key, lang) ? render(d.key, null, lang) : null;
  }

  // Число → форма слова на языке интерфейса: семейство ключей …_one / …_few / …_many / …_other.
  function pluralKey(key, params, lang) {
    const m = /^(.*)_(one|few|many|other)$/.exec(key);
    if (!m || !params || !/^\d+$/.test(String(params.n == null ? '' : params.n))) return key;
    let form = 'other';
    try { form = new Intl.PluralRules(lang).select(Number(params.n)); } catch (e) { form = 'other'; }
    const cand = m[1] + '_' + (form === 'one' || form === 'few' || form === 'many' ? form : 'other');
    return i18n().has(cand, lang) ? cand : m[1] + '_other';
  }

  // «62 МБ», «~1,9 ГБ», «< 50 КБ» → число и единица на языке интерфейса.
  const UNIT_KEY = { 'МБ': 'dyn.unit_mb', 'ГБ': 'dyn.unit_gb', 'КБ': 'dyn.unit_kb' };
  function sizeToken(num, unit, lang) {
    const dot = (lang === 'en' || lang === 'ar');
    const n = dot ? String(num).replace(',', '.') : String(num).replace('.', ',');
    return n + ' ' + render(UNIT_KEY[unit], null, lang);
  }
  function xlateUnits(core, lang) {
    if (!/[МГК]Б/.test(core)) return null;
    const out = core.replace(/(\d+(?:[.,]\d+)?)\s?(МБ|ГБ|КБ)(?![А-Яа-яЁё])/g, (_, num, unit) => sizeToken(num, unit, lang));
    return (out !== core && !CYR.test(out)) ? out : null;
  }

  function xlateParam(value, depth) {
    const v = norm(value);
    if (!v) return value;
    const direct = xlateCore(v, depth, {});
    if (direct != null) return direct;
    // «263 скилла и 54 агента»
    const pair = /^(\d+ \S+) и (\d+ \S+)$/.exec(v);
    if (pair) {
      const a = xlateCore(pair[1], depth, {});
      const b = xlateCore(pair[2], depth, {});
      if (a != null && b != null) return render('dyn.pk_and', { a, b }, target());
    }
    // «VS Code, Cursor, Git» — список имён
    if (v.indexOf(', ') !== -1) {
      let changed = false;
      const parts = v.split(', ').map((p) => {
        const t = xlateCore(p, depth, {});
        if (t != null && t !== p) { changed = true; return t; }
        return p;
      });
      if (changed) return parts.join(', ');
    }
    return value;
  }

  // «<имя компонента> — <статус>» — подпись шага прогона.
  function xlateStepLabel(core, depth) {
    const D = dataIndex();
    for (let i = 0; i < D.names.length; i++) {
      const name = D.names[i];
      if (core.length <= name.length + 3 || core.indexOf(name + ' — ') !== 0) continue;
      const rest = core.slice(name.length + 3);
      const nameOut = dataValue(D.map.get(name), target());
      const restOut = xlateCore(rest, depth + 1, {});
      if (nameOut == null && restOut == null) return null;
      return (nameOut == null ? name : nameOut) + ' — ' + (restOut == null ? rest : restOut);
    }
    return null;
  }

  // «Готово: 3 · Ошибок: 0 · …», «~62 МБ · внутри установщика · <приписка>»: части переводятся по
  // одной, самая длинная переводимая цепочка — первой (в приписке бывает свой « · »).
  function xlateSegments(core, depth) {
    const segs = core.split(' · ');
    const out = [];
    let changed = false;
    for (let i = 0; i < segs.length;) {
      let hit = false;
      for (let j = segs.length; j > i; j--) {
        if (i === 0 && j === segs.length) continue;
        const piece = segs.slice(i, j).join(' · ');
        const t = xlateCore(piece, depth + 1, { noSeg: true });
        if (t != null) { out.push(t); if (t !== piece) changed = true; i = j; hit = true; break; }
      }
      if (!hit) { out.push(segs[i]); i++; }
    }
    return changed ? out.join(' · ') : null;
  }

  // Текст, собранный из нескольких готовых предложений (строка про скрепку, «цифра рядом с пунктом…»).
  function xlateSentences(core, depth) {
    const parts = core.split(/(?<=[.!?…])\s+/);
    if (parts.length < 2) return null;
    let changed = false;
    const out = parts.map((p) => {
      const t = xlateCore(p, depth + 1, { noSent: true });
      if (t != null && t !== p) { changed = true; return t; }
      return p;
    });
    return changed ? out.join(' ') : null;
  }

  // Перевод одной нормализованной фразы на язык интерфейса; null — фраза неизвестна.
  function xlateCore(core, depth, opts) {
    if (!core || depth > 5) return null;
    const lang = target();
    const C = catalog();
    let key = C.exact.get(core);
    if (key) return render(key, null, lang);
    const d = dataIndex().map.get(core);
    if (d) { const v = dataValue(d, lang); if (v != null) return v; }
    key = C.stale.get(core);
    if (key) return render(key, null, lang);
    if (!CYR.test(core)) return null;           // дальше — только русский исходник
    const sz = /^(~?)(\d+(?:[.,]\d+)?)\s?(МБ|ГБ|КБ)$/.exec(core);
    if (sz) return sz[1] + sizeToken(sz[2], sz[3], lang);
    for (let i = 0; i < C.templates.length; i++) {
      const t = C.templates[i];
      const m = t.re.exec(core);
      if (!m) continue;
      const params = {};
      t.names.forEach((nm) => { params[nm] = xlateParam(m.groups[nm], depth + 1); });
      return render(pluralKey(t.key, params, lang), params, lang);
    }
    const step = xlateStepLabel(core, depth);
    if (step != null) return step;
    // Значок или знак препинания перед фразой: «⚠ …», «📎 …», «, …», «. …», «— …».
    const pm = /^([^\p{L}\p{N}«"'(\[{~]+)([\s\S]+)$/u.exec(core);
    if (pm) {
      const rest = xlateCore(pm[2], depth + 1, opts);
      if (rest != null) return pm[1] + rest;
    }
    if (!opts.noSeg && core.indexOf(' · ') !== -1) {
      const sg = xlateSegments(core, depth);
      if (sg != null) return sg;
    }
    if (!opts.noSent) {
      const sn = xlateSentences(core, depth);
      if (sn != null) return sn;
    }
    return xlateUnits(core, lang);
  }

  // Строка как она есть в DOM (с отступами разметки и переносами) → перевод или null.
  function xlate(raw) {
    const s = String(raw == null ? '' : raw);
    if (s.indexOf('\n') !== -1 && s.trim().indexOf('\n') !== -1) {
      // Несколько строк (диалог подтверждения, pre-line): каждая переводится отдельно.
      let changed = false;
      const out = s.split('\n').map((line) => {
        const t = xlate(line);
        if (t != null && t !== line) { changed = true; return t; }
        return line;
      });
      return changed ? out.join('\n') : null;
    }
    const m = /^(\s*)([\s\S]*?)(\s*)$/.exec(s);
    const core = norm(m[2]);
    if (!core) return null;
    const out = xlateCore(core, 0, {});
    return out == null ? null : m[1] + out + m[3];
  }

  function skipped(el) {
    return !el || el.nodeType !== 1 || (typeof el.closest === 'function' && !!el.closest(SKIP_SEL));
  }

  function processText(node) {
    const cur = node.nodeValue;
    if (!cur || !cur.trim()) return;
    let rec = TEXT_REC.get(node);
    if (rec && rec.out !== cur) { TEXT_REC.delete(node); rec = null; }   // приложение записало новый текст
    const src = rec ? rec.src : cur;
    if (target() === 'ru') {
      if (rec) {
        node.nodeValue = CYR.test(rec.src) ? rec.src : (xlate(rec.src) || rec.src);
        TEXT_REC.delete(node);
        return;
      }
      const back = xlate(src);
      if (back != null && back !== cur) node.nodeValue = back;
      return;
    }
    const out = xlate(src);
    if (out == null || out === cur) return;
    node.nodeValue = out;
    TEXT_REC.set(node, { src, out });
  }

  function processAttrs(el) {
    let recs = ATTR_REC.get(el);
    for (let i = 0; i < ATTRS.length; i++) {
      const a = ATTRS[i];
      if (!el.hasAttribute(a)) continue;
      const cur = el.getAttribute(a);
      let rec = recs && recs[a];
      if (rec && rec.out !== cur) { delete recs[a]; rec = null; }
      const src = rec ? rec.src : cur;
      if (!src || (!rec && !CYR.test(src) && !catalog().stale.has(norm(src)))) continue;
      if (target() === 'ru') {
        if (rec) { el.setAttribute(a, CYR.test(rec.src) ? rec.src : (xlate(rec.src) || rec.src)); delete recs[a]; }
        continue;
      }
      const out = xlate(src);
      if (out == null || out === cur) continue;
      el.setAttribute(a, out);
      if (!recs) { recs = {}; ATTR_REC.set(el, recs); }
      recs[a] = { src, out };
    }
  }

  function lookupHtml(sig) {
    const C = catalog();
    const key = C.htmlExact.get(sig);
    if (key) return { key, params: {} };
    for (let i = 0; i < C.htmlTemplates.length; i++) {
      const t = C.htmlTemplates[i];
      const m = t.re.exec(sig);
      if (!m) continue;
      const params = {};
      t.names.forEach((nm) => { params[nm] = m.groups[nm]; });
      return { key: t.key, params };
    }
    return null;
  }

  // Собрать блок заново из строки каталога: разметка — из перевода, вложенные элементы — ТЕ ЖЕ узлы
  // (переносятся на места меток [[n]]), поэтому обработчики, id и состояние полей сохраняются.
  function rebuild(el, html, groups) {
    const tmp = document.createElement('div');
    tmp.innerHTML = html;
    const texts = [];
    const walker = document.createTreeWalker(tmp, NodeFilter.SHOW_TEXT);
    for (let n = walker.nextNode(); n; n = walker.nextNode()) texts.push(n);
    texts.forEach((tn) => {
      const parts = tn.nodeValue.split(/(\[\[\d+\]\])/);
      if (parts.length === 1) return;
      const frag = document.createDocumentFragment();
      parts.forEach((part) => {
        const m = /^\[\[(\d+)\]\]$/.exec(part);
        if (!m) { if (part) frag.appendChild(document.createTextNode(part)); return; }
        (groups[Number(m[1]) - 1] || []).forEach((node, i) => {
          if (i) frag.appendChild(document.createTextNode(' '));
          frag.appendChild(node);
        });
      });
      tn.parentNode.replaceChild(frag, tn);
    });
    // Метку в переводе забыли — элемент всё равно остаётся в блоке (в конце): терять кнопку нельзя.
    groups.forEach((g) => g.forEach((node) => { if (!tmp.contains(node)) tmp.appendChild(node); }));
    while (el.firstChild) el.removeChild(el.firstChild);
    while (tmp.firstChild) el.appendChild(tmp.firstChild);
  }

  // Блок с разметкой целиком. true — блок собран из каталога (строчную разметку внутри не трогаем).
  function tryHtml(el) {
    const groups = [];
    const sig = sigOf(el, groups);
    let rec = HTML_REC.get(el);
    if (rec && rec.sig !== sig) { HTML_REC.delete(el); rec = null; }
    if (rec && rec.lang === target()) return true;       // уже на нужном языке — не пересобираем
    let hit = rec;
    if (!hit) {
      if (!CYR.test(sig.replace(/\[\[\d+\]\]/g, ''))) return false;
      hit = lookupHtml(sig);
      if (!hit) return false;
    }
    const lang = target();
    const params = {};
    Object.keys(hit.params).forEach((k) => { params[k] = lang === 'ru' ? hit.params[k] : xlateParam(hit.params[k], 1); });
    rebuild(el, i18n().tHtml(hit.key, params, lang), groups);
    if (lang === 'ru') HTML_REC.delete(el);
    else HTML_REC.set(el, { key: hit.key, params: hit.params, sig: sigOf(el, []), lang });
    return true;
  }

  function hasInlineChild(el) {
    for (let c = el.firstElementChild; c; c = c.nextElementSibling) {
      if (INLINE[c.tagName] && c.attributes.length === 0) return true;
    }
    return false;
  }

  function processElement(el) {
    if (!el || el.nodeType !== 1 || el.matches(SKIP_SEL)) return;
    if (el.hasAttribute('data-i18n-html')) return;                 // статическая разметка: её ведёт localizeDOM
    processAttrs(el);
    const key = el.getAttribute('data-i18n');
    if (key) {
      const U = ui();
      // Строка каталога на месте — не наше дело. Наше — только текст, который приложение записало поверх.
      if (!U || typeof U.isDynamicOverride !== 'function' || !U.isDynamicOverride(el, key)) return;
    }
    if (el.id === 'memo-host' && el.shadowRoot) watchShadow(el.shadowRoot);
    let handled = false;
    if (el.firstElementChild && (HTML_REC.has(el) || hasInlineChild(el))) handled = tryHtml(el);
    let next = null;
    for (let c = el.firstChild; c; c = next) {
      next = c.nextSibling;
      if (c.nodeType === 3) { if (!handled) processText(c); }
      else if (c.nodeType === 1) {
        if (handled && INLINE[c.tagName] && c.attributes.length === 0) continue;
        processElement(c);
      }
    }
  }

  // Памятка «Что дальше» открывается в Shadow DOM. Сам документ памятки не переводим (.memo-doc),
  // но сообщение «не получилось показать памятку» — наше, и оно должно быть на языке интерфейса.
  function watchShadow(root) {
    if (!root || !shadowSeen) return;
    Array.prototype.forEach.call(root.querySelectorAll('.memo-fallback'), processElement);
    if (shadowSeen.has(root) || !observer) return;
    shadowSeen.add(root);
    try { observer.observe(root, { subtree: true, childList: true, characterData: true }); } catch (e) { /* не критично */ }
  }

  function onMutations(records) {
    if (!active) return;
    const queue = new Set();
    for (let i = 0; i < records.length; i++) {
      const r = records[i];
      const t = r.type === 'characterData' ? r.target.parentNode : r.target;
      if (t && t.nodeType === 11) { Array.prototype.forEach.call(t.querySelectorAll('.memo-fallback'), (n) => queue.add(n)); continue; }
      if (!t || t.nodeType !== 1 || !t.isConnected) continue;
      if (r.type === 'attributes') { if (!skipped(t)) processAttrs(t); continue; }
      queue.add(t);
    }
    queue.forEach((el) => {
      if (!el.isConnected) return;
      if (skipped(el)) return;
      // Элемент внутри уже поставленного в очередь предка обработается вместе с ним.
      for (let p = el.parentNode; p && p.nodeType === 1; p = p.parentNode) { if (queue.has(p)) return; }
      try { processElement(el); } catch (e) { /* одна неудачная фраза не должна останавливать остальные */ }
    });
    if (observer) observer.takeRecords();   // собственные правки наблюдателю не интересны
  }

  function sweep() {
    try { processElement(document.body); } catch (e) { /* перевод динамики не должен ронять интерфейс */ }
    if (observer) observer.takeRecords();
  }

  function connect() {
    if (observer || typeof MutationObserver !== 'function') return;
    observer = new MutationObserver(onMutations);
    observer.observe(document.body, {
      subtree: true, childList: true, characterData: true, attributes: true, attributeFilter: ATTRS
    });
  }

  function disconnect() {
    if (!observer) return;
    try { observer.disconnect(); } catch (e) { /* уже отключён */ }
    observer = null;
  }

  // Язык сменился (уже после localizeDOM и перерисовок обработчика locale-changed).
  function afterLanguageChange() {
    const I = i18n();
    if (!I || typeof document === 'undefined' || !document.body) return;
    try { STATE.lang = I.getLocale(); } catch (e) { /* остаётся прежний */ }
    const banner = document.getElementById('progress-bot-banner');
    if (banner && !banner.classList.contains('hidden') && typeof renderProgressBotBanner === 'function') {
      const prevSt = document.getElementById('pb-report-status');
      const prevTxt = prevSt ? prevSt.textContent : '';
      renderProgressBotBanner();
      const nextSt = document.getElementById('pb-report-status');
      if (nextSt && prevTxt) nextSt.textContent = prevTxt;
    }
    if (target() !== 'ru') {
      active = true;
      connect();
      sweep();
    } else if (active) {
      sweep();            // вернуть русский текст на место — и снова не трогать DOM
      active = false;
      disconnect();
    }
  }

  // Системные диалоги подтверждения (window.confirm) — тоже текст интерфейса: строка за строкой.
  function wrapConfirm() {
    if (typeof window === 'undefined' || typeof window.confirm !== 'function' || window.confirm.hmL10n) return;
    const native = window.confirm;
    const wrapped = function (message) {
      let msg = message;
      try {
        if (target() !== 'ru' && typeof message === 'string') { const t = xlate(message); if (t != null) msg = t; }
      } catch (e) { msg = message; }
      return native.call(window, msg);
    };
    wrapped.hmL10n = true;
    try { window.confirm = wrapped; } catch (e) { /* confirm не переопределяется — остаётся русский текст */ }
  }

  function install() {
    if (typeof window === 'undefined' || typeof document === 'undefined') return false;
    const U = ui();
    if (!U || !i18n() || typeof U.setLanguage !== 'function' || U.setLanguage.hmL10n) return false;
    const orig = U.setLanguage;
    const wrapped = function () {
      const res = orig.apply(this, arguments);
      try { afterLanguageChange(); } catch (e) { /* смена языка состоялась и без перевода динамики */ }
      return res;
    };
    wrapped.hmL10n = true;
    U.setLanguage = wrapped;
    wrapConfirm();
    return true;
  }

  const installed = install();

  return {
    installed,
    /** Перевод русской фразы renderer'а на язык интерфейса; null — фраза словарю неизвестна. */
    translate: (text) => {
      if (!installed || target() === 'ru') return null;
      try { return xlate(text); } catch (e) { return null; }
    },
    refresh: () => { if (installed && active) sweep(); },
    isActive: () => active
  };
})();

document.addEventListener('DOMContentLoaded', init);

// HM-TRACKB:BEGIN — всё ниже добавлено Track B; строки выше этой метки не сдвигаются
// ==========================================================================
// Track B (2026-11): Омлетон, «Что понадобится», чистый финиш finish-clean, памятка на 6 языках
// ==========================================================================
// ЗАЧЕМ ОТДЕЛЬНЫМ БЛОКОМ В КОНЦЕ. Код выше привязан к docs/specs построчно и к тестам дословно,
// поэтому новое поведение не вплетено в него, а навешано снаружи: помощники ниже смотрят на то, что
// уже нарисовано, и только раскладывают, переводят и переключают. Без них (стенд тестов, где нет
// MutationObserver и Shadow DOM) экраны работают как раньше.
//
// Все помощники молчаливы к отсутствию разметки и ничего не знают об установке: ни STATE (кроме
// чтения языка, темы и итога прогона), ни window.installer они не трогают.

// ---- Омлетон: доступность с клавиатуры ---------------------------------------------------------
// Клик по маскоту (прыжок и смена позы) вешает setupMascots. Здесь — то же с клавиатуры: Enter и
// пробел. У декоративной картинки рядом с советами (alt="") появляется имя, иначе кнопка без имени.
function hmMascotA11y() {
  if (typeof document === 'undefined' || typeof document.querySelectorAll !== 'function') return;
  document.querySelectorAll('.mascot, .tips-mascot').forEach((img) => {
    if (!img || !img.dataset || img.dataset.hmKeys === '1') return;
    img.dataset.hmKeys = '1';
    try {
      img.setAttribute('tabindex', '0');
      img.setAttribute('role', 'button');
      if (!img.getAttribute('alt')) img.setAttribute('aria-label', 'Омлетон');
    } catch (e) { /* стенд без атрибутов — прыжок по клику остаётся */ }
    img.addEventListener('keydown', (e) => {
      if (!e || (e.key !== 'Enter' && e.key !== ' ' && e.key !== 'Spacebar')) return;
      if (typeof e.preventDefault === 'function') e.preventDefault();
      if (typeof img.click === 'function') img.click();
    });
  });
}

// ---- Приветствие: «Что понадобится» — коротко, длинный текст по кнопке --------------------------
// Тексты четырёх пунктов не тронуты (на них стоят тесты): по умолчанию видны две строки каждого,
// «Подробнее» раскрывает всё. Подпись кнопки — ключом каталога, как у переключателя темы.
function hmWelcomeNeedInit() {
  if (typeof document === 'undefined') return;
  const box = document.getElementById('wc-need');
  const btn = document.getElementById('wc-need-toggle');
  if (!box || !btn || !btn.dataset || btn.dataset.hmBound === '1') return;
  btn.dataset.hmBound = '1';
  btn.addEventListener('click', () => {
    const open = !box.classList.contains('open');
    box.classList.toggle('open', open);
    const key = open ? 'welcome.need_less' : 'welcome.need_more';
    btn.setAttribute('aria-expanded', open ? 'true' : 'false');
    btn.setAttribute('data-i18n', key);
    btn.textContent = tUi(key, null, open ? 'Свернуть' : 'Подробнее');
  });
}

// ---- Финиш: finish-clean ------------------------------------------------------------------------
// ЧТО БЫЛО. На финише в одном окне 904×681 стояли сразу: полоса прогресса, плашка помощи, ряд
// «шаги · журнал · Ника» и под ним — «Что дальше», которому оставалось окно в ~190 px при
// содержимом в 1200+. Главная кнопка «Открыть VS Code» уезжала под сгиб.
//
// ЧТО ТЕПЕРЬ. Чистый финиш (итог прогона ok) показывает что-то одно:
//   • «Что дальше» — по умолчанию, в две колонки, без прокрутки: слева три шага и главная кнопка,
//     справа доступ к нейросети и чеклист, ниже — свёрнутые «Курс-симулятор», «Скиллы и агенты»,
//     «Ещё инструменты», «API-ключи»;
//   • «Журнал и Ника» — тот же ряд на весь экран, по кнопке в шапке (#finish-tab-log; повторное
//     нажатие возвращает «Что дальше»).
// Финиш с проблемами (не ok) оставляет прежний вид: журнал и Ника нужны на экране сразу, а красный
// блок с «Повторить» переезжает в самый верх «Что дальше».
//
// КАК. Состояние читается с самого #next-steps (наблюдатель за классом hidden и содержимым), а не
// прокидывается вызовами из finishInstall / retryFailed: их строки не тронуты. Классы:
//   #view-progress.finish-clean       — чистый финиш; полосу, плашку и ряд прячет CSS (не .hidden);
//   #view-progress.finish-view-log    — показан ряд «журнал и Ника» вместо «Что дальше».
const HM_FINISH = { bound: false, observer: null };

function hmFinishFold(label, node) {
  const d = document.createElement('details');
  d.className = 'ns-fold';
  const s = document.createElement('summary');
  s.textContent = label;
  d.appendChild(s);
  d.appendChild(node);
  return d;
}

// Разложить «Что дальше» в две колонки. Узлы ПЕРЕНОСЯТСЯ (не пересоздаются): обработчики, id и
// введённые ключи остаются на месте. Экран ремонта (без списка шагов) не трогаем.
function hmFinishTidy(ns) {
  if (!ns || typeof ns.matches !== 'function') return false;
  const own = (sel) => {
    const out = [];
    for (let c = ns.firstElementChild; c; c = c.nextElementSibling) { if (c.matches(sel)) out.push(c); }
    return out;
  };
  if (own('.ns-clean').length || !own('.ns-steps').length) return false;
  const mk = (cls) => { const d = document.createElement('div'); d.className = cls; return d; };
  const wrap = mk('ns-clean');
  const alerts = mk('ns-clean-alerts');
  const main = mk('ns-clean-main');
  const side = mk('ns-clean-side');
  const extras = mk('ns-clean-extras');
  const move = (list, to) => list.forEach((n) => to.appendChild(n));
  move(own('.ns-fail, .ns-warn'), alerts);
  move(own('.ns-title'), main);
  move(own('.ns-steps'), main);
  move(own('.ns-actions').slice(0, 1), main);
  move(own('.ns-report-status'), main);
  move(own('.ns-auto'), main);
  move(own('.ns-bot'), main);
  move(own('.ns-access'), side);
  move(own('.ns-net'), side);
  move(own('.ns-checks'), side);
  move(own('.ns-note:not(.ns-pack)'), side);
  own('.ns-course').forEach((n) => extras.appendChild(hmFinishFold('Курс-симулятор ▾', n)));
  own('.ns-pack').forEach((n) => extras.appendChild(hmFinishFold('Скиллы и агенты ▾', n)));
  move(own('.ns-more'), extras);
  own('.ns-keys').forEach((n) => extras.appendChild(hmFinishFold('API-ключи ▾', n)));
  wrap.appendChild(alerts);
  wrap.appendChild(main);
  wrap.appendChild(side);
  wrap.appendChild(extras);
  ns.insertBefore(wrap, ns.firstChild);
  return true;
}

function hmFinishSetView(which) {
  const view = document.getElementById('view-progress');
  if (!view || !view.classList) return;
  const log = which === 'log' && view.classList.contains('finish-clean');
  view.classList.toggle('finish-view-log', log);
  [['finish-tab-next', !log], ['finish-tab-log', log]].forEach((pair) => {
    const b = document.getElementById(pair[0]);
    if (!b) return;
    b.classList.toggle('active', pair[1]);
    b.setAttribute('aria-selected', pair[1] ? 'true' : 'false');
  });
  if (log) {
    const lg = document.getElementById('log');
    if (lg) lg.scrollTop = lg.scrollHeight;   // журнал открывается на последних строках
  }
}

function hmFinishSync() {
  if (typeof document === 'undefined') return;
  const view = document.getElementById('view-progress');
  const ns = document.getElementById('next-steps');
  if (!view || !ns || !view.classList || !ns.classList) return;
  const shown = !ns.classList.contains('hidden') && !!ns.firstElementChild;
  if (shown) { try { hmFinishTidy(ns); } catch (e) { /* раскладка — удобство, не условие финиша */ } }
  const rep = (typeof STATE !== 'undefined' && STATE && STATE.lastReport) || null;
  const clean = shown && !!(rep && rep.ok);
  const was = view.classList.contains('finish-clean');
  view.classList.toggle('finish-clean', clean);
  // Каждый новый финиш начинается с «Что дальше»; без чистого финиша вида «журнал» нет вовсе.
  if (!clean || !was) view.classList.remove('finish-view-log');
  const sw = document.getElementById('finish-switch');
  if (sw && sw.classList) {
    sw.classList.toggle('hidden', !clean);
    // Жёлтая точка: «Готово!», но что-то необязательное не встало — у Ники есть что сказать.
    sw.classList.toggle('has-alert', clean && !!ns.querySelector('.ns-warn, .ns-fail'));
  }
  hmFinishSetView(view.classList.contains('finish-view-log') ? 'log' : 'next');
}

function hmFinishInit() {
  if (HM_FINISH.bound || typeof document === 'undefined') return;
  const ns = document.getElementById('next-steps');
  if (!ns) return;
  HM_FINISH.bound = true;
  const sw = document.getElementById('finish-switch');
  if (sw) {
    sw.addEventListener('click', (e) => {
      const t = e && e.target && e.target.closest ? e.target.closest('[data-finish-view]') : null;
      if (!t) return;
      const view = document.getElementById('view-progress');
      const cur = view && view.classList.contains('finish-view-log') ? 'log' : 'next';
      const want = t.getAttribute('data-finish-view') === 'log' ? 'log' : 'next';
      // Повторное нажатие «Журнал и Ника» возвращает «Что дальше»: кнопка работает и как выключатель.
      hmFinishSetView(want === 'log' && cur === 'log' ? 'next' : want);
    });
  }
  if (typeof MutationObserver === 'function') {
    HM_FINISH.observer = new MutationObserver(() => { try { hmFinishSync(); } catch (e) { /* не мешаем финишу */ } });
    HM_FINISH.observer.observe(ns, { attributes: true, attributeFilter: ['class'], childList: true });
  }
  hmFinishSync();
}

// ---- Памятка «Что дальше»: тема, направление письма и шесть языков в Shadow DOM -----------------
// ТЕМА. CSS памяти писан для отдельного документа: `:root[data-theme="light"]`. Прежняя замена
// давала `:host[data-theme="light"]` — такой селектор не совпадает ни с чем (хост изнутри теневого
// дерева «без признаков»), и памятка красилась по теме ОС, а не установщика: светлое окно с тёмной
// памяткой внутри. Теперь adaptMemoCss пишет `:host([data-theme="…"]), .memo-doc[data-theme="…"]`,
// а тема установщика ставится атрибутом и на хост, и на обёртку.
//
// ЯЗЫК. Файл assets/START-HERE.html на диске остаётся русским (на его строках стоят тесты, и он же
// ложится на рабочий стол). Перевод накладывается здесь, по уже разобранному DOM: фраза ищется по
// отпечатку своего РУССКОГО текста (hmMemoCore), поэтому разметка памятки ничем не размечена.
// Таблица HM_MEMO_T — в самом конце файла. Незнакомая фраза (памятку обновили, а таблицу нет)
// остаётся русской, а не пропадает.
//
// НАПРАВЛЕНИЕ. Арабский — dir="rtl" на обёртке; терминал, код и клавиши остаются слева направо.
const HM_MEMO_LANGS = ['en', 'ar', 'fr', 'pt', 'es'];
const HM_MEMO = { core: null, observer: null };

const HM_MEMO_CSS = [
  // Тема, выбранная в установщике, сильнее темы ОС (в памятке три правила под prefers-color-scheme).
  '.memo-doc[data-theme="light"] .row .n{background:var(--navy);color:#fff}',
  '.memo-doc[data-theme="dark"] .row .n{background:#2C4470;color:#fff}',
  '.memo-doc[data-theme] .row.key .n{background:var(--brand)}',
  '.memo-doc[data-theme="light"] .callout.info{border-left-color:var(--navy)}',
  '.memo-doc[data-theme="dark"] .callout.info{border-left-color:#5A82C8}',
  '.memo-doc[data-theme="light"] .video a{background:var(--navy)}',
  '.memo-doc[data-theme="dark"] .video a{background:#22406e}',
  // Направление письма — у документа своё, от шапки оверлея не зависит.
  '.memo-doc[dir="ltr"]{direction:ltr;text-align:left}',
  '.memo-doc[dir="rtl"]{direction:rtl;text-align:right}',
  '.memo-doc[dir="rtl"] .term,.memo-doc[dir="rtl"] pre,.memo-doc[dir="rtl"] code,.memo-doc[dir="rtl"] kbd{direction:ltr;text-align:left;unicode-bidi:isolate}',
  '.memo-doc[dir="rtl"] h1,.memo-doc[dir="rtl"] h2,.memo-doc[dir="rtl"] h3,.memo-doc[dir="rtl"] .eyebrow,.memo-doc[dir="rtl"] .sec-label,.memo-doc[dir="rtl"] .way .tag,.memo-doc[dir="rtl"] .show .g .say{letter-spacing:0}',
  '.memo-doc[dir="rtl"] .row ul li,.memo-doc[dir="rtl"] .callout li{padding-left:0;padding-right:18px}',
  '.memo-doc[dir="rtl"] .row ul li::before{left:auto;right:0;content:"\\2190"}',
  '.memo-doc[dir="rtl"] .callout li::before{left:auto;right:4px}',
  '.memo-doc[dir="rtl"] .callout,.memo-doc[dir="rtl"] .shjump{border-left:1px solid var(--line) !important;border-right:3px solid var(--brand)}',
  '.memo-doc[dir="rtl"] .callout.warn{border-right-color:#D9A441}',
  '.memo-doc[dir="rtl"] .callout.info{border-right-color:var(--navy)}',
  '.memo-doc[dir="rtl"][data-theme="dark"] .callout.info{border-right-color:#5A82C8}',
  '.memo-doc[dir="rtl"] .callout[style*="--ok"]{border-right-color:var(--ok)}',
  '.memo-doc[dir="rtl"] details .body{padding:0 26px 14px 0}',
  '.memo-doc[dir="rtl"] .faq .body{padding-right:32px;padding-left:0}',
  '.memo-doc[dir="rtl"] .mins{margin-left:0;margin-right:8px}',
  '.memo-doc[dir="rtl"] .shjump .ar{margin-left:0;margin-right:auto}',
  '.memo-doc[dir="rtl"] .show{margin-left:0;margin-right:calc(50% - 46vw)}',
  '.memo-doc[dir="rtl"] .show .ex button{text-align:right}',
  '.memo-doc[dir="rtl"] .show .ex button::after{float:left;margin-left:0;margin-right:10px}',
].join('\n');

/* Общее ядро перевода памятки. Ключ фразы — отпечаток её РУССКОГО текста: текст и строчная разметка
   без атрибутов; прочие вложенные узлы — метки [[n]], при переводе на их место встают ТЕ ЖЕ узлы.
   Тем же кодом (в браузере, по настоящему DOM) посчитаны ключи таблицы HM_MEMO_T. */
function hmMemoCore() {
  var INLINE = { B: 1, I: 1, EM: 1, STRONG: 1, U: 1, CODE: 1, KBD: 1, A: 1, SPAN: 1, SMALL: 1, BR: 1, SUP: 1, SUB: 1 };
  var KEEP_ATTRS = ['class', 'style', 'href', 'title', 'aria-hidden'];
  var TEXT_ATTRS = ['placeholder', 'aria-label', 'title', 'alt', 'data-copy'];
  var SKIP = { SCRIPT: 1, STYLE: 1, TEMPLATE: 1, NOSCRIPT: 1 };
  var CYR = /[Ѐ-ӿ]/;
  var saved = typeof WeakMap === 'function' ? new WeakMap() : null;

  function hash(s) {
    var h = 0x811c9dc5;
    for (var i = 0; i < s.length; i++) {
      h ^= s.charCodeAt(i);
      h = (h + ((h << 1) + (h << 4) + (h << 7) + (h << 8) + (h << 24))) >>> 0;
    }
    return ('0000000' + h.toString(16)).slice(-8);
  }
  function norm(s) { return String(s == null ? '' : s).replace(/\s+/g, ' ').trim(); }
  function esc(s) { return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;'); }
  function escAttr(s) { return esc(s).replace(/"/g, '&quot;'); }
  function isInline(el) { return INLINE[el.tagName] === 1 && !el.id; }
  function ownCyr(el) {
    for (var c = el.firstChild; c; c = c.nextSibling) {
      if (c.nodeType === 3 && CYR.test(c.nodeValue)) return true;
    }
    return false;
  }

  /* Текст между <!--X--> и <!--/X--> — подставляемый (числа сборки): в отпечаток не входит. */
  function ser(el, holes) {
    var sig = '', html = '', dyn = '';
    (function walk(node) {
      for (var c = node.firstChild; c; c = c.nextSibling) {
        if (c.nodeType === 8) {
          var name = norm(c.nodeValue);
          if (!dyn && /^[A-Z][A-Z0-9-]*$/.test(name)) dyn = name;
          else if (dyn && name === '/' + dyn) dyn = '';
          continue;
        }
        if (dyn) continue;
        if (c.nodeType === 3) { var t = esc(c.nodeValue); sig += t; html += t; continue; }
        if (c.nodeType !== 1) continue;
        if (!isInline(c)) { holes.push(c); sig += '[[' + holes.length + ']]'; html += '[[' + holes.length + ']]'; continue; }
        var tag = c.tagName.toLowerCase();
        if (tag === 'br') { sig += '<br>'; html += '<br>'; continue; }
        var open = '<' + tag;
        for (var i = 0; i < KEEP_ATTRS.length; i++) {
          if (c.hasAttribute(KEEP_ATTRS[i])) open += ' ' + KEEP_ATTRS[i] + '="' + escAttr(c.getAttribute(KEEP_ATTRS[i])) + '"';
        }
        sig += '<' + tag + '>'; html += open + '>';
        walk(c);
        sig += '</' + tag + '>'; html += '</' + tag + '>';
      }
    })(el);
    return { sig: sig, html: html };
  }

  /* Все переводимые единицы под root, в порядке документа. */
  function units(root) {
    var out = [];
    (function walk(el) {
      for (var c = el.firstElementChild; c; c = c.nextElementSibling) {
        if (SKIP[c.tagName]) continue;
        for (var i = 0; i < TEXT_ATTRS.length; i++) {
          var a = TEXT_ATTRS[i];
          if (c.hasAttribute(a) && CYR.test(c.getAttribute(a))) {
            out.push({ el: c, attr: a, key: hash(esc(norm(c.getAttribute(a)))), ru: esc(norm(c.getAttribute(a))) });
          }
        }
        var rec = saved && saved.get(c);
        if (rec || ownCyr(c)) {
          if (rec) { out.push({ el: c, key: rec.key, ru: rec.ru, pre: rec.pre, holes: rec.holes }); continue; }
          var holes = [];
          var s = ser(c, holes);
          var pre = c.tagName === 'PRE';
          var sig = pre ? s.sig.replace(/\r\n?/g, '\n') : norm(s.sig);
          out.push({ el: c, key: hash(sig), ru: pre ? s.html.replace(/\r\n?/g, '\n') : norm(s.html), pre: pre, holes: holes });
          for (var h = 0; h < holes.length; h++) walk(holes[h]);
          continue;
        }
        walk(c);
      }
    })(root);
    return out;
  }

  /* Перевод — строка таблицы, но в DOM идёт только строчная разметка с безопасными атрибутами. */
  function build(doc, html, holes) {
    var tmp = doc.createElement('div');
    tmp.innerHTML = html;
    var all = tmp.querySelectorAll('*');
    for (var i = all.length - 1; i >= 0; i--) {
      var n = all[i];
      if (INLINE[n.tagName] !== 1) { n.parentNode.replaceChild(doc.createTextNode(n.textContent), n); continue; }
      for (var j = n.attributes.length - 1; j >= 0; j--) {
        var an = n.attributes[j].name;
        if (KEEP_ATTRS.indexOf(an) === -1) n.removeAttribute(an);
        else if (an === 'href' && !/^(https?:|mailto:|tg:|#)/i.test(n.getAttribute(an))) n.removeAttribute(an);
      }
    }
    var texts = [];
    var tw = doc.createTreeWalker(tmp, 4, null);
    for (var t = tw.nextNode(); t; t = tw.nextNode()) texts.push(t);
    var used = {};
    texts.forEach(function (tn) {
      var parts = tn.nodeValue.split(/(\[\[\d+\]\])/);
      if (parts.length === 1) return;
      var frag = doc.createDocumentFragment();
      parts.forEach(function (p) {
        var m = /^\[\[(\d+)\]\]$/.exec(p);
        if (!m) { if (p) frag.appendChild(doc.createTextNode(p)); return; }
        var node = holes[Number(m[1]) - 1];
        if (node && !used[m[1]]) { used[m[1]] = 1; frag.appendChild(node); }
      });
      tn.parentNode.replaceChild(frag, tn);
    });
    for (var k = 0; k < holes.length; k++) { if (!used[k + 1]) tmp.appendChild(holes[k]); }
    return tmp;
  }

  function restoreEl(el) {
    var rec = saved && saved.get(el);
    if (!rec) return;
    while (el.firstChild) el.removeChild(el.firstChild);
    for (var i = 0; i < rec.nodes.length; i++) el.appendChild(rec.nodes[i]);
    saved.delete(el);
  }

  /* Применить язык: idx — номер языка в таблице; -1 или нет таблицы — вернуть русский текст.
     Возвращает { total, done } — сколько единиц нашлось и сколько переведено. */
  function apply(root, dict, idx) {
    var doc = root.ownerDocument || root;
    var list = units(root);
    var total = 0, done = 0, i, u, t;
    for (i = 0; i < list.length; i++) {
      u = list[i];
      if (u.attr) continue;
      restoreEl(u.el);
    }
    var attrs = root.querySelectorAll('[data-hm-ru]');
    for (i = 0; i < attrs.length; i++) {
      var pairs = JSON.parse(attrs[i].getAttribute('data-hm-ru'));
      for (var a in pairs) if (Object.prototype.hasOwnProperty.call(pairs, a)) attrs[i].setAttribute(a, pairs[a]);
      attrs[i].removeAttribute('data-hm-ru');
    }
    if (!dict || !dict.t || idx < 0) return { total: 0, done: 0 };
    list = units(root);
    for (i = 0; i < list.length; i++) {
      u = list[i];
      total++;
      t = dict.t[u.key];
      t = t && t[idx];
      if (!t) continue;
      if (u.attr) {
        var holder = doc.createElement('div');
        holder.innerHTML = t;
        var keep = {};
        try { keep = JSON.parse(u.el.getAttribute('data-hm-ru') || '{}'); } catch (e) { keep = {}; }
        keep[u.attr] = u.el.getAttribute(u.attr);
        u.el.setAttribute('data-hm-ru', JSON.stringify(keep));
        u.el.setAttribute(u.attr, holder.textContent);
        done++;
        continue;
      }
      var nodes = [];
      for (var c = u.el.firstChild; c; c = c.nextSibling) nodes.push(c);
      var built = build(doc, t, u.holes || []);
      if (saved) saved.set(u.el, { nodes: nodes, key: u.key, ru: u.ru, pre: u.pre, holes: u.holes });
      while (u.el.firstChild) u.el.removeChild(u.el.firstChild);
      while (built.firstChild) u.el.appendChild(built.firstChild);
      done++;
    }
    return { total: total, done: done };
  }

  return { hash: hash, norm: norm, units: units, apply: apply };
}

// «В твоей сборке сейчас — 284 навыка, 155 команд и 66 помощников.» main подставляет в памятку
// по-русски (между <!--PACK-COUNTS--> и <!--/PACK-COUNTS-->). Числа снимаем ДО перевода.
function hmMemoReadCounts(wrap) {
  try {
    const tw = document.createTreeWalker(wrap, 128, null);   // 128 = NodeFilter.SHOW_COMMENT
    for (let c = tw.nextNode(); c; c = tw.nextNode()) {
      if (String(c.nodeValue).trim() !== 'PACK-COUNTS') continue;
      const txt = c.nextSibling && c.nextSibling.nodeType === 3 ? c.nextSibling.nodeValue : '';
      const num = (re) => { const m = re.exec(txt); return m ? m[1] : null; };
      const res = { host: c.parentNode, skills: num(/(\d+)\s+навык/), commands: num(/(\d+)\s+команд/), agents: num(/(\d+)\s+помощник/) };
      return (res.skills || res.commands || res.agents) ? res : null;
    }
  } catch (e) { /* чисел нет — предложения не будет */ }
  return null;
}

function hmMemoCssString(s) { return '"' + String(s).replace(/\\/g, '\\\\').replace(/"/g, '\\"') + '"'; }

// Перевести документ памяти (обёртку .memo-doc) на язык lang; 'ru' — вернуть исходный текст.
function hmMemoTranslate(wrap, lang) {
  if (!wrap || typeof wrap.querySelectorAll !== 'function') return null;
  if (!HM_MEMO.core) HM_MEMO.core = hmMemoCore();
  const idx = HM_MEMO_LANGS.indexOf(lang);
  const old = wrap.querySelector('[data-hm-counts]');
  if (old) old.remove();
  const counts = idx >= 0 ? hmMemoReadCounts(wrap) : null;
  const res = HM_MEMO.core.apply(wrap, { t: HM_MEMO_T }, idx);
  const root = wrap.getRootNode ? wrap.getRootNode() : null;
  let st = root && root.querySelector ? root.querySelector('style[data-hm-memo-lang]') : null;
  if (idx < 0) { if (st) st.remove(); return res; }
  // Числа сборки — без падежей («навыки — 284»): так предложение верно на любом языке.
  if (counts && counts.host && counts.host.nodeType === 1) {
    const parts = [];
    if (counts.skills) parts.push(tUi('modals.memo_counts_skills', { n: counts.skills }, 'навыки — ' + counts.skills));
    if (counts.commands) parts.push(tUi('modals.memo_counts_commands', { n: counts.commands }, 'команды — ' + counts.commands));
    if (counts.agents) parts.push(tUi('modals.memo_counts_agents', { n: counts.agents }, 'помощники — ' + counts.agents));
    const span = document.createElement('span');
    span.setAttribute('data-hm-counts', '1');
    span.textContent = tUi('modals.memo_counts_lead', null, 'В твоей сборке сейчас:') + ' ' + parts.join(lang === 'ar' ? '، ' : ', ') + '. ';
    counts.host.insertBefore(span, counts.host.firstChild);
  }
  // Поиск по витрине ищет по data-s: кладём туда переведённый текст карточки.
  wrap.querySelectorAll('article[data-s]').forEach((card) => {
    if (!card.hasAttribute('data-hm-s')) card.setAttribute('data-hm-s', card.getAttribute('data-s'));
    card.setAttribute('data-s', String(card.textContent).replace(/\s+/g, ' ').trim().toLowerCase());
  });
  // Подписи «копировать» / «скопировано ✓» у фраз витрины рисует CSS (content) — переводим там же.
  const x = (typeof HM_MEMO_X !== 'undefined' && HM_MEMO_X) || {};
  const copy = x.copy && x.copy[idx];
  const copied = x.copied && x.copied[idx];
  if (root && typeof root.appendChild === 'function' && (copy || copied)) {
    if (!st) { st = document.createElement('style'); st.setAttribute('data-hm-memo-lang', '1'); root.appendChild(st); }
    st.textContent = (copy ? '.show .ex button::after{content:' + hmMemoCssString(copy) + '}' : '') +
      (copied ? '.show .ex button.copied::after{content:' + hmMemoCssString(copied) + '}' : '');
  }
  return res;
}

// Тема, язык и направление письма — на хост и обёртку памяти. Зовётся из showStartHereInline сразу
// после вставки документа и повторно — при смене темы или языка, пока памятка открыта.
function hmMemoPolish(ov, sh, wrap) {
  try {
    const host = (sh && sh.host) || (ov && ov.querySelector ? ov.querySelector('#memo-host') : null);
    const doc = wrap || (sh && sh.querySelector ? sh.querySelector('.memo-doc') : null);
    const theme = STATE.theme === 'dark' ? 'dark' : 'light';
    const lang = STATE.lang || 'ru';
    const dir = lang === 'ar' ? 'rtl' : 'ltr';
    if (host) host.setAttribute('data-theme', theme);
    if (!doc) return;
    doc.setAttribute('data-theme', theme);
    doc.setAttribute('dir', dir);
    if (sh && typeof sh.querySelector === 'function' && !sh.querySelector('style[data-hm-memo]')) {
      const st = document.createElement('style');
      st.setAttribute('data-hm-memo', '1');
      st.textContent = HM_MEMO_CSS;
      sh.appendChild(st);
    }
    if (doc.getAttribute('lang') !== lang) {
      doc.setAttribute('lang', lang);
      hmMemoTranslate(doc, lang);
    }
  } catch (e) { /* памятка читается и без полировки */ }
}

function hmMemoSync() {
  if (typeof document === 'undefined') return;
  const host = document.getElementById('memo-host');
  if (host && host.shadowRoot) hmMemoPolish(null, host.shadowRoot, null);
}

function hmMemoInit() {
  if (HM_MEMO.observer || typeof document === 'undefined' || typeof MutationObserver !== 'function' || !document.documentElement) return;
  // Тема и язык установщика живут атрибутами <html>: data-nd-theme и lang.
  HM_MEMO.observer = new MutationObserver(() => { try { hmMemoSync(); } catch (e) { /* не критично */ } });
  HM_MEMO.observer.observe(document.documentElement, { attributes: true, attributeFilter: ['data-nd-theme', 'lang'] });
}

function hmTrackBInit() {
  [hmMascotA11y, hmWelcomeNeedInit, hmFinishInit, hmMemoInit].forEach((fn) => {
    try { fn(); } catch (e) { /* каждый помощник — удобство; сбой одного не мешает остальным и установке */ }
  });
}

if (typeof document !== 'undefined' && document && typeof document.addEventListener === 'function') {
  document.addEventListener('DOMContentLoaded', hmTrackBInit);
}

// ---- Таблица переводов памятки «Что дальше» ------------------------------------------------------
// Ключ — отпечаток русской фразы (hmMemoCore), значение — переводы в порядке HM_MEMO_LANGS:
// [en, ar, fr, pt, es]. Собрана инструментом по assets/START-HERE.html; руками не правится построчно —
// фраза с изменённым русским текстом получает новый ключ и до перевода остаётся русской.
const HM_MEMO_X = {"copy":["copy","نسخ","copier","copiar","copiar"],"copied":["copied ✓","تم النسخ ✓","copié ✓","copiado ✓","copiado ✓"],"title":["What’s next — Hamidun","ماذا بعد — Hamidun","Que faire ensuite — Hamidun","Próximos passos — Hamidun","Qué sigue — Hamidun"]};
const HM_MEMO_T = {
  "366de39f": ["<span class=\"dot\"></span>Installation complete","<span class=\"dot\"></span>اكتمل التثبيت","<span class=\"dot\"></span>Installation terminée","<span class=\"dot\"></span>Instalação concluída","<span class=\"dot\"></span>Instalación completada"],
  "a306dbf0": ["Done. Now just launch it and connect your subscription","جاهز. بقي التشغيل وربط الاشتراك","C'est prêt. Il reste à lancer et à connecter ton abonnement","Pronto. Só falta abrir e conectar a assinatura","Listo. Solo falta ponerlo en marcha y conectar tu suscripción"],
  "3ba57501": ["The whole stack is already on your computer — <b>Claude Code, VS Code, Git</b> and the settings. You don’t need to install anything else. Open Claude Code — <b>either as a panel in VS Code</b> (the <b>✳</b> icon in the sidebar), <b>or with the <code>claude</code> command in the terminal</b>. Then sign in with your subscription and give it your first task.","كل الأدوات أصبحت على الكمبيوتر — <b>Claude Code وVS Code وGit</b> والإعدادات. لا حاجة إلى تثبيت أي شيء آخر. افتح Claude Code — <b>إما من اللوحة في VS Code</b> (الأيقونة <b>✳</b> في الشريط الجانبي)، <b>أو بالأمر <code>claude</code> في الطرفية</b>. بعدها سجّل الدخول باشتراكك وأعطِه أول مهمة.","Tous les outils sont déjà sur ton ordinateur : <b>Claude Code, VS Code, Git</b> et les réglages. Plus rien à installer. Ouvre Claude Code — <b>soit par le panneau dans VS Code</b> (l'icône <b>✳</b> dans la barre latérale), <b>soit avec la commande <code>claude</code> dans le terminal</b>. Ensuite, connecte-toi avec ton abonnement et donne-lui une première tâche.","Todo o conjunto já está no computador — <b>Claude Code, VS Code, Git</b> e as configurações. Não é preciso instalar mais nada. Abra o Claude Code — <b>ou pelo painel no VS Code</b> (ícone <b>✳</b> na barra lateral), <b>ou com o comando <code>claude</code> no terminal</b>. Depois entre com a sua assinatura e dê a primeira tarefa.","Todo el paquete ya está en tu computadora: <b>Claude Code, VS Code, Git</b> y la configuración. No hace falta instalar nada más. Abre Claude Code <b>desde el panel de VS Code</b> (el icono <b>✳</b> en la barra lateral) <b>o con el comando <code>claude</code> en la terminal</b>. Después inicia sesión con tu suscripción y dale la primera tarea."],
  "f913daae": ["The Claude Code panel in the editor: project files on the left, code in the center, and on the right a chat with Claude, which is reading a file and writing tests","لوحة Claude Code في المحرر: على اليسار ملفات المشروع، في الوسط الكود، وعلى اليمين الدردشة مع Claude الذي يقرأ الملف ويكتب الاختبارات","Le panneau Claude Code dans l'éditeur : à gauche les fichiers du projet, au centre le code, à droite le chat avec Claude, qui lit un fichier et écrit des tests","Painel do Claude Code no editor: à esquerda, os arquivos do projeto; no centro, o código; à direita, o chat com o Claude, que lê um arquivo e escreve testes","Panel de Claude Code en el editor: a la izquierda, los archivos del proyecto; en el centro, el código; a la derecha, el chat con Claude, que lee un archivo y escribe pruebas"],
  "bfe6c6b4": ["This is what the Claude Code panel looks like in the editor: files on the left, code in the center, the chat with Claude on the right. Source: the official Claude Code documentation.","هكذا تبدو لوحة Claude Code في المحرر: على اليسار الملفات، في الوسط الكود، وعلى اليمين الدردشة مع Claude. المصدر: التوثيق الرسمي لـ Claude Code.","Voici à quoi ressemble le panneau Claude Code dans l'éditeur : à gauche les fichiers, au centre le code, à droite le chat avec Claude. Source : documentation officielle de Claude Code.","É assim o painel do Claude Code no editor: à esquerda, os arquivos; no centro, o código; à direita, o chat com o Claude. Fonte: documentação oficial do Claude Code.","Así se ve el panel de Claude Code en el editor: a la izquierda, los archivos; en el centro, el código; a la derecha, el chat con Claude. Fuente: documentación oficial de Claude Code."],
  "0a1f35ae": ["Tick off as you go [[1]]","ضع علامة كلما أنجزت خطوة [[1]]","Coche au fur et à mesure [[1]]","Marque conforme avança [[1]]","Marca a medida que avanzas [[1]]"],
  "48923101": ["Opened Claude Code (panel or terminal)","فتحتُ Claude Code (اللوحة أو الطرفية)","J'ai ouvert Claude Code (panneau ou terminal)","Abri o Claude Code (painel ou terminal)","Abrí Claude Code (panel o terminal)"],
  "a7bd65c6": ["Signed in with a Claude subscription","سجّلتُ الدخول باشتراكي في Claude","J'ai connecté mon abonnement Claude","Entrei com a minha assinatura do Claude","Inicié sesión con mi suscripción de Claude"],
  "f4f41f68": ["Opened the starter project","فتحتُ مشروع البداية","J'ai ouvert le projet de démarrage","Abri o projeto inicial","Abrí el proyecto inicial"],
  "865f09f6": ["Clicked “Yes, I trust the authors”","ضغطتُ على «Yes, I trust the authors»","J'ai cliqué sur « Yes, I trust the authors »","Cliquei em “Yes, I trust the authors”","Hice clic en «Yes, I trust the authors»"],
  "7f09d927": ["Gave the first task and saw the result","أعطيتُ أول مهمة ورأيتُ النتيجة","J'ai donné une première tâche et vu le résultat","Dei a primeira tarefa e vi o resultado","Di la primera tarea y vi el resultado"],
  "9d35ec2c": ["⚠️ The first window where it’s easy to make a mistake","⚠️ أول نافذة يسهل الخطأ فيها","⚠️ La première fenêtre où l'on se trompe facilement","⚠️ A primeira janela em que é fácil errar","⚠️ La primera ventana donde es fácil equivocarse"],
  "2a485f9a": ["When you open a folder, VS Code (or Cursor) will ask: <b>“Do you trust the authors of the files in this folder?”</b> Click <b>“Yes, I trust the authors”</b>. If you click “No”, the window opens in a protected mode (Restricted Mode) and <b>the Claude panel simply won’t work</b> — with no error at all, as if it weren’t there. This is your own folder, so it is safe to trust it.","عند فتح المجلد سيسألك VS Code (أو Cursor): <b>«Do you trust the authors of the files in this folder?»</b> اضغط على <b>«Yes, I trust the authors»</b>. إذا ضغطت على «No» فستُفتح النافذة في الوضع المحمي (Restricted Mode) و<b>لوحة Claude ببساطة لن تعمل</b> — بلا أي رسالة خطأ، كأنها غير موجودة. هذا مجلدك أنت، والوثوق به آمن.","En ouvrant le dossier, VS Code (ou Cursor) demandera : <b>« Do you trust the authors of the files in this folder? »</b> Clique sur <b>« Yes, I trust the authors »</b>. Si tu cliques sur « No », la fenêtre s'ouvrira en mode restreint (Restricted Mode) et <b>le panneau Claude ne fonctionnera tout simplement pas</b> — sans aucune erreur, comme s'il n'existait pas. C'est ton propre dossier : lui faire confiance est sans danger.","Ao abrir a pasta, o VS Code (ou o Cursor) vai perguntar: <b>“Do you trust the authors of the files in this folder?”</b> Clique em <b>“Yes, I trust the authors”</b>. Se você clicar em “No”, a janela abre em modo restrito (Restricted Mode) e <b>o painel do Claude simplesmente não funciona</b> — sem nenhum erro, como se ele nem existisse. A pasta é sua, então é seguro confiar nela.","Al abrir una carpeta, VS Code (o Cursor) preguntará: <b>«Do you trust the authors of the files in this folder?»</b> Haz clic en <b>«Yes, I trust the authors»</b>. Si eliges «No», la ventana se abrirá en modo restringido (Restricted Mode) y <b>el panel de Claude simplemente no funcionará</b>: sin ningún error, como si no existiera. Es tu propia carpeta, así que confiar en ella es seguro."],
  "6677fe3b": ["The “Do you trust the authors of the files in this folder?” dialog","مربع الحوار «Do you trust the authors of the files in this folder?»","Boîte de dialogue « Do you trust the authors of the files in this folder? »","Caixa de diálogo “Do you trust the authors of the files in this folder?”","Cuadro de diálogo «Do you trust the authors of the files in this folder?»"],
  "c102c083": ["This is that question. Click the blue button on the left. Source: the VS Code documentation.","هذا هو السؤال نفسه. اضغط على الزر الأزرق على اليسار. المصدر: توثيق VS Code.","La fameuse question. Clique sur le bouton bleu à gauche. Source : documentation de VS Code.","É esta a pergunta. Clique no botão azul à esquerda. Fonte: documentação do VS Code.","Esa misma pregunta. Haz clic en el botón azul de la izquierda. Fuente: documentación de VS Code."],
  "60b8186d": ["What else it can do","ماذا يستطيع أيضًا","Ce qu'il sait faire d'autre","O que mais ele sabe fazer","Qué más sabe hacer"],
  "666349dd": ["— a showcase of 15 areas with ready-made phrases","— معرض من 15 مجالًا مع عبارات جاهزة","— une vitrine de 15 domaines avec des phrases toutes prêtes","— uma vitrine de 15 áreas com frases prontas","— una galería de 15 áreas con frases listas para usar"],
  "e01738e3": ["Step 1 — open Claude Code","الخطوة 1 — افتح Claude Code","Étape 1 — ouvre Claude Code","Passo 1 — abra o Claude Code","Paso 1: abre Claude Code"],
  "6349d189": ["<span class=\"ic\">✳</span> In the VS Code panel <span class=\"tag\">easier</span>","<span class=\"ic\">✳</span> في لوحة VS Code <span class=\"tag\">أسهل</span>","<span class=\"ic\">✳</span> Dans le panneau VS Code <span class=\"tag\">plus simple</span>","<span class=\"ic\">✳</span> No painel do VS Code <span class=\"tag\">mais fácil</span>","<span class=\"ic\">✳</span> En el panel de VS Code <span class=\"tag\">más fácil</span>"],
  "3c2b239f": ["Open <b>VS Code</b> (find it in the Start menu; on a Mac — in Applications; or Cursor, if you chose it) and press <kbd>Ctrl</kbd>+<kbd>Esc</kbd> — the Claude panel opens right away. Or click the <b>✳</b> icon: it is in the top right corner above the code, in the left panel, or at the bottom of the window.","افتح <b>VS Code</b> (ابحث عنه في قائمة «ابدأ»؛ وعلى Mac في Applications؛ أو Cursor إن اخترته) واضغط <kbd>Ctrl</kbd>+<kbd>Esc</kbd> — ستُفتح لوحة Claude فورًا. أو اضغط على الأيقونة <b>✳</b>: تجدها في الزاوية العلوية اليمنى فوق الكود، أو في اللوحة اليسرى، أو أسفل النافذة.","Ouvre <b>VS Code</b> (cherche-le dans le menu « Démarrer » ; sur Mac, dans Applications ; ou Cursor, si tu l'as choisi) et appuie sur <kbd>Ctrl</kbd>+<kbd>Esc</kbd> — le panneau Claude s'ouvre aussitôt. Ou clique sur l'icône <b>✳</b> : elle se trouve en haut à droite au-dessus du code, dans le panneau de gauche ou en bas de la fenêtre.","Abra o <b>VS Code</b> (procure no menu “Iniciar”; no Mac, em Applications; ou o Cursor, se foi ele que você escolheu) e pressione <kbd>Ctrl</kbd>+<kbd>Esc</kbd> — o painel do Claude abre na hora. Ou clique no ícone <b>✳</b>: ele fica no canto superior direito, acima do código, no painel esquerdo ou na parte de baixo da janela.","Abre <b>VS Code</b> (búscalo en el menú «Inicio»; en Mac, en Applications; o Cursor, si lo elegiste) y pulsa <kbd>Ctrl</kbd>+<kbd>Esc</kbd>: el panel de Claude se abrirá al instante. O haz clic en el icono <b>✳</b>: está en la esquina superior derecha, sobre el código, en el panel izquierdo o en la parte inferior de la ventana."],
  "f3758c91": ["The Claude Code ✳ icon in the editor toolbar","أيقونة ✳ الخاصة بـ Claude Code في شريط أدوات المحرر","L'icône ✳ de Claude Code dans la barre d'outils de l'éditeur","Ícone ✳ do Claude Code na barra de ferramentas do editor","Icono ✳ de Claude Code en la barra de herramientas del editor"],
  "e620f5e6": ["The ✳ icon is at the top right, above the code (it appears when a file is open). Source: the official Claude Code documentation.","الأيقونة ✳ — في أعلى اليمين فوق الكود (تظهر عندما يكون هناك ملف مفتوح). المصدر: التوثيق الرسمي لـ Claude Code.","L'icône ✳ se trouve en haut à droite, au-dessus du code (elle apparaît quand un fichier est ouvert). Source : documentation officielle de Claude Code.","O ícone ✳ fica no canto superior direito, acima do código (aparece quando há um arquivo aberto). Fonte: documentação oficial do Claude Code.","El icono ✳ está arriba a la derecha, sobre el código (aparece cuando hay un archivo abierto). Fuente: documentación oficial de Claude Code."],
  "5dc37294": ["<b>No icon?</b> Most often it is because <b>no file is open</b> — open any file and the icon will appear. If that didn’t help: <kbd>Ctrl</kbd>+<kbd>Shift</kbd>+<kbd>P</kbd> → <code>Claude Code: Open in New Tab</code>. Details are in the FAQ below.","<b>لا ترى الأيقونة؟</b> السبب غالبًا أنه <b>لا يوجد أي ملف مفتوح</b> — افتح أي ملف وستظهر الأيقونة. لم ينفع ذلك: <kbd>Ctrl</kbd>+<kbd>Shift</kbd>+<kbd>P</kbd> ثم <code>Claude Code: Open in New Tab</code>. التفاصيل في الأسئلة الشائعة أدناه.","<b>Pas d'icône ?</b> Le plus souvent, c'est parce qu'<b>aucun fichier n'est ouvert</b> : ouvres-en un, n'importe lequel, et l'icône apparaîtra. Si ça ne suffit pas : <kbd>Ctrl</kbd>+<kbd>Shift</kbd>+<kbd>P</kbd> → <code>Claude Code: Open in New Tab</code>. Tous les détails sont dans la FAQ plus bas.","<b>Não achou o ícone?</b> Quase sempre é porque <b>nenhum arquivo está aberto</b> — abra qualquer um e o ícone aparece. Não resolveu: <kbd>Ctrl</kbd>+<kbd>Shift</kbd>+<kbd>P</kbd> → <code>Claude Code: Open in New Tab</code>. Mais detalhes no FAQ abaixo.","<b>¿No ves el icono?</b> Lo más habitual es que <b>no haya ningún archivo abierto</b>: abre cualquiera y el icono aparecerá. Si no funciona: <kbd>Ctrl</kbd>+<kbd>Shift</kbd>+<kbd>P</kbd> → <code>Claude Code: Open in New Tab</code>. Más detalles en la sección FAQ, más abajo."],
  "91c7da4b": ["<b>Don’t mix it up with other chats.</b> Cursor (if you chose it) has its own AI chat (<kbd>Ctrl</kbd>+<kbd>L</kbd>) — that is a different product with separate billing. Type only into the panel with the <b>✳</b> icon.","<b>لا تخلط بينها وبين الدردشات الأخرى.</b> لدى Cursor (إن اخترته) دردشة ذكاء اصطناعي خاصة به (<kbd>Ctrl</kbd>+<kbd>L</kbd>) — وهي منتج آخر يُدفع ثمنه بشكل منفصل. اكتب فقط في اللوحة التي عليها الأيقونة <b>✳</b>.","<b>Ne confonds pas avec d'autres chats.</b> Cursor (si tu l'as choisi) a son propre chat IA (<kbd>Ctrl</kbd>+<kbd>L</kbd>) : c'est un autre produit, payé à part. Écris uniquement dans le panneau marqué de l'icône <b>✳</b>.","<b>Não confunda com outros chats.</b> O Cursor (se foi ele que você escolheu) tem o seu próprio chat de IA (<kbd>Ctrl</kbd>+<kbd>L</kbd>) — é outro produto, com cobrança separada. Escreva só no painel com o ícone <b>✳</b>.","<b>No lo confundas con otros chats.</b> Cursor (si lo elegiste) tiene su propio chat de IA (<kbd>Ctrl</kbd>+<kbd>L</kbd>): es otro producto, que se paga aparte. Escribe solo en el panel con el icono <b>✳</b>."],
  "0f7a9dae": ["<span class=\"ic\">⌨</span> In the terminal","<span class=\"ic\">⌨</span> في الطرفية","<span class=\"ic\">⌨</span> Dans le terminal","<span class=\"ic\">⌨</span> No terminal","<span class=\"ic\">⌨</span> En la terminal"],
  "e5b27801": ["In VS Code: <b>Terminal → New Terminal</b> (or <kbd>Ctrl</kbd>+<kbd>`</kbd>), type <code>claude</code> and press <kbd>Enter</kbd>. It works in any terminal on your system — the installer set up the command. Does it say “claude not found”? Close the terminal and open it again — the command will be picked up. The first time, it will ask a few questions in English — what to answer is described in the <a href=\"#first-run\">“First run of Claude Code”</a> block below.","في VS Code: <b>Terminal → New Terminal</b> (أو <kbd>Ctrl</kbd>+<kbd>`</kbd>)، اكتب <code>claude</code> ثم <kbd>Enter</kbd>. يعمل في أي طرفية على النظام — فالأمر ثبّته برنامج التثبيت. تظهر رسالة «claude غير موجود»؟ أغلق الطرفية وافتحها من جديد — وسيتعرّف النظام على الأمر. في المرة الأولى سيطرح عليك بضعة أسئلة بالإنجليزية — وما تجيب به مكتوب في قسم <a href=\"#first-run\">«التشغيل الأول لـ Claude Code»</a> أدناه.","Dans VS Code : <b>Terminal → New Terminal</b> (ou <kbd>Ctrl</kbd>+<kbd>`</kbd>), tape <code>claude</code> puis <kbd>Enter</kbd>. Ça marche dans n'importe quel terminal du système : c'est l'installateur qui a ajouté la commande. Le terminal répond « claude introuvable » ? Ferme-le et rouvre-le : la commande sera alors reconnue. La première fois, il posera quelques questions en anglais : les réponses à donner sont dans le bloc <a href=\"#first-run\">« Premier lancement de Claude Code »</a> plus bas.","No VS Code: <b>Terminal → New Terminal</b> (ou <kbd>Ctrl</kbd>+<kbd>`</kbd>), digite <code>claude</code> e pressione <kbd>Enter</kbd>. Funciona em qualquer terminal do sistema — o comando foi colocado pelo instalador. Apareceu “claude não encontrado”? Feche o terminal e abra de novo — o comando passa a ser reconhecido. Na primeira vez, ele faz algumas perguntas em inglês — o que responder está no bloco <a href=\"#first-run\">“Primeira execução do Claude Code”</a> abaixo.","En VS Code: <b>Terminal → New Terminal</b> (o <kbd>Ctrl</kbd>+<kbd>`</kbd>), escribe <code>claude</code> y pulsa <kbd>Enter</kbd>. Funciona en cualquier terminal del sistema: el instalador ya instaló el comando. ¿Dice «claude no encontrado»? Cierra la terminal y ábrela de nuevo: el comando se reconocerá. La primera vez te hará algunas preguntas en inglés; qué responder está explicado en el bloque <a href=\"#first-run\">«Primer inicio de Claude Code»</a>, más abajo."],
  "1ce47f8a": ["Step 2 — connect your subscription (once)","الخطوة 2 — اربط اشتراكك (مرة واحدة)","Étape 2 — connecte ton abonnement (une seule fois)","Passo 2 — conecte a assinatura (uma única vez)","Paso 2: conecta tu suscripción (una sola vez)"],
  "3fff1466": ["Sign in with your Claude account<span class=\"mins\">2 min · once</span>","سجّل الدخول إلى Claude بحسابك<span class=\"mins\">2 د · مرة واحدة</span>","Connecte-toi avec ton compte Claude<span class=\"mins\">2 min · une seule fois</span>","Entre com a sua conta do Claude<span class=\"mins\">2 min · uma única vez</span>","Inicia sesión con tu cuenta de Claude<span class=\"mins\">2 min · una sola vez</span>"],
  "adfe8c19": ["On first launch, Claude Code will ask you to sign in. After that the steps are the same, whichever way you opened it:","عند أول تشغيل سيطلب منك Claude Code تسجيل الدخول. بعد ذلك كل شيء متطابق أيًّا كانت الطريقة التي فتحته بها:","Au premier lancement, Claude Code te demandera de te connecter. La suite est la même, quelle que soit la façon dont tu l'as ouvert :","Na primeira execução, o Claude Code pede para você entrar. Daí em diante é tudo igual, não importa como você o abriu:","La primera vez que lo abras, Claude Code te pedirá iniciar sesión. Después todo es igual, sin importar cómo lo hayas abierto:"],
  "74a112fe": ["<b>In the panel</b>, click <b>“Sign in”</b>. <b>In the terminal</b>, a sign-in prompt appears on first launch — confirm it (or type <code>/login</code>).","<b>في اللوحة</b> اضغط على <b>«Sign in»</b>. <b>في الطرفية</b> سيظهر تسجيل الدخول عند أول تشغيل — أكِّده (أو اكتب <code>/login</code>).","<b>Dans le panneau</b>, clique sur <b>« Sign in »</b>. <b>Dans le terminal</b>, la connexion s'affiche au premier lancement : confirme (ou tape <code>/login</code>).","<b>No painel</b>, clique em <b>“Sign in”</b>. <b>No terminal</b>, na primeira execução aparece a tela de login — confirme (ou digite <code>/login</code>).","<b>En el panel</b>, haz clic en <b>«Sign in»</b>. <b>En la terminal</b>, la primera vez aparecerá el inicio de sesión: confírmalo (o escribe <code>/login</code>)."],
  "5a42b8a0": ["Your browser will open at <b>claude.ai</b> — sign in with the account that has the subscription and confirm access.","سيُفتح المتصفح على <b>claude.ai</b> — سجّل الدخول بالحساب الذي عليه الاشتراك، وأكِّد منح الوصول.","Le navigateur s'ouvre sur <b>claude.ai</b> : connecte-toi avec le compte qui porte l'abonnement et confirme l'accès.","O navegador abre em <b>claude.ai</b> — entre com a conta em que está a assinatura e confirme o acesso.","Se abrirá el navegador en <b>claude.ai</b>: inicia sesión con la cuenta que tiene la suscripción y confirma el acceso."],
  "2ee586b5": ["Go back to the editor — you are signed in. You won’t need to do this again.","عُد إلى المحرر — تم تسجيل الدخول. لن تحتاج إلى فعل ذلك مرة أخرى.","Reviens dans l'éditeur : la connexion est faite. Tu n'auras plus à le refaire.","Volte ao editor — o login está feito. Não é preciso fazer isso de novo.","Vuelve al editor: la sesión ya está iniciada. No tendrás que hacerlo de nuevo."],
  "62331fc4": ["<span class=\"dim\">$</span> claude\n<span class=\"dim\">?</span> Choose a sign-in method:\n<span class=\"ac\">❯ Claude account</span>  <span class=\"dim\">— sign in with a subscription (Pro / Max)</span>\n  Anthropic Console <span class=\"dim\">— with an API key</span>\n\n<span class=\"ok\">✓</span> Signed in. Ready to work.","<span class=\"dim\">$</span> claude\n<span class=\"dim\">?</span> اختر طريقة تسجيل الدخول:\n<span class=\"ac\">❯ Claude account</span>  <span class=\"dim\">— الدخول بالاشتراك (Pro / Max)</span>\n  Anthropic Console <span class=\"dim\">— بمفتاح API</span>\n\n<span class=\"ok\">✓</span> تم تسجيل الدخول. جاهز للعمل.","<span class=\"dim\">$</span> claude\n<span class=\"dim\">?</span> Choisis le mode de connexion :\n<span class=\"ac\">❯ Claude account</span>  <span class=\"dim\">— connexion par abonnement (Pro / Max)</span>\n  Anthropic Console <span class=\"dim\">— par clé API</span>\n\n<span class=\"ok\">✓</span> Connexion réussie. Prêt à travailler.","<span class=\"dim\">$</span> claude\n<span class=\"dim\">?</span> Escolha a forma de login:\n<span class=\"ac\">❯ Claude account</span>  <span class=\"dim\">— login pela assinatura (Pro / Max)</span>\n  Anthropic Console <span class=\"dim\">— por chave de API</span>\n\n<span class=\"ok\">✓</span> Login feito. Pronto para trabalhar.","<span class=\"dim\">$</span> claude\n<span class=\"dim\">?</span> Elige el método de inicio de sesión:\n<span class=\"ac\">❯ Claude account</span>  <span class=\"dim\">— acceso con suscripción (Pro / Max)</span>\n  Anthropic Console <span class=\"dim\">— con clave de API</span>\n\n<span class=\"ok\">✓</span> Sesión iniciada. Todo listo para trabajar."],
  "57c3df69": ["No subscription?","ليس لديك اشتراك؟","Pas d'abonnement ?","Não tem assinatura?","¿No tienes suscripción?"],
  "8f71f14d": ["Get one at <a href=\"https://claude.ai/upgrade\">claude.ai</a> — a single subscription covers everything: the Claude chat, Claude Code in the editor, and work in the command line. You don’t need to pay extra for anything separately.","اشترك عبر <a href=\"https://claude.ai/upgrade\">claude.ai</a> — اشتراك واحد يكفي لكل شيء: دردشة Claude، وClaude Code في المحرر، والعمل الجماعي. لا حاجة إلى دفع أي مبلغ إضافي.","Souscris-en un sur <a href=\"https://claude.ai/upgrade\">claude.ai</a> : un seul abonnement suffit pour tout — le chat Claude, Claude Code dans l'éditeur et le travail en équipe. Rien à payer en plus.","Assine em <a href=\"https://claude.ai/upgrade\">claude.ai</a> — uma única assinatura cobre tudo: o chat do Claude, o Claude Code no editor e o trabalho em equipe. Não é preciso pagar nada à parte.","Contrátala en <a href=\"https://claude.ai/upgrade\">claude.ai</a>. Una sola suscripción alcanza para todo: el chat de Claude, Claude Code en el editor y el trabajo en equipo. No hay que pagar nada aparte."],
  "3a288b58": ["/mo","/شهر","/mois","/mês","/mes"],
  "dea302b9": ["Enough to get started.","يكفي للبداية.","Suffisant pour commencer.","O suficiente para começar.","Suficiente para empezar."],
  "499336f8": ["Higher limits, all models.","حدود استخدام كبيرة، وجميع النماذج.","Limites élevées, tous les modèles.","Limites maiores, todos os modelos.","Límites amplios, todos los modelos."],
  "40916931": ["🇷🇺 From Russia","🇷🇺 من روسيا","🇷🇺 Depuis la Russie","🇷🇺 Da Rússia","🇷🇺 Desde Rusia"],
  "96f42df9": ["Claude and other AI services restrict access from Russia on their side — both <b>claude.ai</b> and Claude Code itself check your IP address <b>the whole time you work</b>, not only when you sign in.","Claude وأدوات الذكاء الاصطناعي الأخرى تقيّد الوصول من روسيا من جانبها — وكلٌّ من <b>claude.ai</b> وClaude Code نفسه يتحقق من العنوان <b>طوال مدة العمل</b>، لا عند تسجيل الدخول فقط.","Claude et d'autres IA limitent de leur côté l'accès depuis la Russie : <b>claude.ai</b> comme Claude Code lui-même vérifient l'adresse <b>pendant toute la durée du travail</b>, et pas seulement à la connexion.","O Claude e outras IAs restringem, do lado deles, o acesso a partir da Rússia — tanto o <b>claude.ai</b> quanto o próprio Claude Code verificam o endereço <b>durante todo o tempo de uso</b>, e não só no login.","Claude y otras IA restringen por su parte el acceso desde Rusia: tanto <b>claude.ai</b> como el propio Claude Code comprueban la dirección <b>todo el tiempo mientras trabajas</b>, no solo al iniciar sesión."],
  "01c1d911": ["To sign in and work you need a <b>VPN for the whole computer</b> — in your VPN client, the <b>TUN</b> mode (“all traffic”, “VPN mode”), not just the browser. The installation itself does not need a VPN — except for the optional Claude Desktop, ChatGPT and Cursor: their websites may not open without a VPN.","لتسجيل الدخول والعمل تحتاج إلى <b>VPN على الكمبيوتر كله</b> — في تطبيق VPN اختر وضع <b>TUN</b> («كل حركة البيانات»، «وضع VPN»)، لا للمتصفح فقط. التثبيت نفسه لا يحتاج إلى VPN — باستثناء المكوّنات الاختيارية Claude Desktop وChatGPT وCursor: فمواقعها قد لا تُفتح بدون VPN.","Pour te connecter et travailler, il faut un <b>VPN sur tout l'ordinateur</b> : dans le client VPN, le mode <b>TUN</b> (« tout le trafic », « mode VPN »), et pas seulement dans le navigateur. Pour l'installation elle-même, le VPN n'est pas nécessaire, sauf pour les logiciels facultatifs Claude Desktop, ChatGPT et Cursor : leurs sites peuvent ne pas s'ouvrir sans VPN.","Para entrar e trabalhar é preciso uma <b>VPN no computador inteiro</b> — no cliente de VPN, o modo <b>TUN</b> (“todo o tráfego”, “modo VPN”), e não só no navegador. Para a instalação em si a VPN não é necessária — exceto para os opcionais Claude Desktop, ChatGPT e Cursor: os sites deles podem não abrir sem VPN.","Para iniciar sesión y trabajar necesitas una <b>VPN para toda la computadora</b>: en el cliente de VPN, el modo <b>TUN</b> («todo el tráfico», «modo VPN»), y no solo para el navegador. Para la instalación en sí no hace falta VPN, salvo para los opcionales Claude Desktop, ChatGPT y Cursor: sus sitios web pueden no abrirse sin VPN."],
  "37b3b3dd": ["To pay for the subscription you need a <b>foreign bank card</b> — Russian cards are not accepted.","لدفع الاشتراك تحتاج إلى <b>بطاقة مصرفية أجنبية</b> — البطاقات الروسية لا تُقبل.","Pour payer l'abonnement, il faut une <b>carte bancaire étrangère</b> : les cartes russes ne passent pas.","Para pagar a assinatura é preciso um <b>cartão estrangeiro</b> — os cartões russos não são aceitos.","Para pagar la suscripción necesitas una <b>tarjeta extranjera</b>: las rusas no se aceptan."],
  "84892e17": ["Details, including the risk of an account ban, are in the <b>“If you are in Russia”</b> section below.","التفاصيل، ومنها مخاطر حظر الحساب، في قسم <b>«إذا كنت في روسيا»</b> أدناه.","Tous les détails, y compris les risques de blocage du compte, sont dans la section <b>« Si tu es en Russie »</b> plus bas.","Os detalhes, incluindo o risco de bloqueio da conta, estão na seção <b>“Se você está na Rússia”</b> abaixo.","Todos los detalles, incluidos los riesgos de bloqueo de la cuenta, están en la sección <b>«Si estás en Rusia»</b>, más abajo."],
  "380745c4": ["First run of Claude Code: what you will see","التشغيل الأول لـ Claude Code: ماذا سترى","Premier lancement de Claude Code : ce que tu verras","Primeira execução do Claude Code: o que você vai ver","Primer inicio de Claude Code: qué verás"],
  "729a8acd": ["In the terminal — a few questions in English<span class=\"mins\">1 minute · once</span>","في الطرفية — بضعة أسئلة بالإنجليزية<span class=\"mins\">دقيقة واحدة · مرة واحدة</span>","Dans le terminal : quelques questions en anglais<span class=\"mins\">1 minute · une seule fois</span>","No terminal — algumas perguntas em inglês<span class=\"mins\">1 minuto · uma única vez</span>","En la terminal: algunas preguntas en inglés<span class=\"mins\">1 minuto · una sola vez</span>"],
  "aadfe38b": ["When you type <code>claude</code> for the first time, it asks a couple of questions. They are in English — that is normal, and there is almost no “wrong” answer here. In order:","عندما تكتب <code>claude</code> لأول مرة يطرح عليك بضعة أسئلة. هي بالإنجليزية — وهذا طبيعي، ويكاد لا يوجد هنا جواب «خاطئ». بالترتيب:","Quand tu tapes <code>claude</code> pour la première fois, il pose quelques questions. Elles sont en anglais : c'est normal, et il n'y a presque pas de « mauvaise » réponse ici. Dans l'ordre :","Quando você digita <code>claude</code> pela primeira vez, ele faz algumas perguntas. Elas são em inglês — isso é normal, e aqui quase não existe resposta “errada”. Na ordem:","Cuando escribes <code>claude</code> por primera vez, te hace un par de preguntas. Están en inglés: es normal, y aquí casi no hay respuestas «incorrectas». Por orden:"],
  "09cb7c61": ["<b>“Choose the text style that looks best with your terminal”</b> — choosing the look. Any option will do: keep the default one and press <kbd>Enter</kbd>.","<b>«Choose the text style that looks best with your terminal»</b> — اختيار المظهر. أي خيار يصلح: اترك الخيار المحدد افتراضيًا واضغط <kbd>Enter</kbd>.","<b>« Choose the text style that looks best with your terminal »</b> — le choix de l'apparence. N'importe quelle option convient : garde celle qui est sélectionnée par défaut et appuie sur <kbd>Enter</kbd>.","<b>“Choose the text style that looks best with your terminal”</b> — é a escolha do visual. Qualquer opção serve: deixe a que já vem selecionada e pressione <kbd>Enter</kbd>.","<b>«Choose the text style that looks best with your terminal»</b>: es la elección del aspecto visual. Cualquier opción sirve: deja la que viene por defecto y pulsa <kbd>Enter</kbd>."],
  "19dc89a0": ["<b>“Select login method”</b> — choose <b>“1. Claude account with subscription”</b> (sign-in with a Pro or Max subscription). Your browser will open: sign in and click <b>Authorize</b>, then go back to the terminal and press <kbd>Enter</kbd>.","<b>«Select login method»</b> — اختر <b>«1. Claude account with subscription»</b> (الدخول باشتراك Pro أو Max). سيُفتح المتصفح: سجّل الدخول واضغط على <b>Authorize</b>، ثم عُد إلى الطرفية واضغط <kbd>Enter</kbd>.","<b>« Select login method »</b> — choisis <b>« 1. Claude account with subscription »</b> (connexion avec l'abonnement Pro ou Max). Le navigateur s'ouvre : connecte-toi et clique sur <b>Authorize</b>, puis reviens dans le terminal et appuie sur <kbd>Enter</kbd>.","<b>“Select login method”</b> — escolha <b>“1. Claude account with subscription”</b> (login pela assinatura Pro ou Max). O navegador vai abrir: entre e clique em <b>Authorize</b>, depois volte ao terminal e pressione <kbd>Enter</kbd>.","<b>«Select login method»</b>: elige <b>«1. Claude account with subscription»</b> (inicio de sesión con la suscripción Pro o Max). Se abrirá el navegador: inicia sesión y haz clic en <b>Authorize</b>; luego vuelve a la terminal y pulsa <kbd>Enter</kbd>."],
  "de253a4d": ["<b>“Security notes”</b> — a reminder that Claude can make mistakes. You don’t have to read it: <kbd>Enter</kbd>.","<b>«Security notes»</b> — تذكير بأن Claude قد يخطئ. قراءته غير ضرورية: <kbd>Enter</kbd>.","<b>« Security notes »</b> — un rappel que Claude peut se tromper. Pas obligé de lire : <kbd>Enter</kbd>.","<b>“Security notes”</b> — um lembrete de que o Claude pode errar. Não precisa ler: <kbd>Enter</kbd>.","<b>«Security notes»</b>: un recordatorio de que Claude puede equivocarse. No es obligatorio leerlo: <kbd>Enter</kbd>."],
  "422fdf49": ["<b>“Use Claude Code's terminal setup?”</b> — this is about starting a new line with <kbd>Shift</kbd>+<kbd>Enter</kbd>. Any answer will do; if you change your mind, type <code>/terminal-setup</code> later.","<b>«Use Claude Code's terminal setup?»</b> — هذا يخص الانتقال إلى سطر جديد عبر <kbd>Shift</kbd>+<kbd>Enter</kbd>. أي جواب يصلح؛ وإن غيّرت رأيك فاكتب لاحقًا <code>/terminal-setup</code>.","<b>« Use Claude Code's terminal setup? »</b> — il s'agit du retour à la ligne avec <kbd>Shift</kbd>+<kbd>Enter</kbd>. N'importe quelle réponse convient ; si tu changes d'avis, tape plus tard <code>/terminal-setup</code>.","<b>“Use Claude Code's terminal setup?”</b> — é sobre quebrar a linha com <kbd>Shift</kbd>+<kbd>Enter</kbd>. Qualquer resposta serve; se mudar de ideia, digite <code>/terminal-setup</code> depois.","<b>«Use Claude Code's terminal setup?»</b>: se refiere al salto de línea con <kbd>Shift</kbd>+<kbd>Enter</kbd>. Cualquier respuesta sirve; si cambias de idea, escribe más tarde <code>/terminal-setup</code>."],
  "44e871c1": ["“Do you trust the files in this folder?” — choose “Yes, proceed”","«Do you trust the files in this folder?» — اختر «Yes, proceed»","« Do you trust the files in this folder? » — choisis « Yes, proceed »","“Do you trust the files in this folder?” — escolha “Yes, proceed”","«Do you trust the files in this folder?»: elige «Yes, proceed»"],
  "25c8f070": ["This is a question from Claude Code itself about the folder you started it in (not the same one that VS Code asks). In newer versions it looks like <b>“Quick safety check: Is this a project you created or one you trust?”</b>. In your own project folder, choose the first option — <b>“Yes, proceed”</b> (in newer versions <b>“Yes, I trust this folder”</b>). The <b>“No, exit”</b> option simply closes Claude Code.","هذا سؤال من Claude Code نفسه عن المجلد الذي شغّلته فيه (وليس السؤال نفسه الذي يطرحه VS Code). في الإصدارات الجديدة يظهر بهذا الشكل: <b>«Quick safety check: Is this a project you created or one you trust?»</b>. في مجلد مشروعك اختر الخيار الأول — <b>«Yes, proceed»</b> (في الإصدارات الجديدة <b>«Yes, I trust this folder»</b>). أما الخيار <b>«No, exit»</b> فسيغلق Claude Code فحسب.","C'est une question de Claude Code lui-même sur le dossier dans lequel tu l'as lancé (ce n'est pas celle que pose VS Code). Dans les versions récentes, elle se présente ainsi : <b>« Quick safety check: Is this a project you created or one you trust? »</b>. Dans ton propre dossier de projet, choisis la première option — <b>« Yes, proceed »</b> (dans les versions récentes, <b>« Yes, I trust this folder »</b>). L'option <b>« No, exit »</b> fermera simplement Claude Code.","Esta pergunta é do próprio Claude Code, sobre a pasta em que você o iniciou (não é a mesma que o VS Code faz). Nas versões novas ela aparece como <b>“Quick safety check: Is this a project you created or one you trust?”</b>. Na pasta do seu projeto, escolha a primeira opção — <b>“Yes, proceed”</b> (nas versões novas, <b>“Yes, I trust this folder”</b>). A opção <b>“No, exit”</b> simplesmente fecha o Claude Code.","Es una pregunta del propio Claude Code sobre la carpeta en la que lo iniciaste (no es la misma que hace VS Code). En las versiones nuevas aparece como <b>«Quick safety check: Is this a project you created or one you trust?»</b>. En la carpeta de tu proyecto elige la primera opción: <b>«Yes, proceed»</b> (en las versiones nuevas, <b>«Yes, I trust this folder»</b>). La opción <b>«No, exit»</b> simplemente cerrará Claude Code."],
  "ac4ccede": ["Run <code>claude</code> in a project folder (for example, <code>HamidunStart</code>), not in the bare home folder: then the files go into the project, not into your user profile.","شغّل <code>claude</code> في مجلد المشروع (مثلًا <code>HamidunStart</code>)، لا في المجلد الرئيسي نفسه: عندها ستُحفظ الملفات في المشروع لا في مجلد المستخدم.","Lance <code>claude</code> dans le dossier du projet (par exemple <code>HamidunStart</code>), et non directement dans ton dossier personnel : les fichiers iront ainsi dans le projet, et pas dans ton profil.","Execute <code>claude</code> na pasta do projeto (por exemplo, <code>HamidunStart</code>), e não direto na pasta de usuário: assim os arquivos ficam no projeto, e não no seu perfil.","Ejecuta <code>claude</code> en la carpeta del proyecto (por ejemplo, <code>HamidunStart</code>) y no directamente en tu carpeta de usuario: así los archivos quedarán en el proyecto y no en tu perfil."],
  "192a0864": ["Anthropic has updated its terms, and Claude Code will not work until you accept them. Open <a href=\"https://claude.ai\">claude.ai</a> in your browser, sign in with the same account and accept the new terms when prompted. Then <b>close Claude Code completely</b> (in VS Code — close the panel or the window) and open it again: the error stays until you restart it.","حدّثت Anthropic شروطها، ولن يعمل Claude Code حتى تقبلها. افتح <a href=\"https://claude.ai\">claude.ai</a> في المتصفح، سجّل الدخول بالحساب نفسه واقبل الشروط الجديدة عندما تُعرض عليك. ثم <b>أغلق Claude Code تمامًا</b> (في VS Code — أغلق اللوحة أو النافذة) وافتحه من جديد: الخطأ يبقى إلى أن تعيد التشغيل.","Anthropic a mis à jour ses conditions, et Claude Code ne fonctionne pas tant que tu ne les as pas acceptées. Ouvre <a href=\"https://claude.ai\">claude.ai</a> dans le navigateur, connecte-toi avec le même compte et accepte les nouvelles conditions quand on te le propose. Ensuite, <b>ferme complètement Claude Code</b> (dans VS Code, ferme le panneau ou la fenêtre) et rouvre-le : tant que tu ne l'as pas relancé, l'erreur reste.","A Anthropic atualizou os termos, e o Claude Code não funciona enquanto você não os aceitar. Abra <a href=\"https://claude.ai\">claude.ai</a> no navegador, entre com a mesma conta e aceite os novos termos quando aparecerem. Depois <b>feche o Claude Code por completo</b> (no VS Code, feche o painel ou a janela) e abra de novo: enquanto você não reiniciar, o erro continua.","Anthropic actualizó sus condiciones, y Claude Code no funciona hasta que las aceptes. Abre <a href=\"https://claude.ai\">claude.ai</a> en el navegador, inicia sesión con la misma cuenta y acepta las nuevas condiciones cuando te lo pidan. Después <b>cierra Claude Code por completo</b> (en VS Code, cierra el panel o la ventana) y ábrelo de nuevo: hasta que no lo reinicies, el error seguirá ahí."],
  "73d0c953": ["The VS Code panel does not ask these questions","في لوحة VS Code لا توجد هذه الأسئلة","Dans le panneau VS Code, ces questions n'existent pas","No painel do VS Code essas perguntas não aparecem","En el panel de VS Code no aparecen estas preguntas"],
  "d4e1a4c8": ["If you work in the panel with the ✳ icon, there will be no terminal questions (style, login method, terminal setup): click <b>“Sign in”</b>, sign in in the browser — and type your task.","إذا كنت تعمل في اللوحة ذات الأيقونة ✳ فلن تظهر أسئلة الطرفية (المظهر، طريقة تسجيل الدخول، terminal setup): اضغط على <b>«Sign in»</b>، سجّل الدخول في المتصفح — واكتب مهمتك.","Si tu travailles dans le panneau marqué de l'icône ✳, il n'y aura pas les questions du terminal (style, mode de connexion, terminal setup) : clique sur <b>« Sign in »</b>, connecte-toi dans le navigateur, et écris ta tâche.","Se você trabalha no painel com o ícone ✳, as perguntas do terminal (estilo, forma de login, terminal setup) não aparecem: clique em <b>“Sign in”</b>, entre pelo navegador — e escreva a sua tarefa.","Si trabajas en el panel con el icono ✳, no habrá preguntas de la terminal (estilo, método de inicio de sesión, terminal setup): haz clic en <b>«Sign in»</b>, inicia sesión en el navegador y escribe tu tarea."],
  "336da4e9": ["Your first result","أول نتيجة","Premier résultat","Primeiro resultado","Primer resultado"],
  "7793c6d2": ["Open the starter project<span class=\"mins\">1 min</span>","افتح مشروع البداية<span class=\"mins\">1 د</span>","Ouvre le projet de démarrage<span class=\"mins\">1 min</span>","Abra o projeto inicial<span class=\"mins\">1 min</span>","Abre el proyecto inicial<span class=\"mins\">1 min</span>"],
  "e8b4a796": ["<b>The easiest way is the button:</b> at the bottom of the installer there is a blue button, <b>“Open VS Code — start here”</b>. It opens the right folder for you, so you don’t have to look for anything by hand.","<b>الأسهل — بالزر:</b> في أسفل برنامج التثبيت زر أزرق <b>«فتح VS Code — ابدأ هنا»</b>. يفتح المجلد المطلوب بنفسه، ولا حاجة إلى البحث عن أي شيء يدويًا.","<b>Le plus simple, c'est le bouton :</b> en bas de l'installateur, il y a un bouton bleu <b>« Ouvrir VS Code — commencez ici »</b>. Il ouvre lui-même le bon dossier : rien à chercher à la main.","<b>O jeito mais fácil é pelo botão:</b> na parte de baixo do instalador há um botão azul, <b>“Abrir VS Code — comece aqui”</b>. Ele abre a pasta certa sozinho, não precisa procurar nada à mão.","<b>Lo más fácil es usar el botón:</b> en la parte inferior del instalador hay un botón azul, <b>«Abrir VS Code — empieza aquí»</b>. Abre por sí solo la carpeta correcta; no hay que buscar nada a mano."],
  "74308062": ["If the installer is already closed — in VS Code: <b>File → Open Folder</b> and choose the <code>HamidunStart</code> folder in your home folder (Windows: <code>C:\\Users\\name</code>, Mac: <code>/Users/name</code>). It already contains rules for Claude and ready-made prompts.","إذا كان برنامج التثبيت قد أُغلق — في VS Code: <b>File → Open Folder</b> واختر المجلد <code>HamidunStart</code> في المجلد الرئيسي (في Windows: <code>C:\\Users\\name</code>، وفي Mac: <code>/Users/name</code>). ستجد في داخله قواعد لـ Claude وطلبات جاهزة.","Si l'installateur est déjà fermé, fais-le dans VS Code : <b>File → Open Folder</b>, puis choisis le dossier <code>HamidunStart</code> dans ton dossier personnel (Windows : <code>C:\\Users\\nom</code>, Mac : <code>/Users/nom</code>). Il contient déjà des règles pour Claude et des prompts prêts à l'emploi.","Se o instalador já estiver fechado — no VS Code: <b>File → Open Folder</b> e escolha a pasta <code>HamidunStart</code> na sua pasta de usuário (Windows: <code>C:\\Users\\nome</code>, Mac: <code>/Users/nome</code>). Lá dentro já estão as regras para o Claude e os prompts prontos.","Si ya cerraste el instalador, en VS Code ve a <b>File → Open Folder</b> y elige la carpeta <code>HamidunStart</code> dentro de tu carpeta de usuario (Windows: <code>C:\\Users\\nombre</code>, Mac: <code>/Users/nombre</code>). Dentro ya están las reglas para Claude y prompts listos para usar."],
  "449c260b": ["⚠️ Next to it there is a similar folder, <code>HamidunCourse</code> — that is the <b>course simulator</b>, a separate thing. It has no prompts. For your first result you need <code>HamidunStart</code> — the one ending in <b>Start</b>.","⚠️ بجانبه مجلد مشابه <code>HamidunCourse</code> — وهو <b>محاكي الدورة التعليمية</b>، شيء مستقل. لا توجد فيه طلبات جاهزة. لأول نتيجة تحتاج إلى <code>HamidunStart</code> تحديدًا — المنتهي بكلمة <b>Start</b>.","⚠️ Juste à côté se trouve un dossier au nom proche, <code>HamidunCourse</code> : c'est le <b>simulateur de cours</b>, une chose à part. Il ne contient pas de prompts. Pour ton premier résultat, il te faut bien <code>HamidunStart</code>, celui qui se termine par <b>Start</b>.","⚠️ Ao lado há uma pasta parecida, <code>HamidunCourse</code> — é o <b>simulador do curso</b>, uma coisa à parte. Nela não há prompts. Para o primeiro resultado você precisa justamente da <code>HamidunStart</code> — a que termina em <b>Start</b>.","⚠️ Al lado hay una carpeta parecida, <code>HamidunCourse</code>: es un <b>curso-simulador</b>, algo aparte. No contiene prompts. Para el primer resultado necesitas precisamente <code>HamidunStart</code>, la que termina en <b>Start</b>."],
  "393daaaf": ["Give it your first task<span class=\"mins\">3 min</span>","أعطِه أول مهمة<span class=\"mins\">3 د</span>","Donne-lui une première tâche<span class=\"mins\">3 min</span>","Dê a primeira tarefa<span class=\"mins\">3 min</span>","Dale la primera tarea<span class=\"mins\">3 min</span>"],
  "9715ecf2": ["Open <code>PROMPTS.md</code>, copy prompt #1, paste it into the Claude panel (the one with the ✳ icon), and press <kbd>Enter</kbd>. Claude will create the files itself and show the result in your browser. Then ask for changes in plain words — <i>“make the background darker”, “add a pricing block”, “explain what you did”</i>.","افتح <code>PROMPTS.md</code>، انسخ الطلب رقم 1، الصقه في لوحة Claude (ذات الأيقونة ✳)، ثم <kbd>Enter</kbd>. سينشئ Claude الملفات بنفسه ويعرض النتيجة في المتصفح. بعدها عدّل بالكلمات — <i>«اجعل الخلفية أغمق»، «أضف قسمًا للأسعار»، «اشرح ما فعلته»</i>.","Ouvre <code>PROMPTS.md</code>, copie le prompt n° 1, colle-le dans le panneau Claude (celui avec l'icône ✳), puis <kbd>Enter</kbd>. Claude créera lui-même les fichiers et affichera le résultat dans le navigateur. Ensuite, modifie avec tes mots : <i>« rends le fond plus sombre », « ajoute un bloc avec les prix », « explique ce que tu as fait »</i>.","Abra o <code>PROMPTS.md</code>, copie o prompt nº 1, cole no painel do Claude (o do ícone ✳) e pressione <kbd>Enter</kbd>. O Claude cria os arquivos sozinho e mostra o resultado no navegador. Depois vá mudando com palavras — <i>“deixe o fundo mais escuro”, “adicione um bloco com preços”, “explique o que você fez”</i>.","Abre <code>PROMPTS.md</code>, copia el prompt n.º 1, pégalo en el panel de Claude (el del icono ✳) y pulsa <kbd>Enter</kbd>. Claude creará los archivos por sí solo y mostrará el resultado en el navegador. Después pide cambios con tus palabras: <i>«haz el fondo más oscuro», «añade un bloque con precios», «explica qué hiciste»</i>."],
  "abd2e301": ["Claude will ask for permission — that is normal","سيطلب Claude الإذن — وهذا طبيعي","Claude demandera la permission : c'est normal","O Claude vai pedir permissão — isso é normal","Claude te pedirá permiso: es normal"],
  "ca73ad52": ["Before changing a file, Claude shows exactly what it wants to do and waits for your “yes”. Click <b>Yes</b> — that is how it works. In no hurry? Click <b>No</b>, or type what to fix in the “Tell Claude what to do instead” field. You can allow a repeating edit for good — the <b>“Yes, and don't ask again”</b> option.","قبل أن يغيّر ملفًا، يعرض Claude ما يريد فعله بالضبط وينتظر منك «نعم». اضغط على <b>Yes</b> — فهكذا يعمل. إن لم تكن مستعجلًا — <b>No</b>، أو اكتب في الحقل «Tell Claude what to do instead» ما يجب تصحيحه. التعديل المتكرر يمكن السماح به نهائيًا — الخيار <b>«Yes, and don't ask again»</b>.","Avant de modifier un fichier, Claude montre exactement ce qu'il veut faire et attend ton « oui ». Clique sur <b>Yes</b> : c'est ainsi qu'il travaille. Rien ne presse : <b>No</b>, ou écris dans le champ « Tell Claude what to do instead » ce qu'il faut corriger. Une modification qui se répète peut être autorisée une fois pour toutes : c'est l'option <b>« Yes, and don't ask again »</b>.","Antes de alterar um arquivo, o Claude mostra exatamente o que quer fazer e espera o seu “sim”. Clique em <b>Yes</b> — é assim que ele trabalha. Prefere não se apressar? Escolha <b>No</b>, ou escreva no campo “Tell Claude what to do instead” o que deve ser corrigido. Uma alteração que se repete pode ser liberada de vez — a opção <b>“Yes, and don't ask again”</b>.","Antes de modificar un archivo, Claude muestra qué quiere hacer exactamente y espera tu «sí». Haz clic en <b>Yes</b>: así es como trabaja. Si prefieres no apresurarte, elige <b>No</b> o escribe en el campo «Tell Claude what to do instead» qué hay que corregir. Un cambio que se repite se puede permitir para siempre con la opción <b>«Yes, and don't ask again»</b>."],
  "ad602725": ["A permission request to edit a file: Yes / Yes, and don't ask again / No","طلب الإذن بتعديل ملف: Yes / Yes, and don't ask again / No","Demande d'autorisation pour modifier un fichier : Yes / Yes, and don't ask again / No","Pedido de permissão para alterar um arquivo: Yes / Yes, and don't ask again / No","Solicitud de permiso para modificar un archivo: Yes / Yes, and don't ask again / No"],
  "4f68f6d0": ["This is what the request looks like: on the left, what will change in the file; on the right, the answer buttons. Source: the official Claude Code documentation.","هكذا يبدو طلب الإذن: على اليسار — ما سيتغير في الملف، وعلى اليمين — أزرار الرد. المصدر: التوثيق الرسمي لـ Claude Code.","Voici à quoi ressemble la demande : à gauche, ce qui changera dans le fichier ; à droite, les boutons de réponse. Source : documentation officielle de Claude Code.","É assim o pedido: à esquerda, o que vai mudar no arquivo; à direita, os botões de resposta. Fonte: documentação oficial do Claude Code.","Así se ve la solicitud: a la izquierda, lo que cambiará en el archivo; a la derecha, los botones de respuesta. Fuente: documentación oficial de Claude Code."],
  "535152b4": ["Three safety buttons","ثلاثة أزرار للأمان","Trois boutons de sécurité","Três botões de segurança","Tres botones de seguridad"],
  "47be8045": ["<kbd>Esc</kbd> — stop","<kbd>Esc</kbd> — إيقاف","<kbd>Esc</kbd> — stop","<kbd>Esc</kbd> — parar","<kbd>Esc</kbd>: parar"],
  "93b56285": ["Is Claude doing the wrong thing? Press <kbd>Esc</kbd> — it stops at once. Typing “stop, don’t do that” into the chat is <b>useless</b>: the message just waits in the queue while Claude carries on. Whatever it has already done will be kept.","يفعل Claude شيئًا غير المطلوب؟ اضغط <kbd>Esc</kbd> — سيتوقف فورًا. كتابة «توقف، لا تفعل» في الدردشة <b>لا تفيد</b>: الرسالة ستقف في قائمة الانتظار فحسب، وسيواصل Claude العمل في هذه الأثناء. وما أنجزه حتى تلك اللحظة سيبقى محفوظًا.","Claude ne fait pas ce qu'il faut ? Appuie sur <kbd>Esc</kbd> : il s'arrête aussitôt. Écrire dans le chat « arrête, ne fais pas ça » est <b>inutile</b> : le message se met simplement en file d'attente, et pendant ce temps Claude continue. Ce qu'il a déjà fait est conservé.","O Claude está fazendo a coisa errada? Pressione <kbd>Esc</kbd> — ele para na hora. Escrever no chat “pare, não precisa” <b>não adianta</b>: a mensagem só entra na fila, e enquanto isso o Claude continua. O que ele já tiver feito fica salvo.","¿Claude está haciendo algo que no querías? Pulsa <kbd>Esc</kbd>: se detendrá de inmediato. Escribir en el chat «para, no hagas eso» <b>no sirve de nada</b>: el mensaje simplemente quedará en cola y, mientras tanto, Claude seguirá. Lo que haya alcanzado a hacer se conservará."],
  "abc32fc0": ["<code>/rewind</code> — roll back","<code>/rewind</code> — التراجع إلى الوراء","<code>/rewind</code> — revenir en arrière","<code>/rewind</code> — voltar atrás","<code>/rewind</code>: volver atrás"],
  "8cad9fe0": ["Did Claude mess up a file? <b>In the panel</b>: hover over any message in the chat — a rollback button (<b>Rewind</b>) appears next to it; choose “Rewind code”. <b>In the terminal</b>: type <code>/rewind</code> or press <kbd>Esc</kbd> twice while the input field is empty. You can restore the code, the conversation, or both — Claude creates such a restore point before each of its edits, on its own.","أفسد Claude ملفًا؟ <b>في اللوحة</b>: ضع المؤشر على أي رسالة في الدردشة — سيظهر بجانبها زر التراجع (<b>Rewind</b>)، فاختر «Rewind code». <b>في الطرفية</b>: اكتب <code>/rewind</code> أو اضغط <kbd>Esc</kbd> مرتين وحقل الإدخال فارغ. يمكنك استرجاع الكود أو المحادثة أو كليهما — وهذه النقطة ينشئها Claude قبل كل تعديل يجريه، من تلقاء نفسه.","Claude a abîmé un fichier ? <b>Dans le panneau</b> : passe le curseur sur n'importe quel message du chat — un bouton de retour en arrière (<b>Rewind</b>) apparaît à côté, choisis « Rewind code ». <b>Dans le terminal</b> : tape <code>/rewind</code> ou appuie deux fois sur <kbd>Esc</kbd> quand le champ de saisie est vide. Tu peux restaurer le code, la conversation, ou les deux : Claude crée lui-même un tel point de retour avant chacune de ses modifications.","O Claude estragou um arquivo? <b>No painel</b>: passe o cursor sobre qualquer mensagem do chat — ao lado aparece o botão de reversão (<b>Rewind</b>); escolha “Rewind code”. <b>No terminal</b>: digite <code>/rewind</code> ou pressione <kbd>Esc</kbd> duas vezes com o campo de entrada vazio. Dá para recuperar o código, a conversa ou os dois — o Claude cria esse ponto de retorno sozinho, antes de cada alteração que faz.","¿Claude estropeó un archivo? <b>En el panel</b>: pasa el cursor sobre cualquier mensaje del chat y al lado aparecerá el botón para volver atrás (<b>Rewind</b>); elige «Rewind code». <b>En la terminal</b>: escribe <code>/rewind</code> o pulsa <kbd>Esc</kbd> dos veces con el campo de entrada vacío. Puedes recuperar el código, la conversación o ambos: Claude crea ese punto de restauración por sí solo antes de cada cambio que hace."],
  "6f9d2f3b": ["<b>An important limitation:</b> a rollback restores only the files that Claude edited directly. It cannot undo what terminal commands have done (deleting, moving).","<b>قيد مهم:</b> التراجع يعيد فقط الملفات التي عدّلها Claude مباشرة. أما ما فعلته الأوامر في الطرفية (حذف، نقل) فلا يستطيع إعادته.","<b>Limite importante :</b> le retour en arrière ne restaure que les fichiers que Claude a modifiés directement. Ce qu'ont fait les commandes du terminal (suppression, déplacement), il ne pourra pas le rétablir.","<b>Limitação importante:</b> a reversão só traz de volta os arquivos que o Claude alterou diretamente. O que os comandos no terminal aprontaram (apagar, mover arquivos), ela não consegue recuperar.","<b>Una limitación importante:</b> volver atrás solo recupera los archivos que Claude modificó directamente. Lo que hayan hecho los comandos en la terminal (borrar, mover) no podrá recuperarlo."],
  "eec26a1e": ["Timeline — the history of a file","Timeline — سجل الملف","Timeline — l'historique du fichier","Timeline — o histórico do arquivo","Timeline: el historial del archivo"],
  "88edf747": ["A second safety net, built into VS Code itself (and into Cursor). Right-click a file → <b>Open Timeline</b> — its past versions are stored there, and you can restore any of them. It works even if you have no idea what git is.","شبكة أمان ثانية، مدمجة في VS Code نفسه (وفي Cursor). انقر بالزر الأيمن على الملف ← <b>Open Timeline</b> — هناك تجد نسخه السابقة، ويمكنك استعادة أي منها. يعمل ذلك حتى لو لم تكن تعرف ما هو git أصلًا.","Un second filet de sécurité, intégré à VS Code lui-même (et à Cursor). Clic droit sur le fichier → <b>Open Timeline</b> : tu y trouves ses versions précédentes, et chacune peut être restaurée. Ça marche même si tu n'as aucune idée de ce qu'est git.","Uma segunda rede de segurança, embutida no próprio VS Code (e no Cursor). Clique com o botão direito no arquivo → <b>Open Timeline</b> — ali ficam as versões anteriores dele, e qualquer uma pode ser restaurada. Funciona mesmo que você não faça ideia do que é git.","Una segunda red de seguridad, integrada en el propio VS Code (y en Cursor). Clic derecho sobre el archivo → <b>Open Timeline</b>: ahí están sus versiones anteriores y puedes restaurar cualquiera. Funciona aunque no tengas ni idea de qué es git."],
  "df1cd04a": ["⚠️ What you should definitely not do","⚠️ ما لا يجب فعله أبدًا","⚠️ Ce qu'il ne faut surtout pas faire","⚠️ O que você não deve fazer de jeito nenhum","⚠️ Lo que no debes hacer de ninguna manera"],
  "f55699e0": ["People online often advise running Claude with the <code>--dangerously-skip-permissions</code> flag, “so it doesn’t ask every time”. Don’t do it. These questions are the only thing standing between Claude and your files.","كثيرًا ما يُنصح على الإنترنت بتشغيل Claude مع الخيار <code>--dangerously-skip-permissions</code> «حتى لا يسأل في كل مرة». لا تفعل ذلك. هذه الأسئلة هي الشيء الوحيد الذي يقف بين Claude وملفاتك.","Sur Internet, on conseille souvent de lancer Claude avec l'option <code>--dangerously-skip-permissions</code>, « pour qu'il ne demande pas à chaque fois ». Ne le fais pas. Ces questions sont la seule chose qui se trouve entre Claude et tes fichiers.","Na internet é comum recomendarem executar o Claude com a opção <code>--dangerously-skip-permissions</code>, “para ele não perguntar toda vez”. Não faça isso. Essas perguntas são a única coisa entre o Claude e os seus arquivos.","En internet a menudo recomiendan ejecutar Claude con la opción <code>--dangerously-skip-permissions</code>, «para que no pregunte cada vez». No lo hagas. Esas preguntas son lo único que hay entre Claude y tus archivos."],
  "abdc5b0f": ["Limits — so nothing surprises you","الحدود — حتى لا تتفاجأ","Les limites — pour éviter les surprises","Limites — para não ter surpresas","Límites: para que no te lleves sorpresas"],
  "4678132f": ["One quota for everything","حصة واحدة لكل شيء","Un seul quota pour tout","Uma única cota para tudo","Una sola cuota para todo"],
  "8913702b": ["A subscription gives you a quota, not unlimited use — and it is <b>shared</b>: the chat on claude.ai, the Claude app and Claude Code all draw from the same pot. So “I barely coded today, but my limit ran out” usually means you were chatting in the browser in the morning.","الاشتراك لا يمنحك استخدامًا بلا حدود، بل حصة — وهي <b>مشتركة</b>: الدردشة على claude.ai وتطبيق Claude وClaude Code كلها تسحب من الرصيد نفسه. لذلك فإن عبارة «لم أكتب كودًا تقريبًا اليوم، ومع ذلك انتهى الحد» تعني غالبًا أنك كنت تتراسل في المتصفح صباحًا.","L'abonnement ne donne pas un usage illimité, mais un quota, et il est <b>commun</b> : le chat sur claude.ai, l'application Claude et Claude Code puisent dans le même pot. Du coup, « je n'ai presque pas codé aujourd'hui, et la limite est atteinte » veut dire en général que tu as discuté ce matin dans le navigateur.","A assinatura não é ilimitada: ela dá uma cota — e essa cota é <b>compartilhada</b>: o chat em claude.ai, o aplicativo do Claude e o Claude Code tiram do mesmo pote. Por isso, “hoje quase não programei e o limite acabou” normalmente quer dizer que de manhã você ficou conversando no navegador.","La suscripción no da uso ilimitado, sino una cuota, y es <b>compartida</b>: el chat en claude.ai, la aplicación de Claude y Claude Code gastan de la misma bolsa. Por eso «hoy casi no programé y se acabó el límite» suele significar que por la mañana estuviste chateando en el navegador."],
  "b2aaa2c6": ["To see how much is left and when it resets, type <code>/usage</code>.","لمعرفة كم بقي ومتى تتجدد الحصة: اكتب <code>/usage</code>.","Pour voir ce qu'il reste et quand le quota se renouvelle : tape <code>/usage</code>.","Para ver quanto resta e quando a cota renova: digite <code>/usage</code>.","Para ver cuánto te queda y cuándo se renueva, escribe <code>/usage</code>."],
  "97d9b4a9": ["“Limit reached” doesn’t mean something is broken","«Limit reached» — ليس عطلًا","« Limit reached » — ce n'est pas une panne","“Limit reached” — não é defeito","«Limit reached» no es una avería"],
  "bf72cffb": ["If Claude says the limit is used up, nothing is broken and nothing is lost. The reset time is shown right in the message — wait for it. There are two limits: one for a short window of a few hours, and one for the week.","إذا كتب Claude أن الحد قد استُنفد — فلم يتعطل شيء ولم يضع شيء. وقت التجديد مذكور في الرسالة نفسها، فانتظره. هناك حدّان: حد لفترة قصيرة من بضع ساعات، وحد أسبوعي.","Si Claude écrit que la limite est atteinte, rien n'est cassé et rien n'est perdu. L'heure de réinitialisation est indiquée dans le message même : attends-la. Il y a deux limites : une sur une courte fenêtre de quelques heures et une sur la semaine.","Se o Claude avisou que o limite acabou, nada quebrou e nada se perdeu. O horário da renovação aparece na própria mensagem — espere até lá. São dois limites: um para uma janela curta, de algumas horas, e outro semanal.","Si Claude dice que se agotó el límite, no se rompió nada ni se perdió nada. El propio mensaje indica cuándo se restablece: espera hasta ese momento. Hay dos límites: uno para una ventana corta de unas horas y otro semanal."],
  "e3baa980": ["Stretching your quota is easy: don’t keep the heaviest model switched on unless you need it (switch with <code>/model</code>), and start each new task with <code>/clear</code>.","إطالة عمر الحصة سهلة: لا تُبقِ أثقل نموذج مفعّلًا دون حاجة (للتبديل — <code>/model</code>)، وابدأ كل مهمة جديدة بـ <code>/clear</code>.","Faire durer le quota est simple : ne garde pas activé le modèle le plus lourd sans nécessité (pour en changer : <code>/model</code>), et commence chaque nouvelle tâche par <code>/clear</code>.","Fazer a cota render é simples: não deixe o modelo mais pesado ligado sem necessidade (para trocar — <code>/model</code>) e comece cada tarefa nova com <code>/clear</code>.","Hacer rendir la cuota es fácil: no dejes activado el modelo más pesado sin necesidad (para cambiarlo, <code>/model</code>) y empieza cada tarea nueva con <code>/clear</code>."],
  "5ab5938e": ["You cannot accidentally start paying on top of your subscription","لا يمكن أن تبدأ الدفع فوق الاشتراك بالخطأ","Impossible de payer par accident au-delà de l'abonnement","Não há como começar a pagar além da assinatura por acidente","No puedes acabar pagando más que la suscripción por accidente"],
  "2d1f38dc": ["Paying extra for overuse is <b>off</b> by default — you have to turn it on manually and link a card. If you still get “API” bills while your subscription is active, type <code>/status</code> and check which account you are signed in with (explained in the FAQ).","الدفع الإضافي عند تجاوز الحصة <b>معطّل</b> افتراضيًا — ويجب تفعيله يدويًا وربط بطاقة. وإن وصلتك مع ذلك فواتير «مقابل API» واشتراكك سارٍ، فاكتب <code>/status</code> وتحقق من الحساب الذي سجّلت الدخول به (الشرح في الأسئلة الشائعة).","Le supplément en cas de dépassement est <b>désactivé</b> par défaut : il faut l'activer à la main et y associer une carte. Si des factures « pour l'API » arrivent quand même alors que ton abonnement est actif, tape <code>/status</code> et vérifie quel compte est connecté (explications dans la FAQ).","A cobrança extra por uso acima da cota vem <b>desativada</b> por padrão — é preciso ativá-la manualmente e vincular um cartão. Se mesmo assim chegarem cobranças “de API” com a assinatura ativa, digite <code>/status</code> e confira com qual conta você entrou (a explicação está no FAQ).","El cobro adicional por exceso de uso viene <b>desactivado</b> por defecto: hay que activarlo manualmente y vincular una tarjeta. Si aun así te llegan cargos «por API» con la suscripción activa, escribe <code>/status</code> y comprueba con qué cuenta iniciaste sesión (la explicación está en la sección FAQ)."],
  "abac9783": ["If you are in Russia","إذا كنت في روسيا","Si tu es en Russie","Se você está na Rússia","Si estás en Rusia"],
  "fd1c57e6": ["Why the browser works but Claude Code does not","لماذا يعمل المتصفح ولا يعمل Claude Code","Pourquoi le navigateur s'ouvre, mais pas Claude Code","Por que o navegador abre e o Claude Code não","Por qué el navegador sí abre, pero Claude Code no"],
  "2a120f32": ["Claude and other AI services restrict access from Russia on their side — by the IP address a request comes from. Hence the most common trap: <b>claude.ai opens in the browser, but Claude Code shows an error</b>. This happens when only the browser has a foreign address (for example, because of an extension), while Claude Code is a separate program: its requests go out directly, from a Russian address.","Claude وأدوات الذكاء الاصطناعي الأخرى تقيّد الوصول من روسيا من جانبها — بحسب العنوان الذي يأتي منه الطلب. ومن هنا الفخ الأكثر شيوعًا: <b>claude.ai يُفتح في المتصفح، أما Claude Code فيُظهر خطأ</b>. يحدث هذا عندما يكون العنوان الأجنبي للمتصفح وحده (بسبب إضافة مثلًا)، بينما Claude Code برنامج مستقل: طلباته تذهب مباشرة، من عنوان روسي.","Claude et d'autres IA limitent de leur côté l'accès depuis la Russie, d'après l'adresse d'où vient la requête. D'où le piège le plus fréquent : <b>claude.ai s'ouvre dans le navigateur, mais Claude Code affiche une erreur</b>. Cela arrive quand seul le navigateur a une adresse étrangère (à cause d'une extension, par exemple), alors que Claude Code est un programme à part : ses requêtes partent directement, depuis l'adresse russe.","O Claude e outras IAs restringem, do lado deles, o acesso a partir da Rússia — pelo endereço de onde vem a solicitação. Daí vem a armadilha mais comum: <b>o claude.ai abre no navegador, mas o Claude Code dá erro</b>. Isso acontece quando só o navegador tem um endereço estrangeiro (por exemplo, por causa de uma extensão), enquanto o Claude Code é um programa separado: as solicitações dele saem direto, de um endereço russo.","Claude y otras IA restringen por su parte el acceso desde Rusia, según la dirección desde la que llega la solicitud. De ahí la trampa más frecuente: <b>claude.ai se abre en el navegador, pero Claude Code da error</b>. Pasa cuando solo el navegador tiene una dirección extranjera (por ejemplo, por una extensión), mientras que Claude Code es un programa aparte: sus solicitudes salen directamente, desde una dirección rusa."],
  "648fd407": ["To work you need a <b>VPN for the whole computer</b>: in your VPN client, turn on the <b>TUN</b> mode (it is called “TUN”, “VPN mode” or “all traffic”). In “system proxy” mode only the browser goes through the VPN — Claude Code does not see it. At the end, the installer itself checks whether Claude Code can reach Anthropic’s servers, and if your VPN client works as a “system proxy”, it offers to write it into the Claude Code settings.","للعمل تحتاج إلى <b>VPN على الكمبيوتر كله</b>: فعّل في تطبيق VPN وضع <b>TUN</b> (يسمى «TUN» أو «وضع VPN» أو «كل حركة البيانات»). في وضع «بروكسي النظام» لا يمر عبر VPN إلا المتصفح — أما Claude Code فلا يراه. في النهاية يتحقق برنامج التثبيت بنفسه من أن Claude Code يستطيع الوصول إلى خوادم Anthropic، وإذا كان تطبيق VPN يعمل بوضع «بروكسي النظام» فإنه يقترح كتابته في إعدادات Claude Code.","Pour travailler, il faut un <b>VPN sur tout l'ordinateur</b> : dans le client VPN, active le mode <b>TUN</b> (il s'appelle « TUN », « mode VPN » ou « tout le trafic »). En mode « proxy système », seul le navigateur passe par le VPN : Claude Code ne le voit pas. À la fin, l'installateur vérifie lui-même si Claude Code peut joindre les serveurs d'Anthropic et, si le client VPN fonctionne en « proxy système », il propose de l'inscrire dans les réglages de Claude Code.","Para trabalhar é preciso uma <b>VPN no computador inteiro</b>: no cliente de VPN, ative o modo <b>TUN</b> (ele se chama “TUN”, “modo VPN” ou “todo o tráfego”). No modo “proxy do sistema”, só o navegador passa pela VPN — o Claude Code não a enxerga. No final, o instalador verifica sozinho se o Claude Code consegue chegar aos servidores da Anthropic e, se o cliente de VPN estiver funcionando como “proxy do sistema”, oferece gravá-lo nas configurações do Claude Code.","Para trabajar necesitas una <b>VPN para toda la computadora</b>: en el cliente de VPN activa el modo <b>TUN</b> (se llama «TUN», «modo VPN» o «todo el tráfico»). En el modo «proxy del sistema», solo el navegador pasa por la VPN: Claude Code no lo ve. Al final, el instalador comprueba por sí solo si Claude Code llega a los servidores de Anthropic y, si el cliente de VPN funciona como «proxy del sistema», propone añadirlo a la configuración de Claude Code."],
  "90c241ba": ["Your address must stay stable for the whole session","يجب أن يبقى العنوان ثابتًا طوال الجلسة","L'adresse doit rester stable pendant toute la session","O endereço precisa ficar estável durante toda a sessão","La dirección debe mantenerse estable durante toda la sesión"],
  "59f4a450": ["The address is checked on <b>every request</b>, not only at sign-in. If the foreign address disappears for a minute, Claude will stop responding or sign you out of your account. So keep the VPN on for the whole session: don’t turn it off in the middle of work and don’t jump between countries — pick one and stick to it.","يُفحص العنوان عند <b>كل طلب</b>، لا عند تسجيل الدخول فقط. إذا اختفى العنوان الأجنبي دقيقة واحدة — سيتوقف Claude عن الرد أو يُخرجك من الحساب. لذلك أبقِ VPN مفعّلًا طوال الجلسة: لا توقفه في منتصف العمل ولا تتنقل بين الدول — اختر دولة واحدة والتزم بها.","L'adresse est vérifiée à <b>chaque requête</b>, et pas seulement à la connexion. Si l'adresse étrangère disparaît une minute, Claude cesse de répondre ou te déconnecte du compte. Garde donc le VPN activé pendant toute la session : ne le coupe pas en plein travail et ne saute pas d'un pays à l'autre — choisis-en un et garde-le.","O endereço é verificado em <b>cada solicitação</b>, e não só no login. Se o endereço estrangeiro sumir por um minuto, o Claude para de responder ou desconecta você da conta. Por isso, mantenha a VPN ligada a sessão inteira: não a desligue no meio do trabalho e não fique pulando de um país para outro — escolha um e fique nele.","La dirección se comprueba en <b>cada solicitud</b>, no solo al iniciar sesión. Si la dirección extranjera desaparece un minuto, Claude dejará de responder o te sacará de la cuenta. Por eso mantén la VPN activada toda la sesión: no la desconectes a mitad del trabajo ni saltes de un país a otro; elige uno y quédate con él."],
  "df5cf403": ["Domains for split tunneling","نطاقات النفق المقسّم","Domaines pour le tunnel fractionné","Domínios para o túnel dividido","Dominios para el túnel dividido"],
  "c69f456b": ["If your VPN sends only selected sites through the tunnel rather than all traffic (rules on the router, in Happ, Podkop and so on), add these domains to the rules — together with all their subdomains:","إذا كان VPN لديك لا يمرر عبر النفق كل حركة البيانات، بل مواقع محددة فقط (قواعد على الراوتر، أو في Happ أو Podkop ونحوها)، فأضف هذه النطاقات إلى القواعد — مع كل نطاقاتها الفرعية:","Si ton VPN ne fait pas passer tout le trafic par le tunnel, mais seulement certains sites (règles sur le routeur, dans Happ, Podkop, etc.), ajoute ces domaines aux règles, avec tous leurs sous-domaines :","Se a sua VPN manda pelo túnel não todo o tráfego, mas só os sites escolhidos (regras no roteador, no Happ, no Podkop etc.), adicione estes domínios às regras — junto com todos os subdomínios deles:","Si tu VPN no envía por el túnel todo el tráfico, sino solo sitios seleccionados (reglas en el router, en Happ, Podkop, etc.), añade estos dominios a las reglas, junto con todos sus subdominios:"],
  "baa67fc0": ["<b>Claude and Claude Code:</b> <code>claude.ai</code>, <code>claude.com</code> (including <code>platform.claude.com</code>), <code>anthropic.com</code> (including <code>api.anthropic.com</code>), <code>claudeusercontent.com</code>, <code>claudemcpcontent.com</code>","<b>Claude وClaude Code:</b> <code>claude.ai</code> و<code>claude.com</code> (ومنه <code>platform.claude.com</code>) و<code>anthropic.com</code> (ومنه <code>api.anthropic.com</code>) و<code>claudeusercontent.com</code> و<code>claudemcpcontent.com</code>","<b>Claude et Claude Code :</b> <code>claude.ai</code>, <code>claude.com</code> (y compris <code>platform.claude.com</code>), <code>anthropic.com</code> (y compris <code>api.anthropic.com</code>), <code>claudeusercontent.com</code>, <code>claudemcpcontent.com</code>","<b>Claude e Claude Code:</b> <code>claude.ai</code>, <code>claude.com</code> (incluindo <code>platform.claude.com</code>), <code>anthropic.com</code> (incluindo <code>api.anthropic.com</code>), <code>claudeusercontent.com</code>, <code>claudemcpcontent.com</code>","<b>Claude y Claude Code:</b> <code>claude.ai</code>, <code>claude.com</code> (incluido <code>platform.claude.com</code>), <code>anthropic.com</code> (incluido <code>api.anthropic.com</code>), <code>claudeusercontent.com</code>, <code>claudemcpcontent.com</code>"],
  "7f8bbab8": ["<b>Codex and ChatGPT</b> (if you use them): <code>openai.com</code>, <code>chatgpt.com</code>, <code>oaistatic.com</code>, <code>oaiusercontent.com</code>","<b>Codex وChatGPT</b> (إن كنت تستخدمهما): <code>openai.com</code> و<code>chatgpt.com</code> و<code>oaistatic.com</code> و<code>oaiusercontent.com</code>","<b>Codex et ChatGPT</b> (si tu les utilises) : <code>openai.com</code>, <code>chatgpt.com</code>, <code>oaistatic.com</code>, <code>oaiusercontent.com</code>","<b>Codex e ChatGPT</b> (se você usa): <code>openai.com</code>, <code>chatgpt.com</code>, <code>oaistatic.com</code>, <code>oaiusercontent.com</code>","<b>Codex y ChatGPT</b> (si los usas): <code>openai.com</code>, <code>chatgpt.com</code>, <code>oaistatic.com</code>, <code>oaiusercontent.com</code>"],
  "ba5bcc16": ["The list is based on the official Claude Code documentation (the “Network access requirements” section, checked on 9 October 2026) and changes over time. The simpler and more reliable way is the <b>TUN</b> mode: then you don’t need to list anything.","القائمة مأخوذة من التوثيق الرسمي لـ Claude Code (قسم «Network access requirements»، تم التحقق منها في 09.10.2026) وهي تتغير مع الوقت. الأسهل والأضمن — وضع <b>TUN</b>: عندها لا حاجة إلى إدراج أي شيء.","La liste a été établie d'après la documentation officielle de Claude Code (section « Network access requirements », consultée le 09/10/2026) et elle change avec le temps. Le plus simple et le plus fiable, c'est le mode <b>TUN</b> : il n'y a alors rien à énumérer.","A lista foi montada com base na documentação oficial do Claude Code (seção “Network access requirements”, conferida em 09/10/2026) e muda com o tempo. Mais simples e mais confiável é o modo <b>TUN</b>: aí não é preciso listar nada.","La lista se basa en la documentación oficial de Claude Code (sección «Network access requirements», verificada el 9 de octubre de 2026) y cambia con el tiempo. Lo más simple y fiable es el modo <b>TUN</b>: así no hace falta enumerar nada."],
  "a52d59f1": ["Payment — and an honest word about the risks","الدفع — وبصراحة عن المخاطر","Le paiement — et les risques, en toute franchise","Pagamento — e os riscos, com franqueza","El pago y, con toda franqueza, los riesgos"],
  "49b331e4": ["Russian cards are not accepted. What works: a card from a bank in a country that Anthropic serves (Kazakhstan, Armenia, Georgia, Turkey, Serbia, the UAE), or paying inside the Claude app through a foreign Apple ID: monthly Pro costs the same $20 there, while the annual and Max plans cost more (Apple’s commission). A foreign Apple ID still needs a payment method from its own country — for example, a gift card for the same region.","البطاقات الروسية لا تُقبل. ما يعمل: بطاقة من بنك في دولة تخدمها Anthropic (كازاخستان، أرمينيا، جورجيا، تركيا، صربيا، الإمارات)، أو الدفع داخل تطبيق Claude عبر Apple ID أجنبي: يكلّف اشتراك Pro الشهري هناك $20 نفسها، أما الاشتراك السنوي وخطط Max فأغلى (عمولة Apple). ومع ذلك يحتاج Apple ID الأجنبي إلى وسيلة دفع من بلده — مثل بطاقة هدايا من المنطقة نفسها.","Les cartes russes ne passent pas. Ce qui fonctionne : une carte d'une banque d'un pays desservi par Anthropic (Kazakhstan, Arménie, Géorgie, Turquie, Serbie, Émirats arabes unis), ou le paiement dans l'application Claude avec un Apple ID étranger : le Pro mensuel y coûte les mêmes $20, tandis que l'abonnement annuel et les formules Max reviennent plus cher (commission d'Apple). Un Apple ID étranger exige de toute façon un moyen de paiement de son pays, par exemple une carte-cadeau de la même région.","Cartões russos não são aceitos. O que funciona: um cartão de um banco de um país atendido pela Anthropic (Cazaquistão, Armênia, Geórgia, Turquia, Sérvia, Emirados Árabes Unidos) ou o pagamento dentro do aplicativo do Claude com um Apple ID estrangeiro: lá o Pro mensal custa os mesmos $20; o plano anual e os planos Max saem mais caros (comissão da Apple). Mesmo assim, um Apple ID estrangeiro precisa de uma forma de pagamento do país dele — por exemplo, um cartão-presente da mesma região.","Las tarjetas rusas no se aceptan. Lo que funciona: una tarjeta de un banco de un país en el que Anthropic presta servicio (Kazajistán, Armenia, Georgia, Turquía, Serbia, Emiratos Árabes Unidos), o bien el pago dentro de la aplicación de Claude con un Apple ID extranjero: allí el plan Pro mensual cuesta los mismos $20; el plan anual y los planes Max salen más caros (comisión de Apple). Para un Apple ID extranjero igualmente necesitas un método de pago de su país; por ejemplo, una tarjeta de regalo de la misma región."],
  "8015c577": ["<b>Sign-up.</b> To create a Claude account you need an email address and a phone number that will receive a confirmation code. From Russia, sign-up and sign-in do not always go through: there are refusals, and existing accounts get banned. We cannot promise it will work: this is a restriction of the service itself, not a fault in the installation.","<b>التسجيل.</b> لإنشاء حساب Claude تحتاج إلى بريد إلكتروني ورقم هاتف يصلك عليه رمز التأكيد. من روسيا لا ينجح التسجيل وتسجيل الدخول دائمًا: قد تُرفض المحاولة، والحسابات المنشأة مسبقًا قد تُحظر. لا نستطيع أن نعدك بالنجاح: هذا قيد من الخدمة نفسها، وليس عطلًا في التثبيت.","<b>Inscription.</b> Pour créer un compte Claude, il faut une adresse e-mail et un numéro de téléphone, sur lequel arrivera le code de confirmation. Depuis la Russie, l'inscription et la connexion ne passent pas toujours : il y a des refus et, pour les comptes déjà créés, des blocages. Nous ne pouvons pas promettre que ça marchera : c'est une restriction du service lui-même, et non un défaut de l'installation.","<b>Cadastro.</b> Para criar uma conta do Claude é preciso um e-mail e um número de telefone, que vai receber o código de confirmação. A partir da Rússia, o cadastro e o login nem sempre funcionam: há recusas e, em contas já criadas, bloqueios. Não podemos prometer que vai dar certo: é uma restrição do próprio serviço, e não um defeito da instalação.","<b>Registro.</b> Para crear una cuenta de Claude necesitas un correo electrónico y un número de teléfono al que llegará un código de verificación. Desde Rusia, el registro y el inicio de sesión no siempre funcionan: hay rechazos y, en cuentas ya creadas, bloqueos. No podemos prometer que funcione: es una limitación del propio servicio, no un error de la instalación."],
  "c25a6d9e": ["<b>A risk you should know about in advance.</b> In 2026 there were reports of a wave of account bans among users from Russia, and appeals are rarely granted. The reasons named most often: paying with a middleman’s “shared” card, an IP address that keeps jumping within cheap VPN pools, a freshly created email, and a virtual SMS number. The takeaways are simple: one VPN country, a long-lived mailbox — and <b>don’t keep the only copy of anything important in your chats</b>.","<b>خطر يُستحسن أن تعرفه مسبقًا.</b> في عام 2026 وردت تقارير عن موجة حظر لحسابات مستخدمين من روسيا، والاعتراضات قلّما تُقبل. أكثر الأسباب ذكرًا: الدفع ببطاقة «مشتركة» تابعة لوسيط، وعنوان IP متقلّب من مجموعات VPN رخيصة، وبريد إلكتروني أُنشئ حديثًا، ورقم SMS افتراضي. والخلاصة بسيطة: دولة VPN واحدة، وبريد إلكتروني قديم العهد — و<b>لا تحفظ في الدردشات النسخة الوحيدة من أي شيء مهم</b>.","<b>Un risque qu'il vaut mieux connaître à l'avance.</b> En 2026, une vague de blocages de comptes d'utilisateurs de Russie a été signalée, et les recours aboutissent rarement. Parmi les causes le plus souvent citées : le paiement avec la carte « partagée » d'un intermédiaire, une IP qui change sans cesse dans des pools de VPN bon marché, une adresse e-mail toute récente et un numéro SMS virtuel. D'où des conclusions simples : un seul pays de VPN, une boîte mail qui existe depuis longtemps — et <b>ne garde pas dans les chats l'unique copie de quelque chose d'important</b>.","<b>Um risco que é melhor conhecer antes.</b> Em 2026 houve relatos de uma onda de bloqueios de contas de usuários da Rússia, e os recursos raramente são aceitos. Os motivos mais citados: pagamento com o cartão “compartilhado” de um intermediário, IP que fica mudando, vindo de pools de VPN baratos, e-mail recém-criado e número virtual para SMS. Daí as conclusões simples: um único país na VPN, uma caixa de e-mail que já existe há muito tempo — e <b>não guarde nos chats a única cópia de algo importante</b>.","<b>Un riesgo que conviene conocer de antemano.</b> En 2026 se informó de una oleada de bloqueos de cuentas de usuarios de Rusia, y las apelaciones rara vez se aceptan. Las causas que más se mencionan: pagar con la tarjeta «compartida» de un intermediario, una IP que va saltando entre grupos de VPN baratos, un correo recién creado y un número virtual para SMS. De ahí unas conclusiones simples: un solo país en la VPN, un buzón de correo con antigüedad y <b>no guardes en los chats la única copia de algo importante</b>."],
  "7ba09821": ["How to come back tomorrow","كيف تعود غدًا","Comment reprendre demain","Como voltar amanhã","Cómo volver mañana"],
  "1e649efe": ["Continue at any time","المتابعة في أي وقت","Reprendre à tout moment","Continuar a qualquer momento","Continúa en cualquier momento"],
  "be37fba3": ["Closed the editor? Nothing is lost. Open <b>VS Code</b> again, then <b>File → Open Folder</b> → your project, and open the Claude panel (the ✳ icon or <kbd>Ctrl</kbd>+<kbd>Shift</kbd>+<kbd>P</kbd> → <code>Claude Code: Open in New Tab</code>). Your conversation history is saved — the <b>Session history</b> button at the top of the panel brings back a past conversation.","أغلقت المحرر — لم يضع شيء. افتح <b>VS Code</b> من جديد، ثم <b>File → Open Folder</b> ← مشروعك، وافتح لوحة Claude (الأيقونة ✳ أو <kbd>Ctrl</kbd>+<kbd>Shift</kbd>+<kbd>P</kbd> ثم <code>Claude Code: Open in New Tab</code>). سجل المحادثات يُحفظ — وزر <b>Session history</b> أعلى اللوحة يعيد المحادثة السابقة.","Tu as fermé l'éditeur ? Rien n'est perdu. Rouvre <b>VS Code</b>, puis <b>File → Open Folder</b> → ton projet, et ouvre le panneau Claude (l'icône ✳ ou <kbd>Ctrl</kbd>+<kbd>Shift</kbd>+<kbd>P</kbd> → <code>Claude Code: Open in New Tab</code>). L'historique des conversations est conservé : le bouton <b>Session history</b>, en haut du panneau, fait revenir la conversation précédente.","Fechou o editor? Nada se perdeu. Abra o <b>VS Code</b> de novo, depois <b>File → Open Folder</b> → o seu projeto, e abra o painel do Claude (ícone ✳ ou <kbd>Ctrl</kbd>+<kbd>Shift</kbd>+<kbd>P</kbd> → <code>Claude Code: Open in New Tab</code>). O histórico das conversas fica salvo — o botão <b>Session history</b>, no topo do painel, traz de volta a conversa anterior.","¿Cerraste el editor? No se perdió nada. Vuelve a abrir <b>VS Code</b>, luego <b>File → Open Folder</b> → tu proyecto, y abre el panel de Claude (icono ✳ o <kbd>Ctrl</kbd>+<kbd>Shift</kbd>+<kbd>P</kbd> → <code>Claude Code: Open in New Tab</code>). El historial de conversaciones se guarda: el botón <b>Session history</b>, en la parte superior del panel, recupera la conversación anterior."],
  "2b464770": ["What else it can do — a showcase of tasks","ماذا يستطيع أيضًا — معرض المهام","Ce qu'il sait faire d'autre — la vitrine des tâches","O que mais ele sabe fazer — vitrine de tarefas","Qué más sabe hacer: galería de tareas"],
  "11b6ebad": ["Search <b>by your task, not by the name of a tool</b>. Below are 15 areas and real-life phrases: click any of them and it is copied — all that’s left is to paste it into the Claude chat and add your own details. You don’t need to memorize the list: Claude picks the right tool itself from the meaning of your request.","ابحث <b>لا باسم الأداة، بل بحسب مهمتك</b>. أدناه — 15 مجالًا وعبارات حيّة: اضغط على أي عبارة — فتُنسخ، ويبقى أن تلصقها في دردشة Claude وتضيف تفاصيلك. لا حاجة إلى حفظ القائمة: Claude يختار الأداة المناسبة بنفسه بحسب معنى الطلب.","Il faut chercher <b>non pas par le nom de l'outil, mais par ta tâche</b>. Ci-dessous, 15 domaines et des phrases concrètes : clique sur l'une d'elles, elle se copie ; il reste à la coller dans le chat Claude et à ajouter tes détails. Pas besoin de retenir la liste : Claude choisit lui-même le bon outil d'après le sens de ta demande.","Procure <b>não pelo nome da ferramenta, e sim pela sua tarefa</b>. Abaixo há 15 áreas e frases reais: clique em qualquer uma — ela é copiada; aí é só colar no chat do Claude e acrescentar os seus detalhes. Não precisa decorar a lista: o Claude escolhe sozinho a ferramenta certa pelo sentido do pedido.","Hay que buscar <b>no por el nombre de la herramienta, sino por tu tarea</b>. Abajo hay 15 áreas y frases reales: haz clic en cualquiera y se copiará; solo te quedará pegarla en el chat de Claude y añadir tus detalles. No hace falta memorizar la lista: Claude elige por sí solo la herramienta adecuada según el sentido de tu petición."],
  "d7208d9e": ["The most popular ones are collected below. If you unticked any skill packs on the selection screen, some of what is listed was not installed — run the installer again and tick the pack you need. The 🔑 icon means the tool asks for your key or for access to a third-party service (the <code>~/.claude/.credentials.master.env</code> file); everything else works right away.","أدناه أكثرها استخدامًا. إذا كنت قد أزلت علامات الاختيار عن حزم المهارات في شاشة الاختيار، فجزء مما ورد هنا لم يُثبَّت — شغّل برنامج التثبيت مرة أخرى وحدّد الحزمة المطلوبة. الرمز 🔑 يعني أن الأداة تطلب مفتاحك أو وصولًا إلى خدمة خارجية (الملف <code>~/.claude/.credentials.master.env</code>)؛ وكل ما عدا ذلك يعمل فورًا.","Voici les plus courantes. Si, sur l'écran de sélection, tu as décoché des packs de compétences, une partie de ce qui est listé n'a pas été installée : relance l'installateur et coche le pack voulu. L'icône 🔑 signifie que l'outil a besoin de ta clé ou d'un accès à un service tiers (fichier <code>~/.claude/.credentials.master.env</code>) ; tout le reste fonctionne tout de suite.","Abaixo estão as mais usadas. Se na tela de seleção você desmarcou pacotes de habilidades, parte do que está listado não foi instalada — execute o instalador de novo e marque o pacote necessário. O ícone 🔑 significa que a ferramenta pede uma chave sua ou acesso a um serviço de terceiros (arquivo <code>~/.claude/.credentials.master.env</code>); todo o resto funciona de imediato.","Abajo están las más usadas. Si en la pantalla de selección desmarcaste paquetes de habilidades, parte de lo que aparece aquí no se instaló: ejecuta el instalador otra vez y marca el paquete que necesites. El icono 🔑 significa que la herramienta pide tu clave o acceso a un servicio externo (archivo <code>~/.claude/.credentials.master.env</code>); todo lo demás funciona de inmediato."],
  "043e96a6": ["Type your task: “presentation”, “landing page”, “pdf”, “ads”…","اكتب مهمتك: «عرض تقديمي»، «صفحة هبوط»، «pdf»، «إعلان»…","Écris ta tâche : « présentation », « landing page », « pdf », « publicité »…","Escreva a sua tarefa: “apresentação”, “landing page”, “pdf”, “anúncios”…","Escribe tu tarea: «presentación», «landing», «pdf», «publicidad»…"],
  "8c9bce4c": ["Search by task","البحث في المهام","Recherche par tâche","Busca por tarefas","Buscar por tarea"],
  "b132043e": ["Nothing found. Describe the task to Claude in your own words — it will pick the tool itself.","لم يُعثر على شيء. صِف المهمة لـ Claude بكلماتك — وسيختار الأداة بنفسه.","Rien trouvé. Décris ta tâche à Claude avec tes mots : il choisira l'outil lui-même.","Nada encontrado. Descreva a tarefa para o Claude com as suas palavras — ele mesmo escolhe a ferramenta.","No se encontró nada. Describe la tarea a Claude con tus propias palabras: él elegirá la herramienta por sí solo."],
  "165b7a6e": ["Make sense of files: PDF, Excel, Word, scans","التعامل مع الملفات: PDF وExcel وWord والمستندات الممسوحة ضوئيًا","Traiter des fichiers : PDF, Excel, Word, scans","Lidar com arquivos: PDF, Excel, Word, documentos escaneados","Trabajar con archivos: PDF, Excel, Word, escaneos"],
  "c61e0b26": ["Pull data out of other people’s files, do the math, convert it to another format, and answer a question about a folder of documents","استخراج البيانات من ملفات الآخرين، وإجراء الحسابات، والتحويل إلى صيغة أخرى، والإجابة عن سؤال حول مجلد من المستندات","Extraire les données de fichiers venus d'ailleurs, calculer, convertir dans un autre format et répondre à une question sur un dossier de documents","Extrair dados de arquivos de terceiros, fazer contas, passar para outro formato e responder a uma pergunta sobre uma pasta de documentos","Extraer datos de archivos ajenos, hacer cálculos, pasarlos a otro formato y responder preguntas sobre una carpeta de documentos"],
  "347e3205": ["Say it in your own words","قلها بكلماتك","Dis-le avec tes mots","Diga com as suas palavras","Dilo con tus palabras"],
  "27f24046": ["read this PDF and pull all the tables out of it","اقرأ ملف PDF هذا واستخرج منه كل الجداول","lis ce PDF et extrais-en tous les tableaux","leia este PDF e extraia todas as tabelas dele","lee este PDF y extrae todas sus tablas"],
  "33e62e36": ["turn this CSV into an Excel report with formulas and a summary","أنشئ من ملف CSV هذا تقريرًا في Excel مع معادلات وملخص","fais de ce CSV un rapport Excel avec des formules et un récapitulatif","faça deste CSV um relatório em Excel com fórmulas e resumo","convierte este CSV en un informe de Excel con fórmulas y un resumen"],
  "013f179f": ["extract the text and images from the PDF, DOCX and PPTX so I can keep working with them","استخرج النص والصور من ملفات PDF وDOCX وPPTX للعمل عليها لاحقًا","extrais le texte et les images des PDF, DOCX et PPTX pour pouvoir les réutiliser ensuite","extraia o texto e as imagens de PDF, DOCX e PPTX para eu continuar trabalhando com eles","extrae el texto y las imágenes de PDF, DOCX y PPTX para seguir trabajando con ellos"],
  "c903cf25": ["tidy up this folder: sort the files by type and date","رتّب هذا المجلد: وزّع الملفات حسب النوع والتاريخ","mets de l'ordre dans ce dossier : range les fichiers par type et par date","organize esta pasta: separe os arquivos por tipo e data","pon orden en esta carpeta: organiza los archivos por tipo y fecha"],
  "564edeb6": ["go through the scanned invoices and sort them by month for the tax office","افرز الفواتير الممسوحة ضوئيًا ورتّبها حسب الأشهر لمصلحة الضرائب","trie les scans de factures et classe-les par mois pour les impôts","analise as faturas escaneadas e separe por mês para a declaração de impostos","analiza las facturas escaneadas y ordénalas por mes para la declaración de impuestos"],
  "5442c62d": ["Everything is processed locally, no keys needed.","كل شيء يُعالَج محليًا، ولا حاجة إلى مفاتيح.","Tout est calculé en local, aucune clé n'est nécessaire.","Tudo é processado localmente, sem precisar de chaves.","Todo se procesa de forma local; no hacen falta claves."],
  "a45c5c7d": ["What’s under the hood · 11","ما وراء الكواليس · 11","Sous le capot · 11","O que há por baixo do capô · 11","Qué hay por dentro · 11"],
  "043d3c09": ["Texts, posts and business correspondence","النصوص والمنشورات ومراسلات العمل","Textes, posts et correspondance professionnelle","Textos, posts e correspondência profissional","Textos, publicaciones y correspondencia profesional"],
  "f689c564": ["Write a text, clean out AI clichés, proofread it and adapt it to the platform and the audience","كتابة النص، وتنقيته من كليشيهات الذكاء الاصطناعي، وتدقيقه، وتكييفه مع المنصة والجمهور","Rédiger, débarrasser des clichés d'IA, relire et adapter un texte à la plateforme et au public","Escrever, limpar os clichês de IA, revisar e adaptar o texto à plataforma e ao público","Escribir un texto, limpiarlo de clichés de IA, corregirlo y adaptarlo a la plataforma y a la audiencia"],
  "a30a98da": ["remove the AI style and the bureaucratic wording from this text","أزل من هذا النص أسلوب الذكاء الاصطناعي واللغة الرسمية الجامدة","retire de ce texte le style IA et le jargon administratif","tire deste texto o estilo de IA e o burocratês","quita de este texto el estilo de IA y el lenguaje burocrático"],
  "8a738f4c": ["check the text for spelling, punctuation and typography","دقّق النص من حيث الإملاء وعلامات الترقيم والتنسيق الطباعي","vérifie l'orthographe, la ponctuation et la typographie de ce texte","revise a ortografia, a pontuação e a tipografia do texto","revisa la ortografía, la puntuación y la tipografía del texto"],
  "a812cdc2": ["write a LinkedIn post about a product launch","اكتب منشورًا على LinkedIn عن إطلاق المنتج","écris un post LinkedIn sur le lancement d'un produit","escreva um post para o LinkedIn sobre o lançamento do produto","escribe una publicación para LinkedIn sobre el lanzamiento de un producto"],
  "fc70404e": ["write a sequence of 5 emails for an email campaign","أنشئ سلسلة من 5 رسائل لحملة بريدية","crée une séquence de 5 e-mails pour une campagne d'emailing","crie uma sequência de 5 e-mails para e-mail marketing","crea una secuencia de 5 correos para una campaña de email"],
  "b5c04bd9": ["write a project status update for management","اكتب للإدارة تحديثًا عن حالة المشروع","rédige un point d'avancement du projet pour la direction","escreva uma atualização para a diretoria sobre o status do projeto","escribe una actualización para la dirección sobre el estado del proyecto"],
  "a05c5631": ["What’s under the hood · 15","ما وراء الكواليس · 15","Sous le capot · 15","O que há por baixo do capô · 15","Qué hay por dentro · 15"],
  "888ae91d": ["Design, landing pages and clickable prototypes","التصميم وصفحات الهبوط والنماذج الأولية القابلة للنقر","Design, landing pages et prototypes cliquables","Design, landing pages e protótipos clicáveis","Diseño, landing pages y prototipos clicables"],
  "ab9ec5d0": ["Create a mockup, a website or a working prototype from scratch — and get honest criticism before you show it to people","إنشاء تصميم مبدئي أو موقع أو نموذج أولي يعمل، من الصفر — والحصول على نقد صريح قبل عرضه على الناس","Créer une maquette, un site ou un prototype fonctionnel à partir de zéro — et recevoir une critique honnête avant de le montrer à qui que ce soit","Criar um layout, um site ou um protótipo funcional do zero — e receber uma crítica honesta antes de mostrar às pessoas","Crear desde cero una maqueta, un sitio web o un prototipo funcional, y recibir una crítica honesta antes de mostrárselo a la gente"],
  "e3570822": ["make a landing page for a course","أنشئ صفحة هبوط لدورة تدريبية","crée une landing page pour un cours","crie uma landing page para um curso","crea una landing page para un curso"],
  "dd195a68": ["build a clickable prototype of a payment screen with validation","أنشئ نموذجًا أوليًا قابلًا للنقر لشاشة الدفع مع التحقق من صحة البيانات","construis un prototype cliquable de l'écran de paiement avec validation","monte um protótipo clicável da tela de pagamento com validação","crea un prototipo clicable de la pantalla de pago con validación"],
  "a2445de5": ["make a design in the same style as our website — here is the URL","أنشئ تصميمًا على نمط موقعنا — هذا هو الرابط","fais un design dans le style de notre site — voici l'URL","faça o design no estilo do nosso site — aqui está a URL","haz un diseño con el mismo estilo de nuestro sitio web: esta es la URL"],
  "de6fdeb6": ["add a dark theme with a toggle","أضف الوضع الداكن مع زر للتبديل","ajoute un thème sombre avec un bouton de bascule","adicione um tema escuro com um botão para alternar","añade un tema oscuro con un interruptor"],
  "db924136": ["critique this mockup against a checklist, without being polite","انتقد هذا التصميم المبدئي وفق قائمة تحقق، بلا مجاملة","critique cette maquette selon une checklist, sans ménagement","critique este layout seguindo um checklist, sem gentilezas","critica esta maqueta siguiendo una lista de verificación, sin cortesías"],
  "9d5a12e1": ["What’s under the hood · 20","ما وراء الكواليس · 20","Sous le capot · 20","O que há por baixo do capô · 20","Qué hay por dentro · 20"],
  "51109a72": ["Presentations and slides","العروض التقديمية والشرائح","Présentations et diapositives","Apresentações e slides","Presentaciones y diapositivas"],
  "613000fc": ["Build a deck from a topic or your own material and export it to PPTX, PDF or images","إعداد عرض تقديمي من موضوع أو من موادك الخاصة وتصديره إلى PPTX أو PDF أو صور","Monter une présentation à partir d'un sujet ou de ton propre contenu et l'exporter en PPTX, PDF ou images","Montar um deck a partir de um tema ou do seu próprio material e exportar para PPTX, PDF ou imagens","Preparar una presentación a partir de un tema o de tu propio material y exportarla a PPTX, PDF o imágenes"],
  "de3a1fc1": ["make a 12-slide presentation about our product","أنشئ عرضًا تقديميًا من 12 شريحة عن منتجنا","fais une présentation de 12 diapositives sur notre produit","faça uma apresentação de 12 slides sobre o nosso produto","crea una presentación de 12 diapositivas sobre nuestro producto"],
  "c81f3caf": ["make slides from this markdown","أنشئ شرائح من ملف markdown هذا","fais des diapositives à partir de ce markdown","faça slides a partir deste markdown","crea diapositivas a partir de este markdown"],
  "69b3011e": ["redo my pptx — here is the file","أعد تصميم عرضي بصيغة pptx — هذا هو الملف","refais mon pptx — voici le fichier","refaça o meu pptx — aqui está o arquivo","rehaz mi pptx: este es el archivo"],
  "d35b7f1f": ["export the slides to PDF and to PNG, one image per slide","صدّر الشرائح إلى PDF وإلى PNG بمعدل صورة لكل شريحة","exporte les diapositives en PDF et en PNG, une image par diapositive","exporte os slides para PDF e para PNG, uma imagem por slide","exporta las diapositivas a PDF y a PNG, una imagen por diapositiva"],
  "0cdfec9b": ["make an editable PPTX so I can edit the text in PowerPoint","أنشئ ملف PPTX قابلًا للتعديل حتى أعدّل النص في PowerPoint","fais un PPTX modifiable, pour que je puisse corriger le texte dans PowerPoint","faça um PPTX editável, para eu ajustar o texto no PowerPoint","crea un PPTX editable para que yo pueda corregir el texto en PowerPoint"],
  "9a7a366d": ["Building and export run locally, in a headless browser. Gamma needs your own key.","الإعداد والتصدير — محليًا، في متصفح headless. أما Gamma فيحتاج إلى مفتاحك الخاص.","Assemblage et export : en local, dans un navigateur headless. Gamma : avec ta propre clé.","Montagem e exportação — localmente, em um navegador headless. Gamma — com a sua própria chave.","La creación y la exportación se hacen de forma local, en un navegador headless. Gamma, con tu propia clave."],
  "2611d7be": ["What’s under the hood · 14 · some with 🔑","ما وراء الكواليس · 14 · بعضها مع 🔑","Sous le capot · 14 · certains avec 🔑","O que há por baixo do capô · 14 · parte com 🔑","Qué hay por dentro · 14 · algunas con 🔑"],
  "b0f55a9b": ["Video, images, voice and music","الفيديو والصور والصوت والموسيقى","Vidéo, images, voix et musique","Vídeo, imagens, voz e música","Video, imágenes, voz y música"],
  "2a9de927": ["Generate or edit media: a video, a cover, a voice-over, subtitles, a track","توليد الوسائط أو مونتاجها: مقطع فيديو، وصورة غلاف، وتعليق صوتي، وترجمة نصية، ومقطع موسيقي","Générer ou monter des médias : une vidéo, une image de couverture, une voix off, des sous-titres, un morceau de musique","Gerar ou editar mídia: um vídeo, uma capa, uma narração, legendas, uma faixa musical","Generar o editar contenido multimedia: un video, una portada, una locución, subtítulos, una pista musical"],
  "8b9d1cbd": ["generate a video from this script","ولّد فيديو بحسب هذا السيناريو","génère une vidéo à partir de ce scénario","gere um vídeo a partir deste roteiro","genera un video a partir de este guion"],
  "a5d80330": ["cut the pauses out of the recording and add viral-style subtitles","احذف فترات الصمت من التسجيل وأضف ترجمة نصية بأسلوب المقاطع الرائجة","coupe les silences de l'enregistrement et ajoute des sous-titres viraux","corte as pausas da gravação e adicione legendas virais","corta las pausas de la grabación y añade subtítulos virales"],
  "504fe1ba": ["make a voice-over of this text","حوّل هذا النص إلى تعليق صوتي","mets ce texte en voix off","narre este texto com voz","ponle voz a este texto"],
  "0304e483": ["download a video from YouTube and make a transcript","نزّل فيديو من YouTube وأنشئ تفريغًا نصيًا له","télécharge une vidéo YouTube et fais-en la transcription","baixe o vídeo do YouTube e faça a transcrição","descarga el video de YouTube y haz la transcripción"],
  "94e99d71": ["make a banner and a cover for a webinar","صمّم بانرًا وصورة غلاف للويبينار","crée une bannière et une image de couverture pour un webinaire","crie um banner e uma capa para o webinar","crea un banner y una portada para un webinar"],
  "7a898845": ["Editing, downloading and subtitles from an existing file work right away. Generating video, images and voice-overs turns on after you put your own keys (Gemini, OpenAI, ElevenLabs) into .credentials.master.env.","المونتاج والتنزيل والترجمة النصية من ملف جاهز — فورًا. أما توليد الفيديو والصور والتعليق الصوتي فيُفعَّل بعد أن تُدخل مفاتيحك (Gemini وOpenAI وElevenLabs) في ملف .credentials.master.env.","Montage, téléchargement et sous-titres à partir d'un fichier existant : tout de suite. La génération de vidéos, d'images et de voix off s'active une fois que tu as saisi tes clés (Gemini, OpenAI, ElevenLabs) dans .credentials.master.env.","Edição, download e legendas a partir de um arquivo pronto — de imediato. A geração de vídeo, imagens e narração passa a funcionar depois que você colocar as suas chaves (Gemini, OpenAI, ElevenLabs) em .credentials.master.env.","La edición, la descarga y los subtítulos a partir de un archivo ya hecho funcionan de inmediato. La generación de video, imágenes y locución se activa cuando escribes tus claves (Gemini, OpenAI, ElevenLabs) en .credentials.master.env."],
  "a2caabc3": ["What’s under the hood · 24 · some with 🔑","ما وراء الكواليس · 24 · بعضها مع 🔑","Sous le capot · 24 · certains avec 🔑","O que há por baixo do capô · 24 · parte com 🔑","Qué hay por dentro · 24 · algunas con 🔑"],
  "d0596364": ["Research a topic and check the facts","البحث في موضوع والتحقق من الحقائق","Explorer un sujet et vérifier les faits","Pesquisar um tema e checar os fatos","Investigar un tema y verificar los hechos"],
  "1e18f9a5": ["Gather information with sources, see what people are really saying, and double-check the numbers for anything made up","جمع المعلومات مع مصادرها، والاطلاع على ما يقوله الناس فعلًا، وإعادة فحص الأرقام بحثًا عن المختلَق منها","Rassembler des informations avec leurs sources, voir ce que les gens disent vraiment et revérifier que les chiffres ne sont pas inventés","Reunir informações com fontes, ver o que as pessoas realmente dizem e conferir se os números não são inventados","Reunir información con fuentes, ver qué dice realmente la gente y comprobar que las cifras no sean inventadas"],
  "aff2f02e": ["research the topic and give me an answer with links to sources","ابحث في الموضوع وأعطني إجابة مع روابط المصادر","fais des recherches sur ce sujet et réponds en citant tes sources","pesquise o tema e me dê uma resposta com links para as fontes","investiga el tema y dame una respuesta con enlaces a las fuentes"],
  "74ef39eb": ["what have people been discussing about this topic over the last 30 days","ما الذي يُناقَش حول هذا الموضوع خلال آخر 30 يومًا","qu'est-ce qui se dit sur ce sujet ces 30 derniers jours","o que estão falando sobre este tema nos últimos 30 dias","qué se ha dicho sobre este tema en los últimos 30 días"],
  "6f71d81f": ["check these facts and quotes for hallucinations","تحقق من هذه الحقائق والاقتباسات بحثًا عن الهلوسات","vérifie que ces faits et ces citations ne sont pas des hallucinations","verifique se há alucinações nestes fatos e citações","verifica que estos hechos y citas no sean alucinaciones"],
  "08f2b9ea": ["find a ready-made open source library instead of writing it ourselves","ابحث عن مكتبة جاهزة مفتوحة المصدر بدلًا من أن نكتبها بأنفسنا","trouve une bibliothèque open source existante au lieu de tout écrire nous-mêmes","encontre uma biblioteca open source pronta em vez de escrevermos por conta própria","busca una biblioteca open source ya hecha en lugar de escribirla nosotros mismos"],
  "5112ddae": ["analyze this decision from the point of view of several independent experts","حلّل هذا القرار من وجهة نظر عدة خبراء مستقلين","analyse cette décision du point de vue de plusieurs experts indépendants","analise esta decisão do ponto de vista de vários especialistas independentes","analiza esta decisión desde el punto de vista de varios expertos independientes"],
  "ff913bc2": ["Claude searches the web on its own. Perplexity, SerpAPI and social media scanners are connected with your own keys.","يبحث Claude في الويب بنفسه. أما Perplexity وSerpAPI وأدوات مسح شبكات التواصل الاجتماعي فتُربط بمفاتيحك الخاصة.","Claude cherche lui-même sur le web. Perplexity, SerpAPI et les scanners de réseaux sociaux se branchent avec tes propres clés.","O Claude pesquisa na web sozinho. Perplexity, SerpAPI e os scanners de redes sociais são conectados com as suas próprias chaves.","Claude busca en la web por sí solo. Perplexity, SerpAPI y los escáneres de redes sociales se conectan con tus propias claves."],
  "3ecd388d": ["What’s under the hood · 13 · some with 🔑","ما وراء الكواليس · 13 · بعضها مع 🔑","Sous le capot · 13 · certains avec 🔑","O que há por baixo do capô · 13 · parte com 🔑","Qué hay por dentro · 13 · algunas con 🔑"],
  "e9c8b135": ["Sales and working with customers","المبيعات والعمل مع العملاء","Ventes et relation client","Vendas e trabalho com clientes","Ventas y trabajo con clientes"],
  "7202600b": ["Find and qualify leads, prepare for a call, write the first outreach message, and put together materials for a deal","العثور على العملاء المحتملين وتأهيلهم، والاستعداد للمكالمة، وكتابة رسالة التواصل الأولى، وإعداد المواد اللازمة للصفقة","Trouver et qualifier des leads, préparer un appel, rédiger le premier message de contact et réunir les supports pour une vente","Encontrar e qualificar leads, preparar-se para uma ligação, escrever o primeiro contato e montar os materiais para o negócio","Encontrar y calificar leads, prepararte para una llamada, redactar el primer mensaje de contacto y reunir los materiales para una venta"],
  "d313bad6": ["prepare me for a call with this company","جهّزني للمكالمة مع هذه الشركة","prépare-moi à un appel avec cette entreprise","me prepare para a ligação com esta empresa","prepárame para una llamada con esta empresa"],
  "e2e992bd": ["put together a profile of the company before the meeting","أعدّ ملفًا تعريفيًا عن الشركة قبل الاجتماع","monte un dossier sur l'entreprise avant le rendez-vous","monte um dossiê sobre a empresa antes da reunião","prepara un dosier sobre la empresa antes de la reunión"],
  "852aa980": ["write a cold email to a decision maker","اكتب رسالة باردة إلى صاحب القرار","rédige un e-mail de prospection à froid pour le décideur","escreva um e-mail frio para o tomador de decisão","escribe un correo en frío para la persona que toma las decisiones"],
  "d18d9c1d": ["build a list of leads that match our ideal customer profile and score them","اجمع قائمة بالعملاء المحتملين وفق مواصفات عميلنا المثالي وقيّمهم","dresse une liste de leads selon notre profil de client idéal et évalue-les","monte uma lista de leads de acordo com o nosso perfil de cliente e avalie-os","crea una lista de leads según nuestro perfil de cliente y evalúalos"],
  "154e509e": ["make a battlecard: how we are better than the competitor","أنشئ battlecard: بماذا نتفوق على المنافس","fais une battlecard : en quoi nous sommes meilleurs que le concurrent","faça um battlecard: em que somos melhores que o concorrente","crea una battlecard: en qué somos mejores que el competidor"],
  "775105d2": ["Preparation, emails and materials work right away. Enriching leads from external databases needs your own keys.","التحضير والرسائل والمواد — فورًا. أما إثراء بيانات العملاء المحتملين من قواعد البيانات الخارجية فيحتاج إلى مفاتيحك الخاصة.","Préparation, e-mails et supports : tout de suite. Enrichissement des leads à partir de bases externes : avec tes propres clés.","Preparação, e-mails e materiais — de imediato. Enriquecimento de leads com bases externas — com as suas próprias chaves.","La preparación, los correos y los materiales funcionan de inmediato. El enriquecimiento de leads con bases de datos externas, con tus propias claves."],
  "c2e8ebba": ["What’s under the hood · 18 · some with 🔑","ما وراء الكواليس · 18 · بعضها مع 🔑","Sous le capot · 18 · certains avec 🔑","O que há por baixo do capô · 18 · parte com 🔑","Qué hay por dentro · 18 · algunas con 🔑"],
  "dd241f4c": ["Marketing, advertising and conversion","التسويق والإعلانات ومعدل التحويل","Marketing, publicité et conversion","Marketing, anúncios e conversão","Marketing, publicidad y conversión"],
  "3af0bd79": ["Plan a campaign and a launch, raise the conversion of pages and forms, and work out why your ads are expensive","التخطيط للحملة والإطلاق، ورفع معدل تحويل الصفحات والنماذج، ومعرفة سبب ارتفاع تكلفة الإعلانات","Planifier une campagne et un lancement, améliorer la conversion des pages et des formulaires, comprendre pourquoi la publicité coûte cher","Planejar uma campanha e um lançamento, aumentar a conversão de páginas e formulários, entender por que os anúncios estão caros","Planificar una campaña y un lanzamiento, aumentar la conversión de páginas y formularios, y entender por qué la publicidad sale cara"],
  "e56c16b7": ["audit the landing page — why does it convert poorly","أجرِ تدقيقًا لصفحة الهبوط — لماذا معدل تحويلها ضعيف","fais un audit de la landing page — pourquoi elle convertit mal","faça uma auditoria da landing page — por que ela converte mal","haz una auditoría de la landing page: por qué convierte mal"],
  "ad946beb": ["plan the course launch in phases","خطّط لإطلاق الدورة على مراحل","planifie le lancement d'un cours par phases","planeje o lançamento do curso em fases","planifica el lanzamiento de un curso por fases"],
  "789b1bfe": ["my CPL is 3000 rubles — is that expensive? compare it with benchmarks","لديّ CPL بقيمة 3000 روبل — هل هذا غالٍ؟ قارنه بالمعايير المرجعية","mon CPL est de 3000 roubles — c'est cher ? compare avec les benchmarks","meu CPL é de 3000 rublos — isso é caro? compare com os benchmarks","tengo un CPL de 3000 rublos, ¿es caro? compáralo con los benchmarks"],
  "e4dbb142": ["build a funnel from a lead magnet to an inquiry","ابنِ قمعًا تسويقيًا من مغناطيس العملاء المحتملين حتى تقديم الطلب","construis un tunnel de conversion, du lead magnet jusqu'à la demande de contact","monte um funil do lead magnet até a solicitação de contato","crea un embudo desde el lead magnet hasta la solicitud"],
  "6990284d": ["look at which ad creatives our competitors are running","انظر ما التصاميم الإعلانية التي يعرضها المنافسون","regarde quelles créations publicitaires diffusent les concurrents","veja quais criativos os concorrentes estão veiculando","mira qué creatividades publicitarias están usando los competidores"],
  "280a1837": ["Plans, audits and benchmark comparisons work right away. Pulling numbers from ad accounts works after you connect their APIs.","الخطط والتدقيقات والمقارنة بالمعايير المرجعية — فورًا. أما استخراج الأرقام من الحسابات الإعلانية فيتاح بعد ربط واجهات API الخاصة بها.","Plans, audits et comparaison avec les benchmarks : tout de suite. Export des chiffres depuis les comptes publicitaires : après connexion de leurs API.","Planos, auditorias e comparação com benchmarks — de imediato. Exportação dos números das contas de anúncios — depois de conectar as APIs delas.","Los planes, las auditorías y la comparación con benchmarks funcionan de inmediato. La descarga de cifras de las cuentas publicitarias, después de conectar sus API."],
  "1fc6f6b4": ["What’s under the hood · 27 · some with 🔑","ما وراء الكواليس · 27 · بعضها مع 🔑","Sous le capot · 27 · certains avec 🔑","O que há por baixo do capô · 27 · parte com 🔑","Qué hay por dentro · 27 · algunas con 🔑"],
  "f51ce8b6": ["Getting found: search and AI answers","ليجدك الناس: البحث وإجابات الذكاء الاصطناعي","Pour qu'on te trouve : recherche et réponses des IA","Para ser encontrado: busca e respostas das IAs","Para que te encuentren: búsqueda y respuestas de la IA"],
  "ad67995f": ["Articles for search demand, page markup, and getting your brand into the answers of ChatGPT, Perplexity and AI search results","مقالات تستهدف الطلب في محركات البحث، وترميز الصفحات، وظهور العلامة التجارية في إجابات ChatGPT وPerplexity ونتائج البحث المدعومة بالذكاء الاصطناعي","Des articles adaptés à la demande de recherche, le balisage des pages et la présence de la marque dans les réponses de ChatGPT, de Perplexity et des moteurs de recherche IA","Artigos para a demanda de busca, marcação das páginas e presença da marca nas respostas do ChatGPT, do Perplexity e nos resultados de IA","Artículos según la demanda de búsqueda, marcado de páginas y presencia de la marca en las respuestas de ChatGPT, Perplexity y los resultados de búsqueda con IA"],
  "d9f76a1d": ["write an SEO article for this search query","اكتب مقال SEO يستهدف عبارة البحث هذه","écris un article SEO pour cette requête","escreva um artigo de SEO para esta consulta de busca","escribe un artículo SEO para esta consulta"],
  "e6b94f28": ["do an SEO audit of the site","أجرِ تدقيق SEO للموقع","fais un audit SEO du site","faça uma auditoria de SEO do site","haz una auditoría SEO del sitio web"],
  "b84d41b9": ["what should we do to get mentioned in ChatGPT and Perplexity answers","ماذا نفعل لكي نُذكَر في إجابات ChatGPT وPerplexity","que faire pour qu'on nous cite dans les réponses de ChatGPT et de Perplexity","o que fazer para sermos mencionados nas respostas do ChatGPT e do Perplexity","qué hacer para que nos mencionen en las respuestas de ChatGPT y Perplexity"],
  "5d7e599c": ["add schema markup to the service page","أضف ترميز schema إلى صفحة الخدمة","ajoute le balisage schema à la page de service","adicione marcação schema à página do serviço","añade marcado schema a la página del servicio"],
  "0a84fdea": ["build a keyword list and split it into article clusters","اجمع قائمة الكلمات المفتاحية وقسّمها إلى مجموعات مقالات","constitue le noyau sémantique et répartis-le en clusters d'articles","monte a lista de palavras-chave e divida em clusters de artigos","reúne el conjunto de palabras clave y divídelo en clústeres de artículos"],
  "162cd6c7": ["Texts, markup and audits work right away. Yandex data and publishing work after you connect its API.","النصوص والترميز والتدقيق — فورًا. أما بيانات Yandex والنشر فتتاح بعد ربط واجهة API الخاصة به.","Textes, balisage et audit — tout de suite. Données Yandex et publication — une fois son API connectée.","Textos, marcação e auditoria — de imediato. Dados do Yandex e publicação — depois de conectar a API dele.","Los textos, el marcado y la auditoría funcionan de inmediato. Los datos de Yandex y la publicación, después de conectar su API."],
  "4ba936c4": ["What’s under the hood · 7","ما وراء الكواليس · 7","Sous le capot · 7","O que há por baixo do capô · 7","Qué hay por dentro · 7"],
  "39db6774": ["Email, calendar, messengers and meetings","البريد والتقويم وتطبيقات المراسلة والاجتماعات","E-mails, agenda, messageries et réunions","E-mail, agenda, mensageiros e reuniões","Correo, calendario, mensajería y reuniones"],
  "987f3366": ["Sort out your inbox, plan your schedule, send a message in a messenger, and turn a meeting into a task list","فرز البريد الوارد، وتخطيط الجدول، وإرسال رسالة عبر تطبيق مراسلة، وتحويل الاجتماع إلى قائمة مهام","Trier la boîte de réception, planifier ton emploi du temps, écrire sur une messagerie et transformer une réunion en liste de tâches","Organizar a caixa de entrada, planejar a agenda, enviar uma mensagem por um mensageiro e transformar uma reunião em lista de tarefas","Ordenar la bandeja de entrada, planificar tu agenda, escribir en una app de mensajería y convertir una reunión en una lista de tareas"],
  "b33f01a9": ["show my unread emails and briefly what they are about","اعرض الرسائل غير المقروءة واذكر باختصار عمّ تتحدث","montre-moi les e-mails non lus et dis en bref de quoi ils parlent","mostre os e-mails não lidos e diga em poucas palavras do que tratam","muéstrame los correos no leídos y dime en breve de qué tratan"],
  "a554eb3c": ["what is on my schedule for the week","ماذا لديّ في الجدول هذا الأسبوع","qu'est-ce que j'ai de prévu cette semaine","o que tenho na agenda para a semana","qué tengo en la agenda para la semana"],
  "72599752": ["read my whatsapp conversation with this person","اقرأ مراسلاتي على WhatsApp مع هذا الشخص","lis ma conversation whatsapp avec cette personne","leia a minha conversa no whatsapp com esta pessoa","lee mi conversación de whatsapp con esta persona"],
  "d45e3289": ["find the email with an attachment and download the attachment","ابحث عن رسالة فيها مرفق ونزّل المرفق","trouve l'e-mail avec la pièce jointe et télécharge-la","encontre o e-mail com anexo e baixe o anexo","busca el correo con el archivo adjunto y descarga el adjunto"],
  "0c368e0b": ["break down the meeting transcript: decisions, tasks with owners, risks","حلّل التفريغ النصي للاجتماع: القرارات، والمهام مع المسؤولين عنها، والمخاطر","analyse la transcription de la réunion : décisions, tâches avec leurs responsables, risques","analise a transcrição da reunião: decisões, tarefas com responsáveis, riscos","analiza la transcripción de la reunión: decisiones, tareas con responsables, riesgos"],
  "d16c1e76": ["Each channel is connected once: Google — through OAuth, email — over IMAP, WhatsApp — through a local bridge, SMS — through Twilio.","كل قناة تُربط مرة واحدة: Google — عبر OAuth، والبريد — عبر IMAP، وWhatsApp — عبر جسر محلي، وSMS — عبر Twilio.","Chaque canal se connecte une seule fois : Google via OAuth, l'e-mail par IMAP, WhatsApp via une passerelle locale, les SMS via Twilio.","Cada canal é conectado uma única vez: Google — via OAuth, e-mail — por IMAP, WhatsApp — por uma ponte local, SMS — via Twilio.","Cada canal se conecta una sola vez: Google, mediante OAuth; el correo, por IMAP; WhatsApp, a través de un puente local; los SMS, a través de Twilio."],
  "6af0924f": ["What’s under the hood · 15 · some with 🔑","ما وراء الكواليس · 15 · بعضها مع 🔑","Sous le capot · 15 · certains avec 🔑","O que há por baixo do capô · 15 · parte com 🔑","Qué hay por dentro · 15 · algunas con 🔑"],
  "29dc919b": ["Automating routine work and your own bots","أتمتة المهام الروتينية وبوتاتك الخاصة","Automatisation de la routine et tes propres bots","Automação da rotina e os seus próprios bots","Automatización de tareas rutinarias y tus propios bots"],
  "f1934165": ["Hand repetitive work over to automation: a workflow in n8n, a Telegram bot, a website scraper, monitoring, receiving webhooks","إسناد الأعمال المتكررة إلى الأتمتة: سيناريو في n8n، وبوت Telegram، وأداة لاستخراج بيانات موقع، والمراقبة، واستقبال webhooks","Automatiser ce qui se répète : scénario dans n8n, bot Telegram, scraper de site, monitoring, réception de webhooks","Colocar o que se repete no automático: um fluxo no n8n, um bot do Telegram, um scraper de site, monitoramento, recebimento de webhooks","Dejar lo repetitivo en automático: un flujo de trabajo en n8n, un bot de Telegram, un extractor de datos de un sitio web, monitoreo, recepción de webhooks"],
  "cc0e981a": ["build an n8n workflow that sends a summary every morning","أنشئ workflow في n8n يرسل ملخصًا كل صباح","crée un workflow dans n8n qui envoie un récapitulatif chaque matin","monte um workflow no n8n que envie um resumo toda manhã","crea un workflow en n8n que cada mañana envíe un resumen"],
  "d5bfaaba": ["write a Telegram bot that accepts customer requests","اكتب بوت Telegram يستقبل الطلبات","écris un bot Telegram qui reçoit les demandes","escreva um bot do Telegram que receba solicitações","escribe un bot de Telegram que reciba solicitudes"],
  "d81e9808": ["go to this website and pull the data into a table","ادخل إلى هذا الموقع واستخرج البيانات في جدول","va sur ce site et extrais les données dans un tableau","entre neste site e extraia os dados para uma tabela","visita este sitio web y extrae los datos a una tabla"],
  "e6ed16d5": ["open the website as a user: fill in the form and check that the request is sent","افتح الموقع كمستخدم: املأ النموذج وتحقق من أن الطلب يُرسَل","ouvre le site comme un utilisateur : remplis le formulaire et vérifie que la demande part bien","abra o site como um usuário: preencha o formulário e verifique se a solicitação é enviada","abre el sitio web como un usuario: completa el formulario y comprueba que la solicitud se envía"],
  "2fa706dc": ["ask GPT and Gemini the same thing and compare the answers","اسأل GPT وGemini السؤال نفسه وقارن الإجابات","pose la même question à GPT et à Gemini et compare les réponses","pergunte a mesma coisa ao GPT e ao Gemini e compare as respostas","pregúntales lo mismo a GPT y a Gemini y compara las respuestas"],
  "e9f42bc8": ["The browser and bots work right away. n8n, Home Assistant, Uptime Kuma and the server need the address and token of your instance.","المتصفح والبوتات تعمل فورًا. أما n8n وHome Assistant وUptime Kuma والخادم فتحتاج إلى عنوان نسختك الخاصة ورمز الوصول إليها.","Le navigateur et les bots fonctionnent tout de suite. n8n, Home Assistant, Uptime Kuma et le serveur — avec l'adresse et le token de ton instance.","O navegador e os bots funcionam de imediato. n8n, Home Assistant, Uptime Kuma e o servidor — com o endereço e o token da sua instância.","El navegador y los bots funcionan de inmediato. n8n, Home Assistant, Uptime Kuma y el servidor, con la dirección y el token de tu instancia."],
  "d69b128b": ["What’s under the hood · 19 · some with 🔑","ما وراء الكواليس · 19 · بعضها مع 🔑","Sous le capot · 19 · certains avec 🔑","O que há por baixo do capô · 19 · parte com 🔑","Qué hay por dentro · 19 · algunas con 🔑"],
  "3c2dc1cb": ["Code: write, fix, check","الكود: كتابته وإصلاحه وفحصه","Code : écrire, corriger, vérifier","Código: escrever, consertar, verificar","Código: escribir, arreglar, revisar"],
  "cc0de82f": ["Build a feature, understand someone else’s project, find bugs and vulnerabilities, run a review and tests","بناء ميزة، وفهم مشروع كتبه غيرك، والعثور على الأخطاء والثغرات الأمنية، وإجراء المراجعة وتشغيل الاختبارات","Développer une fonctionnalité, comprendre le projet de quelqu'un d'autre, trouver les bugs et les vulnérabilités, lancer une revue de code et des tests","Construir uma funcionalidade, entender um projeto de outra pessoa, encontrar bugs e vulnerabilidades, rodar revisão e testes","Crear una funcionalidad, entender un proyecto ajeno, encontrar errores y vulnerabilidades, ejecutar una revisión de código y las pruebas"],
  "4feb244e": ["it does not build — fix the build","المشروع لا يُبنى — أصلح عملية البناء","ça ne compile pas — répare le build","não está compilando — conserte o build","no compila: arregla la compilación"],
  "a2ab298b": ["review my changes","أجرِ مراجعة لتعديلاتي","fais une revue de mes modifications","faça uma revisão das minhas alterações","haz una revisión de mis cambios"],
  "122edc4b": ["find bugs in this module and explain the cause","اعثر على الأخطاء في هذه الوحدة البرمجية واشرح سببها","trouve les bugs dans ce module et explique la cause","encontre os bugs neste módulo e explique a causa","encuentra los errores de este módulo y explica la causa"],
  "af19e5e0": ["write tests for this file","اكتب اختبارات لهذا الملف","écris des tests pour ce fichier","escreva testes para este arquivo","escribe pruebas para este archivo"],
  "75c5a8bf": ["check the dependencies for vulnerabilities and outdated versions","افحص التبعيات بحثًا عن ثغرات أمنية وإصدارات قديمة","vérifie les vulnérabilités et les versions obsolètes des dépendances","verifique se as dependências têm vulnerabilidades e versões desatualizadas","revisa las dependencias en busca de vulnerabilidades y versiones obsoletas"],
  "26a9371d": ["What’s under the hood · 26 · some with 🔑","ما وراء الكواليس · 26 · بعضها مع 🔑","Sous le capot · 26 · certains avec 🔑","O que há por baixo do capô · 26 · parte com 🔑","Qué hay por dentro · 26 · algunas con 🔑"],
  "5d9061ff": ["Take a project from idea to release","إيصال المشروع من الفكرة إلى الإصدار","Mener un projet de l'idée à la release","Levar o projeto da ideia até o lançamento","Llevar un proyecto de la idea al lanzamiento"],
  "fe6ffeb2": ["Break an idea down into phases and tasks, write a spec, keep a roadmap, and not lose context between sessions","تقسيم الفكرة إلى مراحل ومهام، وكتابة المواصفات، وإدارة خارطة الطريق، وعدم فقدان السياق بين الجلسات","Découper l'idée en phases et en tâches, rédiger la spec, tenir la roadmap et ne pas perdre le contexte entre les sessions","Dividir a ideia em fases e tarefas, escrever a especificação, manter o roadmap e não perder o contexto entre as sessões","Dividir la idea en fases y tareas, escribir la especificación, mantener la hoja de ruta y no perder el contexto entre sesiones"],
  "26a2cf13": ["start a new project and break it down into phases","ابدأ مشروعًا جديدًا وقسّمه إلى مراحل","démarre un nouveau projet et découpe-le en phases","comece um novo projeto e divida em fases","empieza un proyecto nuevo y divídelo en fases"],
  "c5ef6b23": ["write a PRD for this feature with acceptance criteria","اكتب PRD لهذه الميزة مع معايير القبول","écris un PRD pour cette fonctionnalité avec des critères d'acceptation","escreva um PRD para esta funcionalidade com critérios de aceitação","escribe un PRD para esta funcionalidad con criterios de aceptación"],
  "24144f3b": ["build a roadmap in the Now / Next / Later format","أعدّ خارطة طريق بصيغة Now / Next / Later","construis une roadmap au format Now / Next / Later","monte um roadmap no formato Now / Next / Later","crea una hoja de ruta en formato Now / Next / Later"],
  "575abe52": ["estimate the timelines for these tasks","قدّر الوقت اللازم لإنجاز هذه المهام","estime les délais pour ces tâches","estime os prazos destas tarefas","estima los plazos de estas tareas"],
  "e688534d": ["generate a changelog from the commits in this release","ولّد changelog من إيداعات الإصدار","génère un changelog à partir des commits de la release","gere um changelog a partir dos commits do release","genera un changelog a partir de los commits de la versión"],
  "9c5a114e": ["What’s under the hood · 21","ما وراء الكواليس · 21","Sous le capot · 21","O que há por baixo do capô · 21","Qué hay por dentro · 21"],
  "5c86e589": ["Memory, daily planning and reviewing your own work","الذاكرة وتخطيط اليوم وتحليل عملك","Mémoire, planification de la journée et analyse de ton travail","Memória, planejamento do dia e análise do seu próprio trabalho","Memoria, planificación del día y análisis de tu propio trabajo"],
  "881c1737": ["So that Claude remembers what you agreed on, finds past decisions, and shows how you actually work","ليتذكر Claude ما اتفقتما عليه، ويعثر على القرارات السابقة، ويُريك كيف تعمل في الواقع","Pour que Claude se souvienne de ce qui a été convenu, retrouve les décisions passées et te montre comment tu travailles vraiment","Para o Claude lembrar os combinados, encontrar decisões anteriores e mostrar como você realmente trabalha","Para que Claude recuerde lo acordado, encuentre decisiones anteriores y te muestre cómo trabajas en realidad"],
  "94396b82": ["remember this so I do not have to repeat it in future sessions","تذكّر هذا حتى لا أضطر إلى تكراره في الجلسات القادمة","retiens ça pour que je n'aie pas à le répéter dans les prochaines sessions","memorize isto para não repetir nas próximas sessões","recuerda esto para que no tenga que repetirlo en las próximas sesiones"],
  "64872e65": ["find in the chat history what we decided on this question","ابحث في سجل المحادثات عمّا قررناه بشأن هذه المسألة","trouve dans l'historique des chats ce qu'on a décidé sur cette question","encontre no histórico de chats o que decidimos sobre este assunto","busca en el historial de chats qué decidimos sobre este asunto"],
  "24af8fb8": ["where did I stop yesterday, give me a recap","أين توقفتُ أمس، أعدّ لي recap","où j'en étais hier, fais un recap","onde eu parei ontem, faça um recap","dónde me quedé ayer, haz un recap"],
  "53a051cc": ["plan my day based on my tasks and calendar","خطّط يومي بحسب المهام والتقويم","planifie ma journée selon mes tâches et mon agenda","planeje o meu dia com base nas tarefas e na agenda","planifica mi día según mis tareas y mi calendario"],
  "0230833f": ["create a skill for me for this routine","أنشئ لي مهارة لهذه المهمة الروتينية","crée-moi un skill pour cette routine","crie para mim uma skill para esta rotina","créame una habilidad para esta rutina"],
  "ed90a21e": ["Everything is local: memory and chat search never leave your machine.","كل شيء محلي: الذاكرة والبحث في المحادثات لا يغادران جهازك.","Tout est local : la mémoire et la recherche dans les chats ne quittent pas ta machine.","Tudo é local: a memória e a busca nos chats não saem da sua máquina.","Todo es local: la memoria y la búsqueda en los chats no salen de tu computadora."],
  "9b5c4e52": ["What’s under the hood · 18","ما وراء الكواليس · 18","Sous le capot · 18","O que há por baixo do capô · 18","Qué hay por dentro · 18"],
  "610cd5e9": ["Security, privacy and what you are allowed to publish","الأمان والخصوصية وما يجوز نشره","Sécurité, confidentialité et ce qu'on peut publier","Segurança, privacidade e o que pode ser publicado","Seguridad, privacidad y qué se puede publicar"],
  "65271e5f": ["Remove personal data before sending it to the cloud, check a domain and a project for holes, and avoid breaking licenses","إزالة البيانات الشخصية قبل الإرسال إلى السحابة، وفحص النطاق والمشروع بحثًا عن الثغرات، وعدم مخالفة التراخيص","Retirer les données personnelles avant l'envoi dans le cloud, chercher les failles d'un domaine et d'un projet, ne pas enfreindre les licences","Remover dados pessoais antes de enviar para a nuvem, verificar se o domínio e o projeto têm brechas, não violar licenças","Quitar los datos personales antes de enviarlos a la nube, revisar el dominio y el proyecto en busca de brechas de seguridad, y no infringir licencias"],
  "a94e2f5c": ["remove personal data from this text before sending it","أزل البيانات الشخصية من هذا النص قبل إرساله","retire les données personnelles de ce texte avant l'envoi","remova os dados pessoais deste texto antes de enviar","quita los datos personales de este texto antes de enviarlo"],
  "b94800c3": ["look up the domain: subdomains, open ports, what is exposed to the outside","افحص النطاق: النطاقات الفرعية، والمنافذ المفتوحة، وما هو مكشوف للخارج","passe le domaine au crible : sous-domaines, ports ouverts, ce qui est exposé à l'extérieur","investigue o domínio: subdomínios, portas abertas, o que está exposto para fora","investiga el dominio: subdominios, puertos abiertos, qué queda expuesto al exterior"],
  "21277de2": ["check the project for vulnerabilities","افحص المشروع بحثًا عن ثغرات أمنية","vérifie si le projet a des vulnérabilités","verifique se o projeto tem vulnerabilidades","revisa el proyecto en busca de vulnerabilidades"],
  "4e13bc47": ["check the licenses of the fonts and images before publishing","تحقق من تراخيص الخطوط والصور قبل النشر","vérifie les licences des polices et des images avant publication","verifique as licenças das fontes e das imagens antes de publicar","revisa las licencias de las tipografías y las imágenes antes de publicar"],
  "af29ff78": ["check whether we are allowed to reproduce this interface and brand at all","تحقق مما إذا كان يجوز أصلًا إعادة إنتاج هذه الواجهة وهذه العلامة التجارية","vérifie si on a seulement le droit de reproduire cette interface et cette marque","verifique se é mesmo permitido reproduzir esta interface e esta marca","comprueba si de verdad se puede reproducir esta interfaz y esta marca"],
  "50aa3a6d": ["Domain reconnaissance uses public APIs; some sources (Shodan, sanctions databases) need your own key. Local anonymization requires downloading a model once.","استطلاع النطاق يجري عبر واجهات API عامة؛ وبعض المصادر (Shodan وقواعد بيانات العقوبات) يحتاج إلى مفتاحك الخاص. أما إخفاء البيانات الشخصية محليًا فيتطلب تنزيل نموذج مرة واحدة.","L'analyse d'un domaine passe par des API publiques ; certaines sources (Shodan, bases de sanctions) demandent ta propre clé. L'anonymisation en local demande de télécharger un modèle, une seule fois.","A investigação do domínio usa APIs públicas; parte das fontes (Shodan, bases de sanções) exige a sua própria chave. A anonimização local exige baixar um modelo uma única vez.","La investigación del dominio usa API públicas; algunas fuentes (Shodan, bases de datos de sanciones) requieren tu propia clave. La anonimización local requiere descargar el modelo una sola vez."],
  "ddfa7df3": ["What’s under the hood · 11 · some with 🔑","ما وراء الكواليس · 11 · بعضها مع 🔑","Sous le capot · 11 · certains avec 🔑","O que há por baixo do capô · 11 · parte com 🔑","Qué hay por dentro · 11 · algunas con 🔑"],
  "f49f1cbf": ["How to work in Claude Code — in brief","كيف تعمل في Claude Code — باختصار","Comment travailler dans Claude Code — en bref","Como trabalhar no Claude Code — em resumo","Cómo trabajar en Claude Code, en breve"],
  "4e74bcd8": ["Where to type your task","أين تكتب المهمة","Où écrire ta tâche","Onde escrever a tarefa","Dónde escribir la tarea"],
  "17ea2386": ["Only in the Claude window: in the panel with the <b>✳</b> icon in VS Code — or in the terminal <b>after</b> the <code>claude</code> command (the Claude input line will appear). A bare PowerShell or Command Prompt window is not Claude: text in your own language there gives an error like “Unexpected token”. And don’t confuse it with the editor’s built-in chat on the right — that is GitHub Copilot, a different product.","في نافذة Claude فقط: في اللوحة ذات الأيقونة <b>✳</b> في VS Code — أو في الطرفية <b>بعد</b> الأمر <code>claude</code> (سيظهر حقل إدخال Claude). أما نافذة PowerShell أو موجّه الأوامر وحدها فليست Claude: النص المكتوب بلغتك سيعطي هناك خطأ مثل «Unexpected token». ولا تخلط بينها وبين الدردشة المدمجة في المحرر على اليمين — فهذا GitHub Copilot، وهو منتج آخر.","Uniquement dans la fenêtre de Claude : dans le panneau avec l'icône <b>✳</b> dans VS Code — ou dans le terminal <b>après</b> la commande <code>claude</code> (la ligne de saisie de Claude apparaîtra). Une simple fenêtre PowerShell ou d'invite de commandes, ce n'est pas Claude : du texte en français y provoquera une erreur du genre « Jeton inattendu ». Et ne confonds pas avec le chat intégré de l'éditeur, à droite — c'est GitHub Copilot, un autre produit.","Só na janela do Claude: no painel com o ícone <b>✳</b> no VS Code — ou no terminal <b>depois</b> do comando <code>claude</code> (vai aparecer a linha de entrada do Claude). Uma janela pura do PowerShell ou do prompt de comando não é o Claude: um texto em português ali dá um erro do tipo “Token inesperado”. E não confunda com o chat embutido do editor, à direita — aquele é o GitHub Copilot, outro produto.","Solo en la ventana de Claude: en el panel con el icono <b>✳</b> en VS Code, o en la terminal <b>después</b> del comando <code>claude</code> (aparecerá la línea de entrada de Claude). Una ventana de PowerShell o del símbolo del sistema, sin más, no es Claude: ahí un texto en español dará un error como «Token inesperado». Y no lo confundas con el chat integrado del editor, a la derecha: ese es GitHub Copilot, otro producto."],
  "b9aaea34": ["Continue yesterday’s work","متابعة عمل الأمس","Reprendre le travail d'hier","Continuar o trabalho de ontem","Continuar lo de ayer"],
  "b956f565": ["In the terminal, in the same project folder: <code>claude -c</code> continues the last conversation, <code>claude -r</code> shows a list of past ones and lets you choose. In the VS Code panel — the session history button at the top of the panel. Conversations are not lost, even if you close everything.","في الطرفية، في مجلد المشروع نفسه: <code>claude -c</code> — يتابع آخر محادثة، و<code>claude -r</code> — يعرض قائمة المحادثات السابقة ويتيح لك الاختيار. في لوحة VS Code — زر سجل الجلسات أعلى اللوحة. المحادثات لا تضيع حتى لو أغلقت كل شيء.","Dans le terminal, dans le même dossier de projet : <code>claude -c</code> reprend la dernière conversation, <code>claude -r</code> affiche la liste des précédentes et te laisse choisir. Dans le panneau VS Code : le bouton d'historique des sessions, en haut du panneau. Les conversations ne disparaissent pas, même si tu fermes tout.","No terminal, na mesma pasta do projeto: <code>claude -c</code> — continua a última conversa, <code>claude -r</code> — mostra a lista das anteriores e deixa você escolher. No painel do VS Code — o botão de histórico de sessões no topo do painel. As conversas não somem, mesmo que você feche tudo.","En la terminal, en la misma carpeta del proyecto: <code>claude -c</code> continúa la última conversación; <code>claude -r</code> muestra la lista de las anteriores y te deja elegir. En el panel de VS Code, usa el botón del historial de sesiones, en la parte superior del panel. Las conversaciones no se pierden aunque lo cierres todo."],
  "b33129a5": ["Stop and exit","الإيقاف والخروج","Arrêter et quitter","Parar e sair","Detener y salir"],
  "74d7b5fe": ["<kbd>Esc</kbd> — stop Claude right now (what it has done is kept). <kbd>Ctrl</kbd>+<kbd>C</kbd> <b>twice in a row</b> — exit Claude in the terminal. While Claude is working, you can type your next message: it will wait in the queue and be sent when Claude finishes.","<kbd>Esc</kbd> — إيقاف Claude فورًا (ما أُنجز سيبقى محفوظًا). <kbd>Ctrl</kbd>+<kbd>C</kbd> <b>مرتين متتاليتين</b> — الخروج من Claude في الطرفية. أثناء عمل Claude يمكنك كتابة الرسالة التالية: ستنتظر في الطابور وتُرسَل عندما ينتهي.","<kbd>Esc</kbd> — arrêter Claude tout de suite (ce qui est déjà fait sera conservé). <kbd>Ctrl</kbd>+<kbd>C</kbd> <b>deux fois de suite</b> — quitter Claude dans le terminal. Pendant que Claude travaille, tu peux écrire le message suivant : il se mettra en file d'attente et partira quand Claude aura fini.","<kbd>Esc</kbd> — parar o Claude agora mesmo (o que já foi feito fica salvo). <kbd>Ctrl</kbd>+<kbd>C</kbd> <b>duas vezes seguidas</b> — sair do Claude no terminal. Enquanto o Claude trabalha, você pode escrever a próxima mensagem: ela entra na fila e é enviada quando ele terminar.","<kbd>Esc</kbd>: detener a Claude ahora mismo (lo ya hecho se conservará). <kbd>Ctrl</kbd>+<kbd>C</kbd> <b>dos veces seguidas</b>: salir de Claude en la terminal. Mientras Claude trabaja, puedes escribir el siguiente mensaje: quedará en cola y se enviará cuando termine."],
  "0b4f7eab": ["It asks for permission — what to press","يطلب الإذن — ماذا تضغط","Il demande une autorisation — sur quoi appuyer","Pede permissão — o que pressionar","Pide permiso: qué pulsar"],
  "6f1d6642": ["In the terminal the options are numbered: <b>1</b> — yes, once; <b>2</b> — yes, and don’t ask again about the same thing; <b>3</b> — no, and tell it what to do differently. Press the number (or choose with the arrow keys and <kbd>Enter</kbd>). If you don’t understand what it wants to do, press <b>3</b> and ask it.","في الطرفية الخيارات مرقّمة: <b>1</b> — نعم، مرة واحدة؛ <b>2</b> — نعم، ولا تسأل مرة أخرى عن الأمر نفسه؛ <b>3</b> — لا، واكتب ما يجب فعله بطريقة أخرى. اضغط الرقم (أو اختر بالأسهم ثم <kbd>Enter</kbd>). لا تفهم ما يريد فعله؟ اضغط <b>3</b> واسأله.","Dans le terminal, les options sont numérotées : <b>1</b> — oui, une seule fois ; <b>2</b> — oui, et ne plus demander pour ce genre de chose ; <b>3</b> — non, et écris-lui quoi faire autrement. Appuie sur le chiffre (ou choisis avec les flèches, puis <kbd>Enter</kbd>). Tu ne comprends pas ce qu'il veut faire ? Appuie sur <b>3</b> et demande-lui.","No terminal, as opções são numeradas: <b>1</b> — sim, só desta vez; <b>2</b> — sim, e não perguntar mais sobre a mesma coisa; <b>3</b> — não, e escreva o que fazer de outro jeito. Pressione o número (ou escolha com as setas e <kbd>Enter</kbd>). Não entendeu o que ele quer fazer? Pressione <b>3</b> e pergunte a ele.","En la terminal, las opciones están numeradas. <b>1</b>: sí, una vez; <b>2</b>: sí, y no volver a preguntar por lo mismo; <b>3</b>: no, y escribe qué hacer de otra forma. Pulsa el número (o elige con las flechas y <kbd>Enter</kbd>). ¿No entiendes qué quiere hacer? Pulsa <b>3</b> y pregúntale."],
  "9941fcd1": ["“Login expired” or “Please run /login”","«Login expired» أو «Please run /login»","« Login expired » ou « Please run /login »","“Login expired” ou “Please run /login”","«Login expired» o «Please run /login»"],
  "56ce52fb": ["Your sign-in has expired — nothing is broken. Type <code>/login</code> right in Claude and sign in with the same account in the browser that opens. If it won’t sign in, check that the VPN is on for the whole computer (TUN mode).","انتهت صلاحية تسجيل الدخول — وهذا ليس عطلًا. اكتب <code>/login</code> مباشرة في Claude وسجّل الدخول بالحساب نفسه في المتصفح الذي سيُفتح. لم ينجح الدخول؟ تأكد من أن VPN مفعّل على الكمبيوتر كله (وضع TUN).","Ta connexion a expiré — ce n'est pas une panne. Tape <code>/login</code> directement dans Claude et connecte-toi avec le même compte dans le navigateur qui s'ouvre. La connexion échoue ? Vérifie que le VPN est activé sur tout l'ordinateur (mode TUN).","O login expirou — isso não é defeito. Digite <code>/login</code> direto no Claude e entre, no navegador que abrir, com a mesma conta. Não entra? Verifique se a VPN está ligada no computador inteiro (modo TUN).","La sesión expiró: no es una avería. Escribe <code>/login</code> directamente en Claude e inicia sesión con la misma cuenta en el navegador que se abrirá. Si no puedes entrar, comprueba que la VPN esté activada para toda la computadora (modo TUN)."],
  "e92cb65a": ["Save the result to a file","حفظ النتيجة في ملف","Enregistrer le résultat dans un fichier","Salvar o resultado em um arquivo","Guardar el resultado en un archivo"],
  "94627242": ["Just ask: <i>“save this to the file result.md in the project folder”</i> — Claude will create the file itself. An answer in the chat is not a file yet: ask it to save everything important, and then it stays in the project folder, not only in the conversation history.","اطلب ببساطة: <i>«احفظ هذا في ملف result.md في مجلد المشروع»</i> — وسينشئ Claude الملف بنفسه. الرد في الدردشة ليس ملفًا بعد: اطلب حفظ كل ما هو مهم، وعندها سيبقى في مجلد المشروع لا في سجل المحادثة فقط.","Demande-le simplement : <i>« enregistre ça dans le fichier bilan.md dans le dossier du projet »</i> — Claude créera le fichier lui-même. Une réponse dans le chat, ce n'est pas encore un fichier : demande d'enregistrer tout ce qui est important, et ça restera dans le dossier du projet, pas seulement dans l'historique de la conversation.","É só pedir: <i>“salve isto no arquivo resultado.md na pasta do projeto”</i> — o Claude cria o arquivo sozinho. Uma resposta no chat ainda não é um arquivo: peça para salvar tudo o que for importante; assim fica na pasta do projeto, e não só no histórico da conversa.","Simplemente pídelo: <i>«guarda esto en el archivo resultado.md en la carpeta del proyecto»</i>, y Claude creará el archivo por sí solo. Una respuesta en el chat todavía no es un archivo: pide que guarde todo lo importante; así quedará en la carpeta del proyecto y no solo en el historial de la conversación."],
  "0f57bd52": ["Cheat sheet","مرجع سريع","Antisèche","Colinha","Referencia rápida"],
  "bfafda1e": ["continue the last conversation in this folder","متابعة آخر محادثة في هذا المجلد","reprendre la dernière conversation dans ce dossier","continuar a última conversa nesta pasta","continuar la última conversación en esta carpeta"],
  "c4826372": ["exit Claude in the terminal","الخروج من Claude في الطرفية","quitter Claude dans le terminal","sair do Claude no terminal","salir de Claude en la terminal"],
  "d62519d6": ["stop Claude immediately","إيقاف Claude فورًا","arrêter Claude immédiatement","parar o Claude imediatamente","detener a Claude de inmediato"],
  "1a2da0dc": ["roll back the edits","التراجع عن التعديلات","annuler les modifications","desfazer as alterações","revertir los cambios"],
  "5e104ca1": ["how much quota is left","كم بقي من الحصة","combien de quota il reste","quanto resta da cota","cuánta cuota queda"],
  "4de39d5a": ["which account you are signed in with","بأي حساب سجّلت الدخول","avec quel compte tu es connecté","com qual conta você entrou","con qué cuenta iniciaste sesión"],
  "8cdac6dd": ["start the conversation over","بدء المحادثة من جديد","recommencer la conversation à zéro","começar a conversa do zero","empezar la conversación desde cero"],
  "385afa47": ["list of Claude commands","قائمة أوامر Claude","liste des commandes de Claude","lista de comandos do Claude","lista de comandos de Claude"],
  "60301b70": ["sign in or switch accounts","تسجيل الدخول أو تغيير الحساب","se connecter ou changer de compte","entrar ou trocar de conta","iniciar sesión o cambiar de cuenta"],
  "f06c1c92": ["switch the model","تغيير النموذج","changer de modèle","trocar de modelo","cambiar de modelo"],
  "84f507cf": ["@file","@file","@fichier","@arquivo","@archivo"],
  "c4166036": ["give Claude a file as context","إعطاء Claude ملفًا ضمن السياق","donner un fichier à Claude comme contexte","dar um arquivo ao Claude como contexto","darle a Claude un archivo como contexto"],
  "d2c7602a": ["open the Claude panel","فتح لوحة Claude","ouvrir le panneau Claude","abrir o painel do Claude","abrir el panel de Claude"],
  "39179dc6": ["send · new line (in the terminal, run <code>/terminal-setup</code> first)","إرسال · سطر جديد (في الطرفية نفّذ أولًا <code>/terminal-setup</code>)","envoyer · retour à la ligne (dans le terminal, exécute d'abord <code>/terminal-setup</code>)","enviar · quebra de linha (no terminal, execute antes <code>/terminal-setup</code>)","enviar · salto de línea (en la terminal, ejecuta primero <code>/terminal-setup</code>)"],
  "d4e5105b": ["Common problems — FAQ (click to expand)","المشكلات الشائعة — الأسئلة الشائعة (اضغط للعرض)","Problèmes fréquents — FAQ (clique pour déplier)","Problemas frequentes — FAQ (clique para expandir)","Problemas frecuentes: FAQ (haz clic para desplegar)"],
  "535cce6d": ["The editor (VS Code or Cursor) is open, but Claude is nowhere to be found — no panel and no ✳ icon","المحرر (VS Code أو Cursor) مفتوح، لكن Claude غير موجود في أي مكان — لا تظهر اللوحة ولا الأيقونة ✳","L'éditeur (VS Code ou Cursor) est ouvert, mais Claude est introuvable — on ne voit ni le panneau ni l'icône ✳","O editor (VS Code ou Cursor) está aberto, mas o Claude não aparece em lugar nenhum — não dá para ver nem o painel nem o ícone ✳","El editor (VS Code o Cursor) está abierto, pero Claude no aparece por ningún lado: no se ven ni el panel ni el icono ✳"],
  "a2bf2561": ["The most common situation. Open the panel manually — in any of these ways:","هذه أكثر الحالات شيوعًا. افتح اللوحة يدويًا — بأي طريقة:","C'est le cas le plus fréquent. Ouvre le panneau manuellement — par la méthode de ton choix :","É a situação mais comum. Abra o painel manualmente — de qualquer um destes jeitos:","Es la situación más frecuente. Abre el panel manualmente, de cualquiera de estas formas:"],
  "c998de42": ["<b>1.</b> Press <kbd>Ctrl</kbd>+<kbd>Shift</kbd>+<kbd>P</kbd> (the Command Palette) → type <code>Claude Code: Open in New Tab</code> → <kbd>Enter</kbd>. The most reliable way.","<b>1.</b> اضغط <kbd>Ctrl</kbd>+<kbd>Shift</kbd>+<kbd>P</kbd> (لوحة الأوامر) → اكتب <code>Claude Code: Open in New Tab</code> → <kbd>Enter</kbd>. هذه أضمن طريقة.","<b>1.</b> Appuie sur <kbd>Ctrl</kbd>+<kbd>Shift</kbd>+<kbd>P</kbd> (palette de commandes) → tape <code>Claude Code: Open in New Tab</code> → <kbd>Enter</kbd>. C'est la méthode la plus fiable.","<b>1.</b> Pressione <kbd>Ctrl</kbd>+<kbd>Shift</kbd>+<kbd>P</kbd> (paleta de comandos) → digite <code>Claude Code: Open in New Tab</code> → <kbd>Enter</kbd>. É o jeito mais confiável.","<b>1.</b> Pulsa <kbd>Ctrl</kbd>+<kbd>Shift</kbd>+<kbd>P</kbd> (paleta de comandos) → escribe <code>Claude Code: Open in New Tab</code> → <kbd>Enter</kbd>. Es la forma más fiable."],
  "92b737eb": ["<b>2.</b> Or open <b>Extensions</b> (the blocks icon ▦ on the left, or <kbd>Ctrl</kbd>+<kbd>Shift</kbd>+<kbd>X</kbd>) → in the Installed list find <b>“Claude Code for VS Code”</b> (publisher <b>Anthropic</b>, an orange ✳) → open it → <b>⋯</b> and the Claude icon will appear in the top right corner → choose <b>“Claude Code: Open in New Tab”</b>.","<b>2.</b> أو افتح <b>Extensions</b> (أيقونة المكعبات ▦ على اليسار، أو <kbd>Ctrl</kbd>+<kbd>Shift</kbd>+<kbd>X</kbd>) → في قائمة Installed («المثبّتة») ابحث عن <b>«Claude Code for VS Code»</b> (الناشر <b>Anthropic</b>، ✳ برتقالية) → افتحه → في الزاوية العلوية اليمنى سيظهر <b>⋯</b> وأيقونة Claude → اختر <b>«Claude Code: Open in New Tab»</b>.","<b>2.</b> Ou ouvre <b>Extensions</b> (l'icône en forme de cubes ▦ à gauche, ou <kbd>Ctrl</kbd>+<kbd>Shift</kbd>+<kbd>X</kbd>) → dans la liste Installed (« Installées »), trouve <b>« Claude Code for VS Code »</b> (publiée par <b>Anthropic</b>, ✳ orange) → ouvre-la → en haut à droite apparaîtront <b>⋯</b> et l'icône Claude → choisis <b>« Claude Code: Open in New Tab »</b>.","<b>2.</b> Ou abra <b>Extensions</b> (o ícone de blocos ▦ à esquerda, ou <kbd>Ctrl</kbd>+<kbd>Shift</kbd>+<kbd>X</kbd>) → na lista Installed (“Instalado”), encontre <b>“Claude Code for VS Code”</b> (publicado pela <b>Anthropic</b>, ✳ laranja) → abra-o → no canto superior direito aparecem <b>⋯</b> e o ícone do Claude → escolha <b>“Claude Code: Open in New Tab”</b>.","<b>2.</b> O abre <b>Extensions</b> (el icono de cubos ▦ a la izquierda, o <kbd>Ctrl</kbd>+<kbd>Shift</kbd>+<kbd>X</kbd>) → en la lista Installed («Instaladas») busca <b>«Claude Code for VS Code»</b> (publicada por <b>Anthropic</b>, con el ✳ naranja) → ábrela → en la esquina superior derecha aparecerán <b>⋯</b> y el icono de Claude → elige <b>«Claude Code: Open in New Tab»</b>."],
  "7671cfdd": ["<b>3.</b> Or click <b>“✱ Claude Code”</b> in the status bar — in the bottom right corner of the window. It works even when no file is open.","<b>3.</b> أو اضغط على <b>«✱ Claude Code»</b> في شريط الحالة — في الزاوية السفلية اليمنى من النافذة. يعمل حتى لو لم يكن أي ملف مفتوحًا.","<b>3.</b> Ou clique sur <b>« ✱ Claude Code »</b> dans la barre d'état — en bas à droite de la fenêtre. Ça marche même si aucun fichier n'est ouvert.","<b>3.</b> Ou clique em <b>“✱ Claude Code”</b> na barra de status — no canto inferior direito da janela. Funciona mesmo sem nenhum arquivo aberto.","<b>3.</b> O haz clic en <b>«✱ Claude Code»</b> en la barra de estado, en la esquina inferior derecha de la ventana. Funciona aunque no haya ningún archivo abierto."],
  "42fab4d9": ["If the ✳ icon is missing from the toolbar at the top: <b>open any file</b> (it is hidden when no file is open); check the editor version (you need a recent one); restart (palette → <code>Developer: Reload Window</code>); temporarily disable other AI extensions (Cline, Continue, Codex); make sure the window is not in “Restricted Mode” — it turns on if you click “No” on the folder trust question; reopen the folder and answer “Yes, I trust the authors”.","إذا لم تكن الأيقونة ✳ في شريط الأدوات بالأعلى: <b>افتح أي ملف</b> (بدون ملف مفتوح تكون مخفية)؛ تحقق من إصدار المحرر (يلزم إصدار حديث)؛ أعد التشغيل (لوحة الأوامر → <code>Developer: Reload Window</code>)؛ عطّل مؤقتًا إضافات الذكاء الاصطناعي الأخرى (Cline وContinue وCodex)؛ تأكد من أن النافذة ليست في وضع «Restricted Mode» — وهو يُفعَّل إذا ضغطت على «No» عند سؤال الوثوق بالمجلد؛ أعد فتح المجلد وأجب بـ «Yes, I trust the authors».","Si l'icône ✳ n'est pas dans la barre d'outils en haut : <b>ouvre n'importe quel fichier</b> (sans fichier ouvert, elle est masquée) ; vérifie la version de l'éditeur (il en faut une récente) ; redémarre-le (palette → <code>Developer: Reload Window</code>) ; désactive temporairement les autres extensions d'IA (Cline, Continue, Codex) ; assure-toi que la fenêtre n'est pas en mode « Restricted Mode » — il s'active si tu réponds « No » à la question sur la confiance accordée au dossier ; rouvre le dossier et réponds « Yes, I trust the authors ».","Se o ícone ✳ não aparece na barra de ferramentas no topo: <b>abra qualquer arquivo</b> (sem um arquivo aberto ele fica oculto); verifique a versão do editor (precisa ser recente); reinicie (paleta → <code>Developer: Reload Window</code>); desative temporariamente outras extensões de IA (Cline, Continue, Codex); confirme que a janela não está no modo “Restricted Mode” — ele é ativado se você clicar em “No” na pergunta sobre confiar na pasta; reabra a pasta e responda “Yes, I trust the authors”.","Si el icono ✳ no está en la barra de herramientas superior: <b>abre cualquier archivo</b> (sin un archivo abierto, está oculto); comprueba la versión del editor (hace falta una reciente); reinícialo (paleta → <code>Developer: Reload Window</code>); desactiva temporalmente otras extensiones de IA (Cline, Continue, Codex); asegúrate de que la ventana no esté en el modo «Restricted Mode», que se activa si respondes «No» a la pregunta sobre la confianza en la carpeta; vuelve a abrir la carpeta y responde «Yes, I trust the authors»."],
  "8cd96080": ["I chose Cursor and it asks me to “Upgrade to Pro” — do I have to pay for Cursor?","اخترتُ Cursor وهو يطلب «Upgrade to Pro» — هل عليّ أن أدفع مقابل Cursor؟","J'ai choisi Cursor, et il me demande « Upgrade to Pro » — je dois payer Cursor ?","Escolhi o Cursor, e ele pede “Upgrade to Pro” — preciso pagar pelo Cursor?","Elegí Cursor y me pide «Upgrade to Pro»: ¿tengo que pagar por Cursor?"],
  "88ca2be9": ["<b>No.</b> Cursor and Claude are <b>separate subscriptions</b>. You can safely leave Cursor on the <b>Free Plan</b> — it does not get in the way of anything. Claude Code runs on <b>your Claude subscription</b> (Pro/Max), which you connected when you signed in. You don’t need to buy the Cursor upgrade.","<b>لا.</b> Cursor وClaude — <b>اشتراكان مختلفان</b>. اترك Cursor مطمئنًا على الخطة المجانية <b>Free Plan</b> — فهذا لا يعيق شيئًا. Claude Code يعمل عبر <b>اشتراكك في Claude</b> (Pro/Max) الذي ربطته عند تسجيل الدخول. لا حاجة إلى شراء ترقية Cursor.","<b>Non.</b> Cursor et Claude, ce sont <b>des abonnements différents</b>. Tu peux tranquillement laisser Cursor sur le <b>Free Plan</b> gratuit — ça ne gêne en rien. Claude Code fonctionne avec <b>ton abonnement Claude</b> (Pro/Max), celui que tu as connecté en t'identifiant. Pas besoin d'acheter la mise à niveau de Cursor.","<b>Não.</b> Cursor e Claude são <b>assinaturas diferentes</b>. Pode deixar o Cursor tranquilamente no <b>Free Plan</b> gratuito — isso não atrapalha nada. O Claude Code funciona com a <b>sua assinatura do Claude</b> (Pro/Max), que você conectou ao entrar. Não é preciso comprar o upgrade do Cursor.","<b>No.</b> Cursor y Claude son <b>suscripciones distintas</b>. Puedes dejar Cursor tranquilamente en el <b>Free Plan</b> gratuito: no interfiere con nada. Claude Code funciona con <b>tu suscripción de Claude</b> (Pro/Max), la que conectaste al iniciar sesión. No hace falta comprar la mejora de plan de Cursor."],
  "8c835b3d": ["The Claude Code extension is not in the list at all","إضافة Claude Code غير موجودة في القائمة أصلًا","L'extension Claude Code n'apparaît pas du tout dans la liste","A extensão Claude Code nem aparece na lista","La extensión Claude Code ni siquiera aparece en la lista"],
  "42c26fe9": ["Open <b>Extensions</b> (<kbd>Ctrl</kbd>+<kbd>Shift</kbd>+<kbd>X</kbd>) → type <code>Claude Code</code> in the search box → choose the official one from <b>Anthropic</b> (not a look-alike with a different name) → <b>Install</b>. The installer sets it up for you, but this is how to bring it back if it has disappeared.","افتح <b>Extensions</b> (<kbd>Ctrl</kbd>+<kbd>Shift</kbd>+<kbd>X</kbd>) → اكتب في البحث <code>Claude Code</code> → اختر الإضافة الرسمية من <b>Anthropic</b> (لا إضافة مشابهة باسم آخر) → <b>Install</b>. برنامج التثبيت يثبّتها بنفسه، لكن بهذه الطريقة تستعيدها إن اختفت.","Ouvre <b>Extensions</b> (<kbd>Ctrl</kbd>+<kbd>Shift</kbd>+<kbd>X</kbd>) → tape <code>Claude Code</code> dans la recherche → choisis l'extension officielle d'<b>Anthropic</b> (pas une extension similaire portant un autre nom) → <b>Install</b>. L'installateur l'ajoute tout seul, mais tu peux la remettre ainsi si elle a disparu.","Abra <b>Extensions</b> (<kbd>Ctrl</kbd>+<kbd>Shift</kbd>+<kbd>X</kbd>) → na busca, digite <code>Claude Code</code> → escolha a oficial, da <b>Anthropic</b> (e não uma parecida com outro nome) → <b>Install</b>. O instalador já a instala sozinho, mas assim você a recupera se ela sumir.","Abre <b>Extensions</b> (<kbd>Ctrl</kbd>+<kbd>Shift</kbd>+<kbd>X</kbd>) → en el buscador escribe <code>Claude Code</code> → elige la oficial, de <b>Anthropic</b> (no una parecida con otro nombre) → <b>Install</b>. El instalador la instala por sí solo, pero así la recuperas si desapareció."],
  "99e07017": ["The terminal says “claude not found”","تظهر في الطرفية رسالة «claude غير موجود»","Le terminal affiche « claude introuvable »","O terminal mostra “claude não encontrado”","La terminal dice «claude no encontrado»"],
  "542e96d8": ["Close the terminal and open it again (or restart VS Code) — PATH will be refreshed and the command will be picked up.","أغلق الطرفية وافتحها من جديد (أو أعد تشغيل VS Code) — سيتحدّث PATH وسيتعرّف النظام على الأمر.","Ferme le terminal et rouvre-le (ou redémarre VS Code) — le PATH sera mis à jour et la commande sera reconnue.","Feche o terminal e abra de novo (ou reinicie o VS Code) — o PATH é atualizado e o comando passa a ser reconhecido.","Cierra la terminal y ábrela de nuevo (o reinicia VS Code): se actualizará PATH y el comando se reconocerá."],
  "85228f5b": ["It says “Not logged in · Please run /login”","تظهر رسالة «Not logged in · Please run /login»","Il affiche « Not logged in · Please run /login »","Aparece “Not logged in · Please run /login”","Dice «Not logged in · Please run /login»"],
  "f3b4b2fb": ["Type <code>/login</code> in the panel or the terminal and sign in in the browser that opens — with the account that has the subscription.","اكتب <code>/login</code> في اللوحة أو الطرفية وسجّل الدخول في المتصفح الذي سيُفتح — بالحساب الذي عليه الاشتراك.","Tape <code>/login</code> dans le panneau ou dans le terminal et connecte-toi dans le navigateur qui s'ouvre — avec le compte sur lequel tu as souscrit l'abonnement.","Digite <code>/login</code> no painel ou no terminal e entre, no navegador que abrir, com a conta em que está a assinatura.","Escribe <code>/login</code> en el panel o en la terminal e inicia sesión en el navegador que se abrirá, con la cuenta en la que tienes la suscripción."],
  "98569b26": ["Claude does not respond, or there is a network error","Claude لا يردّ أو يظهر خطأ في الشبكة","Claude ne répond pas ou erreur réseau","O Claude não responde ou dá erro de rede","Claude no responde o hay un error de red"],
  "878a2995": ["Claude restricts access from Russia on its side — turn on a <b>VPN for the whole computer</b>, TUN mode (see the “If you are in Russia” section above). Check your internet connection. Run <code>claude</code> in the terminal — the error is shown in more detail there.","Claude يقيّد الوصول من روسيا من جانبه — فعّل <b>VPN على الكمبيوتر كله</b>، وضع TUN (انظر قسم «إذا كنت في روسيا» أعلاه). تحقق من الإنترنت. شغّل <code>claude</code> في الطرفية — هناك يظهر الخطأ بتفصيل أكبر.","Depuis la Russie, Claude limite l'accès de son côté — active un <b>VPN sur tout l'ordinateur</b>, en mode TUN (voir la section « Si tu es en Russie » plus haut). Vérifie ta connexion Internet. Lance <code>claude</code> dans le terminal — l'erreur y apparaît plus en détail.","A partir da Rússia, o Claude restringe o acesso do lado dele — ligue uma <b>VPN no computador inteiro</b>, modo TUN (veja a seção “Se você está na Rússia” acima). Verifique a internet. Execute <code>claude</code> no terminal — lá o erro aparece com mais detalhes.","Claude restringe por su parte el acceso desde Rusia: activa una <b>VPN para toda la computadora</b>, en modo TUN (consulta la sección «Si estás en Rusia», más arriba). Comprueba tu conexión a internet. Ejecuta <code>claude</code> en la terminal: ahí el error se ve con más detalle."],
  "f66a359e": ["Claude only describes what it will do but does not change any files","Claude يكتفي بشرح ما سيفعله، لكنه لا يغيّر الملفات","Claude se contente de dire ce qu'il va faire, mais ne modifie pas les fichiers","O Claude só conta o que vai fazer, mas não altera os arquivos","Claude solo cuenta lo que va a hacer, pero no modifica los archivos"],
  "ce577a21": ["Most likely you turned on <b>plan mode</b> by accident — the <kbd>Shift</kbd>+<kbd>Tab</kbd> shortcut sits right next to <kbd>Shift</kbd>+<kbd>Enter</kbd> and is easy to hit.","على الأرجح فعّلت <b>وضع التخطيط</b> بالخطأ — الاختصار <kbd>Shift</kbd>+<kbd>Tab</kbd> قريب جدًا من <kbd>Shift</kbd>+<kbd>Enter</kbd>، ويسهل ضغطه دون قصد.","Tu as très probablement activé le <b>mode plan</b> par accident — le raccourci <kbd>Shift</kbd>+<kbd>Tab</kbd> est voisin de <kbd>Shift</kbd>+<kbd>Enter</kbd>, on l'actionne facilement sans le vouloir.","Provavelmente você ativou sem querer o <b>modo de planejamento</b> — o atalho <kbd>Shift</kbd>+<kbd>Tab</kbd> fica vizinho do <kbd>Shift</kbd>+<kbd>Enter</kbd>, é fácil esbarrar nele.","Lo más probable es que hayas activado sin querer el <b>modo de planificación</b>: la combinación <kbd>Shift</kbd>+<kbd>Tab</kbd> está justo al lado de <kbd>Shift</kbd>+<kbd>Enter</kbd> y es fácil pulsarla por accidente."],
  "9ee528a7": ["Look at the line below the input field: it shows the current mode. Press <kbd>Shift</kbd>+<kbd>Tab</kbd> until you are back in normal mode — or simply accept the proposed plan.","انظر إلى السطر الموجود تحت حقل الإدخال: الوضع الحالي مكتوب هناك. اضغط <kbd>Shift</kbd>+<kbd>Tab</kbd> إلى أن تعود إلى الوضع العادي — أو اقبل ببساطة الخطة المقترحة.","Regarde la ligne sous le champ de saisie : le mode actuel y est indiqué. Appuie sur <kbd>Shift</kbd>+<kbd>Tab</kbd> jusqu'à revenir au mode normal — ou accepte simplement le plan proposé.","Olhe a linha abaixo do campo de entrada: ali está escrito o modo atual. Vá pressionando <kbd>Shift</kbd>+<kbd>Tab</kbd> até voltar ao modo normal — ou simplesmente aceite o plano proposto.","Mira la línea que está debajo del campo de entrada: ahí aparece el modo actual. Pulsa <kbd>Shift</kbd>+<kbd>Tab</kbd> hasta volver al modo normal, o simplemente acepta el plan propuesto."],
  "d51c7c66": ["Claude is stuck — it has been “thinking” for fifteen minutes","Claude علِق — «يفكّر» منذ خمس عشرة دقيقة","Claude est bloqué — il « réfléchit » depuis déjà quinze minutes","O Claude travou — está “pensando” há quinze minutos","Claude se quedó colgado: lleva quince minutos «pensando»"],
  "983bd700": ["In order, until one of them works:","بالترتيب، إلى أن ينجح أحد الحلول:","Dans l'ordre, jusqu'à la première solution qui marche :","Na ordem, até o primeiro que funcionar:","Por orden, hasta el primero que funcione:"],
  "081b176f": ["<b>1.</b> Send any short message — a stuck reply often comes back to life.","<b>1.</b> أرسل أي رسالة قصيرة — فالرد العالق كثيرًا ما يعود إلى العمل.","<b>1.</b> Envoie n'importe quel message court — une réponse bloquée repart souvent.","<b>1.</b> Envie qualquer mensagem curta — a resposta travada muitas vezes volta à vida.","<b>1.</b> Envía cualquier mensaje corto: la respuesta colgada suele reactivarse."],
  "89628bb3": ["<b>2.</b> Press <kbd>Esc</kbd>.","<b>2.</b> اضغط <kbd>Esc</kbd>.","<b>2.</b> Appuie sur <kbd>Esc</kbd>.","<b>2.</b> Pressione <kbd>Esc</kbd>.","<b>2.</b> Pulsa <kbd>Esc</kbd>."],
  "e8e3b5ba": ["<b>3.</b> If you are in Russia, check that the VPN is on for the whole computer (TUN mode), or reconnect it. A dropped connection gives exactly this kind of “endless spinner”.","<b>3.</b> إذا كنت في روسيا — تأكد من أن VPN مفعّل على الكمبيوتر كله (وضع TUN)، أو أعد توصيله. الاتصال المنقطع يعطي تمامًا هذا «الدوران الذي لا ينتهي».","<b>3.</b> Si tu es en Russie, vérifie que le VPN est activé sur tout l'ordinateur (mode TUN), ou reconnecte-le. Une connexion coupée donne exactement ce « spinner sans fin ».","<b>3.</b> Se você está na Rússia — verifique se a VPN está ligada no computador inteiro (modo TUN) ou reconecte-a. Uma conexão interrompida dá exatamente esse “carregamento sem fim”.","<b>3.</b> Si estás en Rusia, comprueba que la VPN esté activada para toda la computadora (modo TUN) o vuelve a conectarla. Una conexión interrumpida produce justo ese «indicador de carga eterno»."],
  "d0eb5a9d": ["<b>4.</b> Close the panel or the terminal and open it again. <b>The conversation will not be lost</b> — type <code>claude --resume</code> in the same folder and it will come back.","<b>4.</b> أغلق اللوحة أو الطرفية وافتحها من جديد. <b>لن تضيع المحادثة</b> — اكتب <code>claude --resume</code> في المجلد نفسه وستعود المحادثة.","<b>4.</b> Ferme le panneau ou le terminal et rouvre-le. <b>La conversation ne sera pas perdue</b> — tape <code>claude --resume</code> dans le même dossier, et elle reviendra.","<b>4.</b> Feche o painel ou o terminal e abra de novo. <b>A conversa não se perde</b> — digite <code>claude --resume</code> na mesma pasta e ela volta.","<b>4.</b> Cierra el panel o la terminal y vuelve a abrirlos. <b>La conversación no se perderá</b>: escribe <code>claude --resume</code> en la misma carpeta y la recuperarás."],
  "66b23461": ["<b>5.</b> Type <code>/doctor</code> — it checks the installation itself and offers to fix it.","<b>5.</b> اكتب <code>/doctor</code> — سيفحص التثبيت بنفسه ويقترح الإصلاح.","<b>5.</b> Tape <code>/doctor</code> — il vérifiera lui-même l'installation et proposera de la réparer.","<b>5.</b> Digite <code>/doctor</code> — ele verifica a instalação sozinho e propõe o conserto.","<b>5.</b> Escribe <code>/doctor</code>: revisará la instalación por sí solo y propondrá repararla."],
  "a2250469": ["I have a subscription, but Claude asks for an API key, or I get “API” bills","لديّ اشتراك، لكن Claude يطلب مفتاح API أو تصلني فواتير «مقابل API»","J'ai un abonnement, mais Claude demande une clé API ou je reçois des factures « pour l'API »","Tenho assinatura, mas o Claude pede uma chave de API ou chegam cobranças “de API”","Tengo suscripción, pero Claude pide una clave de API o me llegan cargos «por API»"],
  "8c382f1f": ["Type <code>/status</code> — it shows how you are signed in. There are exactly two possible causes.","اكتب <code>/status</code> — سيعرض الطريقة التي سجّلت بها الدخول. هناك سببان فقط.","Tape <code>/status</code> — il indiquera comment tu es connecté. Il y a exactement deux causes possibles.","Digite <code>/status</code> — ele mostra de que forma você entrou. As causas são exatamente duas.","Escribe <code>/status</code>: te mostrará de qué forma iniciaste sesión. Hay exactamente dos causas."],
  "86d88794": ["<b>1.</b> The <code>ANTHROPIC_API_KEY</code> variable is set on your system — it <b>overrides the subscription</b>. Remove it from the environment variables and restart the editor.","<b>1.</b> في النظام متغيّر معرَّف باسم <code>ANTHROPIC_API_KEY</code> — وهو <b>يتغلّب على الاشتراك</b>. احذفه من متغيّرات البيئة وأعد تشغيل المحرر.","<b>1.</b> La variable <code>ANTHROPIC_API_KEY</code> est définie dans le système — elle <b>prend le dessus sur l'abonnement</b>. Supprime-la des variables d'environnement et redémarre l'éditeur.","<b>1.</b> No sistema está definida a variável <code>ANTHROPIC_API_KEY</code> — ela <b>se sobrepõe à assinatura</b>. Remova-a das variáveis de ambiente e reinicie o editor.","<b>1.</b> En el sistema está definida la variable <code>ANTHROPIC_API_KEY</code>, que <b>tiene prioridad sobre la suscripción</b>. Elimínala de las variables de entorno y reinicia el editor."],
  "d9ae1299": ["<b>2.</b> You signed in with an <b>Anthropic Console</b> account (that is pay-as-you-go, for every request) instead of the account with the subscription. Type <code>/login</code> and choose <b>Claude account</b>.","<b>2.</b> سجّلت الدخول بحساب <b>Anthropic Console</b> (وهو دفع بحسب الاستخدام، مقابل كل طلب) بدلًا من الحساب الذي عليه الاشتراك. اكتب <code>/login</code> واختر <b>Claude account</b>.","<b>2.</b> Tu t'es connecté avec un compte <b>Anthropic Console</b> (c'est un paiement à l'usage, pour chaque requête) au lieu du compte avec l'abonnement. Tape <code>/login</code> et choisis <b>Claude account</b>.","<b>2.</b> Você entrou com uma conta do <b>Anthropic Console</b> (cobrança por uso, a cada solicitação) em vez da conta com assinatura. Digite <code>/login</code> e escolha <b>Claude account</b>.","<b>2.</b> Iniciaste sesión con una cuenta de <b>Anthropic Console</b> (es pago por uso, por cada solicitud) en lugar de la cuenta con suscripción. Escribe <code>/login</code> y elige <b>Claude account</b>."],
  "a84cc5f0": ["The limit runs out too fast","حدّ الاستخدام ينتهي بسرعة كبيرة","La limite est atteinte trop vite","O limite acaba rápido demais","El límite se agota demasiado rápido"],
  "5ad45072": ["The quota is shared by the chat on claude.ai, the Claude app and Claude Code — chatting in the browser uses the same quota as working with code.","الحصة مشتركة بين الدردشة على claude.ai وتطبيق Claude وClaude Code — المحادثة في المتصفح تستهلك الحصة نفسها التي يستهلكها العمل على الكود.","Le quota est commun au chat sur claude.ai, à l'application Claude et à Claude Code — discuter dans le navigateur consomme le même quota que travailler sur du code.","A cota é compartilhada entre o chat em claude.ai, o aplicativo do Claude e o Claude Code — conversar no navegador gasta a mesma cota que trabalhar com código.","La cuota es compartida entre el chat en claude.ai, la aplicación de Claude y Claude Code: chatear en el navegador gasta la misma cuota que trabajar con código."],
  "393f3056": ["The heaviest model eats up the quota the most. Keep the regular one as your default and switch to the heavy one only when needed — with the <code>/model</code> command.","أكثر ما يستهلك الحصة هو أثقل نموذج. اجعل النموذج العادي هو الافتراضي، وشغّل الثقيل عند الحاجة فقط — بالأمر <code>/model</code>.","C'est le modèle le plus lourd qui consomme le plus de quota. Garde par défaut le modèle standard, et n'active le plus lourd que ponctuellement — avec la commande <code>/model</code>.","Quem mais consome a cota é o modelo mais pesado. Deixe o modelo comum como padrão e ligue o pesado só quando precisar — com o comando <code>/model</code>.","Lo que más cuota consume es el modelo más pesado. Deja el normal por defecto y activa el pesado solo cuando haga falta, con el comando <code>/model</code>."],
  "f12c50ad": ["To check what is left and the reset time: <code>/usage</code>. Long conversations also cost more than short ones — start a new task with <code>/clear</code>.","لمعرفة المتبقي ووقت إعادة التعيين: <code>/usage</code>. المحادثات الطويلة أيضًا أكثر كلفة من القصيرة — ابدأ كل مهمة جديدة بالأمر <code>/clear</code>.","Pour vérifier ce qu'il reste et l'heure du renouvellement : <code>/usage</code>. Les longues conversations coûtent aussi plus cher que les courtes — commence chaque nouvelle tâche par <code>/clear</code>.","Para ver o que resta e o horário da renovação: <code>/usage</code>. Conversas longas também custam mais do que as curtas — comece cada tarefa nova com <code>/clear</code>.","Para ver cuánto queda y cuándo se renueva: <code>/usage</code>. Las conversaciones largas también cuestan más que las cortas: empieza cada tarea nueva con <code>/clear</code>."],
  "c288a684": ["Claude forgot what we were talking about and started breaking everything","Claude نسي ما كنا نتحدث عنه وبدأ يخرّب كل شيء","Claude a oublié de quoi on parlait et s'est mis à tout casser","O Claude esqueceu do que estávamos falando e começou a quebrar tudo","Claude olvidó de qué estábamos hablando y empezó a romperlo todo"],
  "52d47ad3": ["It has limited memory for a single conversation. When it fills up, Claude compresses the conversation — and some details are lost.","ذاكرته محدودة في المحادثة الواحدة. عندما تمتلئ يضغط Claude المحادثة — فتضيع بعض التفاصيل.","Il a une mémoire limitée pour chaque conversation. Quand elle est pleine, Claude compresse l'échange — et une partie des détails se perd.","Ele tem uma memória limitada para cada conversa. Quando ela enche, o Claude compacta a conversa — e parte dos detalhes se perde.","Tiene una memoria limitada para cada conversación. Cuando se llena, Claude comprime el diálogo y parte de los detalles se pierde."],
  "599b5329": ["A habit fixes this: <b>one task — one conversation</b>. Finished a task? Type <code>/clear</code> and start the next one with a clean slate.","الحل عادة بسيطة: <b>مهمة واحدة — محادثة واحدة</b>. أنهيت المهمة؟ اكتب <code>/clear</code> وابدأ التالية من صفحة بيضاء.","Le remède, c'est une habitude : <b>une tâche, une conversation</b>. Tâche terminée ? <code>/clear</code>, et commence la suivante en repartant de zéro.","Isso se resolve com um hábito: <b>uma tarefa — uma conversa</b>. Terminou a tarefa? <code>/clear</code>, e comece a próxima do zero.","Se soluciona con un hábito: <b>una tarea, una conversación</b>. ¿Terminaste una tarea? Escribe <code>/clear</code> y empieza la siguiente desde cero."],
  "77fdd198": ["For a long project, ask Claude to keep a <code>NOTES.md</code> file with the current state of things. Then you can start a new conversation with the words “read NOTES.md and continue”.","في المشروع الطويل اطلب من Claude أن يحدّث باستمرار ملف <code>NOTES.md</code> يسجّل فيه الوضع الحالي للعمل. عندها يمكنك بدء محادثة جديدة بعبارة «اقرأ NOTES.md وتابع».","Pour un projet long, demande à Claude de tenir un fichier <code>NOTES.md</code> avec l'état d'avancement actuel. Tu pourras alors démarrer une nouvelle conversation par « lis NOTES.md et continue ».","Em um projeto longo, peça ao Claude para manter um arquivo <code>NOTES.md</code> com a situação atual. Assim dá para começar uma conversa nova com as palavras “leia o NOTES.md e continue”.","Para un proyecto largo, pide a Claude que lleve un archivo <code>NOTES.md</code> con el estado actual del trabajo. Así podrás empezar una conversación nueva con las palabras «lee NOTES.md y continúa»."],
  "0203729b": ["Non-English text turns into garbled characters (Windows)","النص الروسي يتحوّل إلى رموز غير مفهومة (Windows)","Les lettres accentuées se transforment en caractères bizarres (Windows)","Texto com acentos vira caracteres estranhos (Windows)","El texto con acentos se convierte en caracteres extraños (Windows)"],
  "893fee45": ["A classic Windows terminal encoding problem. Before you start Claude, run the command <code>chcp 65001</code> in the terminal — it turns on UTF-8.","هذه مشكلة الترميز المعروفة في طرفية Windows. قبل تشغيل Claude نفّذ في الطرفية الأمر <code>chcp 65001</code> — فهو يفعّل UTF-8.","Un grand classique du terminal Windows : un problème d'encodage. Avant de lancer Claude, exécute dans le terminal la commande <code>chcp 65001</code> : elle active l'UTF-8.","É o clássico problema de codificação do terminal do Windows. Antes de abrir o Claude, execute no terminal o comando <code>chcp 65001</code> — ele ativa o UTF-8.","Es el clásico problema de codificación de la terminal de Windows. Antes de iniciar Claude, ejecuta en la terminal el comando <code>chcp 65001</code>: activa UTF-8."],
  "a7e9401a": ["If it keeps happening, install <b>PowerShell 7</b> (in the old built-in terminal this is harder to fix) and ask Claude to save files in UTF-8.","إذا تكرر ذلك دائمًا — ثبّت <b>PowerShell 7</b> (في الطرفية القديمة المدمجة يصعب إصلاح ذلك) واطلب من Claude أن يحفظ الملفات بترميز UTF-8.","Si ça se répète sans arrêt, installe <b>PowerShell 7</b> (dans l'ancien terminal intégré, ça se corrige moins bien) et demande à Claude d'enregistrer les fichiers en UTF-8.","Se isso se repete o tempo todo, instale o <b>PowerShell 7</b> (no antigo terminal embutido isso é mais difícil de corrigir) e peça ao Claude para salvar os arquivos em UTF-8.","Si se repite constantemente, instala <b>PowerShell 7</b> (en la antigua terminal integrada esto se soluciona peor) y pide a Claude que guarde los archivos en UTF-8."],
  "231806d3": ["A screenshot won’t paste — <kbd>Ctrl</kbd>+<kbd>V</kbd> doesn’t work","لقطة الشاشة لا تُلصق — <kbd>Ctrl</kbd>+<kbd>V</kbd> لا يعمل","La capture d'écran ne se colle pas — <kbd>Ctrl</kbd>+<kbd>V</kbd> ne fonctionne pas","A captura de tela não cola — <kbd>Ctrl</kbd>+<kbd>V</kbd> não funciona","La captura de pantalla no se pega: <kbd>Ctrl</kbd>+<kbd>V</kbd> no funciona"],
  "ed617d5e": ["On Windows, you paste an image with <kbd>Alt</kbd>+<kbd>V</kbd>. On Mac — <kbd>Ctrl</kbd>+<kbd>V</kbd> (yes, Ctrl, not Cmd).","في Windows لصق الصورة يكون بـ <kbd>Alt</kbd>+<kbd>V</kbd>. وفي Mac — <kbd>Ctrl</kbd>+<kbd>V</kbd> (أي Ctrl تحديدًا، لا Cmd).","Sous Windows, on colle une image avec <kbd>Alt</kbd>+<kbd>V</kbd>. Sur Mac, avec <kbd>Ctrl</kbd>+<kbd>V</kbd> (bien Ctrl, et non Cmd).","No Windows, a imagem é colada com <kbd>Alt</kbd>+<kbd>V</kbd>. No Mac — <kbd>Ctrl</kbd>+<kbd>V</kbd> (é Ctrl mesmo, não Cmd).","En Windows, las imágenes se pegan con <kbd>Alt</kbd>+<kbd>V</kbd>. En Mac, con <kbd>Ctrl</kbd>+<kbd>V</kbd> (precisamente Ctrl, no Cmd)."],
  "1e1fea4b": ["If that didn’t work, save the image as a file and drag it into the panel’s input field <b>while holding Shift</b> (without Shift the editor will just open the file). In the terminal, a normal drag is enough: the file path gets pasted.","لم ينفع ذلك؟ احفظ الصورة كملف واسحبها إلى حقل الإدخال في اللوحة <b>مع الضغط المستمر على Shift</b> (بدون Shift سيفتح المحرر الملف فحسب). في الطرفية — سحب عادي: سيُلصق مسار الملف.","Si ça n'a pas marché, enregistre l'image dans un fichier et fais-la glisser dans le champ de saisie du panneau <b>en maintenant Shift</b> (sans Shift, l'éditeur ouvrira simplement le fichier). Dans le terminal, un glisser-déposer ordinaire suffit : le chemin du fichier s'insère.","Se não funcionou, salve a imagem como arquivo e arraste-a para o campo de entrada do painel <b>segurando Shift</b> (sem o Shift, o editor apenas abre o arquivo). No terminal, basta arrastar normalmente: o caminho do arquivo é inserido.","Si no funcionó, guarda la imagen como archivo y arrástrala al campo de entrada del panel <b>manteniendo pulsada la tecla Shift</b> (sin Shift, el editor simplemente abrirá el archivo). En la terminal, arrástrala de la forma habitual: se pegará la ruta del archivo."],
  "cd05a345": ["Claude messed up a file — how do I get it back the way it was?","Claude أفسد ملفًا — كيف أعيده كما كان؟","Claude a abîmé un fichier — comment le remettre comme avant ?","O Claude estragou um arquivo — como voltar ao que era?","Claude estropeó un archivo: ¿cómo lo dejo como estaba?"],
  "d9ffdc1e": ["<b>1.</b> In the panel, hover over a message in the chat and click the roll-back button (<b>Rewind</b>). In the terminal — <code>/rewind</code> (or press <kbd>Esc</kbd> twice when the input field is empty). Choose a point before the edit.","<b>1.</b> في اللوحة ضع المؤشر على الرسالة في الدردشة واضغط على زر التراجع (<b>Rewind</b>). في الطرفية — <code>/rewind</code> (أو <kbd>Esc</kbd> مرتين والحقل فارغ). اختر نقطة قبل التعديل.","<b>1.</b> Dans le panneau, passe le curseur sur un message du chat et clique sur le bouton de retour en arrière (<b>Rewind</b>). Dans le terminal : <code>/rewind</code> (ou deux fois <kbd>Esc</kbd> quand le champ de saisie est vide). Choisis un point antérieur à la modification.","<b>1.</b> No painel, passe o cursor sobre a mensagem no chat e clique no botão de reverter (<b>Rewind</b>). No terminal — <code>/rewind</code> (ou <kbd>Esc</kbd> duas vezes com o campo vazio). Escolha um ponto anterior à alteração.","<b>1.</b> En el panel, pasa el cursor sobre un mensaje del chat y haz clic en el botón para volver atrás (<b>Rewind</b>). En la terminal, <code>/rewind</code> (o <kbd>Esc</kbd> dos veces con el campo vacío). Elige un punto anterior al cambio."],
  "3a216a16": ["<b>2.</b> If that didn’t help, right-click the file in VS Code → <b>Open Timeline</b> → choose an earlier version. The editor keeps them on its own, independently of Claude.","<b>2.</b> لم ينفع ذلك؟ انقر بالزر الأيمن على الملف في VS Code → <b>Open Timeline</b> → اختر نسخة سابقة. المحرر يحفظها بنفسه، بشكل مستقل عن Claude.","<b>2.</b> Si ça n'a pas suffi : clic droit sur le fichier dans VS Code → <b>Open Timeline</b> → choisis une version précédente. L'éditeur les conserve lui-même, indépendamment de Claude.","<b>2.</b> Se não ajudou, clique com o botão direito no arquivo no VS Code → <b>Open Timeline</b> → escolha uma versão anterior. O editor guarda essas versões por conta própria, independentemente do Claude.","<b>2.</b> Si no sirvió, haz clic derecho sobre el archivo en VS Code → <b>Open Timeline</b> → elige una versión anterior. El editor las guarda por sí solo, independientemente de Claude."],
  "c947e8e6": ["Keep one limitation in mind: <code>/rewind</code> does not undo what commands in the terminal did (for example, deleting a file).","تذكّر هذا القيد: <code>/rewind</code> لا يلغي ما فعلته الأوامر في الطرفية (مثل حذف ملف).","Retiens une limite : <code>/rewind</code> n'annule pas ce qu'ont fait les commandes du terminal (par exemple, la suppression d'un fichier).","Lembre-se de uma limitação: o <code>/rewind</code> não desfaz o que os comandos no terminal fizeram (por exemplo, a exclusão de um arquivo).","Recuerda la limitación: <code>/rewind</code> no deshace lo que hayan hecho los comandos en la terminal (por ejemplo, borrar un archivo)."],
  "42a55014": ["Won’t it break my computer?","ألن يخرّب كمبيوتري؟","Et il ne va pas me casser l'ordinateur ?","E ele não vai quebrar o meu computador?","¿Y no me va a estropear la computadora?"],
  "f7832cf5": ["That is exactly why Claude asks for permission before every action with files and shows what it is about to do. Read it and click <b>Yes</b> — or <b>No</b> if you didn’t understand.","لهذا السبب تحديدًا يطلب Claude الإذن قبل كل إجراء على الملفات ويعرض ما ينوي فعله. اقرأ واضغط <b>Yes</b> — أو <b>No</b> إذا لم تفهم.","C'est justement pour ça que Claude demande l'autorisation avant chaque action sur les fichiers et montre ce qu'il s'apprête à faire. Lis et clique sur <b>Yes</b> — ou sur <b>No</b> si tu n'as pas compris.","É justamente por isso que o Claude pede permissão antes de cada ação com arquivos e mostra o que pretende fazer. Leia e clique em <b>Yes</b> — ou em <b>No</b>, se não entendeu.","Precisamente por eso Claude pide permiso antes de cada acción con archivos y muestra qué va a hacer. Lee y haz clic en <b>Yes</b>, o en <b>No</b> si no lo entendiste."],
  "caacfe37": ["It works in the folder you opened, not “across the whole computer”.","وهو يعمل في المجلد الذي فتحته، لا «في الكمبيوتر كله».","Il travaille dans le dossier que tu as ouvert, et non « sur tout l'ordinateur ».","Ele trabalha na pasta que você abriu, e não “no computador inteiro”.","Trabaja en la carpeta que abriste, y no «por toda la computadora»."],
  "8478cea9": ["The only real way to get burned is to turn these questions off yourself with the <code>--dangerously-skip-permissions</code> flag that people recommend online. Don’t turn them off.","الطريقة الواقعية الوحيدة لإيذاء نفسك هي أن تعطّل هذه الأسئلة بنفسك بالخيار <code>--dangerously-skip-permissions</code> الذي ينصحون به على الإنترنت. لا تعطّلها.","La seule vraie façon de se brûler les doigts, c'est de désactiver toi-même ces questions avec l'option <code>--dangerously-skip-permissions</code>, que l'on conseille sur Internet. Ne les désactive pas.","O único jeito real de se dar mal é você mesmo desativar essas perguntas com a opção <code>--dangerously-skip-permissions</code>, que recomendam na internet. Não desative.","La única forma real de meterte en problemas es desactivar tú mismo esas preguntas con la opción <code>--dangerously-skip-permissions</code>, que recomiendan en internet. No las desactives."],
  "cd94e3f7": ["I closed the laptop — and the task didn’t finish","أغلقتُ الكمبيوتر المحمول — والمهمة لم تكتمل","J'ai fermé l'ordinateur portable — et la tâche n'a pas été terminée","Fechei o notebook — e a tarefa não foi concluída","Cerré la computadora portátil y la tarea quedó a medias"],
  "b680ab60": ["Claude Code runs <b>on your computer</b>, not somewhere in the cloud. The computer went to sleep, the lid closed, the terminal was closed — and the work stopped halfway.","Claude Code يعمل <b>على كمبيوترك</b>، لا في مكان ما في السحابة. دخل الكمبيوتر في وضع السكون، أو أُغلق الغطاء، أو أُغلقت الطرفية — فيتوقف العمل في منتصف الطريق.","Claude Code tourne <b>sur ton ordinateur</b>, et non quelque part dans le cloud. L'ordinateur s'est mis en veille, le capot s'est refermé, le terminal a été fermé : le travail s'est arrêté à mi-chemin.","O Claude Code roda <b>no seu computador</b>, e não em algum lugar na nuvem. O computador entrou em suspensão, a tampa foi fechada, o terminal foi fechado — e o trabalho parou no meio do caminho.","Claude Code funciona <b>en tu computadora</b>, no en algún lugar de la nube. Si la computadora entra en suspensión, se cierra la tapa o se cierra la terminal, el trabajo se detiene a medias."],
  "b804589b": ["No big deal: open it again and type <code>continue</code>. On long tasks, just don’t let the machine go to sleep.","لا مشكلة: افتحه من جديد واكتب <code>تابع</code>. في المهام الطويلة فقط لا تدع الجهاز يدخل في وضع السكون.","Rien de grave : rouvre Claude Code et écris <code>continue</code>. Pour les tâches longues, empêche simplement la machine de se mettre en veille.","Sem problema: abra de novo e escreva <code>continue</code>. Em tarefas longas, é só não deixar a máquina entrar em suspensão.","No pasa nada: ábrelo de nuevo y escribe <code>continúa</code>. En las tareas largas, simplemente no dejes que la computadora entre en suspensión."],
  "ca336f3d": ["Is it free? And how is it different from ChatGPT?","هل هذا مجاني؟ وبماذا يختلف عن ChatGPT؟","C'est gratuit ? Et quelle est la différence avec ChatGPT ?","É gratuito? E em que ele é diferente do ChatGPT?","¿Es gratis? ¿Y en qué se diferencia de ChatGPT?"],
  "09b487b2": ["<b>No, it isn’t free.</b> Claude Code works only with a paid Claude subscription — it won’t start on a free account.","<b>لا، ليس مجانيًا.</b> Claude Code يعمل فقط مع اشتراك Claude المدفوع — ولن يعمل على الحساب المجاني.","<b>Non, ce n'est pas gratuit.</b> Claude Code ne fonctionne qu'avec un abonnement Claude payant : avec un compte gratuit, il ne démarrera pas.","<b>Não, não é gratuito.</b> O Claude Code só funciona com uma assinatura paga do Claude — em uma conta gratuita ele não inicia.","<b>No, no es gratis.</b> Claude Code solo funciona con una suscripción de pago de Claude: con una cuenta gratuita no se iniciará."],
  "1f03e87d": ["<b>How it differs from a chat.</b> ChatGPT and the Claude chat answer you <b>in words</b>: you copy the code by hand. Claude Code creates and edits files on your computer by itself, runs commands and checks the result.","<b>الفرق عن الدردشة.</b> ChatGPT ودردشة Claude يجيبانك <b>بالكلمات</b>: وأنت تنسخ الكود بيدك. أما Claude Code فينشئ الملفات ويعدّلها بنفسه على كمبيوترك، ويشغّل الأوامر ويتحقق من النتيجة.","<b>La différence avec un chat.</b> ChatGPT et le chat Claude te répondent <b>avec des mots</b> : tu copies le code à la main. Claude Code crée et modifie lui-même les fichiers sur ton ordinateur, lance des commandes et vérifie le résultat.","<b>Diferença em relação ao chat.</b> O ChatGPT e o chat do Claude respondem <b>com palavras</b>: você copia o código à mão. O Claude Code cria e edita sozinho os arquivos no seu computador, executa comandos e confere o resultado.","<b>La diferencia con un chat.</b> ChatGPT y el chat de Claude te responden <b>con palabras</b>: el código lo copias tú a mano. Claude Code crea y modifica por sí solo los archivos en tu computadora, ejecuta comandos y comprueba el resultado."],
  "888e9c0a": ["People online recommend <code>npm install</code>, WSL or Linux inside Windows","على الإنترنت ينصحون بـ <code>npm install</code> أو WSL أو Linux داخل Windows","Sur Internet, on conseille <code>npm install</code>, WSL ou Linux dans Windows","Na internet recomendam <code>npm install</code>, WSL ou Linux dentro do Windows","En internet recomiendan <code>npm install</code>, WSL o Linux dentro de Windows"],
  "d2df28fc": ["Those are outdated instructions. The installer has already set up everything you need, in the right, modern way.","هذه تعليمات قديمة. برنامج التثبيت ثبّت بالفعل كل ما يلزم بالطريقة الحديثة الصحيحة.","Ce sont des instructions dépassées. L'installateur a déjà installé tout le nécessaire, avec la bonne méthode, la méthode actuelle.","Essas instruções estão desatualizadas. O instalador já instalou tudo o que é necessário, da forma correta e moderna.","Son instrucciones obsoletas. El instalador ya instaló todo lo necesario de la forma correcta y actual."],
  "38f78af3": ["<b>Don’t install anything extra from other people’s guides</b> — that is the easiest way to break a working setup. If something doesn’t work, start with <code>/doctor</code> and the other items in this section.","<b>لا تثبّت أي شيء إضافي اعتمادًا على شروحات الآخرين</b> — فهذه أسهل طريقة لإفساد تثبيت يعمل. إذا لم يعمل شيء ما فابدأ بـ <code>/doctor</code> وبالبنود الأخرى في هذا القسم.","<b>N'installe rien de plus en suivant les tutoriels des autres</b> : c'est le moyen le plus simple de casser une installation qui fonctionne. Si quelque chose ne marche pas, commence par <code>/doctor</code> et par les autres points de cette section.","<b>Não instale nada a mais seguindo guias de terceiros</b> — é o jeito mais fácil de quebrar uma instalação que funciona. Se algo não funcionar, comece pelo <code>/doctor</code> e pelos outros itens desta seção.","<b>No instales nada más siguiendo guías ajenas</b>: es la forma más fácil de romper una instalación que funciona. Si algo no funciona, empieza por <code>/doctor</code> y por los demás puntos de esta sección."],
  "554b731b": ["On the first launch of Claude Code everything is in English — what do I press?","عند التشغيل الأول لـ Claude Code كل شيء بالإنجليزية — ماذا أضغط؟","Au premier lancement de Claude Code, tout est en anglais — sur quoi appuyer ?","Na primeira execução do Claude Code, está tudo em inglês — o que apertar?","En el primer inicio de Claude Code todo está en inglés: ¿qué pulso?"],
  "3051e75e": ["These are the usual first-launch questions in the terminal. In short: the text style — any one, <kbd>Enter</kbd>; the login method — <b>1. Claude account with subscription</b>; “Security notes” — <kbd>Enter</kbd>; the question about the folder (<i>Do you trust the files in this folder?</i>) — <b>Yes, proceed</b>. For details with explanations, see the block <a href=\"#first-run\">“First launch of Claude Code: what you’ll see”</a> above.","هذه أسئلة التشغيل الأول المعتادة في الطرفية. باختصار: المظهر — أي خيار، <kbd>Enter</kbd>؛ طريقة تسجيل الدخول — <b>1. Claude account with subscription</b>؛ «Security notes» — <kbd>Enter</kbd>؛ السؤال عن المجلد (<i>Do you trust the files in this folder?</i>) — <b>Yes, proceed</b>. التفاصيل مع الشرح في قسم <a href=\"#first-run\">«التشغيل الأول لـ Claude Code: ماذا سترى»</a> أعلاه.","Ce sont les questions habituelles du premier lancement dans le terminal. En bref : apparence — n'importe laquelle, <kbd>Enter</kbd> ; mode de connexion — <b>1. Claude account with subscription</b> ; « Security notes » — <kbd>Enter</kbd> ; question sur le dossier (<i>Do you trust the files in this folder?</i>) — <b>Yes, proceed</b>. Tous les détails, avec des explications, sont dans le bloc <a href=\"#first-run\">« Premier lancement de Claude Code : ce que tu verras »</a> plus haut.","São as perguntas normais da primeira execução no terminal. Em resumo: o estilo visual — qualquer um, <kbd>Enter</kbd>; a forma de login — <b>1. Claude account with subscription</b>; “Security notes” — <kbd>Enter</kbd>; a pergunta sobre a pasta (<i>Do you trust the files in this folder?</i>) — <b>Yes, proceed</b>. Em detalhes, com explicações — no bloco <a href=\"#first-run\">“Primeira execução do Claude Code: o que você vai ver”</a>, acima.","Son las preguntas habituales del primer inicio en la terminal. En resumen: en el estilo visual, cualquiera y <kbd>Enter</kbd>; en el método de inicio de sesión, <b>1. Claude account with subscription</b>; en «Security notes», <kbd>Enter</kbd>; en la pregunta sobre la carpeta (<i>Do you trust the files in this folder?</i>), <b>Yes, proceed</b>. Los detalles, con explicaciones, están en el bloque <a href=\"#first-run\">«Primer inicio de Claude Code: qué verás»</a>, más arriba."],
  "3f116d6b": ["It says “API Error: 400 … We've updated our Consumer Terms”","تظهر رسالة «API Error: 400 … We've updated our Consumer Terms»","Il affiche « API Error: 400 … We've updated our Consumer Terms »","Aparece “API Error: 400 … We've updated our Consumer Terms”","Dice «API Error: 400 … We've updated our Consumer Terms»"],
  "376b5a08": ["You need to accept Anthropic’s updated terms. Open <a href=\"https://claude.ai\">claude.ai</a> in the browser under the same account, accept the terms when prompted — and <b>fully close and reopen Claude Code</b> (in VS Code, restart the panel or the window). Until you restart, the error stays.","يجب قبول شروط Anthropic المحدَّثة. افتح <a href=\"https://claude.ai\">claude.ai</a> في المتصفح بالحساب نفسه، واقبل الشروط عندما تُعرض عليك — ثم <b>أغلق Claude Code تمامًا وافتحه من جديد</b> (في VS Code — أعد تشغيل اللوحة أو النافذة). الخطأ يبقى إلى أن تعيد التشغيل.","Il faut accepter les conditions mises à jour d'Anthropic. Ouvre <a href=\"https://claude.ai\">claude.ai</a> dans le navigateur avec le même compte, accepte les conditions quand on te le propose, puis <b>ferme complètement Claude Code et rouvre-le</b> (dans VS Code : relance le panneau ou la fenêtre). Tant que tu ne l'as pas relancé, l'erreur reste.","É preciso aceitar os termos atualizados da Anthropic. Abra <a href=\"https://claude.ai\">claude.ai</a> no navegador com a mesma conta, aceite os termos quando forem apresentados — e <b>feche completamente e abra de novo o Claude Code</b> (no VS Code, reinicie o painel ou a janela). Enquanto você não reiniciar, o erro continua.","Hay que aceptar las condiciones actualizadas de Anthropic. Abre <a href=\"https://claude.ai\">claude.ai</a> en el navegador con la misma cuenta, acepta las condiciones cuando te lo pidan y <b>cierra Claude Code por completo y ábrelo de nuevo</b> (en VS Code, reinicia el panel o la ventana). Hasta que no lo reinicies, el error seguirá ahí."],
  "ccb21ca6": ["There are no skills or agents in the Claude app, on claude.ai or on the phone — is that how it should be?","المهارات والوكلاء غير موجودين في تطبيق Claude ولا على claude.ai ولا على الهاتف — هل هذا طبيعي؟","Pas de compétences ni d'agents dans l'application Claude, sur claude.ai ou sur le téléphone — est-ce normal ?","Não há skills nem agentes no aplicativo do Claude, no claude.ai nem no celular — é assim mesmo?","Las habilidades y los agentes no están en la aplicación de Claude, ni en claude.ai ni en el teléfono: ¿es normal?"],
  "915e0e2e": ["<b>Yes.</b> The skills, agents and commands from the installed config work only in <b>Claude Code</b>: in the panel with the ✳ icon in VS Code, or after the <code>claude</code> command in the terminal. They are not in the regular chat of the Claude app, on the claude.ai website or in the mobile app — those are different windows, and they don’t read the <code>.claude</code> folder.","<b>نعم.</b> المهارات والوكلاء والأوامر من الإعدادات المثبّتة تعمل فقط في <b>Claude Code</b>: في اللوحة ذات الأيقونة ✳ في VS Code أو بعد الأمر <code>claude</code> في الطرفية. في الدردشة العادية في تطبيق Claude، وعلى موقع claude.ai، وفي تطبيق الهاتف لا وجود لها — فهذه نوافذ أخرى ولا تقرأ المجلد <code>.claude</code>.","<b>Oui.</b> Les compétences, les agents et les commandes de la configuration installée ne fonctionnent que dans <b>Claude Code</b> : dans le panneau marqué de l'icône ✳ dans VS Code, ou après la commande <code>claude</code> dans le terminal. Dans le chat ordinaire de l'application Claude, sur le site claude.ai et dans l'application mobile, ils sont absents : ce sont d'autres fenêtres, elles ne lisent pas le dossier <code>.claude</code>.","<b>Sim.</b> As skills, os agentes e os comandos da configuração instalada só funcionam no <b>Claude Code</b>: no painel com o ícone ✳ no VS Code ou depois do comando <code>claude</code> no terminal. No chat comum do aplicativo do Claude, no site claude.ai e no aplicativo para celular eles não existem — são outras janelas, que não leem a pasta <code>.claude</code>.","<b>Sí.</b> Las habilidades, los agentes y los comandos de la configuración instalada solo funcionan en <b>Claude Code</b>: en el panel con el icono ✳ en VS Code o después del comando <code>claude</code> en la terminal. En el chat normal de la aplicación de Claude, en el sitio claude.ai y en la aplicación móvil no están: son otras ventanas y no leen la carpeta <code>.claude</code>."],
  "1b4a682e": ["Open Claude Code and just type your task — Claude will pick the right skill based on the meaning. What each one can do is described in the <code>CATALOG.md</code> file in the <code>.claude</code> folder (the “Show catalog” button on the installer’s final screen).","افتح Claude Code واكتب مهمتك ببساطة — وسيختار Claude المهارة المناسبة بحسب المعنى. ما تستطيعه كل مهارة مكتوب في الملف <code>CATALOG.md</code> في المجلد <code>.claude</code> (زر «عرض الكتالوج» في الشاشة الأخيرة لبرنامج التثبيت).","Ouvre Claude Code et écris simplement ta tâche : Claude choisira la bonne compétence d'après le sens. Ce que sait faire chacune est décrit dans le fichier <code>CATALOG.md</code> du dossier <code>.claude</code> (bouton « Afficher le catalogue » sur l'écran final de l'installateur).","Abra o Claude Code e simplesmente escreva a tarefa — o Claude escolhe a skill certa pelo sentido. O que cada uma faz está no arquivo <code>CATALOG.md</code>, na pasta <code>.claude</code> (botão “Mostrar catálogo” na tela final do instalador).","Abre Claude Code y simplemente escribe la tarea: Claude elegirá la habilidad adecuada según el sentido. Lo que sabe hacer cada una está en el archivo <code>CATALOG.md</code>, en la carpeta <code>.claude</code> (botón «Mostrar catálogo» en la pantalla final del instalador)."],
  "eb89749d": ["I already have Claude Code installed — what should I tick so nothing breaks?","Claude Code مثبّت عندي من قبل — ماذا أحدّد كي لا أُفسد شيئًا؟","J'ai déjà Claude Code — que cocher pour ne rien casser ?","Eu já tenho o Claude Code instalado — o que devo marcar para não quebrar nada?","Ya tengo Claude Code instalado: ¿qué marco para no romper nada?"],
  "d3a05a10": ["<b>Tick only “Config”.</b> The installer itself unticks whatever it has already found on your computer, and “Config” will add the missing rules, agents, commands and skills.","<b>حدّد «الإعدادات» فقط.</b> برنامج التثبيت يزيل بنفسه علامات التحديد عمّا وجده مثبّتًا على الكمبيوتر، أما «الإعدادات» فستضيف ما ينقص من القواعد والوكلاء والأوامر والمهارات.","<b>Coche uniquement « Configuration ».</b> L'installateur décoche lui-même ce qu'il a déjà trouvé sur l'ordinateur, et « Configuration » ajoutera les règles, les agents, les commandes et les compétences qui manquent.","<b>Marque apenas “Config”.</b> O instalador desmarca sozinho o que já encontrou no computador, e o “Config” acrescenta as regras, os agentes, os comandos e as skills que faltam.","<b>Marca solo «Configuración».</b> El instalador desmarca por sí solo lo que ya encontró en la computadora, y «Configuración» añadirá las reglas, los agentes, los comandos y las habilidades que falten."],
  "95c5e97b": ["What it does with your <code>.claude</code> folder: <b>first it saves a copy next to it</b> (<code>.claude.backup.&lt;date&gt;</code>; the last three are kept; files with keys are not included in the copy), then it adds <b>only the files you don’t have</b>. What already exists — your <code>settings.json</code>, <code>CLAUDE.md</code>, keys, memory, conversation history — it does not overwrite.","ما يفعله بمجلدك <code>.claude</code>: <b>يحفظ أولًا نسخة بجانبه</b> (<code>.claude.backup.&lt;date&gt;</code>، وتُحفظ آخر ثلاث نسخ؛ ملفات المفاتيح لا تدخل في النسخة)، ثم يضيف <b>فقط الملفات التي ليست عندك</b>. أما الموجود — ملفك <code>settings.json</code> و<code>CLAUDE.md</code> والمفاتيح والذاكرة وسجل المحادثات — فلا يستبدله.","Ce qu'il fait de ton dossier <code>.claude</code> : <b>il en enregistre d'abord une copie juste à côté</b> (<code>.claude.backup.&lt;date&gt;</code>, les trois dernières sont conservées ; les fichiers contenant des clés n'y sont pas inclus), puis il ajoute <b>uniquement les fichiers que tu n'as pas</b>. Ce qui existe déjà — ton <code>settings.json</code>, ton <code>CLAUDE.md</code>, tes clés, ta mémoire, l'historique de tes conversations — il ne l'écrase pas.","O que ele faz com a sua pasta <code>.claude</code>: <b>primeiro salva uma cópia ao lado</b> (<code>.claude.backup.&lt;data&gt;</code>; ficam guardadas as três últimas; os arquivos com chaves não entram na cópia), depois adiciona <b>somente os arquivos que você não tem</b>. O que já existe — o seu <code>settings.json</code>, o <code>CLAUDE.md</code>, as chaves, a memória, o histórico de conversas — ele não sobrescreve.","Qué hace con tu carpeta <code>.claude</code>: <b>primero guarda una copia al lado</b> (<code>.claude.backup.&lt;fecha&gt;</code>, se conservan las tres últimas; los archivos con claves no se incluyen en la copia) y después añade <b>solo los archivos que no tienes</b>. Lo que ya existe —tu <code>settings.json</code>, <code>CLAUDE.md</code>, las claves, la memoria y el historial de conversaciones— no lo sobrescribe."],
  "d0294f66": ["One clarification: the installer does not merge your <code>settings.json</code> with ours, so our default settings are not applied to it — your file stays. Only entries known to be broken (the ones that make Claude Code complain on every launch) are fixed in it; the rest is left untouched.","توضيح واحد: برنامج التثبيت لا يدمج ملفك <code>settings.json</code> مع ملفنا، ولذلك لا تُطبَّق عليه إعداداتنا الافتراضية — يبقى ملفك كما هو. تُصحَّح فيه فقط الإدخالات المعطوبة بشكل مؤكد (التي تجعل Claude Code يُظهر أخطاء عند كل تشغيل)، والباقي لا يُمَسّ.","Une précision : l'installateur ne fusionne pas ton <code>settings.json</code> avec le nôtre ; nos réglages par défaut ne s'y appliquent donc pas, et c'est ton fichier qui reste. Seules les entrées manifestement cassées y sont corrigées (celles qui font râler Claude Code à chaque lancement) ; le reste n'est pas touché.","Um detalhe: o instalador não mescla o seu <code>settings.json</code> com o nosso, por isso as nossas configurações padrão não são aplicadas a ele — fica o seu arquivo. Nele são corrigidas apenas as entradas sabidamente quebradas (as que fazem o Claude Code reclamar a cada inicialização); o resto não é alterado.","Una aclaración: el instalador no fusiona tu <code>settings.json</code> con el nuestro, por lo que nuestra configuración por defecto no se le aplica y se conserva tu archivo. En él solo se corrigen las entradas claramente dañadas (las que hacen que Claude Code se queje en cada inicio); lo demás no se toca."],
  "b095922a": ["If what you need is a clean install, on the selection screen “Config” has “Reinstall from scratch”: it will ask for confirmation.","تريد تثبيتًا نظيفًا تحديدًا؟ في شاشة الاختيار، بجانب «الإعدادات»، يوجد خيار «إعادة التثبيت من الصفر»: وسيطلب منك التأكيد.","Si tu veux vraiment une installation propre : sur l'écran de sélection, « Configuration » propose « Réinstallation propre », qui te demandera une confirmation.","Se você precisa mesmo de uma instalação limpa, na tela de seleção o “Config” tem “Reinstalar do zero”: essa opção pede confirmação.","Si lo que necesitas es una instalación limpia, en la pantalla de selección «Configuración» tiene la opción «Reinstalar desde cero», que te pedirá confirmación."],
  "41707041": ["The answer cut off midway — “Connection lost”","انقطع الرد في منتصفه — «Connection lost»","La réponse s'est interrompue en plein milieu — « Connection lost »","A resposta foi cortada no meio — “Connection lost”","La respuesta se cortó a la mitad: «Connection lost»"],
  "4f73495c": ["It’s a dropped connection, not a breakdown. Type <b>“continue”</b> — Claude will carry on from where it stopped. If the drops are frequent and you are in Russia, check that the VPN is on for the whole computer (TUN mode) and does not switch countries in the middle of your work. At the end, the installer checks the connection to Anthropic’s servers — see the line on the final screen.","هذا انقطاع في الاتصال، لا عطل. اكتب <b>«تابع»</b> — وسيكمل Claude من حيث توقف. إذا كانت الانقطاعات متكررة وأنت في روسيا — تأكد من أن VPN مفعّل على الكمبيوتر كله (وضع TUN) ولا يغيّر الدولة أثناء العمل. برنامج التثبيت يتحقق في النهاية من الاتصال بخوادم Anthropic — انظر السطر في الشاشة الأخيرة.","C'est une coupure de connexion, pas une panne. Écris <b>« continue »</b> : Claude reprendra là où il s'était arrêté. Si les coupures sont fréquentes et que tu es en Russie, vérifie que le VPN est activé sur tout l'ordinateur (mode TUN) et qu'il ne change pas de pays en plein travail. À la fin, l'installateur vérifie la connexion aux serveurs d'Anthropic : regarde la ligne correspondante sur l'écran final.","É uma queda de conexão, não um defeito. Escreva <b>“continue”</b> — o Claude continua de onde parou. Se as quedas são frequentes e você está na Rússia, verifique se a VPN está ligada para o computador inteiro (modo TUN) e não muda de país no meio do trabalho. No final, o instalador verifica a conexão com os servidores da Anthropic — veja a linha na tela final.","Es un corte de conexión, no una avería. Escribe <b>«continúa»</b> y Claude seguirá desde ese punto. Si los cortes son frecuentes y estás en Rusia, comprueba que la VPN esté activada para toda la computadora (modo TUN) y que no cambie de país en mitad del trabajo. Al final, el instalador comprueba la conexión con los servidores de Anthropic: mira la línea correspondiente en la pantalla final."],
  "d4049fc8": ["The file is named <code>.env.txt</code>, not <code>.env</code> · how to paste into the terminal · what to open <code>.py</code> with","اسم الملف <code>.env.txt</code> وليس <code>.env</code> · كيف تلصق في الطرفية · بماذا تفتح <code>.py</code>","Le fichier s'appelle <code>.env.txt</code> au lieu de <code>.env</code> · comment coller dans le terminal · avec quoi ouvrir un <code>.py</code>","O arquivo se chama <code>.env.txt</code>, e não <code>.env</code> · como colar no terminal · com o que abrir um <code>.py</code>","El archivo se llama <code>.env.txt</code> y no <code>.env</code> · cómo pegar en la terminal · con qué abrir un <code>.py</code>"],
  "d0b09a47": ["<b>Extensions are hidden.</b> By default Windows does not show the file extension, so “.env” easily turns into “.env.txt”. In File Explorer: the <b>View</b> tab → <b>Show</b> → <b>File name extensions</b>, then rename the file.","<b>الامتدادات مخفية.</b> Windows لا يُظهر امتداد الملف افتراضيًا، ولذلك يتحوّل «.env» بسهولة إلى «.env.txt». في مستكشف الملفات: علامة التبويب <b>عرض</b> → <b>إظهار</b> → <b>ملحقات أسماء الملفات</b>، ثم أعد تسمية الملف.","<b>Les extensions sont masquées.</b> Par défaut, Windows n'affiche pas l'extension des fichiers ; « .env » se transforme donc facilement en « .env.txt ». Dans l'Explorateur de fichiers : onglet <b>Affichage</b> → <b>Afficher</b> → <b>Extensions de noms de fichiers</b>, puis renomme le fichier.","<b>As extensões estão ocultas.</b> Por padrão, o Windows não mostra a extensão do arquivo, por isso “.env” vira facilmente “.env.txt”. No Explorador de Arquivos: guia <b>Exibir</b> → <b>Mostrar</b> → <b>Extensões de nomes de arquivos</b>; depois renomeie o arquivo.","<b>Las extensiones están ocultas.</b> Por defecto, Windows no muestra la extensión de los archivos, por eso «.env» se convierte fácilmente en «.env.txt». En el Explorador de archivos: pestaña <b>Ver</b> → <b>Mostrar</b> → <b>Extensiones de nombre de archivo</b>; después, cambia el nombre del archivo."],
  "2bbae515": ["<b>To paste into the terminal:</b> <kbd>Ctrl</kbd>+<kbd>V</kbd> (in PowerShell and in the VS Code terminal), and if that didn’t work, right-click the terminal window.","<b>اللصق في الطرفية:</b> <kbd>Ctrl</kbd>+<kbd>V</kbd> (في PowerShell وفي طرفية VS Code)، وإن لم ينفع — انقر بالزر الأيمن للفأرة على نافذة الطرفية.","<b>Coller dans le terminal :</b> <kbd>Ctrl</kbd>+<kbd>V</kbd> (dans PowerShell et dans le terminal de VS Code) ; si ça ne marche pas, clic droit dans la fenêtre du terminal.","<b>Colar no terminal:</b> <kbd>Ctrl</kbd>+<kbd>V</kbd> (no PowerShell e no terminal do VS Code) e, se não funcionar, clique com o botão direito do mouse na janela do terminal.","<b>Pegar en la terminal:</b> <kbd>Ctrl</kbd>+<kbd>V</kbd> (en PowerShell y en la terminal de VS Code); si no funcionó, haz clic derecho en la ventana de la terminal."],
  "6daed12b": ["<b>What to open <code>.py</code> with:</b> right-click the file → <b>Open with</b> → <b>Visual Studio Code</b>; you can also simply drag the file into the VS Code window.","<b>بماذا تفتح <code>.py</code>:</b> انقر بالزر الأيمن على الملف → <b>فتح باستخدام</b> → <b>Visual Studio Code</b>؛ ويمكنك ببساطة سحب الملف إلى نافذة VS Code.","<b>Avec quoi ouvrir un <code>.py</code> :</b> clic droit sur le fichier → <b>Ouvrir avec</b> → <b>Visual Studio Code</b> ; tu peux aussi simplement faire glisser le fichier dans la fenêtre de VS Code.","<b>Com o que abrir um <code>.py</code>:</b> clique com o botão direito no arquivo → <b>Abrir com</b> → <b>Visual Studio Code</b>; também dá para simplesmente arrastar o arquivo para a janela do VS Code.","<b>Con qué abrir un <code>.py</code>:</b> clic derecho sobre el archivo → <b>Abrir con</b> → <b>Visual Studio Code</b>; también puedes simplemente arrastrar el archivo a la ventana de VS Code."],
  "23d08318": ["Nothing helped","لم ينفع أي شيء","Rien n'a marché","Nada ajudou","Nada funcionó"],
  "ac80246c": ["Message the Academy’s support bot: <a href=\"https://t.me/vibecodeguidebot\">t.me/vibecodeguidebot</a> — we’ll help you sort it out. Or click the bot button on the installer’s final screen — it will guide you further.","اكتب إلى بوت الدعم في الأكاديمية: <a href=\"https://t.me/vibecodeguidebot\">t.me/vibecodeguidebot</a> — وسنساعدك على حل المشكلة. أو اضغط على زر البوت في الشاشة الأخيرة لبرنامج التثبيت — وسيرشدك إلى الخطوات التالية.","Écris au bot d'assistance de l'Académie : <a href=\"https://t.me/vibecodeguidebot\">t.me/vibecodeguidebot</a> — on t'aidera à y voir clair. Ou clique sur le bouton du bot sur l'écran final de l'installateur : il te guidera pour la suite.","Escreva para o bot de suporte da Academia: <a href=\"https://t.me/vibecodeguidebot\">t.me/vibecodeguidebot</a> — vamos ajudar você a resolver. Ou clique no botão do bot na tela final do instalador — ele guia você a partir daí.","Escribe al bot de soporte de la Academia, <a href=\"https://t.me/vibecodeguidebot\">t.me/vibecodeguidebot</a>: te ayudaremos a resolverlo. O haz clic en el botón del bot en la pantalla final del instalador: te guiará a partir de ahí."],
  "a09ffe53": ["Advanced: extra services, API key, voice input","للمتقدمين: خدمات إضافية، مفتاح API، الإدخال الصوتي","Avancé : services supplémentaires, clé API, saisie vocale","Avançado: serviços extras, chave de API, entrada por voz","Avanzado: servicios adicionales, clave de API, dictado por voz"],
  "3e2a03da": ["<b>Additional AI services</b> (images, video, voice-over, search) work with API keys. Enter them on the installer’s master screen (“Save keys”) or in the <code>.claude/.credentials.master.env</code> file in your home folder — one <code>KEY=value</code> per line. All of this is optional.","<b>خدمات الذكاء الاصطناعي الإضافية</b> (الصور، الفيديو، التعليق الصوتي، البحث) تعمل بمفاتيح API. أدخلها في الشاشة الرئيسية لبرنامج التثبيت («حفظ المفاتيح») أو في الملف <code>.claude/.credentials.master.env</code> في المجلد الرئيسي — كل <code>KEY=value</code> في سطر مستقل. كل هذا اختياري.","<b>Les services d'IA supplémentaires</b> (images, vidéo, voix off, recherche) fonctionnent avec des clés API. Saisis-les sur l'écran de l'installateur (« Enregistrer les clés ») ou dans le fichier <code>.claude/.credentials.master.env</code> de ton dossier personnel, à raison d'un <code>CLÉ=valeur</code> par ligne. Tout cela est facultatif.","<b>Serviços de IA adicionais</b> (imagens, vídeo, narração, busca) funcionam com chaves de API. Insira-as na tela mestra do instalador (“Salvar chaves”) ou no arquivo <code>.claude/.credentials.master.env</code>, na sua pasta pessoal — um <code>CHAVE=valor</code> por linha. Tudo isso é opcional.","<b>Los servicios de IA adicionales</b> (imágenes, video, locución, búsqueda) funcionan con claves de API. Escríbelas en la pantalla maestra del instalador («Guardar claves») o en el archivo <code>.claude/.credentials.master.env</code> de tu carpeta de usuario, una <code>CLAVE=valor</code> por línea. Todo es opcional."],
  "585a6320": ["<b>A Console account instead of a subscription.</b> At the login step, choose <b>“Anthropic Console”</b> and sign in with your Console account in the browser — this is pay-as-you-go billing, not a subscription. If you specifically need an API key, put it in the <code>ANTHROPIC_API_KEY</code> environment variable: Claude will ask for a one-time confirmation at launch.","<b>حساب Console بدلًا من الاشتراك.</b> في خطوة تسجيل الدخول اختر <b>«Anthropic Console»</b> وسجّل الدخول في المتصفح بحساب Console — وهذا دفع بحسب الاستخدام، لا اشتراك. إذا كنت تحتاج إلى مفتاح API تحديدًا — ضعه في متغيّر البيئة <code>ANTHROPIC_API_KEY</code>: وسيطلب Claude تأكيدًا لمرة واحدة عند التشغيل.","<b>Un compte Console à la place de l'abonnement.</b> À l'étape de connexion, choisis <b>« Anthropic Console »</b> et connecte-toi dans le navigateur avec ton compte Console : c'est un paiement à l'usage, pas un abonnement. Si tu as précisément besoin d'une clé API, inscris-la dans la variable d'environnement <code>ANTHROPIC_API_KEY</code> : Claude te demandera une confirmation unique au lancement.","<b>Conta do Console em vez de assinatura.</b> Na etapa de login, escolha <b>“Anthropic Console”</b> e entre no navegador com a conta do Console — é pagamento por uso, não assinatura. Se você precisa mesmo de uma chave de API, coloque-a na variável de ambiente <code>ANTHROPIC_API_KEY</code>: o Claude pede uma confirmação única ao iniciar.","<b>Cuenta de Console en lugar de suscripción.</b> En el paso de inicio de sesión, elige <b>«Anthropic Console»</b> e inicia sesión en el navegador con la cuenta de Console: es pago por uso, no una suscripción. Si lo que necesitas es una clave de API, defínela en la variable de entorno <code>ANTHROPIC_API_KEY</code>: Claude pedirá una confirmación única al iniciarse."],
  "c6e01c5e": ["<b>Voice input.</b> Install <a href=\"https://handy.computer/download\">Handy</a> — in any field, hold <kbd>Ctrl</kbd>+<kbd>Shift</kbd>+<kbd>Z</kbd>, speak, release: the text is inserted by itself. Describing a task by voice takes 10 seconds instead of 2 minutes of typing.","<b>الإدخال الصوتي.</b> ثبّت <a href=\"https://handy.computer/download\">Handy</a> — في أي حقل اضغط مطوّلًا <kbd>Ctrl</kbd>+<kbd>Shift</kbd>+<kbd>Z</kbd>، تكلّم، ثم أفلِت: سيُدرَج النص تلقائيًا. وصف المهمة بالصوت يستغرق 10 ثوانٍ بدلًا من دقيقتين من الكتابة.","<b>Saisie vocale.</b> Installe <a href=\"https://handy.computer/download\">Handy</a> — dans n'importe quel champ, maintiens <kbd>Ctrl</kbd>+<kbd>Shift</kbd>+<kbd>Z</kbd>, parle, relâche : le texte s'insère tout seul. Décrire une tâche à la voix, c'est 10 secondes au lieu de 2 minutes de frappe.","<b>Entrada por voz.</b> Instale o <a href=\"https://handy.computer/download\">Handy</a> — em qualquer campo, segure <kbd>Ctrl</kbd>+<kbd>Shift</kbd>+<kbd>Z</kbd>, fale e solte: o texto é inserido sozinho. Descrever a tarefa por voz leva 10 segundos, em vez de 2 minutos digitando.","<b>Dictado por voz.</b> Instala <a href=\"https://handy.computer/download\">Handy</a>. En cualquier campo, mantén pulsadas <kbd>Ctrl</kbd>+<kbd>Shift</kbd>+<kbd>Z</kbd>, habla y suelta: el texto se insertará solo. Describir una tarea con la voz lleva 10 segundos, en lugar de 2 minutos escribiendo."],
  "27a1f26f": ["<b>Your rules for Claude.</b> Claude reads the <code>CLAUDE.md</code> file in the project folder automatically — add “answer briefly”, “show the result in the browser”, and it will follow them in every conversation.","<b>قواعدك أنت لـ Claude.</b> الملف <code>CLAUDE.md</code> في مجلد المشروع يقرؤه Claude تلقائيًا — أضف إليه «أجب باختصار» و«اعرض النتيجة في المتصفح»، وسيلتزم بذلك في كل محادثة.","<b>Tes règles pour Claude.</b> Claude lit automatiquement le fichier <code>CLAUDE.md</code> du dossier du projet : ajoute-y « réponds brièvement », « montre le résultat dans le navigateur », et il s'y conformera à chaque conversation.","<b>Suas regras para o Claude.</b> O Claude lê automaticamente o arquivo <code>CLAUDE.md</code> da pasta do projeto — acrescente “responda de forma breve”, “mostre o resultado no navegador”, e ele vai obedecer em todas as conversas.","<b>Tus reglas para Claude.</b> Claude lee automáticamente el archivo <code>CLAUDE.md</code> de la carpeta del proyecto: añade «responde de forma breve», «muestra el resultado en el navegador», y te hará caso en cada conversación."],
  "d5dadb4c": ["What is now installed on your computer","ما المثبّت الآن على الكمبيوتر","Ce qui est maintenant installé sur ton ordinateur","O que está instalado agora no computador","Qué hay instalado ahora en la computadora"],
  "53227f8a": ["<b>VS Code</b> — a code editor; the Claude panel works inside it (Cursor is an optional alternative, if you chose it).","<b>VS Code</b> — محرر الكود؛ لوحة Claude تعمل داخله (Cursor بديل اختياري إن اخترته).","<b>VS Code</b> — l'éditeur de code ; le panneau Claude fonctionne à l'intérieur (Cursor est une alternative optionnelle, si tu l'as choisi).","<b>VS Code</b> — editor de código; o painel do Claude funciona dentro dele (o Cursor é uma alternativa opcional, se você o escolheu).","<b>VS Code</b>: el editor de código; el panel de Claude funciona dentro de él (Cursor es una alternativa opcional, si lo elegiste)."],
  "edf410b1": ["<b>Claude Code</b> — the AI agent itself: both the <code>claude</code> command in the terminal and the extension panel.","<b>Claude Code</b> — وكيل الذكاء الاصطناعي نفسه: الأمر <code>claude</code> في الطرفية، واللوحة التي تأتي كإضافة.","<b>Claude Code</b> — l'agent IA lui-même : à la fois la commande <code>claude</code> dans le terminal et le panneau sous forme d'extension.","<b>Claude Code</b> — o próprio agente de IA: tanto o comando <code>claude</code> no terminal quanto o painel da extensão.","<b>Claude Code</b>: el propio agente de IA; es tanto el comando <code>claude</code> en la terminal como la extensión con el panel."],
  "647af820": ["<b>Git</b> — keeps the versions of your projects (Claude uses it on its own).","<b>Git</b> — يحفظ نسخ مشاريعك (Claude يستخدمه بنفسه).","<b>Git</b> — conserve les versions de tes projets (Claude s'en sert tout seul).","<b>Git</b> — guarda as versões dos seus projetos (o Claude usa por conta própria).","<b>Git</b>: guarda las versiones de tus proyectos (Claude lo usa por su cuenta)."],
  "e26b8247": ["<b>The starter project</b> <code>HamidunStart</code> — with rules and prompts.","<b>مشروع البداية</b> <code>HamidunStart</code> — مع القواعد والطلبات الجاهزة.","<b>Le projet de démarrage</b> <code>HamidunStart</code> — avec des règles et des prompts.","<b>Projeto inicial</b> <code>HamidunStart</code> — com regras e prompts.","<b>Proyecto inicial</b> <code>HamidunStart</code>: con reglas y prompts."],
  "2a95e9bd": ["<b>Where everything is installed.</b> Programs and settings go on the drive where your profile is (on Windows, usually <b>C:</b>): you can’t choose another drive. The starter project and the course are in the <code>HamidunStart</code> and <code>HamidunCourse</code> folders in your home folder. But <b>you can keep your own projects anywhere</b> — on any drive: Claude Code works in the folder you opened.","<b>أين يُثبَّت كل شيء.</b> البرامج والإعدادات — على القرص الذي يوجد فيه ملف تعريف المستخدم (في Windows عادةً <b>C:</b>): لا يمكن اختيار قرص آخر. مشروع البداية والدورة التعليمية موجودان في المجلدين <code>HamidunStart</code> و<code>HamidunCourse</code> في المجلد الرئيسي. أما <b>مشاريعك أنت فيمكنك حفظها في أي مكان</b> — على أي قرص: Claude Code يعمل في المجلد الذي فتحته.","<b>Où tout est installé.</b> Les programmes et les réglages vont sur le disque où se trouve ton profil (sous Windows, en général <b>C:</b>) : impossible de choisir un autre disque. Le projet de démarrage et le cours se trouvent dans les dossiers <code>HamidunStart</code> et <code>HamidunCourse</code> de ton dossier personnel. Quant à <b>tes propres projets, tu peux les ranger où tu veux</b>, sur n'importe quel disque : Claude Code travaille dans le dossier que tu as ouvert.","<b>Onde tudo é instalado.</b> Os programas e as configurações vão para o disco onde está o seu perfil (no Windows, normalmente <b>C:</b>): não dá para escolher outro disco. O projeto inicial e o curso ficam nas pastas <code>HamidunStart</code> e <code>HamidunCourse</code>, na sua pasta pessoal. Já <b>os seus projetos podem ficar em qualquer lugar</b> — em qualquer disco: o Claude Code trabalha na pasta que você abriu.","<b>Dónde se instala todo.</b> Los programas y la configuración, en el disco donde está tu perfil (en Windows suele ser <b>C:</b>): no se puede elegir otro disco. El proyecto inicial y el curso están en las carpetas <code>HamidunStart</code> y <code>HamidunCourse</code>, dentro de tu carpeta de usuario. En cambio, <b>tus proyectos puedes guardarlos donde quieras</b>, en cualquier disco: Claude Code trabaja en la carpeta que abriste."],
  "8d4535b5": ["You don’t need to install anything else — everything is already in place, offline.","لا حاجة إلى تثبيت أي شيء إضافي — كل شيء موجود في مكانه بالفعل، دون اتصال بالإنترنت.","Rien à installer en plus : tout est déjà en place, hors ligne.","Não é preciso instalar mais nada — tudo já está no lugar, offline.","No hace falta instalar nada más: todo ya está en su sitio, sin conexión."],
  "b01997f8": ["📌 <b>This guide is saved on your desktop</b> — the file “What’s next — Hamidun”. Open it any time you forget something. If the file isn’t there, open the guide with the button on the installer’s final screen.","📌 <b>هذا الدليل محفوظ على سطح المكتب</b> — الملف «ماذا بعد — Hamidun». افتحه في أي وقت إذا نسيت شيئًا. إذا لم يكن الملف هناك — افتح الدليل بالزر الموجود في الشاشة الأخيرة لبرنامج التثبيت.","📌 <b>Ce guide est enregistré sur ton bureau</b> — fichier « Que faire ensuite — Hamidun ». Ouvre-le à tout moment si tu as oublié quelque chose. Si le fichier n'y est pas, ouvre le guide avec le bouton de l'écran final de l'installateur.","📌 <b>Este guia está salvo na área de trabalho</b> — o arquivo “Próximos passos — Hamidun”. Abra quando quiser, se esquecer alguma coisa. Se o arquivo não estiver lá, abra o guia pelo botão da tela final do instalador.","📌 <b>Esta guía está guardada en el escritorio</b>: es el archivo «Qué sigue — Hamidun». Ábrela en cualquier momento si se te olvida algo. Si el archivo no está ahí, abre la guía con el botón de la pantalla final del instalador."],
  "04e1f434": ["Jemal Hamidun’s Academy","أكاديمية Jemal Hamidun","Académie de Zhemal Hamidun","Academia de Jemal Hamidun","Academia de Jemal Hamidun"],
};
// HM-TRACKB:END
