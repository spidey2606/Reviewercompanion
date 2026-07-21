// ==UserScript==
// @name         Review Companion
// @namespace    https://tampermonkey.net/review-companion
// @version      2.6.0
// @description  Step-by-step wizard for generating reviewer comments with source locks and custom reference links.
// @author       Piyush
// @match        http://*/*
// @match        https://*/*
// @match        https://de-pre-prod.amazon.com/*
// @match        https://it-pre-prod.amazon.com/*
// @match        https://fr-pre-prod.amazon.com/*
// @match        https://es-pre-prod.amazon.com/*
// @match        https://ca-pre-prod.amazon.com/*
// @match        https://mx-pre-prod.amazon.com/*
// @match        https://uk-pre-prod.amazon.com/*
// @match        https://in-pre-prod.amazon.com/*
// @grant        GM_getValue
// @grant        GM_setValue
// @grant        GM_addStyle
// @grant        GM_getTabs
// @grant        GM_saveTab
// @grant        GM_registerMenuCommand
// @run-at       document-idle
// ==/UserScript==

/* ============================================================================
 * READ ME FIRST
 * ----------------------------------------------------------------------------
 * 1. This script now runs on http(s)://* everywhere, because "show all open
 *    tabs" only works if every tab has a chance to check in (see limitation
 *    notes below). If your Tampermonkey install prompts you to confirm this
 *    broad match, that's expected and required for this feature.
 *
 * 2. Replace "YOUR-REVIEW-TOOL-DOMAIN" with your review tool's actual domain
 *    if you want to be extra sure the floating button targets it (the script
 *    also auto-detects the Reviewer comments textarea on any page, so this
 *    line is a belt-and-suspenders match, not strictly required).
 *
 * 3. HARD LIMITATION (still true, now for all tabs, not just Amazon ones):
 *    Tampermonkey userscripts have NO API to enumerate every open browser
 *    tab. What you get here is every tab THIS SCRIPT has run in and checked
 *    into shared storage (GM_saveTab / GM_getTabs), refreshed every few
 *    seconds and expired after a couple of minutes of silence. Tabs open
 *    before you installed/updated the script won't show up until refreshed.
 *    chrome://, PDFs, and other browser windows can never appear here.
 *
 * 4. CROSS-BROWSER: GM_getValue/GM_setValue/GM_getTabs/GM_saveTab are all
 *    Tampermonkey's own APIs (not raw browser APIs), so this script behaves
 *    identically on Chrome and Firefox with no code changes — just install
 *    Tampermonkey in both and the same check-in/pinning/recents data works
 *    the same way in each. Firefox may prompt you to allow the extension to
 *    "run on all sites," same as Chrome's broad @match warning.
 * ========================================================================= */

