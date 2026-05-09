// Lightweight i18n helper for vanilla HTML/JS pages.
// Dictionaries are inlined so pages stay synchronous-bootable with `<script defer>`.
// Public API attached to window.i18n: t, setLocale, getLocale, applyTranslations,
//   onLocaleChange, mountLocaleSwitcher.
// HTML attribute conventions:
//   data-i18n="key"                 → element.textContent
//   data-i18n-html="key"            → element.innerHTML (use sparingly)
//   data-i18n-placeholder="key"     → element.placeholder
//   data-i18n-title="key"           → element.title
//   data-i18n-aria-label="key"      → element.getAttribute('aria-label')
//   data-i18n-value="key"           → element.value (for buttons/inputs)
(function (global) {
  'use strict';

  const SUPPORTED = ['zh', 'en'];
  const STORAGE_KEY = 'sb.locale';

  const dictionaries = {
    zh: {},
    en: {}
  };

  function detectInitialLocale() {
    try {
      const stored = global.localStorage && global.localStorage.getItem(STORAGE_KEY);
      if (stored && SUPPORTED.includes(stored)) return stored;
    } catch (_) {}
    const nav = (global.navigator && (global.navigator.language || global.navigator.userLanguage)) || '';
    return /^zh\b/i.test(nav) ? 'zh' : 'en';
  }

  let currentLocale = detectInitialLocale();
  const listeners = new Set();

  function getLocale() {
    return currentLocale;
  }

  function setLocale(locale, options = {}) {
    if (!SUPPORTED.includes(locale)) return;
    if (locale === currentLocale && !options.force) return;
    currentLocale = locale;
    try {
      global.localStorage && global.localStorage.setItem(STORAGE_KEY, locale);
    } catch (_) {}
    if (typeof global.document !== 'undefined') {
      global.document.documentElement.setAttribute('lang', locale === 'zh' ? 'zh-CN' : 'en');
    }
    if (options.reload) {
      global.location.reload();
      return;
    }
    listeners.forEach((fn) => {
      try { fn(locale); } catch (e) { console.error('i18n listener error', e); }
    });
  }

  function onLocaleChange(fn) {
    listeners.add(fn);
    return () => listeners.delete(fn);
  }

  function registerLocale(locale, entries) {
    if (!SUPPORTED.includes(locale)) return;
    Object.assign(dictionaries[locale], entries || {});
  }

  function interpolate(str, vars) {
    if (!vars || typeof str !== 'string') return str;
    return str.replace(/\{(\w+)\}/g, (_, k) => (vars[k] !== undefined ? String(vars[k]) : ''));
  }

  function t(key, vars) {
    if (key == null) return '';
    const dictCur = dictionaries[currentLocale] || {};
    const dictFb = dictionaries.zh || {};
    let raw = dictCur[key];
    if (raw === undefined) raw = dictFb[key];
    if (raw === undefined) return key;
    return interpolate(raw, vars);
  }

  function applyAttr(root, dataAttr, setter) {
    const sel = `[${dataAttr}]`;
    const list = root.querySelectorAll(sel);
    list.forEach((el) => {
      const key = el.getAttribute(dataAttr);
      if (!key) return;
      setter(el, t(key));
    });
  }

  function applyTranslations(root) {
    if (!root) root = global.document;
    if (!root || !root.querySelectorAll) return;
    applyAttr(root, 'data-i18n', (el, v) => { el.textContent = v; });
    applyAttr(root, 'data-i18n-html', (el, v) => { el.innerHTML = v; });
    applyAttr(root, 'data-i18n-placeholder', (el, v) => { el.placeholder = v; });
    applyAttr(root, 'data-i18n-title', (el, v) => { el.title = v; });
    applyAttr(root, 'data-i18n-aria-label', (el, v) => { el.setAttribute('aria-label', v); });
    applyAttr(root, 'data-i18n-value', (el, v) => { el.value = v; });
  }

  function mountLocaleSwitcher(container, options = {}) {
    if (!container) return;
    const wrap = global.document.createElement('div');
    wrap.className = 'locale-switcher' + (options.className ? ' ' + options.className : '');
    wrap.setAttribute('role', 'group');
    wrap.setAttribute('aria-label', 'Language');

    const icon = global.document.createElement('span');
    icon.className = 'locale-switcher-icon';
    icon.setAttribute('aria-hidden', 'true');
    icon.innerHTML = '<svg viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round"><circle cx="8" cy="8" r="6.4"/><path d="M1.6 8h12.8"/><path d="M8 1.6c1.9 2 2.9 4.2 2.9 6.4S9.9 12.4 8 14.4"/><path d="M8 1.6C6.1 3.6 5.1 5.8 5.1 8s1 4.4 2.9 6.4"/></svg>';
    wrap.appendChild(icon);

    SUPPORTED.forEach((code) => {
      const btn = global.document.createElement('button');
      btn.type = 'button';
      btn.className = 'locale-switcher-btn' + (currentLocale === code ? ' is-active' : '');
      btn.textContent = code === 'zh' ? '中文' : 'EN';
      btn.dataset.locale = code;
      btn.setAttribute('aria-pressed', currentLocale === code ? 'true' : 'false');
      btn.addEventListener('click', () => {
        if (currentLocale !== code) setLocale(code, { reload: true });
      });
      wrap.appendChild(btn);
    });
    container.appendChild(wrap);
    return wrap;
  }

  // Auto-apply translations on DOMContentLoaded for static pages that opt in via data-i18n attributes.
  if (typeof global.document !== 'undefined') {
    const apply = () => {
      try {
        global.document.documentElement.setAttribute('lang', currentLocale === 'zh' ? 'zh-CN' : 'en');
        applyTranslations(global.document);
      } catch (_) {}
    };
    if (global.document.readyState === 'loading') {
      global.document.addEventListener('DOMContentLoaded', apply);
    } else {
      apply();
    }
  }

  global.i18n = {
    t,
    getLocale,
    setLocale,
    onLocaleChange,
    registerLocale,
    applyTranslations,
    mountLocaleSwitcher,
    SUPPORTED
  };
})(typeof window !== 'undefined' ? window : this);
