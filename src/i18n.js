'use strict';

/**
 * src/i18n.js — Universal Internationalization & ICU Pluralization Engine
 * 
 * Supports 6 locales: Russian (ru), English (en), Arabic (ar), French (fr),
 * Portuguese (pt), and Spanish (es).
 * Exposes UMD module (Node.js CommonJS & browser window.HMI18n).
 */

(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
  } else {
    root.HMI18n = factory();
  }
})(typeof self !== 'undefined' ? self : this, function () {
  const SUPPORTED_LOCALES = ['ru', 'en', 'ar', 'fr', 'pt', 'es'];
  const RTL_LOCALES = ['ar'];
  const DEFAULT_LOCALE = 'ru';

  let currentLocale = DEFAULT_LOCALE;
  const catalogs = {};

  /**
   * HTML escaping helper. Used ONLY by tHtml() — the explicit path for strings that go into
   * innerHTML. Plain t() returns raw text: its callers either assign textContent or escape
   * the whole result themselves, so escaping parameters there produced visible `&amp;`.
   */
  function sanitize(str) {
    if (typeof str !== 'string') return String(str ?? '');
    return str
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  /**
   * Returns writing direction ('rtl' or 'ltr') for the specified locale.
   */
  function getDirection(locale) {
    const loc = (locale || currentLocale || '').trim().toLowerCase();
    return RTL_LOCALES.includes(loc) ? 'rtl' : 'ltr';
  }

  /**
   * Returns true if specified locale is right-to-left.
   */
  function isRtl(locale) {
    return getDirection(locale) === 'rtl';
  }

  /**
   * Loads a translation catalog for a given locale with fail-safe recovery.
   * Catches corrupted JSON strings safely without throwing (T2.10.1).
   */
  function loadCatalog(locale, data) {
    const loc = (locale || '').trim().toLowerCase();
    if (!SUPPORTED_LOCALES.includes(loc)) {
      return false;
    }

    try {
      if (typeof data === 'string') {
        catalogs[loc] = JSON.parse(data);
      } else if (data && typeof data === 'object') {
        catalogs[loc] = data;
      } else {
        catalogs[loc] = catalogs[loc] || {};
      }
      return true;
    } catch (e) {
      // Safe fallback on corrupted JSON syntax
      catalogs[loc] = catalogs[loc] || { fallback: true };
      return false;
    }
  }

  /**
   * Sets current active locale. Defaults to 'ru' if missing or unsupported.
   */
  function setLocale(loc) {
    const target = (loc || '').trim().toLowerCase();
    currentLocale = SUPPORTED_LOCALES.includes(target) ? target : DEFAULT_LOCALE;
    return currentLocale;
  }

  /**
   * Gets current active locale.
   */
  function getLocale() {
    return currentLocale;
  }

  /**
   * Internal helper to traverse nested object key paths (e.g. 'welcome.headline').
   */
  function getNested(obj, keyPath) {
    if (!obj || !keyPath || typeof keyPath !== 'string') return undefined;
    return keyPath.split('.').reduce((acc, part) => {
      return acc && acc[part] !== undefined ? acc[part] : undefined;
    }, obj);
  }

  /**
   * Resolves a key path to the raw catalog value.
   * Fallback chain: target locale -> 'en' -> 'ru' -> undefined.
   */
  function lookup(key, locale) {
    const loc = (locale || currentLocale || DEFAULT_LOCALE).trim().toLowerCase();
    let val = getNested(catalogs[loc], key);

    // Fallback to English
    if (val === undefined && loc !== 'en') {
      val = getNested(catalogs['en'], key);
    }

    // Fallback to Russian
    if (val === undefined && loc !== DEFAULT_LOCALE) {
      val = getNested(catalogs[DEFAULT_LOCALE], key);
    }

    return val;
  }

  /**
   * Substitutes {{name}} placeholders. `escape` decides whether parameter values are
   * HTML-escaped (tHtml) or inserted verbatim (t).
   */
  function interpolate(text, params, escape) {
    if (!params || typeof params !== 'object') return text;
    return text.replace(/\{\{(\w+)\}\}/g, (_, k) => {
      if (params[k] === undefined || params[k] === null) return '';
      return escape ? sanitize(params[k]) : String(params[k]);
    });
  }

  /**
   * Translates a key path into a localized PLAIN-TEXT string with parameter interpolation.
   * Parameters are inserted verbatim (no HTML escaping): the result is meant for textContent,
   * attributes set through the DOM API, or for a caller that escapes the whole string itself.
   * For strings that are assigned to innerHTML use tHtml().
   * Fallback chain: target locale -> 'en' -> 'ru' -> key.
   */
  function t(key, params, locale) {
    const val = lookup(key, locale);

    // Return key if not found in any catalog
    if (val === undefined) {
      return key;
    }

    return interpolate(String(val), params, false);
  }

  /**
   * Same as t(), but for catalog values that contain markup and are assigned to innerHTML:
   * the catalog string is trusted (it ships with the build), every interpolated parameter is
   * HTML-escaped.
   */
  function tHtml(key, params, locale) {
    const val = lookup(key, locale);

    if (val === undefined) {
      return sanitize(key);
    }

    return interpolate(String(val), params, true);
  }

  /**
   * True when the key resolves to a catalog value in the given (or current) locale chain.
   */
  function has(key, locale) {
    return lookup(key, locale) !== undefined;
  }

  // Preload bundled catalogs if running in Node.js environment
  if (typeof require === 'function' && typeof __dirname === 'string') {
    try {
      const fs = require('fs');
      const path = require('path');
      const localesDir = path.join(__dirname, 'locales');
      if (fs.existsSync(localesDir)) {
        for (const loc of SUPPORTED_LOCALES) {
          const filePath = path.join(localesDir, `${loc}.json`);
          if (fs.existsSync(filePath)) {
            try {
              const content = fs.readFileSync(filePath, 'utf8');
              loadCatalog(loc, content);
            } catch (err) { /* ignore */ }
          }
        }
      }
    } catch (e) { /* ignore in bundled/webpack environments */ }
  }

  return {
    SUPPORTED_LOCALES,
    RTL_LOCALES,
    DEFAULT_LOCALE,
    sanitize,
    getDirection,
    isRtl,
    loadCatalog,
    setLocale,
    getLocale,
    t,
    tHtml,
    has,
    catalogs
  };
});
