'use strict';

/**
 * src/renderer/i18n-ui.js — DOM Localization Controller & Language Switcher
 * 
 * Manages UI localization, language switcher pills, and DOM translation updates
 * without duplicate element creation or layout flicker.
 */

(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
  } else {
    root.HMI18nUI = factory();
  }
})(typeof self !== 'undefined' ? self : this, function () {
  const i18n = (typeof window !== 'undefined' && window.HMI18n) || (typeof require === 'function' ? require('../i18n') : null);

  const LANG_LABELS = {
    ru: 'RU',
    en: 'EN',
    ar: 'العربية',
    fr: 'FR',
    pt: 'PT',
    es: 'ES'
  };

  /**
   * Mounts the Nomad zinc language switcher into container.
   * Ensures idempotency: re-mount cleans up prior buttons without duplicate nodes.
   */
  function mountLanguageSwitcher(container) {
    if (!container) return null;

    let wrap = container.querySelector('.lang-selector-wrap');
    if (!wrap) {
      wrap = document.createElement('div');
      wrap.className = 'lang-selector-wrap';
      container.appendChild(wrap);
    } else {
      wrap.innerHTML = '';
    }

    const current = i18n ? i18n.getLocale() : 'ru';
    const supported = i18n ? i18n.SUPPORTED_LOCALES : ['ru', 'en', 'ar', 'fr', 'pt', 'es'];

    supported.forEach((loc) => {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'lang-btn' + (loc === current ? ' active' : '');
      btn.dataset.locale = loc;
      btn.textContent = LANG_LABELS[loc] || loc.toUpperCase();
      btn.setAttribute('aria-label', `Switch language to ${LANG_LABELS[loc] || loc}`);

      btn.addEventListener('click', (e) => {
        e.preventDefault();
        // Через публичный объект, а не через локальную функцию: renderer оборачивает
        // HMI18nUI.setLanguage (перевод динамического DOM), и клик по кнопке обязан идти
        // тем же путём, что и программный вызов.
        api.setLanguage(loc);
      });

      wrap.appendChild(btn);
    });

    return wrap;
  }

  /**
   * Switches language, updates document direction (RTL/LTR), updates active pills,
   * and translates all annotated DOM elements.
   */
  function setLanguage(locale) {
    if (!i18n) return;
    const active = i18n.setLocale(locale);
    const dir = i18n.getDirection(active);

    if (typeof document !== 'undefined') {
      document.documentElement.lang = active;
      document.documentElement.dir = dir;

      // Update active state on switcher buttons
      const buttons = document.querySelectorAll('.lang-btn');
      buttons.forEach((btn) => {
        if (btn.dataset.locale === active) {
          btn.classList.add('active');
        } else {
          btn.classList.remove('active');
        }
      });

      // Localize DOM nodes
      localizeDOM(document.body);

      // Dispatch event for dynamic views (progress, copilot, etc.)
      window.dispatchEvent(new CustomEvent('locale-changed', {
        detail: { locale: active, direction: dir }
      }));
    }

    return active;
  }

  // Что localizeDOM записал в элемент в прошлый раз: элемент -> { key, text }.
  // Нужно, чтобы отличить «в элементе стоит строка каталога» от «приложение записало сюда
  // свой текст» (заголовок «Готово!» вместо «Устанавливаю…», «Удаляю…» на кнопке,
  // «Что скачается на мой ПК?» в лёгком издании). Второе затирать нельзя: раньше смена языка
  // возвращала на финишный экран «Устанавливаю…».
  const APPLIED = new WeakMap();

  function normText(s) {
    return String(s == null ? '' : s).replace(/\s+/g, ' ').trim();
  }

  // Исходные подписи статической разметки запоминаем сразу при загрузке скрипта (он стоит в
  // конце body, после всей разметки): с ними и сравнивается текст при первой смене языка.
  function rememberStaticTexts(rootElement) {
    if (!rootElement || typeof rootElement.querySelectorAll !== 'function') return;
    try {
      rootElement.querySelectorAll('[data-i18n]').forEach((el) => {
        if (APPLIED.has(el)) return;
        APPLIED.set(el, { key: el.getAttribute('data-i18n'), text: normText(el.textContent) });
      });
    } catch (e) { /* стенд без полноценного DOM — просто не запоминаем */ }
  }

  /**
   * True, если приложение само записало в элемент текст после прошлой локализации:
   * ключ тот же, а текст уже не тот, что ставил localizeDOM (или стоял в разметке).
   */
  function isDynamicOverride(el, key) {
    const prev = APPLIED.get(el);
    if (!prev || prev.key !== key) return false;
    const cur = normText(el.textContent);
    return cur !== '' && cur !== prev.text;
  }

  /**
   * Traverses DOM elements with data-i18n, data-i18n-html, or data-i18n-attr.
   */
  function localizeDOM(rootElement) {
    if (!rootElement || !i18n) return;

    // 1. Text content: data-i18n="key"
    const textNodes = rootElement.querySelectorAll('[data-i18n]');
    textNodes.forEach((el) => {
      const key = el.getAttribute('data-i18n');
      if (key) {
        // Динамическую подпись не трогаем — её переводит renderer (он знает, что это за текст).
        if (isDynamicOverride(el, key)) return;
        const text = i18n.t(key);
        el.textContent = text;
        APPLIED.set(el, { key, text: normText(text) });
      }
    });

    // 2. Trusted catalog markup: data-i18n-html="key" (parameters, if any, are escaped by tHtml)
    const htmlNodes = rootElement.querySelectorAll('[data-i18n-html]');
    htmlNodes.forEach((el) => {
      const key = el.getAttribute('data-i18n-html');
      if (key) {
        el.innerHTML = typeof i18n.tHtml === 'function' ? i18n.tHtml(key) : i18n.t(key);
      }
    });

    // 3. Attribute translations: data-i18n-attr="attrName:key"
    const attrNodes = rootElement.querySelectorAll('[data-i18n-attr]');
    attrNodes.forEach((el) => {
      const spec = el.getAttribute('data-i18n-attr');
      if (spec) {
        const pairs = spec.split(';');
        pairs.forEach((pair) => {
          const parts = pair.split(':');
          if (parts.length === 2) {
            const attr = parts[0].trim();
            const key = parts[1].trim();
            el.setAttribute(attr, i18n.t(key));
          }
        });
      }
    });
  }

  if (typeof document !== 'undefined' && document && document.body) rememberStaticTexts(document.body);

  const api = {
    mountLanguageSwitcher,
    setLanguage,
    localizeDOM,
    isDynamicOverride,
    LANG_LABELS
  };
  return api;
});
