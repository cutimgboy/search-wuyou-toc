/* ───────────────────────────────────────────────────────────────────────────
 * search-boss · 寻源助手 — shared app interactions (app.js)
 *
 * Zero dependencies, vanilla JS. Loaded with `defer` by every page.
 * Responsibilities (small on purpose):
 *   1. Sidebar active highlight — driven by <body data-page="..."> matching a
 *      nav item's [data-nav] value. No router; each page sets its own data-page.
 *   2. Generic modal open/close — [data-open-modal="id"] opens, [data-close-modal]
 *      and overlay/Escape close. Focus is trapped and restored.
 *   3. Tabs / segmented helpers — click to toggle aria-selected / .is-active.
 *   4. Switch + checkbox keep native semantics; nothing to wire here.
 * ────────────────────────────────────────────────────────────────────────── */
(function () {
  "use strict";

  const ready = (fn) =>
    document.readyState === "loading"
      ? document.addEventListener("DOMContentLoaded", fn)
      : fn();

  /* ── 1. Sidebar active state ───────────────────────────────────────── */
  function syncNav() {
    const page = document.body.getAttribute("data-page");
    if (!page) return;
    document.querySelectorAll(".nav-item[data-nav]").forEach((el) => {
      const active = el.getAttribute("data-nav") === page;
      el.classList.toggle("is-active", active);
      if (active) el.setAttribute("aria-current", "page");
      else el.removeAttribute("aria-current");
    });
  }

  /* ── 2. Modal control ──────────────────────────────────────────────── */
  let lastFocused = null;

  function openModal(id) {
    const overlay = document.getElementById(id);
    if (!overlay) return;
    lastFocused = document.activeElement;
    overlay.hidden = false;
    overlay.setAttribute("aria-hidden", "false");
    const focusable = overlay.querySelector(
      'button, [href], input, select, textarea, [tabindex]:not([tabindex="-1"])'
    );
    if (focusable) focusable.focus();
    document.addEventListener("keydown", onModalKey);
  }

  function closeModal(overlay) {
    if (!overlay) return;
    overlay.hidden = true;
    overlay.setAttribute("aria-hidden", "true");
    document.removeEventListener("keydown", onModalKey);
    if (lastFocused && typeof lastFocused.focus === "function") lastFocused.focus();
    lastFocused = null;
  }

  function onModalKey(e) {
    const overlay = document.querySelector(".modal-overlay:not([hidden])");
    if (!overlay) return;
    if (e.key === "Escape") {
      e.preventDefault();
      closeModal(overlay);
      return;
    }
    if (e.key === "Tab") {
      // Simple focus trap within the open modal.
      const items = overlay.querySelectorAll(
        'button:not([disabled]), [href], input:not([disabled]), select, textarea, [tabindex]:not([tabindex="-1"])'
      );
      if (!items.length) return;
      const first = items[0];
      const last = items[items.length - 1];
      if (e.shiftKey && document.activeElement === first) {
        e.preventDefault();
        last.focus();
      } else if (!e.shiftKey && document.activeElement === last) {
        e.preventDefault();
        first.focus();
      }
    }
  }

  function wireModals() {
    document.addEventListener("click", (e) => {
      const opener = e.target.closest("[data-open-modal]");
      if (opener) {
        e.preventDefault();
        openModal(opener.getAttribute("data-open-modal"));
        return;
      }
      const closer = e.target.closest("[data-close-modal]");
      if (closer) {
        e.preventDefault();
        closeModal(closer.closest(".modal-overlay"));
        return;
      }
      // Click on overlay backdrop (outside the .modal) closes it.
      if (e.target.classList.contains("modal-overlay")) {
        closeModal(e.target);
      }
    });
  }

  /* ── 3. Tabs / segmented ───────────────────────────────────────────── */
  function wireTabs() {
    document.querySelectorAll('[role="tablist"], .tabs, .segmented').forEach((group) => {
      group.addEventListener("click", (e) => {
        const tab = e.target.closest('.tab, button, [role="tab"]');
        if (!tab || !group.contains(tab)) return;
        group.querySelectorAll(".tab, button, [role='tab']").forEach((t) => {
          const on = t === tab;
          t.classList.toggle("is-active", on);
          if (t.hasAttribute("aria-selected")) t.setAttribute("aria-selected", String(on));
        });
        // Optional panel switching via data-tab -> [data-panel]
        const key = tab.getAttribute("data-tab");
        if (key) {
          document.querySelectorAll("[data-panel]").forEach((p) => {
            p.hidden = p.getAttribute("data-panel") !== key;
          });
        }
      });
    });
  }

  /* ── 4. Count-up for stat numbers (respects reduced motion) ────────── */
  function wireCountUp() {
    const reduce = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    if (reduce) return;
    document.querySelectorAll("[data-count-to]").forEach((el) => {
      const target = parseFloat(el.getAttribute("data-count-to"));
      if (isNaN(target)) return;
      const dur = 650;
      const start = performance.now();
      const step = (now) => {
        const t = Math.min((now - start) / dur, 1);
        const eased = 1 - Math.pow(1 - t, 3); // ease-out cubic
        el.textContent = Math.round(target * eased).toLocaleString();
        if (t < 1) requestAnimationFrame(step);
        else el.textContent = target.toLocaleString();
      };
      requestAnimationFrame(step);
    });
  }

  ready(function () {
    syncNav();
    wireModals();
    wireTabs();
    wireCountUp();
  });

  // Expose a tiny API for pages that need imperative control.
  window.AppShell = { openModal, closeModal, syncNav };
})();
