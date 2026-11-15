// ==UserScript==
// @name         Cookie / LocalStorage 查看器
// @namespace    https://github.com/lzwme/violentmonkey-scripts
// @version      1.0.0
// @author       renxia
// @description  读取并展示当前域名下生效的全部 Cookie（含 HttpOnly）与 LocalStorage；支持刷新、搜索、JSON 格式化树、单项/全部复制，移动端友好
// @homepage     https://github.com/lzwme/violentmonkey-scripts
// @supportURL   https://github.com/lzwme/violentmonkey-scripts/issues
// @updateURL    https://gh-proxy.org/github.com/lzwme/violentmonkey-scripts/blob/main/scripts/cookie-storage-inspector.user.js
// @downloadURL  https://gh-proxy.org/github.com/lzwme/violentmonkey-scripts/blob/main/scripts/cookie-storage-inspector.user.js
// @match        *://*/*
// @run-at       document-idle
// @noframes
// @grant        GM_cookie
// @grant        GM_setClipboard
// @grant        GM_getValue
// @grant        GM_setValue
// @grant        GM_registerMenuCommand
// ==/UserScript==

(function () {
  'use strict';

  // ---------------------------------------------------------------------------
  // 常量与通用工具
  // ---------------------------------------------------------------------------
  const NS = 'lzcs';
  const MAX_NODES = 600;
  const MAX_RENDER = 500;
  const MAX_TEXT = 20000;
  const PREVIEW_LEN = 140;

  const el = (tag, cls, text) => {
    const n = document.createElement(tag);
    if (cls) n.className = cls;
    if (text != null) n.textContent = String(text);
    return n;
  };
  const $ = (sel, root = document) => root.querySelector(sel);
  const clamp = (v, a, b) => Math.min(Math.max(v, a), b);
  const pretty = v => JSON.stringify(v, null, 2);
  const cut = (s, n = PREVIEW_LEN) => {
    const t = String(s == null ? '' : s);
    return t.length > n ? t.slice(0, n) + '…' : t;
  };

  const state = {
    open: false,
    tab: 'cookie',
    query: '',
    cookies: [],
    ls: [],
    source: '',
    cookieError: '',
    lsError: '',
    format: { cookie: 'header', ls: 'json' },
    _visible: [],
    overlay: null,
  };

  // 注意：脚本自身的状态只写 GM 存储，绝不写入被观测的 localStorage。
  const store = {
    get(key, def) {
      try { return typeof GM_getValue === 'function' ? GM_getValue(key, def) : def; } catch { return def; }
    },
    set(key, val) {
      try { if (typeof GM_setValue === 'function') GM_setValue(key, val); } catch { /* noop */ }
    },
  };

  // ---------------------------------------------------------------------------
  // Cookie 数据层：兼容 GM_cookie 的 callback / promise / 函数式三种形态
  // ---------------------------------------------------------------------------
  function cookieApi() {
    if (typeof GM_cookie !== 'undefined' && GM_cookie) return GM_cookie;
    if (typeof GM !== 'undefined' && GM && GM.cookie) return GM.cookie;
    return null;
  }

  function gmCookieList(api, details) {
    return new Promise((resolve, reject) => {
      let settled = false;
      const ok = list => {
        if (!settled && Array.isArray(list)) { settled = true; resolve(list); }
      };
      const fail = err => {
        if (!settled) {
          settled = true;
          reject(err instanceof Error ? err : new Error(String(err || '未知错误')));
        }
      };
      const onCallback = (list, error) => (error ? fail(error) : ok(list));
      const bindPromise = result => {
        if (result && typeof result.then === 'function') {
          result.then(
            val => ok(Array.isArray(val) ? val : (val && Array.isArray(val.cookies) ? val.cookies : [])),
            fail
          );
        }
      };
      try {
        if (typeof api === 'function') bindPromise(api('list', details, onCallback));
        else if (api && typeof api.list === 'function') bindPromise(api.list(details, onCallback));
        else fail('GM_cookie.list 不可用');
      } catch (e) { fail(e); }
      setTimeout(() => fail('GM_cookie 响应超时'), 6000);
    });
  }

  /** 兜底查询（无 details）时，按当前 URL 过滤出「生效」的 cookie */
  function appliesToCurrent(c) {
    const host = location.hostname.toLowerCase();
    const domain = String(c.domain || '').replace(/^\./, '').toLowerCase();
    if (!domain || (host !== domain && !host.endsWith('.' + domain))) return false;
    const path = location.pathname || '/';
    const cp = String(c.path || '/');
    if (cp !== '/' && !(path === cp || path.startsWith(cp.replace(/\/$/, '') + '/'))) return false;
    if (c.secure && location.protocol !== 'https:') return false;
    return true;
  }

  function normalizeCookie(c, fromGM) {
    return {
      name: String(c.name || ''),
      value: c.value == null ? '' : String(c.value),
      domain: c.domain || '',
      path: c.path || '',
      expires: c.expirationDate ? new Date(Number(c.expirationDate) * 1000) : null,
      secure: !!c.secure,
      httpOnly: !!c.httpOnly,
      sameSite: c.sameSite || '',
      session: c.session == null ? !c.expirationDate : !!c.session,
      hostOnly: !!c.hostOnly,
      gm: fromGM,
    };
  }

  function parseDocumentCookie() {
    return document.cookie
      .split(';')
      .map(s => s.trim())
      .filter(Boolean)
      .map(s => {
        const i = s.indexOf('=');
        return normalizeCookie(
          { name: i < 0 ? s : s.slice(0, i), value: i < 0 ? '' : s.slice(i + 1) },
          false
        );
      });
  }

  async function readCookies() {
    const api = cookieApi();
    if (api) {
      const attempts = [{ url: location.href }, { domain: location.hostname }, {}];
      let lastError = '';
      for (const details of attempts) {
        try {
          const list = await gmCookieList(api, details);
          // 统一按当前 URL 过滤（含 path / secure）；过滤后为空则保留原结果，避免误判
          const filtered = list.filter(appliesToCurrent);
          const scoped = filtered.length ? filtered : list;
          state.source = 'gm';
          state.cookieError = '';
          state.cookies = scoped.map(c => normalizeCookie(c, true))
            .sort((a, b) => a.name.localeCompare(b.name));
          return;
        } catch (e) { lastError = e.message || String(e); }
      }
      state.cookieError = lastError;
    } else {
      state.cookieError = 'GM_cookie 不可用';
    }
    state.source = 'document';
    state.cookies = parseDocumentCookie().sort((a, b) => a.name.localeCompare(b.name));
  }

  // ---------------------------------------------------------------------------
  // LocalStorage 数据层
  // ---------------------------------------------------------------------------
  function readLocalStorage() {
    try {
      const items = [];
      for (let i = 0; i < localStorage.length; i++) {
        const key = localStorage.key(i);
        if (key == null) continue;
        const value = localStorage.getItem(key);
        const raw = value == null ? '' : value;
        let parsed;
        let isJson = false;
        try { parsed = JSON.parse(raw); isJson = true; } catch { isJson = false; }
        items.push({ key, value: raw, isJson, parsed });
      }
      state.ls = items.sort((a, b) => a.key.localeCompare(b.key));
      state.lsError = '';
    } catch (e) {
      state.ls = [];
      state.lsError = e && e.message ? e.message : String(e);
    }
  }

  // ---------------------------------------------------------------------------
  // 编辑与删除：GM_cookie 写操作 + document.cookie 降级 + LocalStorage
  // ---------------------------------------------------------------------------
  /** GM_cookie.set / delete 通用封装，兼容 callback / promise / 函数式 */
  function gmCookieAction(api, action, details) {
    return new Promise((resolve, reject) => {
      let settled = false;
      const done = err => {
        if (settled) return;
        settled = true;
        if (err) reject(err instanceof Error ? err : new Error(String(err)));
        else resolve();
      };
      try {
        let result;
        if (typeof api === 'function') result = api(action, details, done);
        else if (api && typeof api[action] === 'function') result = api[action](details, done);
        else throw new Error('GM_cookie.' + action + ' 不可用');
        if (result && typeof result.then === 'function') result.then(() => done(), done);
      } catch (e) { done(e); }
      setTimeout(() => done('GM_cookie 响应超时'), 6000);
    });
  }

  /** 仅转义会破坏 cookie 语法的字符，保持 token 原貌 */
  function safeCookieValue(value) {
    return String(value).replace(/[;,\s"\\]/g, ch => encodeURIComponent(ch));
  }

  /** 用 cookie 自身的 path 构造 URL，确保 path 作用域内的写 / 删命中同一条 */
  function cookieUrl(c) {
    try {
      const u = new URL(location.href);
      if (c.path) u.pathname = c.path;
      return u.href;
    } catch { return location.href; }
  }

  function cookieSuffix(c, includeExpires) {
    let s = '; path=' + (c.path || '/');
    if (c.domain && !c.hostOnly) s += '; domain=' + String(c.domain).replace(/^\./, '');
    if (c.secure && location.protocol === 'https:') s += '; Secure';
    if (includeExpires && c.expires) s += '; expires=' + c.expires.toUTCString();
    return s;
  }

  function cookieSetDetails(c, value) {
    const d = { url: cookieUrl(c), name: c.name, value: String(value) };
    if (c.domain) d.domain = String(c.domain).replace(/^\./, '');
    if (c.path) d.path = c.path;
    if (c.secure) d.secure = true;
    if (c.httpOnly) d.httpOnly = true;
    if (c.expires) d.expirationDate = Math.floor(c.expires.getTime() / 1000);
    // Chrome cookies API 只接受小写枚举，部分管理器返回 'Lax' 这类形式
    if (c.sameSite) {
      const s = String(c.sameSite).toLowerCase();
      const map = { lax: 'lax', strict: 'strict', none: 'no_restriction', no_restriction: 'no_restriction', unspecified: 'unspecified' };
      if (map[s]) d.sameSite = map[s];
    }
    return d;
  }

  /** HttpOnly 仅在 GM_cookie 可用时可写；document.cookie 降级只能操作可见项 */
  function cookieWritable(c) {
    return !!(c.gm && cookieApi()) || !c.httpOnly;
  }

  async function saveCookieValue(c, value) {
    const api = cookieApi();
    if (c.gm && api) {
      await gmCookieAction(api, 'set', cookieSetDetails(c, value));
      return;
    }
    if (c.httpOnly) throw new Error('HttpOnly Cookie 需开启扩展的 GM_cookie 权限');
    document.cookie = c.name + '=' + safeCookieValue(value) + cookieSuffix(c, true);
  }

  async function deleteCookie(c) {
    const api = cookieApi();
    if (c.gm && api) {
      await gmCookieAction(api, 'delete', { url: cookieUrl(c), name: c.name });
      return;
    }
    if (c.httpOnly) throw new Error('HttpOnly Cookie 需开启扩展的 GM_cookie 权限');
    document.cookie = c.name + '=; expires=Thu, 01 Jan 1970 00:00:00 GMT' + cookieSuffix(c, false);
  }

  function saveLsValue(key, value) { localStorage.setItem(key, value); }
  function deleteLsItem(key) { localStorage.removeItem(key); }
  function clearLs() { localStorage.clear(); }

  // ---------------------------------------------------------------------------
  // 复制内容构造
  // ---------------------------------------------------------------------------
  function cookiePlain(c) {
    const base = { name: c.name, value: c.value };
    if (!c.gm) return base;
    return Object.assign(base, {
      domain: c.domain,
      path: c.path,
      expires: c.expires ? c.expires.toISOString() : null,
      secure: c.secure,
      httpOnly: c.httpOnly,
      sameSite: c.sameSite || null,
      session: c.session,
      hostOnly: c.hostOnly,
    });
  }

  function visibleItems() {
    const q = state.query.trim().toLowerCase();
    const src = state.tab === 'cookie' ? state.cookies : state.ls;
    state._visible = !q ? src.slice() : src.filter(it => {
      const hay = state.tab === 'cookie'
        ? it.name + ' ' + it.value + ' ' + it.domain
        : it.key + ' ' + it.value;
      return hay.toLowerCase().includes(q);
    });
    return state._visible;
  }

  function buildAllText() {
    const items = visibleItems();
    if (state.tab === 'cookie') {
      return state.format.cookie === 'json'
        ? pretty(items.map(cookiePlain))
        : items.map(c => c.name + '=' + c.value).join('; ');
    }
    const obj = {};
    items.forEach(it => {
      obj[it.key] = state.format.ls === 'json' && it.isJson ? it.parsed : it.value;
    });
    return pretty(obj);
  }

  function itemMainText(item) {
    if (state.tab === 'cookie') return item.name + '=' + item.value;
    return item.isJson ? pretty(item.parsed) : item.value;
  }

  function copyText(text) {
    const value = String(text == null ? '' : text);
    if (typeof GM_setClipboard === 'function') {
      try { GM_setClipboard(value, 'text'); return Promise.resolve(true); } catch { /* 继续降级 */ }
    }
    if (navigator.clipboard && navigator.clipboard.writeText) {
      return navigator.clipboard.writeText(value).then(() => true).catch(() => legacyCopy(value));
    }
    return Promise.resolve(legacyCopy(value));
  }

  function legacyCopy(text) {
    try {
      const ta = el('textarea');
      ta.value = text;
      ta.style.cssText = 'position:fixed;left:-9999px;top:0;opacity:0';
      document.body.appendChild(ta);
      ta.focus();
      ta.select();
      const ok = document.execCommand('copy');
      ta.remove();
      return ok;
    } catch { return false; }
  }

  // ---------------------------------------------------------------------------
  // JSON 树（可折叠、类型着色、节点上限保护）
  // ---------------------------------------------------------------------------
  function scalarText(v) {
    if (v === null) return 'null';
    if (v === undefined) return 'undefined';
    if (typeof v === 'string') return '"' + cut(v, 300) + '"';
    return String(v);
  }

  function scalarClass(v) {
    if (v === null || v === undefined) return NS + '-t-null';
    if (typeof v === 'string') return NS + '-t-str';
    if (typeof v === 'number') return NS + '-t-num';
    if (typeof v === 'boolean') return NS + '-t-bool';
    return NS + '-t-null';
  }

  function jsonTree(value) {
    const wrap = el('div', NS + '-tree');
    let count = 0;

    function node(v, label, depth) {
      if (++count > MAX_NODES) return el('div', NS + '-t-omit', '… 节点过多，已省略');
      const row = el('div', NS + '-t-row');
      row.style.paddingLeft = depth * 14 + 'px';
      const keyEl = el('span', NS + '-t-key', label == null ? '' : label + ': ');
      const isContainer = v !== null && typeof v === 'object';

      if (!isContainer) {
        row.append(keyEl, el('span', NS + '-t-val ' + scalarClass(v), scalarText(v)));
        return row;
      }

      const isArray = Array.isArray(v);
      const keys = isArray ? v.map((_, i) => i) : Object.keys(v);
      const toggle = el('span', NS + '-t-toggle', depth < 2 ? '▾' : '▸');
      const brief = el('span', NS + '-t-brief', isArray ? '[ ' + keys.length + ' 项 ]' : '{ ' + keys.length + ' 项 }');
      row.append(toggle, keyEl, brief);

      const children = el('div', NS + '-t-children');
      if (depth >= 2) children.style.display = 'none';
      keys.forEach(k => children.appendChild(node(v[k], String(k), depth + 1)));

      toggle.addEventListener('click', ev => {
        ev.stopPropagation();
        const hidden = children.style.display === 'none';
        children.style.display = hidden ? '' : 'none';
        toggle.textContent = hidden ? '▾' : '▸';
      });

      const group = el('div', NS + '-t-group');
      group.append(row, children);
      return group;
    }

    wrap.appendChild(node(value, null, 0));
    return wrap;
  }

  // ---------------------------------------------------------------------------
  // 样式
  // ---------------------------------------------------------------------------
  const STYLE = `
  .lzcs-root{font-family:-apple-system,BlinkMacSystemFont,"Segoe UI","PingFang SC","Microsoft YaHei",sans-serif;
    font-size:14px;line-height:1.5;color:#e9edf6}
  .lzcs-root *{box-sizing:border-box}
  .lzcs-root button,.lzcs-root input,.lzcs-root select{font-family:inherit;font-size:inherit}

  .lzcs-fab{position:fixed;right:20px;bottom:20px;z-index:2147483000;width:52px;height:52px;border:0;
    border-radius:18px;display:flex;align-items:center;justify-content:center;cursor:pointer;color:#eafffb;
    background:linear-gradient(145deg,#14b8a6,#0f766e 55%,#4f46e5);
    box-shadow:0 10px 30px rgba(8,15,30,.32),0 2px 8px rgba(0,0,0,.18),inset 0 1px 0 rgba(255,255,255,.18);
    transition:transform .18s ease,box-shadow .18s ease,opacity .18s ease;touch-action:none;
    -webkit-tap-highlight-color:transparent;user-select:none}
  .lzcs-fab:hover{transform:translateY(-2px) scale(1.04);box-shadow:0 16px 36px rgba(8,15,30,.38)}
  .lzcs-fab:active{transform:scale(.96)}
  .lzcs-fab.dragging{transition:none;cursor:grabbing;opacity:.92}
  .lzcs-fab svg{width:26px;height:26px;pointer-events:none}
  .lzcs-root.open .lzcs-fab{opacity:0;pointer-events:none}

  .lzcs-mask{position:fixed;inset:0;z-index:2147483001;background:rgba(5,9,20,.58);
    backdrop-filter:blur(7px);-webkit-backdrop-filter:blur(7px);display:none;
    animation:lzcs-fade .18s ease}
  .lzcs-root.open .lzcs-mask{display:block}
  @keyframes lzcs-fade{from{opacity:0}to{opacity:1}}

  .lzcs-panel{position:fixed;left:50%;top:6vh;z-index:2147483002;width:min(760px,94vw);
    height:min(84vh,780px);transform:translate(-50%,0);display:none;flex-direction:column;overflow:hidden;
    border-radius:20px;border:1px solid rgba(255,255,255,.1);
    background:linear-gradient(160deg,rgba(24,29,44,.97),rgba(14,18,30,.98));
    box-shadow:0 32px 90px rgba(0,0,0,.55),0 0 0 1px rgba(0,0,0,.25);
    backdrop-filter:blur(20px);-webkit-backdrop-filter:blur(20px)}
  .lzcs-root.open .lzcs-panel{display:flex;animation:lzcs-pop .22s cubic-bezier(.2,.9,.3,1.05)}
  @keyframes lzcs-pop{from{opacity:0;transform:translate(-50%,14px) scale(.98)}
    to{opacity:1;transform:translate(-50%,0) scale(1)}}

  .lzcs-head{display:flex;align-items:center;gap:12px;padding:16px 20px 14px;
    border-bottom:1px solid rgba(255,255,255,.07);flex:none}
  .lzcs-logo{width:36px;height:36px;border-radius:11px;flex:none;display:flex;align-items:center;
    justify-content:center;background:linear-gradient(145deg,rgba(45,212,191,.22),rgba(99,102,241,.22));
    border:1px solid rgba(255,255,255,.09);color:#5eead4}
  .lzcs-logo svg{width:20px;height:20px}
  .lzcs-titles{min-width:0;flex:1}
  .lzcs-title{font-size:15px;font-weight:650;letter-spacing:.2px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
  .lzcs-sub{font-size:11.5px;color:#8893a8;margin-top:2px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
  .lzcs-x{width:34px;height:34px;flex:none;border:1px solid rgba(255,255,255,.08);border-radius:10px;
    background:rgba(255,255,255,.04);color:#aab4c6;cursor:pointer;font-size:19px;line-height:1;
    display:flex;align-items:center;justify-content:center;transition:background .15s ease,color .15s ease}
  .lzcs-x:hover{background:rgba(255,255,255,.11);color:#fff}

  .lzcs-tabs{display:flex;gap:6px;padding:12px 20px 0;flex:none}
  .lzcs-tab{display:flex;align-items:center;gap:8px;min-height:38px;padding:0 16px;border-radius:10px;
    border:1px solid transparent;background:transparent;color:#9aa5b8;cursor:pointer;
    transition:background .15s ease,color .15s ease,border-color .15s ease}
  .lzcs-tab:hover{background:rgba(255,255,255,.05);color:#dbe3f0}
  .lzcs-tab.active{background:rgba(94,234,212,.1);border-color:rgba(94,234,212,.22);color:#7ff0dc}
  .lzcs-badge{font-size:11px;min-width:20px;padding:1px 6px;border-radius:20px;text-align:center;
    background:rgba(255,255,255,.09);color:inherit}
  .lzcs-tab.active .lzcs-badge{background:rgba(94,234,212,.18)}

  .lzcs-toolbar{display:flex;flex-wrap:wrap;align-items:center;gap:8px;padding:12px 20px;flex:none}
  .lzcs-btn{display:inline-flex;align-items:center;justify-content:center;gap:6px;min-height:36px;
    padding:0 14px;border-radius:10px;border:1px solid rgba(255,255,255,.1);
    background:rgba(255,255,255,.05);color:#dfe6f2;cursor:pointer;white-space:nowrap;
    transition:background .15s ease,transform .12s ease,border-color .15s ease}
  .lzcs-btn:hover{background:rgba(255,255,255,.11);border-color:rgba(255,255,255,.18)}
  .lzcs-btn:active{transform:scale(.97)}
  .lzcs-btn:disabled{opacity:.55;cursor:default}
  .lzcs-btn.primary{background:linear-gradient(145deg,#0d9488,#4f46e5);border-color:rgba(255,255,255,.14);
    color:#f5fffe;font-weight:600;box-shadow:0 4px 16px rgba(13,148,136,.25)}
  .lzcs-btn.primary:hover{filter:brightness(1.12)}
  .lzcs-btn svg{width:15px;height:15px}
  .lzcs-search{flex:1 1 160px;min-width:120px;min-height:36px;padding:0 12px;border-radius:10px;
    border:1px solid rgba(255,255,255,.1);background:rgba(0,0,0,.22);color:#e9edf6;outline:0}
  .lzcs-search::placeholder{color:#6f7b90}
  .lzcs-search:focus{border-color:rgba(94,234,212,.5);box-shadow:0 0 0 3px rgba(94,234,212,.08)}
  .lzcs-select{min-height:36px;max-width:180px;padding:0 10px;border-radius:10px;cursor:pointer;
    border:1px solid rgba(255,255,255,.1);background:#1b2130;color:#dfe6f2;outline:0}
  .lzcs-select:focus{border-color:rgba(94,234,212,.5)}

  .lzcs-status{flex:none;margin:0 20px 10px;padding:9px 12px;border-radius:10px;font-size:12px;
    line-height:1.6;background:rgba(94,234,212,.07);border:1px solid rgba(94,234,212,.14);color:#9fd8ce}
  .lzcs-status.warn{background:rgba(251,191,36,.08);border-color:rgba(251,191,36,.22);color:#e6c88a}
  .lzcs-status b{color:#e9edf6;font-weight:600}
  .lzcs-status code{font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;font-size:11.5px}

  .lzcs-list{flex:1;min-height:0;overflow:auto;padding:0 20px 20px;scrollbar-width:thin;
    scrollbar-color:rgba(255,255,255,.18) transparent}
  .lzcs-list::-webkit-scrollbar{width:8px}
  .lzcs-list::-webkit-scrollbar-thumb{background:rgba(255,255,255,.16);border-radius:8px}
  .lzcs-item{margin-bottom:8px;border-radius:12px;border:1px solid rgba(255,255,255,.07);
    background:rgba(255,255,255,.035);overflow:hidden;transition:border-color .15s ease,background .15s ease}
  .lzcs-item:hover{border-color:rgba(255,255,255,.15);background:rgba(255,255,255,.055)}
  .lzcs-item.open{border-color:rgba(94,234,212,.28)}
  .lzcs-row{display:flex;align-items:center;gap:10px;padding:11px 12px;cursor:pointer;min-height:52px}
  .lzcs-main{flex:1;min-width:0}
  .lzcs-name{font-size:13px;font-weight:600;color:#eef2fa;word-break:break-all;
    font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace}
  .lzcs-value{margin-top:3px;font-size:11.5px;color:#8e9ab0;word-break:break-all;
    font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;white-space:pre-wrap;max-height:3.2em;overflow:hidden}
  .lzcs-tags{display:flex;flex-wrap:wrap;gap:4px;margin-top:5px}
  .lzcs-tag{font-size:10px;line-height:1.5;padding:1px 6px;border-radius:5px;letter-spacing:.2px;
    background:rgba(255,255,255,.08);color:#a9b4c6;border:1px solid rgba(255,255,255,.06)}
  .lzcs-tag.http{background:rgba(248,113,113,.14);color:#fca5a5;border-color:rgba(248,113,113,.2)}
  .lzcs-tag.secure{background:rgba(94,234,212,.12);color:#7ee7d3;border-color:rgba(94,234,212,.2)}
  .lzcs-tag.json{background:rgba(129,140,248,.16);color:#b7bffb;border-color:rgba(129,140,248,.24)}
  .lzcs-copy{flex:none;min-height:34px;min-width:52px;padding:0 10px;border-radius:9px;cursor:pointer;
    border:1px solid rgba(94,234,212,.24);background:rgba(94,234,212,.09);color:#8ff0df;
    transition:background .15s ease,transform .12s ease}
  .lzcs-copy:hover{background:rgba(94,234,212,.2)}
  .lzcs-copy:active{transform:scale(.94)}
  .lzcs-chev{flex:none;color:#6f7b90;font-size:11px;transition:transform .18s ease}
  .lzcs-item.open .lzcs-chev{transform:rotate(90deg)}

  .lzcs-detail{display:none;padding:0 12px 12px;border-top:1px solid rgba(255,255,255,.06)}
  .lzcs-detail.open{display:block}
  .lzcs-detail-actions{display:flex;flex-wrap:wrap;gap:8px;padding:10px 0}
  .lzcs-detail-actions .lzcs-btn{min-height:32px;padding:0 12px;font-size:12px}
  .lzcs-pre{margin:0;padding:12px;border-radius:10px;background:rgba(0,0,0,.28);
    border:1px solid rgba(255,255,255,.06);color:#cfd8e8;font-size:11.5px;line-height:1.65;
    font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;white-space:pre-wrap;
    word-break:break-all;max-height:320px;overflow:auto}
  .lzcs-tree{padding:10px 12px;border-radius:10px;background:rgba(0,0,0,.28);
    border:1px solid rgba(255,255,255,.06);font-size:12px;line-height:1.8;max-height:360px;overflow:auto;
    font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace}
  .lzcs-t-row{white-space:pre-wrap;word-break:break-all}
  .lzcs-t-toggle{display:inline-block;width:14px;color:#7c8aa2;cursor:pointer;user-select:none}
  .lzcs-t-toggle:hover{color:#5eead4}
  .lzcs-t-key{color:#93b4f7}
  .lzcs-t-brief{color:#7c8aa2}
  .lzcs-t-str{color:#86efac}
  .lzcs-t-num{color:#fbbf24}
  .lzcs-t-bool{color:#c4b5fd}
  .lzcs-t-null{color:#94a3b8}
  .lzcs-t-omit{color:#7c8aa2;padding-left:14px}

  .lzcs-foot{flex:none;padding:9px 20px;border-top:1px solid rgba(255,255,255,.07);
    font-size:11px;color:#6f7b90;display:flex;justify-content:space-between;gap:10px}
  .lzcs-empty{padding:48px 16px;text-align:center;color:#7c8aa2;font-size:13px}
  .lzcs-empty b{display:block;color:#aab4c6;font-size:14px;margin-bottom:6px;font-weight:600}
  .lzcs-toast{position:fixed;left:50%;top:24px;z-index:2147483005;transform:translateX(-50%);
    padding:10px 18px;border-radius:11px;font-size:13px;color:#eafffb;
    background:rgba(15,23,38,.95);border:1px solid rgba(94,234,212,.28);
    box-shadow:0 12px 32px rgba(0,0,0,.35);animation:lzcs-drop .2s ease;max-width:86vw;text-align:center}
  @keyframes lzcs-drop{from{opacity:0;transform:translate(-50%,-10px)}to{opacity:1;transform:translate(-50%,0)}}

  .lzcs-btn.danger{border-color:rgba(248,113,113,.3);background:rgba(248,113,113,.1);color:#fca5a5}
  .lzcs-btn.danger:hover{background:rgba(248,113,113,.2);border-color:rgba(248,113,113,.45)}
  .lzcs-btn.small{min-height:30px;padding:0 10px;font-size:12px}
  .lzcs-overlay{position:fixed;inset:0;z-index:2147483004;display:flex;align-items:center;justify-content:center;
    padding:16px;background:rgba(5,9,20,.64);backdrop-filter:blur(8px);-webkit-backdrop-filter:blur(8px);
    animation:lzcs-fade .16s ease}
  .lzcs-editor,.lzcs-confirm{width:min(720px,100%);display:flex;flex-direction:column;overflow:hidden;
    border-radius:18px;border:1px solid rgba(255,255,255,.1);
    background:linear-gradient(160deg,rgba(24,29,44,.98),rgba(13,17,28,.99));
    box-shadow:0 30px 80px rgba(0,0,0,.6);animation:lzcs-editor-in .2s cubic-bezier(.2,.9,.3,1.05)}
  @keyframes lzcs-editor-in{from{opacity:0;transform:translateY(12px) scale(.98)}to{opacity:1;transform:none}}
  .lzcs-editor{max-height:min(86vh,760px)}
  .lzcs-editor-info{flex:none;padding:10px 20px;font-size:12px;color:#9aa5b8;
    background:rgba(94,234,212,.05);border-bottom:1px solid rgba(255,255,255,.06)}
  .lzcs-editor-area{flex:1;min-height:240px;width:100%;padding:16px 20px;border:0;outline:0;resize:vertical;
    background:rgba(0,0,0,.22);color:#dbe4f2;font-size:12.5px;line-height:1.7;
    font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;scrollbar-width:thin;tab-size:2}
  .lzcs-editor-area:focus{box-shadow:inset 0 0 0 2px rgba(94,234,212,.25)}
  .lzcs-editor-tools,.lzcs-editor-foot{flex:none;display:flex;align-items:center;gap:8px;flex-wrap:wrap;padding:12px 20px}
  .lzcs-editor-tools{border-top:1px solid rgba(255,255,255,.06)}
  .lzcs-editor-foot{justify-content:flex-end;border-top:1px solid rgba(255,255,255,.06)}
  .lzcs-editor-status{font-size:11.5px;color:#7c8aa2;margin-left:auto}
  .lzcs-editor-status.ok{color:#7ee7d3}
  .lzcs-confirm{width:min(440px,100%)}
  .lzcs-confirm-head{padding:20px 20px 8px;font-size:16px;font-weight:650}
  .lzcs-confirm-body{padding:0 20px 8px;font-size:13px;color:#a9b4c6;line-height:1.7}
  .lzcs-confirm-detail{margin-top:10px;padding:10px 12px;border-radius:9px;word-break:break-all;
    background:rgba(248,113,113,.08);border:1px solid rgba(248,113,113,.2);color:#fca5a5;font-size:12px}
  .lzcs-confirm-foot{display:flex;justify-content:flex-end;gap:8px;padding:14px 20px 18px}

  @media (max-width:640px){
    .lzcs-fab{width:56px;height:56px;right:14px;bottom:14px;border-radius:19px}
    .lzcs-panel{inset:0;left:0;top:0;width:100%;height:100%;max-height:none;border-radius:0;border:0;transform:none}
    .lzcs-root.open .lzcs-panel{animation:lzcs-slide .22s cubic-bezier(.2,.9,.3,1.05)}
    @keyframes lzcs-slide{from{opacity:0;transform:translateY(18px)}to{opacity:1;transform:none}}
    .lzcs-head{padding:14px 16px 12px}
    .lzcs-tabs{padding:10px 16px 0}
    .lzcs-toolbar{padding:12px 16px;gap:8px}
    .lzcs-search{order:5;flex:1 1 100%;min-height:42px}
    .lzcs-btn{min-height:42px;padding:0 14px}
    .lzcs-select{min-height:42px;flex:1 1 auto;max-width:none}
    .lzcs-status{margin:0 16px 10px}
    .lzcs-list{padding:0 16px 24px}
    .lzcs-row{padding:13px 12px;min-height:60px}
    .lzcs-copy{min-height:40px;min-width:60px}
    .lzcs-foot{padding:9px 16px}
    .lzcs-overlay{padding:0}
    .lzcs-editor{width:100%;height:100%;max-height:none;border-radius:0;border:0}
    .lzcs-editor-area{min-height:0;padding:14px 16px;font-size:13px}
    .lzcs-editor-info,.lzcs-editor-tools,.lzcs-editor-foot{padding:12px 16px}
    .lzcs-editor-tools .lzcs-btn{min-height:38px}
    .lzcs-editor-foot .lzcs-btn{min-height:42px;flex:1}
    .lzcs-confirm{width:calc(100% - 32px);border-radius:16px}
    .lzcs-confirm-foot .lzcs-btn{min-height:42px;flex:1}
  }
  `;

  const ICON_DB = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><ellipse cx="12" cy="5.5" rx="8" ry="3"/><path d="M4 5.5v6c0 1.66 3.58 3 8 3s8-1.34 8-3v-6"/><path d="M4 11.5v6c0 1.66 3.58 3 8 3s8-1.34 8-3v-6"/></svg>';
  const ICON_REFRESH = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M21 12a9 9 0 1 1-2.64-6.36"/><polyline points="21 3 21 9 15 9"/></svg>';

  // ---------------------------------------------------------------------------
  // UI
  // ---------------------------------------------------------------------------
  let root, fab, mask, panel, tabs, searchInput, formatSelect, copyAllBtn, refreshBtn, listBox, statusBox, footLeft;

  function toast(msg, ms = 1900) {
    root.querySelectorAll('.' + NS + '-toast').forEach(n => n.remove());
    const t = el('div', NS + '-toast', msg);
    root.appendChild(t);
    setTimeout(() => t.remove(), ms);
  }

  function tag(text, kind) {
    return el('span', NS + '-tag' + (kind ? ' ' + kind : ''), text);
  }

  function actionBtn(text, act) {
    const b = el('button', NS + '-btn', text);
    b.type = 'button';
    b.dataset.act = act;
    return b;
  }

  function cookieCard(c, index) {
    const card = el('div', NS + '-item');
    card.dataset.i = index;
    const row = el('div', NS + '-row');
    const main = el('div', NS + '-main');
    main.append(el('div', NS + '-name', c.name), el('div', NS + '-value', cut(c.value) || '（空值）'));

    const tags = el('div', NS + '-tags');
    if (c.httpOnly) tags.appendChild(tag('HttpOnly', 'http'));
    if (c.secure) tags.appendChild(tag('Secure', 'secure'));
    if (c.session) tags.appendChild(tag('会话'));
    if (c.gm && c.domain) tags.appendChild(tag(c.domain));
    if (!c.gm) tags.appendChild(tag('仅 document.cookie'));
    if (tags.childNodes.length) main.appendChild(tags);

    const copy = el('button', NS + '-copy', '复制');
    copy.type = 'button';
    copy.dataset.act = 'copy-main';
    row.append(main, copy, el('span', NS + '-chev', '›'));

    const detail = el('div', NS + '-detail');
    card.append(row, detail);
    return card;
  }

  function lsCard(it, index) {
    const card = el('div', NS + '-item');
    card.dataset.i = index;
    const row = el('div', NS + '-row');
    const main = el('div', NS + '-main');
    main.append(el('div', NS + '-name', it.key), el('div', NS + '-value', cut(it.value) || '（空值）'));

    const tags = el('div', NS + '-tags');
    tags.appendChild(tag(it.isJson ? 'JSON' : '文本', it.isJson ? 'json' : ''));
    tags.appendChild(tag(it.value.length + ' 字符'));
    main.appendChild(tags);

    const copy = el('button', NS + '-copy', it.isJson ? 'JSON' : '复制');
    copy.type = 'button';
    copy.dataset.act = 'copy-main';
    row.append(main, copy, el('span', NS + '-chev', '›'));

    const detail = el('div', NS + '-detail');
    card.append(row, detail);
    return card;
  }

  function confirmDialog({ title, desc, detail, confirmText }) {
    return new Promise(resolve => {
      const overlay = el('div', NS + '-overlay');
      const box = el('div', NS + '-confirm');
      const body = el('div', NS + '-confirm-body');
      body.appendChild(el('div', '', desc));
      if (detail) body.appendChild(el('div', NS + '-confirm-detail', detail));
      const foot = el('div', NS + '-confirm-foot');
      const cancel = el('button', NS + '-btn', '取消');
      const ok = el('button', NS + '-btn danger', confirmText || '确认删除');
      cancel.type = 'button';
      ok.type = 'button';
      foot.append(cancel, ok);
      box.append(el('div', NS + '-confirm-head', title), body, foot);
      overlay.appendChild(box);
      root.appendChild(overlay);

      let closed = false;
      const close = value => {
        if (closed) return;
        closed = true;
        overlay.remove();
        state.overlay = null;
        resolve(value);
      };
      state.overlay = () => close(false);
      cancel.addEventListener('click', () => close(false));
      ok.addEventListener('click', () => close(true));
      overlay.addEventListener('click', e => { if (e.target === overlay) close(false); });
    });
  }

  function openEditor(item) {
    const isCookie = state.tab === 'cookie';
    const key = isCookie ? item.name : item.key;
    if (isCookie && !cookieWritable(item)) {
      toast('HttpOnly Cookie 需开启扩展的 GM_cookie 权限');
      return;
    }
    const original = item.value;
    const overlay = el('div', NS + '-overlay');
    const box = el('div', NS + '-editor');

    const head = el('div', NS + '-head');
    const titles = el('div', NS + '-titles');
    titles.append(el('div', NS + '-title', '编辑值'), el('div', NS + '-sub', key));
    const x = el('button', NS + '-x', '×');
    x.type = 'button';
    x.setAttribute('aria-label', '关闭编辑器');
    head.append(titles, x);

    const info = el('div', NS + '-editor-info', isCookie
      ? '仅编辑 value；名称、域、路径、Secure / HttpOnly、过期时间等元数据保持不变。'
      : '保存后写回 localStorage.setItem；键名保持不变。JSON 值可先格式化再编辑。');

    const area = el('textarea', NS + '-editor-area');
    area.value = original;
    area.spellcheck = false;

    const parseArea = () => {
      try { return { ok: true, value: JSON.parse(area.value) }; }
      catch (e) { return { ok: false, error: e.message }; }
    };
    const status = el('span', NS + '-editor-status');
    const syncStatus = () => {
      const r = parseArea();
      if (!r.ok) {
        status.className = NS + '-editor-status';
        status.textContent = '普通文本 / 非合法 JSON';
        return;
      }
      status.className = NS + '-editor-status ok';
      status.textContent = '合法 JSON · ' + (Array.isArray(r.value) ? '数组' : r.value === null ? 'null' : typeof r.value);
    };

    const tools = el('div', NS + '-editor-tools');
    const fmt = el('button', NS + '-btn small', '格式化 JSON');
    const mini = el('button', NS + '-btn small', '压缩 JSON');
    fmt.type = 'button';
    mini.type = 'button';
    fmt.addEventListener('click', () => {
      const r = parseArea();
      if (!r.ok) { toast('不是合法 JSON，无法格式化'); return; }
      area.value = pretty(r.value);
      syncStatus();
    });
    mini.addEventListener('click', () => {
      const r = parseArea();
      if (!r.ok) { toast('不是合法 JSON，无法压缩'); return; }
      area.value = JSON.stringify(r.value);
      syncStatus();
    });
    tools.append(fmt, mini, status);

    const foot = el('div', NS + '-editor-foot');
    const cancel = el('button', NS + '-btn', '取消');
    const saveBtn = el('button', NS + '-btn primary', '保存 (Ctrl+Enter)');
    cancel.type = 'button';
    saveBtn.type = 'button';
    foot.append(cancel, saveBtn);

    box.append(head, info, area, tools, foot);
    overlay.appendChild(box);
    root.appendChild(overlay);
    syncStatus();

    let closed = false;
    const close = () => {
      if (closed) return;
      closed = true;
      overlay.remove();
      state.overlay = null;
    };
    const save = async () => {
      if (saveBtn.disabled) return;
      const value = area.value;
      const r = parseArea();
      saveBtn.disabled = true;
      try {
        if (isCookie) await saveCookieValue(item, value);
        else saveLsValue(item.key, value);
        close();
        await refresh();
        toast(value === original
          ? '内容未变化'
          : (item.isJson && !r.ok ? '已保存（当前值不是合法 JSON）' : '已保存'));
      } catch (e) {
        saveBtn.disabled = false;
        toast('保存失败：' + (e && e.message ? e.message : String(e)));
      }
    };

    state.overlay = () => {
      if (area.value !== original) { toast('内容已修改，请点「取消」或「保存」'); return; }
      close();
    };
    x.addEventListener('click', () => close());
    cancel.addEventListener('click', () => close());
    saveBtn.addEventListener('click', save);
    area.addEventListener('input', syncStatus);
    area.addEventListener('keydown', e => {
      if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') { e.preventDefault(); save(); }
    });
    try { area.focus(); } catch { /* noop */ }
  }

  function fillDetail(card, item) {
    const detail = $('.' + NS + '-detail', card);
    detail.replaceChildren();
    const actions = el('div', NS + '-detail-actions');

    if (state.tab === 'cookie') {
      actions.append(
        actionBtn('复制值', 'copy-value'),
        actionBtn('复制 name=value', 'copy-main'),
        actionBtn('复制 JSON', 'copy-json')
      );
      const pre = el('pre', NS + '-pre', pretty(cookiePlain(item)));
      detail.append(actions, pre);
    } else {
      actions.append(actionBtn('复制原始值', 'copy-value'));
      if (item.isJson) actions.append(actionBtn('复制格式化 JSON', 'copy-json'));
      const body = item.isJson
        ? jsonTree(item.parsed)
        : el('pre', NS + '-pre', item.value.length > MAX_TEXT ? item.value.slice(0, MAX_TEXT) + '\n…（已截断）' : item.value);
      detail.append(actions, body);
    }
    const edit = actionBtn('编辑', 'edit');
    const del = actionBtn('删除', 'del');
    del.className = NS + '-btn danger';
    if (state.tab === 'cookie' && !cookieWritable(item)) {
      const tip = 'HttpOnly Cookie 需开启扩展的 GM_cookie 权限';
      edit.disabled = true; edit.title = tip;
      del.disabled = true; del.title = tip;
    }
    actions.append(edit, del);

    detail.classList.add('open');
    card.classList.add('open');
  }

  function toggleDetail(card, item) {
    const detail = $('.' + NS + '-detail', card);
    if (detail.classList.contains('open')) {
      detail.classList.remove('open');
      card.classList.remove('open');
      return;
    }
    fillDetail(card, item);
  }

  function render() {
    const items = visibleItems();
    tabs.cookie.lastChild.textContent = state.cookies.length;
    tabs.ls.lastChild.textContent = state.ls.length;
    tabs.cookie.classList.toggle('active', state.tab === 'cookie');
    tabs.ls.classList.toggle('active', state.tab === 'ls');

    statusBox.replaceChildren();
    if (state.tab === 'cookie') {
      if (state.source === 'gm') {
        statusBox.className = NS + '-status';
        const httpOnlyCount = state.cookies.filter(c => c.httpOnly).length;
        statusBox.append(
          el('b', '', 'GM_cookie · 当前页生效 ' + state.cookies.length + ' 条'),
          document.createTextNode(' · HttpOnly ' + httpOnlyCount + ' 条')
        );
        if (!httpOnlyCount) {
          statusBox.appendChild(el('div', '',
            '若该站点确有 HttpOnly Cookie 却未列出：需在扩展设置中开启 GM_cookie 的 HTTP-only 访问权限。'));
        }
      } else {
        statusBox.className = NS + '-status warn';
        statusBox.append(
          el('b', '', '未读取到 HttpOnly Cookie'),
          el('div', '', 'Tampermonkey：设置 → 高级 → 安全 → 「允许脚本访问 cookies」；' +
            'Violentmonkey ≥ 2.35.1：扩展设置 → 高级 + 本脚本设置 → 「允许 GM_cookie 访问 HTTP-only cookies」。'),
          el('div', '', '当前来源：document.cookie' + (state.cookieError ? '（' + state.cookieError + '）' : ''))
        );
      }
    } else {
      statusBox.className = state.lsError ? NS + '-status warn' : NS + '-status';
      statusBox.append(
        el('b', '', state.lsError ? 'LocalStorage 不可访问' : 'LocalStorage'),
        document.createTextNode(state.lsError ? ' · ' + state.lsError : ' · ' + state.ls.length + ' 项，JSON 值自动展开为可折叠树')
      );
    }

    copyAllBtn.textContent = (state.query ? '复制筛选 (' : '复制全部 (') + items.length + ')';
    footLeft.textContent = (state.query ? '筛选 ' : '共 ') + items.length + ' 项' + (state.query ? ' / ' + (state.tab === 'cookie' ? state.cookies.length : state.ls.length) : '');

    listBox.replaceChildren();
    if (!items.length) {
      const empty = el('div', NS + '-empty');
      empty.appendChild(el('b', '', state.query ? '无匹配结果' : '暂无数据'));
      empty.appendChild(el('div', '', state.query ? '换个关键词试试' : '点击右上角「刷新」重新读取'));
      listBox.appendChild(empty);
      return;
    }
    const shown = items.slice(0, MAX_RENDER);
    shown.forEach((it, i) => listBox.appendChild(state.tab === 'cookie' ? cookieCard(it, i) : lsCard(it, i)));
    if (items.length > shown.length) {
      listBox.appendChild(el('div', NS + '-empty', '仅显示前 ' + MAX_RENDER + ' 项，请用搜索缩小范围'));
    }
  }

  function syncFormatOptions() {
    formatSelect.replaceChildren();
    const options = state.tab === 'cookie'
      ? [['header', 'Header 字符串'], ['json', 'JSON（含元数据）']]
      : [['json', 'JSON（智能解析）'], ['raw', 'JSON（原始值）']];
    options.forEach(([value, label]) => {
      const o = el('option', '', label);
      o.value = value;
      formatSelect.appendChild(o);
    });
    formatSelect.value = state.format[state.tab];
  }

  let refreshing = false;
  async function refresh() {
    if (refreshing) return;
    refreshing = true;
    refreshBtn.disabled = true;
    refreshBtn.textContent = '读取中…';
    try {
      await readCookies();
      readLocalStorage();
      render();
    } catch (e) {
      toast('读取失败：' + (e && e.message ? e.message : String(e)));
    } finally {
      refreshing = false;
      refreshBtn.disabled = false;
      refreshBtn.replaceChildren();
      const svg = document.createElement('span');
      svg.innerHTML = ICON_REFRESH;
      refreshBtn.append(svg.firstChild, document.createTextNode('刷新'));
    }
  }

  function openPanel() {
    root.classList.add('open');
    state.open = true;
    refresh();
  }

  function closePanel() {
    root.classList.remove('open');
    state.open = false;
  }

  function buildUI() {
    const style = el('style');
    style.id = NS + '-style';
    style.textContent = STYLE;
    document.head.appendChild(style);

    root = el('div', NS + '-root');
    root.id = NS + '-root';

    mask = el('div', NS + '-mask');
    mask.addEventListener('click', closePanel);

    panel = el('div', NS + '-panel');
    panel.setAttribute('role', 'dialog');
    panel.setAttribute('aria-label', 'Cookie / LocalStorage 查看器');

    // 头部
    const head = el('div', NS + '-head');
    const logo = el('div', NS + '-logo');
    logo.innerHTML = ICON_DB;
    const titles = el('div', NS + '-titles');
    titles.append(
      el('div', NS + '-title', 'Cookie / LocalStorage 查看器'),
      el('div', NS + '-sub', location.host + ' · ' + location.pathname)
    );
    const close = el('button', NS + '-x', '×');
    close.type = 'button';
    close.setAttribute('aria-label', '关闭');
    close.addEventListener('click', closePanel);
    head.append(logo, titles, close);

    // 标签页
    const tabBar = el('div', NS + '-tabs');
    function makeTab(id, label) {
      const b = el('button', NS + '-tab');
      b.type = 'button';
      b.append(el('span', '', label), el('span', NS + '-badge', '0'));
      b.addEventListener('click', () => {
        if (state.tab === id) return;
        state.tab = id;
        syncFormatOptions();
        render();
      });
      return b;
    }
    tabs = { cookie: makeTab('cookie', 'Cookies'), ls: makeTab('ls', 'LocalStorage') };
    tabBar.append(tabs.cookie, tabs.ls);

    // 工具栏
    const toolbar = el('div', NS + '-toolbar');
    refreshBtn = el('button', NS + '-btn');
    refreshBtn.type = 'button';
    refreshBtn.innerHTML = ICON_REFRESH;
    refreshBtn.appendChild(document.createTextNode('刷新'));
    refreshBtn.addEventListener('click', refresh);

    searchInput = el('input', NS + '-search');
    searchInput.type = 'search';
    searchInput.placeholder = '搜索名称或值…';
    searchInput.addEventListener('input', () => {
      state.query = searchInput.value;
      render();
    });

    formatSelect = el('select', NS + '-select');
    formatSelect.addEventListener('change', () => {
      state.format[state.tab] = formatSelect.value;
    });

    copyAllBtn = el('button', NS + '-btn primary', '复制全部');
    copyAllBtn.type = 'button';
    copyAllBtn.addEventListener('click', async () => {
      const text = buildAllText();
      if (!text) { toast('没有可复制的内容'); return; }
      const ok = await copyText(text);
      toast(ok ? '已复制 ' + state._visible.length + ' 项' : '复制失败，请手动选择');
    });
    const clearBtn = el('button', NS + '-btn danger', '清空');
    clearBtn.type = 'button';
    clearBtn.title = '清空当前分类的全部数据（需确认）';
    clearBtn.addEventListener('click', async () => {
      const list = state.tab === 'cookie' ? state.cookies : state.ls;
      if (!list.length) { toast('没有可清空的数据'); return; }
      const isCookie = state.tab === 'cookie';
      const ok = await confirmDialog({
        title: isCookie ? '清空当前页生效的全部 Cookie？' : '清空该站点全部 LocalStorage？',
        desc: isCookie
          ? '将逐条删除当前域名下生效的 Cookie，可能导致账号退出登录。'
          : '将调用 localStorage.clear()，同站点其他脚本与页面数据也会一并清除。',
        detail: location.host + ' · 共 ' + list.length + ' 项 · 此操作不可撤销',
        confirmText: '确认清空'
      });
      if (!ok) return;
      let n = 0;
      if (isCookie) {
        // 并发删除，避免逐条串行时每条 6s 超时导致总耗时不可控
        const results = await Promise.allSettled(list.map(c => deleteCookie(c)));
        n = results.filter(r => r.status === 'fulfilled').length;
      } else {
        try { clearLs(); n = list.length; }
        catch (e) { toast('清空失败：' + (e && e.message ? e.message : String(e))); return; }
      }
      await refresh();
      toast('已清空 ' + n + ' 项' + (isCookie && n < list.length ? '（部分失败，请刷新复查）' : ''));
    });
    toolbar.append(refreshBtn, searchInput, formatSelect, copyAllBtn, clearBtn);

    statusBox = el('div', NS + '-status');
    listBox = el('div', NS + '-list');
    listBox.addEventListener('click', async e => {
      const card = e.target.closest('.' + NS + '-item');
      if (!card) return;
      const item = state._visible[Number(card.dataset.i)];
      if (!item) return;
      const btn = e.target.closest('[data-act]');
      if (!btn) {
        // 详情区内点击（选中文本等）不收起面板
        if (e.target.closest('.' + NS + '-detail')) return;
        toggleDetail(card, item);
        return;
      }
      e.stopPropagation();
      const act = btn.dataset.act;
      if (act === 'edit') { openEditor(item); return; }
      if (act === 'del') {
        const name = state.tab === 'cookie' ? item.name : item.key;
        try {
          if (state.tab === 'cookie') await deleteCookie(item);
          else deleteLsItem(item.key);
          await refresh();
          toast('已删除：' + name);
        } catch (e) {
          toast('删除失败：' + (e && e.message ? e.message : String(e)));
        }
        return;
      }
      let text;
      if (act === 'copy-main') text = itemMainText(item);
      else if (act === 'copy-value') text = item.value;
      else if (act === 'copy-json') text = state.tab === 'cookie' ? pretty(cookiePlain(item)) : pretty(item.parsed);
      else return;
      const ok = await copyText(text);
      const copiedJson = act === 'copy-json' || (state.tab === 'ls' && item.isJson && act === 'copy-main');
      toast(ok ? (copiedJson ? '已复制格式化 JSON' : '已复制') : '复制失败，请手动选择');
    });

    const foot = el('div', NS + '-foot');
    footLeft = el('span', '', '');
    foot.append(footLeft, el('span', '', '点击条目展开详情（编辑 / 删除）· Esc 关闭'));
    panel.append(head, tabBar, toolbar, statusBox, listBox, foot);

    // 悬浮入口
    fab = el('button', NS + '-fab');
    fab.type = 'button';
    fab.setAttribute('aria-label', '打开 Cookie / LocalStorage 查看器');
    fab.innerHTML = ICON_DB;

    root.append(mask, panel, fab);
    document.body.appendChild(root);

    syncFormatOptions();
    initFabDrag();
  }

  function initFabDrag() {
    const saved = store.get(NS + ':fab', null);
    if (saved && typeof saved.x === 'number' && typeof saved.y === 'number') {
      const w = fab.offsetWidth || 52;
      const h = fab.offsetHeight || 52;
      fab.style.left = clamp(saved.x, 0, Math.max(0, window.innerWidth - w)) + 'px';
      fab.style.top = clamp(saved.y, 0, Math.max(0, window.innerHeight - h)) + 'px';
      fab.style.right = 'auto';
      fab.style.bottom = 'auto';
    }

    let start = null;
    let moved = false;

    fab.addEventListener('pointerdown', e => {
      if (e.pointerType === 'mouse' && e.button !== 0) return;
      const rect = fab.getBoundingClientRect();
      start = { x: e.clientX, y: e.clientY, left: rect.left, top: rect.top };
      moved = false;
      try { fab.setPointerCapture(e.pointerId); } catch { /* noop */ }
    });

    fab.addEventListener('pointermove', e => {
      if (!start) return;
      const dx = e.clientX - start.x;
      const dy = e.clientY - start.y;
      if (!moved && Math.abs(dx) + Math.abs(dy) < 7) return;
      moved = true;
      fab.classList.add('dragging');
      const w = fab.offsetWidth;
      const h = fab.offsetHeight;
      const left = clamp(start.left + dx, 0, Math.max(0, window.innerWidth - w));
      const top = clamp(start.top + dy, 0, Math.max(0, window.innerHeight - h));
      fab.style.left = left + 'px';
      fab.style.top = top + 'px';
      fab.style.right = 'auto';
      fab.style.bottom = 'auto';
    });

    const end = () => {
      if (!start) return;
      const wasMoved = moved;
      start = null;
      fab.classList.remove('dragging');
      if (wasMoved) {
        const rect = fab.getBoundingClientRect();
        store.set(NS + ':fab', { x: rect.left, y: rect.top });
      } else {
        openPanel();
      }
    };
    fab.addEventListener('pointerup', end);
    fab.addEventListener('pointercancel', () => { start = null; moved = false; fab.classList.remove('dragging'); });
  }

  // ---------------------------------------------------------------------------
  // 启动
  // ---------------------------------------------------------------------------
  if (!document.body) return;
  buildUI();

  document.addEventListener('keydown', e => {
    if (e.key !== 'Escape') return;
    if (state.overlay) { state.overlay(); return; }
    if (state.open) closePanel();
  });

  if (typeof GM_registerMenuCommand === 'function') {
    GM_registerMenuCommand('打开 Cookie / LocalStorage 查看器', openPanel);
  }
})();