(function () {
  'use strict';
  // Prevent running inside iframes — only initialize in top-level window
  if (window.top !== window.self) return;

  // ---------------------------------------------------------------------
  // CONFIG
  // ---------------------------------------------------------------------
  const DEFAULTS = {
    recentLimit: 5
  };

  const HEARTBEAT_MS = 4000;
  const STALE_MS = 2 * 60 * 1000; // hide check-ins older than this

  // ---------------------------------------------------------------------
  // STORAGE HELPERS (GM_* for settings/recents, localStorage only for the
  // floating button position, per requirement)
  // ---------------------------------------------------------------------
  const Store = {
    getSettings() {
      const raw = GM_getValue('rc_settings', null);
      if (!raw) return { ...DEFAULTS };
      try {
        return { ...DEFAULTS, ...JSON.parse(raw) };
      } catch {
        return { ...DEFAULTS };
      }
    },
    setSettings(s) {
      GM_setValue('rc_settings', JSON.stringify(s));
    },
    getRecents() {
      const raw = GM_getValue('rc_recent', '[]');
      try {
        return JSON.parse(raw);
      } catch {
        return [];
      }
    },
    setRecents(arr) {
      GM_setValue('rc_recent', JSON.stringify(arr));
    },
    getLockedSource() {
      const source = GM_getValue('rc_locked_source', null);
      return source === 'GCS' || source === 'MCS' ? source : null;
    },
    setLockedSource(source) {
      GM_setValue('rc_locked_source', source === 'GCS' || source === 'MCS' ? source : null);
    }
  };

  // Kept as small wrappers so lock storage remains independent of rc_settings.
  function saveLockState(sourceType) {
    Store.setLockedSource(sourceType);
  }

  function loadLockState() {
    return Store.getLockedSource();
  }

  function getButtonPos() {
    try {
      const raw = localStorage.getItem('rc_button_pos');
      return raw ? JSON.parse(raw) : null;
    } catch {
      return null;
    }
  }
  function setButtonPos(pos) {
    localStorage.setItem('rc_button_pos', JSON.stringify(pos));
  }

  // ---------------------------------------------------------------------
  // URL HELPERS
  // ---------------------------------------------------------------------
  function getUrlTail(url) {
    try {
      const u = new URL(url);
      const nodeId = u.searchParams.get('nodeId');
      if (nodeId) return `nodeId=${nodeId}`;
      if (u.search) {
        const segs = u.pathname.split('/').filter(Boolean);
        const last = segs.length ? segs[segs.length - 1] : u.hostname;
        return `${last}${u.search}`.slice(0, 60);
      }
      const segs = u.pathname.split('/').filter(Boolean);
      return segs.length ? segs[segs.length - 1] : u.hostname;
    } catch {
      return url;
    }
  }

  function isGCS(url) {
    try {
      const parsed = new URL(url);
      return parsed.protocol === 'https:' && /^www\.amazon\./i.test(parsed.hostname);
    } catch {
      return false;
    }
  }

  function isMCS(url) {
    try {
      const parsed = new URL(url);
      return parsed.protocol === 'https:' && /^business\.amazon\./i.test(parsed.hostname);
    } catch {
      return false;
    }
  }

  function getSourceType(url) {
    if (isGCS(url)) return 'GCS';
    if (isMCS(url)) return 'MCS';
    return null;
  }

  function getExpectedSourceType() {
    return loadLockState() || state.sourceType;
  }

  function validateReference(url, isCustom = false) {
    const expected = getExpectedSourceType();
    const actual = getSourceType(url);
    return {
      valid: isCustom ? !!getValidHttpUrl(url) : !!expected && actual === expected,
      expected,
      actual
    };
  }

  function getValidHttpUrl(value) {
    try {
      const parsed = new URL(String(value || '').trim());
      return parsed.protocol === 'http:' || parsed.protocol === 'https:' ? parsed.href : null;
    } catch {
      return null;
    }
  }

  function mergeReferenceTabs(...groups) {
    const seen = new Set();
    return groups.flat().filter((item) => {
      if (!item || !item.url || seen.has(item.url)) return false;
      seen.add(item.url);
      return true;
    });
  }

  // ---------------------------------------------------------------------
  // CROSS-TAB PRESENCE (Tampermonkey's GM_saveTab / GM_getTabs)
  // This is the closest achievable substitute for "list all open tabs" —
  // see the limitation notes at the top of the file.
  // ---------------------------------------------------------------------
  function checkInTab() {
    const payload = {
      title: (document.title || location.hostname).trim(),
      url: location.href,
      urlTail: getUrlTail(location.href),
      ts: Date.now()
    };
    GM_saveTab(payload);
    const heartbeatId = setInterval(() => {
      payload.title = (document.title || location.hostname).trim();
      payload.ts = Date.now();
      GM_saveTab(payload);
    }, HEARTBEAT_MS);

    function saveNow() {
      payload.title = (document.title || location.hostname).trim();
      payload.ts = Date.now();
      GM_saveTab(payload);
    }
    // Immediately persist presence when visibility/focus/pageshow occur.
    window.addEventListener('visibilitychange', saveNow);
    window.addEventListener('focus', saveNow);
    window.addEventListener('pageshow', saveNow);

    // When this tab is closed (or navigates away), mark its check-in as
    // closed so other tabs stop showing it as an "open tab" immediately
    // instead of waiting up to STALE_MS for it to expire naturally.
    function markClosed() {
      clearInterval(heartbeatId);
      GM_saveTab({ ...payload, ts: 0, closed: true });
    }
    window.addEventListener('pagehide', markClosed);
    window.addEventListener('beforeunload', markClosed);
  }

  function fetchOpenTabs() {
    return new Promise((resolve) => {
      GM_getTabs((tabs) => {
        const now = Date.now();
        const list = Object.values(tabs || {})
          .filter((t) => t && t.url && !t.closed && (now - t.ts) < STALE_MS)
          .filter((t) => t.url !== location.href); // don't list the review tool tab itself
        resolve(list);
      });
    });
  }

  // ---------------------------------------------------------------------
  // REVIEWER COMMENTS TEXTAREA DETECTION
  // ---------------------------------------------------------------------
  function findReviewerTextarea() {
    let ta = document.querySelector(
      'textarea[placeholder*="comment" i], textarea[aria-label*="comment" i], textarea[name*="comment" i], textarea[id*="comment" i]'
    );
    if (ta) return ta;

    const candidates = Array.from(document.querySelectorAll('body *')).filter(
      (el) => el.children.length === 0 && /reviewer.?s?\s*comments?/i.test(el.textContent || '')
    );
    for (const label of candidates) {
      let container = label.closest('div, section, fieldset') || label.parentElement;
      for (let i = 0; i < 5 && container; i++) {
        const found = container.querySelector('textarea');
        if (found) return found;
        container = container.parentElement;
      }
    }
    return null;
  }

  // ---------------------------------------------------------------------
  // COMMENT TEMPLATES
  // ---------------------------------------------------------------------
  function buildComment(reviewType, sourceType, url) {
    const label = `${reviewType} + ${sourceType}`;
    const linkLine = `${sourceType} Link-\n${url}`;
    if (reviewType === 'Accurate') {
      return `${label}\n\n${linkLine}`;
    }
    return `${label}\n\n${linkLine}\n\nReason:`;
  }

  function insertIntoTextarea(text) {
    const ta = findReviewerTextarea();
    if (!ta) {
      alert('Review Companion: could not find the Reviewer comments textarea on this page.');
      return false;
    }
    ta.focus();
    const nativeSetter = Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, 'value').set;
    nativeSetter.call(ta, text);
    ta.dispatchEvent(new Event('input', { bubbles: true }));
    ta.dispatchEvent(new Event('change', { bubbles: true }));

    const reasonIdx = text.indexOf('Reason:');
    const caret = reasonIdx >= 0 ? reasonIdx + 'Reason:'.length : text.length;
    ta.setSelectionRange(caret, caret);
    return true;
  }

  // ---------------------------------------------------------------------
  // STYLES
  // ---------------------------------------------------------------------
  GM_addStyle(`
    .rc-btn {
      position: fixed;
      z-index: 2147483000;
      width: 56px;
      height: 56px;
      background: #ffd54f;
      color: #111;
      font: 800 20px/1 -apple-system, Segoe UI, Roboto, sans-serif;
      border-radius: 50%;
      border: 3px solid #111;
      cursor: grab;
      user-select: none;
      display: flex;
      align-items: center;
      justify-content: center;
      letter-spacing: -0.04em;
      transition: transform .12s ease;
    }
    .rc-btn:hover { transform: translate(-2px, -2px); }
    .rc-btn.dragging { cursor: grabbing; transform: scale(1.06); }
    .rc-btn.minimized { width: 34px; height: 34px; font-size: 10px; }
    .rc-btn.minimized:hover {}

    .rc-panel {
      position: fixed;
      z-index: 2147483001;
      width: 380px;
      max-height: 80vh;
      background: #1e1f22;
      color: #eaeaea;
      border-radius: 16px;
      box-shadow: 0 20px 50px rgba(0,0,0,.45);
      font: 13px/1.4 -apple-system, Segoe UI, Roboto, sans-serif;
      overflow: hidden;
      display: flex;
      flex-direction: column;
      animation: rc-pop .16s ease-out;
      resize: both;
      min-width: 320px;
      min-height: 260px;
    }
    /* prefers-color-scheme override removed to force consistent dark theme */
    @keyframes rc-pop { from { opacity:0; transform: scale(.94);} to {opacity:1; transform: scale(1);} }

    .rc-view { animation: rc-slide-in .18s ease-out; }
    .rc-view.rc-leave { animation: rc-slide-out .12s ease-in forwards; }
    @keyframes rc-slide-in { from { opacity:0; transform: translateX(14px);} to {opacity:1; transform: translateX(0);} }
    @keyframes rc-slide-out { from { opacity:1; transform: translateX(0);} to {opacity:0; transform: translateX(-14px);} }

    .rc-header {
      padding: 14px 16px;
      display: flex;
      align-items: center;
      justify-content: space-between;
      background: rgba(255,153,0,.12);
      border-bottom: 1px solid rgba(255,255,255,.08);
      font-weight: 700;
      gap: 8px;
    }
    .rc-header-title { display: flex; align-items: center; gap: 8px; overflow: hidden; }
    .rc-header button.rc-back {
      background: rgba(255,255,255,.08); border: none; color: inherit; cursor: pointer;
      border-radius: 8px; padding: 4px 8px; font-size: 13px;
    }
    .rc-header button.rc-back:hover { background: rgba(255,153,0,.25); }
    .rc-header-actions button { background: none; border: none; color: inherit; cursor: pointer; font-size: 15px; opacity: .7; }
    .rc-header-actions button:hover { opacity: 1; }

    .rc-body { padding: 12px 16px; overflow-y: auto; flex: 1; }

    .rc-big-choices { display: flex; flex-direction: column; gap: 10px; }
    .rc-big-choice {
      position: relative;
      display: flex; align-items: center; gap: 10px;
      padding: 14px 16px 14px 44px;
      border-radius: 12px;
      border: 1px solid rgba(255,255,255,.12);
      cursor: pointer;
      font-size: 14px;
      font-weight: 600;
      transition: all .12s ease;
      background: rgba(255,255,255,.03);
    }
    .rc-big-choice:hover { border-color: #ff9900; background: rgba(255,153,0,.08); transform: translateX(2px); }
    .rc-big-choice::before {
      content: '';
      position: absolute;
      left: 18px;
      top: 50%;
      transform: translateY(-50%);
      width: 14px; height: 14px; border-radius: 50%;
      border: 2px solid rgba(255,255,255,.18);
      background: transparent;
      transition: background .12s ease, border-color .12s ease, box-shadow .12s ease;
    }
    .rc-big-choice:hover::before, .rc-big-choice.active::before { background: #ff9900; border-color: #ff9900; box-shadow: 0 6px 14px rgba(255,153,0,.14); }
    .rc-source-choice { padding-right: 42px; }
    .rc-source-choice.rc-source-disabled { opacity: .48; color: #9a9a9a; cursor: not-allowed; }
    .rc-source-choice.rc-source-disabled:hover { border-color: rgba(255,255,255,.12); background: rgba(255,255,255,.03); transform: none; }
    .rc-source-choice.rc-source-disabled:hover::before { background: transparent; border-color: rgba(255,255,255,.18); box-shadow: none; }
    .rc-lock-control { position:absolute; right:11px; top:50%; transform:translateY(-50%) scale(1); border:0; border-radius:7px; background:rgba(255,255,255,.08); color:inherit; padding:5px 7px; cursor:pointer; line-height:1; transition:transform .15s ease, background .15s ease; }
    .rc-lock-control:hover { transform:translateY(-50%) scale(1.12); background:rgba(255,153,0,.2); }
    .rc-source-disabled .rc-lock-control { cursor:not-allowed; opacity:.55; }
    .rc-source-locked { color:#fff; }
    .rc-locked-indicator { margin-left:auto; font-size:11px; font-weight:700; color:#ffd54f; }
    .rc-hover-wrong-badge { display:inline-block; background:#7f1d1d; color:#fff; border-radius:999px; padding:3px 7px; font-size:11px; line-height:1.2; font-weight:700; white-space:nowrap; }
    .rc-hover-wrong-badge { position:absolute; right:42px; opacity:0; transform:translateY(-50%); top:50%; pointer-events:none; transition:opacity .15s ease; }
    .rc-source-disabled:hover .rc-hover-wrong-badge { opacity:1; }

    .rc-search {
      width: 100%;
      box-sizing: border-box;
      padding: 8px 10px;
      border-radius: 10px;
      border: 1px solid rgba(255,255,255,.15);
      background: rgba(255,255,255,.05);
      color: inherit;
      margin-bottom: 10px;
    }

    .rc-list { display: flex; flex-direction: column; gap: 6px; }
    .rc-list.rc-scroll { max-height: 200px; overflow-y: auto; }
    .rc-item {
      display: flex;
      justify-content: space-between;
      align-items: center;
      gap: 8px;
      padding: 8px 10px;
      border-radius: 10px;
      background: rgba(255,255,255,.04);
      cursor: pointer;
      border: 1px solid transparent;
    }
    .rc-item:hover { border-color: #ff9900; }
    .rc-item.rc-item-disabled { opacity:.48; cursor:not-allowed; transition:opacity .15s ease, border-color .12s ease; }
    .rc-item.rc-item-disabled:hover { border-color:transparent; opacity:.58; }
    .rc-item-text { overflow: hidden; }
    .rc-item-title { font-weight: 600; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
    .rc-item-disabled .rc-item-title { display:flex; align-items:center; gap:6px; }
    .rc-item-title-text { min-width:0; overflow:hidden; text-overflow:ellipsis; }
    .rc-item-meta { font-size: 11px; opacity: .6; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
    .rc-item-menu { position: relative; }
    .rc-item-menu button { background: none; border: none; color: inherit; cursor: pointer; opacity: .6; }
    .rc-item-menu-list {
      position: absolute; right: 0; top: 100%; background: #2a2b2f; border-radius: 8px;
      box-shadow: 0 8px 20px rgba(0,0,0,.4); overflow: hidden; z-index: 10; display: none;
    }
    .rc-item-menu-list.open { display: block; }
    .rc-item-menu-list div { padding: 8px 12px; white-space: nowrap; cursor: pointer; font-size: 12px; }
    .rc-item-menu-list div:hover { background: rgba(255,153,0,.2); }

    .rc-section-label { display:flex; justify-content: space-between; align-items:center; font-size: 11px; opacity: .6; margin: 4px 0 6px; text-transform: uppercase; letter-spacing: .04em; }
    .rc-clear-all { text-decoration: underline; cursor: pointer; text-transform: none; }
    .rc-empty { font-size: 12px; opacity: .55; padding: 8px 0 14px; }

    .rc-domain-badge { display:inline-block; background: rgba(255,255,255,.06); padding: 2px 6px; border-radius: 8px; font-size: 11px; margin-left:8px; opacity:.9; }
    .rc-item .rc-item-title mark, .rc-item .rc-item-meta mark { background: rgba(255,153,0,.25); color: inherit; padding: 0 2px; border-radius: 3px; }

    .rc-tooltip {
      position: fixed; z-index: 2147483999; padding: 6px 10px; background: rgba(0,0,0,.86); color: #fff; border-radius: 8px; font-size: 12px; pointer-events: none; opacity: 0; transition: opacity .16s ease;
    }
    .rc-success {
      position: absolute; left: 50%; top: 16px; transform: translateX(-50%); background: rgba(34,197,94,.95); color: #fff; padding: 8px 12px; border-radius: 8px; font-weight:700; z-index: 2147483002; opacity: 0; transition: opacity .12s ease;
    }
    .rc-success-global {
      position: fixed; left: 50%; bottom: 24px; transform: translateX(-50%); background: rgba(34,197,94,.95); color: #fff; padding: 10px 14px; border-radius: 10px; font-weight:700; z-index: 2147484000; opacity: 0; transition: opacity .12s ease;
    }

    .rc-footer {
      padding: 12px 16px;
      border-top: 1px solid rgba(255,255,255,.08);
      display: flex;
      gap: 8px;
    }
    .rc-secondary {
      background: rgba(255,255,255,.08);
      color: inherit;
      border: none;
      border-radius: 10px;
      padding: 10px 12px;
      cursor: pointer;
      flex: 1;
    }
    .rc-number-input { width: 60px; padding: 4px 6px; border-radius: 6px; border: 1px solid rgba(255,255,255,.15); background: rgba(255,255,255,.05); color: #ff9900; font: 700 13px/1 -apple-system, Segoe UI, Roboto, sans-serif; }
    .rc-primary { flex:1; background:#ff9900; color:#111; border:none; border-radius:10px; padding:10px; font-weight:700; cursor:pointer; }
    .rc-reference-actions { display:flex; align-items:center; gap:6px; }
    .rc-reference-action { background:rgba(255,255,255,.1); color:inherit; border:1px solid rgba(255,255,255,.12); border-radius:7px; padding:4px 8px; font:600 11px/1 -apple-system, Segoe UI, Roboto, sans-serif; cursor:pointer; transition:filter .15s ease, transform .15s ease, background .15s ease; }
    .rc-reference-action:hover { filter:brightness(1.18); transform:scale(1.06); background:rgba(255,153,0,.16); }
    .rc-reference-add { min-width:27px; padding:4px 7px; font-size:15px; line-height:.75; }
    .rc-modal-backdrop { position:fixed; inset:0; z-index:2147484001; display:flex; align-items:center; justify-content:center; background:rgba(0,0,0,.55); animation:rc-fade-in .15s ease-out; }
    .rc-modal { width:min(330px, calc(100vw - 32px)); background:#2a2b2f; color:#eaeaea; border:1px solid rgba(255,255,255,.12); border-radius:14px; box-shadow:0 20px 50px rgba(0,0,0,.5); padding:18px; animation:rc-modal-pop .17s ease-out; }
    @keyframes rc-fade-in { from { opacity:0; } to { opacity:1; } }
    @keyframes rc-modal-pop { from { opacity:0; transform:scale(.94); } to { opacity:1; transform:scale(1); } }
    .rc-modal h3 { margin:0 0 8px; font-size:16px; }
    .rc-modal p { margin:0 0 16px; line-height:1.45; }
    .rc-modal button { background:#ff9900; color:#111; border:0; border-radius:8px; padding:7px 12px; font-weight:700; cursor:pointer; }
    .rc-custom-link-form { display:flex; flex-direction:column; gap:10px; }
    .rc-custom-link-form label { font-size:12px; font-weight:700; }
    .rc-custom-link-form input { width:100%; box-sizing:border-box; padding:9px 10px; border-radius:8px; border:1px solid rgba(255,255,255,.15); background:rgba(255,255,255,.05); color:inherit; }
    .rc-modal-error { min-height:16px; color:#fca5a5; font-size:11px; }
    .rc-modal-actions { display:flex; justify-content:flex-end; gap:8px; margin-top:4px; }
    .rc-modal-actions .rc-secondary { flex:0; padding:7px 12px; }
  `);

  // ---------------------------------------------------------------------
  // WIZARD STATE
  // ---------------------------------------------------------------------
  const state = {
    step: 'reviewType', // 'reviewType' | 'sourceType' | 'reference' | 'settings'
    reviewType: null,
    sourceType: null
  };

  let panelEl = null;
  let btnEl = null;
  let tooltipEl = null;
  const tooltipBindings = [];
  let customReferenceLinks = [];
  let renderToken = 0;
  // If a companion extension posts a full tab list via window.postMessage,
  // we store it here and prefer it over GM_getTabs so already-open tabs
  // can appear immediately without requiring each tab to check in.
  let externalOpenTabs = null;

  function ensureTooltip() {
    if (!tooltipEl) {
      tooltipEl = document.createElement('div');
      tooltipEl.className = 'rc-tooltip';
      document.body.appendChild(tooltipEl);
      requestAnimationFrame(() => { tooltipEl.style.opacity = '1'; });
    }
  }

  function showTooltip(text, x, y) {
    ensureTooltip();
    tooltipEl.textContent = text;
    const pad = 8;
    const rect = tooltipEl.getBoundingClientRect();
    let left = x + 12;
    let top = y + 12;
    if (left + rect.width + pad > window.innerWidth) left = x - rect.width - 12;
    if (top + rect.height + pad > window.innerHeight) top = y - rect.height - 12;
    tooltipEl.style.left = left + 'px';
    tooltipEl.style.top = top + 'px';
    tooltipEl.style.opacity = '1';
  }

  function hideTooltip() {
    if (!tooltipEl) return;
    tooltipEl.style.opacity = '0';
  }

  function destroyTooltip() {
    if (!tooltipEl) return;
    tooltipEl.remove();
    tooltipEl = null;
  }

  function showGlobalSuccess(text) {
    try {
      const el = document.createElement('div');
      el.className = 'rc-success-global';
      el.textContent = text;
      document.body.appendChild(el);
      requestAnimationFrame(() => { el.style.opacity = '1'; });
      setTimeout(() => {
        el.style.opacity = '0';
        setTimeout(() => { if (el.parentElement) el.remove(); }, 120);
      }, 1000);
    } catch (e) { /* ignore */ }
  }

  function attachTooltip(el, getText) {
    const onEnter = (e) => { const text = typeof getText === 'function' ? getText() : getText; if (text) showTooltip(text, e.clientX, e.clientY); };
    const onMove = (e) => { if (tooltipEl) showTooltip(tooltipEl.textContent || '', e.clientX, e.clientY); };
    const onLeave = () => hideTooltip();
    el.addEventListener('mouseenter', onEnter);
    el.addEventListener('mousemove', onMove);
    el.addEventListener('mouseleave', onLeave);
    tooltipBindings.push({ el, onEnter, onMove, onLeave });
  }

  // Accept tab lists from a companion WebExtension.
  window.addEventListener('message', (e) => {
    try {
      const d = e.data;
      if (!d || d.type !== 'RC_TABS' || !Array.isArray(d.tabs)) return;
      externalOpenTabs = d.tabs.map((t) => ({ title: t.title || t.url || '', url: t.url || '', urlTail: getUrlTail(t.url || '') }));
      // if the panel is open on the reference step, refresh the view immediately
      if (panelEl && state.step === 'reference') {
        renderStep();
      }
    } catch (err) {
      // ignore
    }
  });

  function detachAllTooltips() {
    // remove bindings for elements inside the panel (temporary), keep global bindings like the floating button
    const keep = [];
    for (const b of tooltipBindings) {
      const isPanelBinding = !!panelEl && panelEl.contains(b.el);
      const isDetached = !document.documentElement.contains(b.el);
      if (isPanelBinding || isDetached) {
        b.el.removeEventListener('mouseenter', b.onEnter);
        b.el.removeEventListener('mousemove', b.onMove);
        b.el.removeEventListener('mouseleave', b.onLeave);
      } else {
        keep.push(b);
      }
    }
    tooltipBindings.length = 0;
    keep.forEach((k) => tooltipBindings.push(k));
    // destroy the tooltip element itself (singleton) — it will be recreated on demand
    destroyTooltip();
  }

  // ---------------------------------------------------------------------
  // FLOATING BUTTON
  // ---------------------------------------------------------------------
  function createButton() {
    if (btnEl) return; // singleton
    btnEl = document.createElement('div');
    btnEl.className = 'rc-btn';
    btnEl.textContent = 'RC';
    document.body.appendChild(btnEl);

    const saved = getButtonPos();
    if (saved) {
      btnEl.style.left = saved.left;
      btnEl.style.top = saved.top;
    } else {
      btnEl.style.right = '20px';
      btnEl.style.bottom = '90px';
    }

    makeDraggable(btnEl, (pos) => setButtonPos(pos));

    let didDrag = false;
    btnEl.addEventListener('pointerdown', () => (didDrag = false));
    btnEl.addEventListener('pointermove', (e) => {
      if (e.buttons === 1) didDrag = true;
    });
    btnEl.addEventListener('click', () => {
      if (!didDrag) togglePanel();
    });
  // no global tooltip for the floating button — tooltips appear only inside the panel
  }

  function makeDraggable(el, onDrop) {
    let dragging = false;
    let offsetX = 0, offsetY = 0;

    el.addEventListener('pointerdown', (e) => {
      dragging = true;
      el.classList.add('dragging');
      const rect = el.getBoundingClientRect();
      offsetX = e.clientX - rect.left;
      offsetY = e.clientY - rect.top;
      el.setPointerCapture(e.pointerId);
    });

    el.addEventListener('pointermove', (e) => {
      if (!dragging) return;
      const left = Math.min(window.innerWidth - el.offsetWidth - 4, Math.max(4, e.clientX - offsetX));
      const top = Math.min(window.innerHeight - el.offsetHeight - 4, Math.max(4, e.clientY - offsetY));
      el.style.left = left + 'px';
      el.style.top = top + 'px';
      el.style.right = 'auto';
      el.style.bottom = 'auto';
    });

    el.addEventListener('pointerup', () => {
      if (!dragging) return;
      dragging = false;
      el.classList.remove('dragging');
      onDrop({ left: el.style.left, top: el.style.top });
    });
  }

  // ---------------------------------------------------------------------
  // PANEL SHELL
  // ---------------------------------------------------------------------
  function togglePanel() {
    if (panelEl) closePanel(); else openPanel();
  }

  function closePanel() {
    if (panelEl) {
      // Remove panel-scoped tooltip listeners while their elements are still reachable.
      detachAllTooltips();
      // close any open ⋮ menus inside the panel
      panelEl.querySelectorAll('.rc-item-menu-list.open').forEach((m) => m.classList.remove('open'));
      panelEl.remove();
      panelEl = null;
    } else {
      destroyTooltip();
    }
    document.querySelectorAll('.rc-modal-backdrop[data-rc-modal="true"]').forEach((modal) => modal.remove());
    customReferenceLinks = [];
    document.removeEventListener('keydown', escListener);
  }

  function escListener(e) {
    if (e.key === 'Escape') closePanel();
  }

  function openPanel() {
    if (panelEl) return; // prevent duplicate panels
    panelEl = document.createElement('div');
    panelEl.className = 'rc-panel';

    const btnRect = btnEl.getBoundingClientRect();
    let left = btnRect.left - 390;
    if (left < 8) left = btnRect.right + 12;
    if (left + 380 > window.innerWidth) left = window.innerWidth - 396;
    let top = Math.min(window.innerHeight - 420, Math.max(8, btnRect.top - 100));
    panelEl.style.left = left + 'px';
    panelEl.style.top = top + 'px';

    document.body.appendChild(panelEl);
    document.addEventListener('keydown', escListener);

    state.step = 'reviewType';
    state.sourceType = loadLockState();
    renderStep();
  }

  // Renders whichever step is in state.step, with a small slide transition.
  function renderStep() {
    const targetPanel = panelEl;
    if (!targetPanel) return;
    const token = ++renderToken;
    const body = document.createElement('div');
    body.className = 'rc-view';

    switch (state.step) {
      case 'reviewType': renderReviewTypeStep(body); break;
      case 'sourceType': renderSourceTypeStep(body); break;
      case 'reference': renderReferenceStep(body); break;
      case 'settings': renderSettingsStep(body); break;
    }

    const existing = targetPanel.querySelector('.rc-view');
    if (existing) {
      existing.classList.add('rc-leave');
      setTimeout(() => {
        if (panelEl !== targetPanel || token !== renderToken) return;
        existing.remove();
        detachAllTooltips();
        targetPanel.appendChild(body);
      }, 100);
    } else {
      targetPanel.appendChild(body);
    }
  }

  function headerHtml(title, showBack) {
    return `
      <div class="rc-header">
        <div class="rc-header-title">
          ${showBack ? '<button class="rc-back" data-act="back">← Back</button>' : ''}
          <span>${title}</span>
        </div>
        <div class="rc-header-actions">
          ${state.step !== 'settings' ? '<button data-act="settings">⚙️</button>' : ''}
          <button data-act="close">✕</button>
        </div>
      </div>
    `;
  }

  function wireCommonHeaderEvents(root, onBack) {
    const closeBtn = root.querySelector('[data-act="close"]');
    if (closeBtn) closeBtn.addEventListener('click', closePanel);
    const settingsBtn = root.querySelector('[data-act="settings"]');
    if (settingsBtn) settingsBtn.addEventListener('click', () => { state.step = 'settings'; renderStep(); });
    const backBtn = root.querySelector('[data-act="back"]');
    if (backBtn) backBtn.addEventListener('click', onBack);
  }

  // ---------------------------------------------------------------------
  // STEP 1 — Review Type
  // ---------------------------------------------------------------------
  function renderReviewTypeStep(root) {
    root.innerHTML = `
      ${headerHtml('📝 Reviewer Companion', false)}
      <div class="rc-body">
        <div class="rc-big-choices">
          <div class="rc-big-choice" data-value="Accurate">✅ Accurate</div>
          <div class="rc-big-choice" data-value="Inaccurate">❌ Inaccurate</div>
          <div class="rc-big-choice" data-value="Partially Accurate">🟡 Partially Accurate</div>
        </div>
      </div>
    `;
    wireCommonHeaderEvents(root, null);
    root.querySelectorAll('.rc-big-choice').forEach((el) => {
      el.addEventListener('click', () => {
        state.reviewType = el.dataset.value;
        state.step = 'sourceType';
        renderStep();
      });
    });
  }

  // ---------------------------------------------------------------------
  // STEP 2 — Source Type
  // ---------------------------------------------------------------------
  function renderSourceTypeStep(root) {
    const lockedSource = loadLockState();
    const sourceTypes = ['GCS', 'MCS'];
    if (lockedSource) sourceTypes.sort((a, b) => (a === lockedSource ? -1 : b === lockedSource ? 1 : 0));

    root.innerHTML = `
      ${headerHtml('Choose Source Type', true)}
      <div class="rc-body">
        <div class="rc-big-choices">
          ${sourceTypes.map((source) => {
            const isLocked = source === lockedSource;
            const isDisabled = !!lockedSource && !isLocked;
            return `<div class="rc-big-choice rc-source-choice${isLocked ? ' rc-source-locked active' : ''}${isDisabled ? ' rc-source-disabled' : ''}" data-value="${source}" aria-disabled="${isDisabled}">
              <span>${source}</span>
              ${isLocked ? '<span class="rc-locked-indicator">Locked</span>' : ''}
              ${isDisabled ? '<span class="rc-hover-wrong-badge">🚫 Wrong Type</span>' : ''}
              <button class="rc-lock-control" type="button" data-lock-source="${source}" aria-label="${isLocked ? `Unlock ${source}` : `Lock ${source}`}"${isDisabled ? ' disabled' : ''}>${isLocked || isDisabled ? '🔒' : '🔓'}</button>
            </div>`;
          }).join('')}
        </div>
      </div>
    `;
    wireCommonHeaderEvents(root, () => { state.step = 'reviewType'; renderStep(); });
    root.querySelectorAll('.rc-lock-control').forEach((control) => {
      control.addEventListener('click', (event) => {
        event.stopPropagation();
        const source = control.dataset.lockSource;
        const currentLock = loadLockState();
        if (currentLock && currentLock !== source) return;
        saveLockState(currentLock === source ? null : source);
        state.sourceType = currentLock === source ? null : source;
        // Locking changes only this choice view; it must not trigger a wizard transition.
        renderSourceTypeStep(root);
      });
    });
    root.querySelectorAll('.rc-big-choice').forEach((el) => {
      el.addEventListener('click', () => {
        if (el.getAttribute('aria-disabled') === 'true') return;
        state.sourceType = el.dataset.value;
        state.step = 'reference';
        renderStep();
      });
    });
  }

  // ---------------------------------------------------------------------
  // STEP 3 — Reference Link
  // ---------------------------------------------------------------------
  async function renderReferenceStep(root) {
    const settings = Store.getSettings();
    const detectedTabs = externalOpenTabs ? externalOpenTabs.slice() : await fetchOpenTabs();
    function filterRecentsToOpenTabs(tabs) {
      const openUrlSet = new Set(tabs.map((t) => t.url));
      return Store.getRecents().filter((item) => {
        if (!validateReference(item.url, item.custom).valid) return false;
        // Non-custom recents are only relevant while their source tab is
        // still open — once that tab is closed, drop it from Recently Used.
        // Custom links aren't tied to any tab, so they're exempt.
        if (!item.custom && !openUrlSet.has(item.url)) return false;
        return true;
      });
    }
    let recents = filterRecentsToOpenTabs(detectedTabs);
    let openTabs = mergeReferenceTabs(customReferenceLinks, detectedTabs);

    root.innerHTML = `
      ${headerHtml('Pick a Reference Tab', true)}
      <div class="rc-body">
        <div class="rc-section-label">
          <span>⭐ Recently Used</span>
          ${recents.length ? '<span class="rc-clear-all" id="rc-clear-recents">Clear All</span>' : ''}
        </div>
        <div class="rc-list" id="rc-recent-list"></div>

        <input class="rc-search" type="text" placeholder="Search by title, URL, or ending path..." id="rc-search-input" />

          <div class="rc-section-label">
            <span>Open Tabs (<span id="rc-open-count">${openTabs.length}</span>)</span>
            <div class="rc-reference-actions">
              <button class="rc-reference-action rc-reference-add" id="rc-add-custom-link" type="button" aria-label="Add Custom Link">+</button>
              <button class="rc-reference-action" id="rc-refresh-open" type="button">Refresh</button>
            </div>
          </div>
          <div class="rc-list rc-scroll" id="rc-open-list"></div>
      </div>
    `;

    wireCommonHeaderEvents(root, () => { state.step = 'sourceType'; renderStep(); });

    const clearBtn = root.querySelector('#rc-clear-recents');
    if (clearBtn) clearBtn.addEventListener('click', () => { Store.setRecents([]); renderStep(); });

    function draw(filterQuery) {
      const q = (filterQuery || '').toLowerCase();
      const matches = (t) =>
        (t.title || '').toLowerCase().includes(q) ||
        (t.url || '').toLowerCase().includes(q) ||
        (t.urlTail || '').toLowerCase().includes(q);

        renderTabList(root, 'rc-recent-list', q ? recents.filter(matches) : recents, true, recents, openTabs, settings, q);
        renderTabList(root, 'rc-open-list', q ? openTabs.filter(matches) : openTabs, false, recents, openTabs, settings, q);
    }

    draw('');

    root.querySelector('#rc-search-input').addEventListener('input', (e) => draw(e.target.value.trim()));
    const addCustomBtn = root.querySelector('#rc-add-custom-link');
    if (addCustomBtn) {
      attachTooltip(addCustomBtn, 'Add Custom Link');
      addCustomBtn.addEventListener('click', () => {
        showCustomReferenceModal((url) => {
          if (openTabs.some((item) => item.url === url)) return false;
          const customLink = { title: 'Custom Reference', url, urlTail: getUrlTail(url), custom: true };
          customReferenceLinks.unshift(customLink);
          openTabs.unshift(customLink);
          root.querySelector('#rc-search-input').value = '';
          const count = root.querySelector('#rc-open-count'); if (count) count.textContent = String(openTabs.length);
          draw('');
          return true;
        });
      });
    }
      const refreshBtn = root.querySelector('#rc-refresh-open');
      if (refreshBtn) {
        refreshBtn.addEventListener('click', async () => {
          const detected = externalOpenTabs ? externalOpenTabs.slice() : await fetchOpenTabs();
          const newTabs = mergeReferenceTabs(customReferenceLinks, detected);
          openTabs.length = 0; newTabs.forEach((t) => openTabs.push(t));
          const newRecents = filterRecentsToOpenTabs(detected);
          recents.length = 0; newRecents.forEach((r) => recents.push(r));
          const cnt = root.querySelector('#rc-open-count'); if (cnt) cnt.textContent = String(openTabs.length);
          draw(root.querySelector('#rc-search-input').value.trim());
        });
      }
  }

  function showCustomReferenceModal(onAdd) {
    if (document.querySelector('.rc-custom-link-modal')) return;

    const backdrop = document.createElement('div');
    backdrop.className = 'rc-modal-backdrop';
    backdrop.dataset.rcModal = 'true';
    const modal = document.createElement('div');
    modal.className = 'rc-modal rc-custom-link-modal';
    const title = document.createElement('h3');
    title.textContent = 'Add Custom Reference';
    const form = document.createElement('form');
    form.className = 'rc-custom-link-form';
    form.noValidate = true;
    const label = document.createElement('label');
    label.htmlFor = 'rc-custom-reference-url';
    label.textContent = 'Reference URL';
    const input = document.createElement('input');
    input.id = 'rc-custom-reference-url';
    input.type = 'url';
    input.placeholder = 'https://example.com/...';
    input.autocomplete = 'off';
    const error = document.createElement('div');
    error.className = 'rc-modal-error';
    error.setAttribute('aria-live', 'polite');
    const actions = document.createElement('div');
    actions.className = 'rc-modal-actions';
    const cancel = document.createElement('button');
    cancel.type = 'button';
    cancel.className = 'rc-secondary';
    cancel.textContent = 'Cancel';
    const add = document.createElement('button');
    add.type = 'submit';
    add.textContent = 'Add';
    const dismiss = () => backdrop.remove();

    cancel.addEventListener('click', dismiss);
    backdrop.addEventListener('click', (event) => { if (event.target === backdrop) dismiss(); });
    form.addEventListener('submit', (event) => {
      event.preventDefault();
      const url = getValidHttpUrl(input.value);
      if (!url) {
        error.textContent = input.value.trim()
          ? 'Enter a valid http:// or https:// URL.'
          : 'Reference URL is required.';
        input.focus();
        return;
      }
      if (!onAdd(url)) {
        error.textContent = 'This link is already in the current list.';
        return;
      }
      dismiss();
    });

    actions.append(cancel, add);
    form.append(label, input, error, actions);
    modal.append(title, form);
    backdrop.appendChild(modal);
    document.body.appendChild(backdrop);
    requestAnimationFrame(() => input.focus());
  }

  function renderTabList(root, containerId, items, isRecent, recents, openTabs, settings, q) {
    const el = root.querySelector('#' + containerId);
    if (!items.length) {
      el.innerHTML = `<div class="rc-empty">${isRecent ? 'No recently used links yet.' : 'No open tabs detected yet. If you just opened one, give it a few seconds to check in.'}</div>`;
      return;
    }
    el.innerHTML = '';

    function highlight(text, q) {
      if (!q) return escapeHtml(text || '');
      try {
        const re = new RegExp(q.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'ig');
        return escapeHtml(text || '').replace(re, (m) => `<mark>${escapeHtml(m)}</mark>`);
      } catch {
        return escapeHtml(text || '');
      }
    }

    items.forEach((item, idx) => {
      const referenceValidation = validateReference(item.url, item.custom);
      const itemEl = document.createElement('div');
      itemEl.className = `rc-item${referenceValidation.valid ? '' : ' rc-item-disabled'}`;
      itemEl.dataset.idx = String(idx);
      itemEl.dataset.list = isRecent ? 'recent' : 'open';
      itemEl.setAttribute('aria-disabled', String(!referenceValidation.valid));

      const textWrap = document.createElement('div');
      textWrap.className = 'rc-item-text';

      const title = document.createElement('div');
      title.className = 'rc-item-title';
      const titleText = document.createElement('span');
      titleText.className = 'rc-item-title-text';
      titleText.innerHTML = `${isRecent && item.pinned ? '📌 ' : ''}📄 ${highlight(item.title || item.url, q)}`;
      title.appendChild(titleText);

      const meta = document.createElement('div');
      meta.className = 'rc-item-meta';
      meta.innerHTML = highlight(item.urlTail || '', q);

      const domain = document.createElement('span');
      domain.className = 'rc-domain-badge';
      try { domain.textContent = new URL(item.url).hostname; } catch { domain.textContent = ''; }

      title.appendChild(domain);
      textWrap.appendChild(title);
      textWrap.appendChild(meta);
      itemEl.appendChild(textWrap);

      if (isRecent || item.custom) {
        const menuWrap = document.createElement('div');
        menuWrap.className = 'rc-item-menu';
        const btn = document.createElement('button');
        btn.className = 'rc-menu-btn';
        btn.textContent = '⋮';
        btn.dataset.idx = String(idx);
        const menuList = document.createElement('div');
        menuList.className = 'rc-item-menu-list';
        menuList.dataset.menu = String(idx);
        const pinAct = document.createElement('div');
        pinAct.dataset.act = 'toggle-pin';
        pinAct.dataset.idx = String(idx);
        const savedItem = Store.getRecents().find((recent) => recent.url === item.url);
        pinAct.textContent = (isRecent ? item.pinned : savedItem && savedItem.pinned) ? 'Unpin' : 'Pin';
        const remAct = document.createElement('div');
        remAct.dataset.act = 'remove-recent';
        remAct.dataset.idx = String(idx);
        remAct.textContent = isRecent ? 'Remove from Recent' : 'Remove Custom Link';
        menuList.appendChild(pinAct);
        menuList.appendChild(remAct);
        menuWrap.appendChild(btn);
        menuWrap.appendChild(menuList);
        itemEl.appendChild(menuWrap);

        btn.addEventListener('click', (e) => {
          e.stopPropagation();
          root.querySelectorAll('.rc-item-menu-list').forEach((m) => { if (m !== menuList) m.classList.remove('open'); });
          menuList.classList.toggle('open');
        });

        pinAct.addEventListener('click', (e) => {
          e.stopPropagation();
          const list = Store.getRecents();
          const savedIndex = list.findIndex((recent) => recent.url === item.url);
          if (savedIndex >= 0) {
            list[savedIndex].pinned = !list[savedIndex].pinned;
          } else {
            list.unshift({
              title: item.title,
              url: item.url,
              urlTail: item.urlTail,
              custom: !!item.custom,
              pinned: true
            });
          }
          Store.setRecents(sortRecents(list));
          renderStep();
        });

        remAct.addEventListener('click', (e) => {
          e.stopPropagation();
          if (isRecent) {
            Store.setRecents(Store.getRecents().filter((recent) => recent.url !== item.url));
            renderStep();
            return;
          }
          customReferenceLinks = customReferenceLinks.filter((custom) => custom.url !== item.url);
          const openIndex = openTabs.findIndex((openTab) => openTab.url === item.url);
          if (openIndex >= 0) openTabs.splice(openIndex, 1);
          Store.setRecents(Store.getRecents().filter((recent) => recent.url !== item.url));
          const count = root.querySelector('#rc-open-count'); if (count) count.textContent = String(openTabs.length);
          draw(root.querySelector('#rc-search-input').value.trim());
        });
      }

      itemEl.addEventListener('click', (e) => {
        if (e.target.closest('.rc-item-menu')) return;
        if (!referenceValidation.valid) return;
        const list = itemEl.dataset.list === 'recent' ? recents : openTabs;
        const it = list[Number(itemEl.dataset.idx)];
        if (!it) return;
        selectReferenceAndInsert(it, settings);
      });

      // no per-item hover tooltip (user prefers no link preview)

      el.appendChild(itemEl);
    });
  }

  // Pinned items always float to the top (in the order they were pinned),
  // then the rest stay in most-recently-used order.
  function sortRecents(list) {
    const pinned = list.filter((r) => r.pinned);
    const unpinned = list.filter((r) => !r.pinned);
    return [...pinned, ...unpinned];
  }

  function showWrongReferenceModal(expected, actual) {
    const actualLabel = actual || 'unsupported';
    const backdrop = document.createElement('div');
    backdrop.className = 'rc-modal-backdrop';
    backdrop.dataset.rcModal = 'true';
    const modal = document.createElement('div');
    modal.className = 'rc-modal';
    const title = document.createElement('h3');
    title.textContent = 'Wrong Reference Selected';
    const message = document.createElement('p');
    message.textContent = actual
      ? `You selected ${actual === 'MCS' ? 'an' : 'a'} ${actualLabel} review, but this is a ${expected} reference. Please select a ${expected} reference.`
      : `This link is not a supported Amazon review reference. Please select a ${expected} reference.`;
    const dismiss = document.createElement('button');
    dismiss.type = 'button';
    dismiss.textContent = 'OK';
    const removeModal = () => backdrop.remove();
    dismiss.addEventListener('click', removeModal);
    backdrop.addEventListener('click', (event) => { if (event.target === backdrop) removeModal(); });
    modal.append(title, message, dismiss);
    backdrop.appendChild(modal);
    document.body.appendChild(backdrop);
  }

  function selectReferenceAndInsert(item, settings) {
    const validation = validateReference(item.url, item.custom);
    if (!validation.valid) {
      showWrongReferenceModal(validation.expected || state.sourceType || 'selected', validation.actual);
      return;
    }
    saveToRecents(item, settings.recentLimit);
    const comment = buildComment(state.reviewType, validation.expected, item.url);
    const ok = insertIntoTextarea(comment);
    if (ok) {
      // close the panel immediately, then show a global success toast at bottom-center
      try { closePanel(); } catch (e) { /* ignore */ }
      showGlobalSuccess('✓ Reviewer comment inserted');
    }
  }

  function saveToRecents(item, limit) {
    let list = Store.getRecents();
    const existing = list.find((r) => r.url === item.url);
    list = list.filter((r) => r.url !== item.url); // dedupe; reselecting moves it to the top of its group
    list.unshift({
      title: item.title,
      url: item.url,
      urlTail: item.urlTail,
      custom: !!item.custom,
      pinned: existing ? !!existing.pinned : false
    });
    list = sortRecents(list);

    // The limit only caps unpinned items — pinned items are kept regardless.
    const pinned = list.filter((r) => r.pinned);
    const unpinned = list.filter((r) => !r.pinned).slice(0, limit);
    Store.setRecents([...pinned, ...unpinned]);
  }

  // ---------------------------------------------------------------------
  // SETTINGS STEP
  // ---------------------------------------------------------------------
  function renderSettingsStep(root) {
    const settings = Store.getSettings();
    root.innerHTML = `
      ${headerHtml('⚙️ Settings', true)}
      <div class="rc-body">
        <div class="rc-section-label"><span>Recently Used — max items</span></div>
        <input type="number" min="1" max="20" class="rc-number-input" id="rc-recent-limit" value="${settings.recentLimit}" />

        <div class="rc-section-label" style="margin-top:16px;"><span>Maintenance</span></div>
        <div style="display:flex; flex-direction:column; gap:8px;">
          <button class="rc-secondary" id="rc-reset-pos">Reset Button Position</button>
          <button class="rc-secondary" id="rc-clear-history">Clear Recently Used History</button>
        </div>
      </div>
      <div class="rc-footer">
        <button class="rc-secondary" data-act="back">Back</button>
        <button class="rc-primary" id="rc-save-settings">Save</button>
      </div>
    `;
    wireCommonHeaderEvents(root, () => { state.step = 'reviewType'; renderStep(); });
    root.querySelector('[data-act="back"]').addEventListener('click', () => { state.step = 'reviewType'; renderStep(); });

    root.querySelector('#rc-reset-pos').addEventListener('click', () => {
      localStorage.removeItem('rc_button_pos');
      btnEl.style.left = '';
      btnEl.style.top = '';
      btnEl.style.right = '20px';
      btnEl.style.bottom = '90px';
    });

    root.querySelector('#rc-clear-history').addEventListener('click', () => {
      Store.setRecents([]);
      alert('Recently used history cleared.');
    });

    root.querySelector('#rc-save-settings').addEventListener('click', () => {
      const limit = Math.max(1, Math.min(20, Number(root.querySelector('#rc-recent-limit').value) || 5));
      Store.setSettings({ recentLimit: limit });
      state.step = 'reviewType';
      renderStep();
    });
  }

  // ---------------------------------------------------------------------
  // UTIL
  // ---------------------------------------------------------------------
  function escapeHtml(str) {
    return String(str)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  // Gate: the wizard button/panel only initializes on pages whose URL
  // matches the ?ref_=abn_tools_ab_bps_acq_nav_lnk&&showDevConsole=true#
  // link pattern. That URL isn't standard query-string syntax (double "&&",
  // trailing "#"), so it's matched as a plain substring of the full URL
  // rather than parsed with URLSearchParams.
  function isDevConsoleEnabled() {
    return location.href.includes('ref_=abn_tools_ab_bps_acq_nav_lnk&&showDevConsole=true');
  }

  // ---------------------------------------------------------------------
  // INIT
  // ---------------------------------------------------------------------
  function init() {
    checkInTab();

    if (!isDevConsoleEnabled()) return;

    if (document.getElementById('rc-root')) return;
    const marker = document.createElement('div');
    marker.id = 'rc-root';
    marker.style.display = 'none';
    document.documentElement.appendChild(marker);

    const tryInit = () => {
      if (btnEl) return true;
      if (findReviewerTextarea()) {
        createButton();
        GM_registerMenuCommand('Review Companion: Reset button position', () => {
          localStorage.removeItem('rc_button_pos');
          location.reload();
        });
        return true;
      }
      return false;
    };

    if (!tryInit()) {
      const observer = new MutationObserver(() => {
        if (tryInit()) observer.disconnect();
      });
      observer.observe(document.body, { childList: true, subtree: true });
    }
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init);
  } else {
    init();
  }
})();
