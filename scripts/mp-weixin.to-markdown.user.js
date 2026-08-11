// ==UserScript==
// @name         公众号文章转 Markdown
// @namespace    https://github.com/lzwme/violentmonkey-scripts
// @version      1.0.0
// @author       renxia
// @description  在微信公众号文章页提供浮动按钮，一键将文章内容转换为 Markdown 并下载（支持复制到剪贴板）
// @homepage     https://github.com/lzwme/violentmonkey-scripts
// @supportURL   https://github.com/lzwme/violentmonkey-scripts/issues
// @updateURL    https://gh-proxy.org/github.com/lzwme/violentmonkey-scripts/blob/main/scripts/mp-weixin.to-markdown.user.js
// @downloadURL  https://gh-proxy.org/github.com/lzwme/violentmonkey-scripts/blob/main/scripts/mp-weixin.to-markdown.user.js
// @match        *://mp.weixin.qq.com/s*
// @match        *://mp.weixin.qq.com/s/*
// @icon         https://mp.weixin.qq.com/favicon.ico
// @run-at       document-idle
// @noframes
// @grant        GM_setValue
// @grant        GM_getValue
// @grant        GM_setClipboard
// @grant        GM_registerMenuCommand
// @require      https://cdn.jsdelivr.net/npm/turndown@7.2.4/dist/turndown.min.js
// @require      https://cdn.jsdelivr.net/npm/joplin-turndown-plugin-gfm@1.0.12/dist/turndown-plugin-gfm.min.js
// ==/UserScript==

(function () {
  'use strict';

  // ---------------------------------------------------------------------------
  // 配置
  // ---------------------------------------------------------------------------
  const CONFIG = {
    /** 延迟注入时间(ms)，规避页面初始化阶段的脚本注入检测 */
    injectDelay: 3000,
    /** 按钮位置存储键 */
    posKey: 'mp2md:btn-pos',
    /** 内容容器选择器（按优先级尝试） */
    contentSelectors: ['#js_content', '#page-content', '.rich_media_content', '#img-content'],
    /** 标题选择器 */
    titleSelectors: ['#activity-name', '.rich_media_title', 'h1.rich_media_title'],
    /** 作者选择器 */
    authorSelectors: ['#js_name', '.rich_media_meta_nickname', '#profileBt a'],
    /** 发布时间选择器 */
    timeSelectors: ['#publish_time', '.rich_media_meta_text'],
    /** 命名空间前缀，避免样式与 id 冲突 */
    ns: 'lzmd',
  };

  // ---------------------------------------------------------------------------
  // 工具函数
  // ---------------------------------------------------------------------------
  const utils = {
    sleep: ms => new Promise(r => setTimeout(r, ms)),

    /** 依次尝试选择器，返回第一个命中的元素 */
    pick(selectors, root = document) {
      for (const s of selectors) {
        const el = root.querySelector(s);
        if (el) return el;
      }
      return null;
    },

    text(el) {
      return el ? (el.innerText || el.textContent || '').trim() : '';
    },

    /** 文件名安全化 */
    safeFileName(name, fallback = 'wechat-article') {
      const s = String(name || '')
        .replace(/[\\/:*?"<>|\r\n\t]+/g, ' ')
        .replace(/\s+/g, ' ')
        .trim()
        .slice(0, 120);
      return s || fallback;
    },

    /** 本地存储读写（兼容无 GM 权限的场景） */
    store: {
      get(key, def) {
        try {
          if (typeof GM_getValue === 'function') return GM_getValue(key, def);
          const v = localStorage.getItem(key);
          return v == null ? def : JSON.parse(v);
        } catch {
          return def;
        }
      },
      set(key, val) {
        try {
          if (typeof GM_setValue === 'function') return GM_setValue(key, val);
          localStorage.setItem(key, JSON.stringify(val));
        } catch {
          /* noop */
        }
      },
    },

    copy(text) {
      if (typeof GM_setClipboard === 'function') {
        GM_setClipboard(text, 'text');
        return Promise.resolve(true);
      }
      if (navigator.clipboard?.writeText) return navigator.clipboard.writeText(text).then(() => true).catch(() => false);
      return Promise.resolve(false);
    },

    download(filename, content, mime = 'text/markdown;charset=utf-8') {
      const blob = new Blob([content], { type: mime });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = filename;
      a.style.display = 'none';
      document.body.appendChild(a);
      a.click();
      setTimeout(() => {
        a.remove();
        URL.revokeObjectURL(url);
      }, 1000);
    },
  };

  // ---------------------------------------------------------------------------
  // 样式
  // ---------------------------------------------------------------------------
  const STYLE = `
  .${CONFIG.ns}-fab{position:fixed;z-index:2147483000;width:48px;height:48px;border-radius:50%;
    display:flex;align-items:center;justify-content:center;cursor:grab;user-select:none;
    color:#fff;background:linear-gradient(135deg,#07c160,#0aa85a);
    box-shadow:0 6px 20px rgba(7,193,96,.38),0 2px 6px rgba(0,0,0,.12);
    transition:transform .2s ease,box-shadow .2s ease,opacity .2s ease;opacity:.88;
    -webkit-tap-highlight-color:transparent;}
  .${CONFIG.ns}-fab:hover{opacity:1;transform:scale(1.08);box-shadow:0 10px 28px rgba(7,193,96,.48)}
  .${CONFIG.ns}-fab:active{cursor:grabbing;transform:scale(.96)}
  .${CONFIG.ns}-fab.dragging{opacity:1;transition:none;cursor:grabbing}
  .${CONFIG.ns}-fab svg{width:24px;height:24px;pointer-events:none}
  .${CONFIG.ns}-fab::after{content:attr(data-tip);position:absolute;right:58px;top:50%;transform:translateY(-50%);
    white-space:nowrap;background:rgba(0,0,0,.78);color:#fff;font-size:12px;line-height:1;padding:7px 10px;
    border-radius:6px;opacity:0;pointer-events:none;transition:opacity .18s ease}
  .${CONFIG.ns}-fab:hover::after{opacity:1}
  .${CONFIG.ns}-fab.dragging::after{opacity:0}
  .${CONFIG.ns}-fab.busy{pointer-events:none;opacity:.7}
  .${CONFIG.ns}-fab.busy svg{animation:${CONFIG.ns}-spin .9s linear infinite}
  @keyframes ${CONFIG.ns}-spin{to{transform:rotate(360deg)}}

  .${CONFIG.ns}-mask{position:fixed;inset:0;z-index:2147483001;background:rgba(15,23,42,.45);
    backdrop-filter:blur(2px);display:flex;align-items:center;justify-content:center;
    animation:${CONFIG.ns}-fade .18s ease}
  @keyframes ${CONFIG.ns}-fade{from{opacity:0}to{opacity:1}}
  .${CONFIG.ns}-dialog{width:min(92vw,400px);background:#fff;border-radius:14px;overflow:hidden;
    box-shadow:0 24px 64px rgba(0,0,0,.28);animation:${CONFIG.ns}-pop .22s cubic-bezier(.2,.9,.3,1.2);
    font-family:-apple-system,BlinkMacSystemFont,"Segoe UI","PingFang SC","Microsoft YaHei",sans-serif}
  @keyframes ${CONFIG.ns}-pop{from{opacity:0;transform:translateY(12px) scale(.96)}to{opacity:1;transform:none}}
  .${CONFIG.ns}-dialog h3{margin:0;padding:18px 20px 10px;font-size:16px;font-weight:600;color:#0f172a}
  .${CONFIG.ns}-dialog .${CONFIG.ns}-body{padding:0 20px 4px;font-size:13px;color:#475569;line-height:1.7}
  .${CONFIG.ns}-dialog .${CONFIG.ns}-name{margin-top:8px;padding:8px 10px;background:#f1f5f9;border-radius:8px;
    font-size:12px;color:#0f172a;word-break:break-all;max-height:76px;overflow:auto}
  .${CONFIG.ns}-dialog .${CONFIG.ns}-foot{display:flex;gap:8px;justify-content:flex-end;padding:16px 20px 18px}
  .${CONFIG.ns}-btn{border:0;outline:0;cursor:pointer;font-size:13px;padding:8px 16px;border-radius:8px;
    transition:background .15s ease,opacity .15s ease}
  .${CONFIG.ns}-btn-default{background:#f1f5f9;color:#334155}
  .${CONFIG.ns}-btn-default:hover{background:#e2e8f0}
  .${CONFIG.ns}-btn-primary{background:#07c160;color:#fff}
  .${CONFIG.ns}-btn-primary:hover{background:#06ad56}

  .${CONFIG.ns}-toast{position:fixed;left:50%;top:56px;transform:translateX(-50%);z-index:2147483002;
    background:rgba(17,24,39,.92);color:#fff;font-size:13px;padding:10px 16px;border-radius:8px;
    box-shadow:0 8px 24px rgba(0,0,0,.24);animation:${CONFIG.ns}-drop .2s ease;max-width:80vw;text-align:center}
  @keyframes ${CONFIG.ns}-drop{from{opacity:0;transform:translate(-50%,-10px)}to{opacity:1;transform:translate(-50%,0)}}
  `;

  const ICONS = {
    md: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="7 10 12 15 17 10"/><line x1="12" y1="15" x2="12" y2="3"/></svg>',
    loading:
      '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M21 12a9 9 0 1 1-6.22-8.56"/></svg>',
  };

  // ---------------------------------------------------------------------------
  // UI 组件
  // ---------------------------------------------------------------------------
  const ui = {
    injectStyle() {
      if (document.getElementById(`${CONFIG.ns}-style`)) return;
      const style = document.createElement('style');
      style.id = `${CONFIG.ns}-style`;
      style.textContent = STYLE;
      document.head.appendChild(style);
    },

    toast(msg, duration = 2000) {
      document.querySelectorAll(`.${CONFIG.ns}-toast`).forEach(n => n.remove());
      const el = document.createElement('div');
      el.className = `${CONFIG.ns}-toast`;
      el.textContent = msg;
      document.body.appendChild(el);
      setTimeout(() => el.remove(), duration);
    },

    /** 确认弹窗，返回 'download' | 'copy' | null */
    confirm({ title, desc, fileName }) {
      return new Promise(resolve => {
        const mask = document.createElement('div');
        mask.className = `${CONFIG.ns}-mask`;
        mask.innerHTML = `
          <div class="${CONFIG.ns}-dialog" role="dialog" aria-modal="true">
            <h3>${title}</h3>
            <div class="${CONFIG.ns}-body">
              <div>${desc}</div>
              <div class="${CONFIG.ns}-name">${fileName}</div>
            </div>
            <div class="${CONFIG.ns}-foot">
              <button class="${CONFIG.ns}-btn ${CONFIG.ns}-btn-default" data-act="cancel">取消</button>
              <button class="${CONFIG.ns}-btn ${CONFIG.ns}-btn-default" data-act="copy">复制</button>
              <button class="${CONFIG.ns}-btn ${CONFIG.ns}-btn-primary" data-act="download">下载</button>
            </div>
          </div>`;

        const done = result => {
          document.removeEventListener('keydown', onKey, true);
          mask.remove();
          resolve(result);
        };
        const onKey = e => {
          if (e.key === 'Escape') {
            e.stopPropagation();
            done(null);
          }
        };

        mask.addEventListener('click', e => {
          if (e.target === mask) return done(null);
          const act = e.target.getAttribute?.('data-act');
          if (act) done(act === 'cancel' ? null : act);
        });
        document.addEventListener('keydown', onKey, true);
        document.body.appendChild(mask);
        mask.querySelector('[data-act="download"]')?.focus();
      });
    },
  };

  // ---------------------------------------------------------------------------
  // 可拖拽浮动按钮
  // ---------------------------------------------------------------------------
  function createFab(onClick) {
    const SIZE = 48;
    const MARGIN = 16;
    const fab = document.createElement('div');
    fab.className = `${CONFIG.ns}-fab`;
    fab.setAttribute('data-tip', '文章转 Markdown');
    fab.setAttribute('title', '文章转 Markdown');
    fab.setAttribute('role', 'button');
    fab.setAttribute('tabindex', '0');
    fab.innerHTML = ICONS.md;

    const clamp = (v, min, max) => Math.min(Math.max(v, min), max);
    const applyPos = pos => {
      const maxLeft = window.innerWidth - SIZE - MARGIN;
      const maxTop = window.innerHeight - SIZE - MARGIN;
      fab.style.left = `${clamp(pos.left, MARGIN, Math.max(MARGIN, maxLeft))}px`;
      fab.style.top = `${clamp(pos.top, MARGIN, Math.max(MARGIN, maxTop))}px`;
    };

    const defaultPos = () => ({ left: window.innerWidth - SIZE - 24, top: Math.round(window.innerHeight * 0.62) });
    let pos = utils.store.get(CONFIG.posKey, null) || defaultPos();
    applyPos(pos);

    // 拖拽逻辑：区分点击与拖动
    let dragging = false;
    let moved = false;
    let start = { x: 0, y: 0, left: 0, top: 0 };

    const onDown = e => {
      if (e.button != null && e.button !== 0) return;
      const p = e.touches ? e.touches[0] : e;
      dragging = true;
      moved = false;
      start = { x: p.clientX, y: p.clientY, left: parseFloat(fab.style.left), top: parseFloat(fab.style.top) };
      fab.classList.add('dragging');
      document.addEventListener('mousemove', onMove, { passive: false });
      document.addEventListener('mouseup', onUp);
      document.addEventListener('touchmove', onMove, { passive: false });
      document.addEventListener('touchend', onUp);
    };

    const onMove = e => {
      if (!dragging) return;
      const p = e.touches ? e.touches[0] : e;
      const dx = p.clientX - start.x;
      const dy = p.clientY - start.y;
      if (!moved && Math.hypot(dx, dy) < 4) return;
      moved = true;
      e.preventDefault();
      pos = { left: start.left + dx, top: start.top + dy };
      applyPos(pos);
    };

    const onUp = () => {
      if (!dragging) return;
      dragging = false;
      fab.classList.remove('dragging');
      document.removeEventListener('mousemove', onMove);
      document.removeEventListener('mouseup', onUp);
      document.removeEventListener('touchmove', onMove);
      document.removeEventListener('touchend', onUp);
      if (moved) {
        pos = { left: parseFloat(fab.style.left), top: parseFloat(fab.style.top) };
        utils.store.set(CONFIG.posKey, pos);
      }
    };

    fab.addEventListener('mousedown', onDown);
    fab.addEventListener('touchstart', onDown, { passive: true });
    fab.addEventListener('click', e => {
      e.preventDefault();
      e.stopPropagation();
      if (moved) moved = false;
      else onClick();
    });
    fab.addEventListener('keydown', e => {
      if (e.key === 'Enter' || e.key === ' ') {
        e.preventDefault();
        onClick();
      }
    });

    window.addEventListener('resize', () => applyPos(pos));

    fab.setBusy = busy => {
      fab.classList.toggle('busy', !!busy);
      fab.innerHTML = busy ? ICONS.loading : ICONS.md;
    };

    document.body.appendChild(fab);
    return fab;
  }

  // ---------------------------------------------------------------------------
  // 内容转换
  // ---------------------------------------------------------------------------
  const converter = {
    _service: null,

    getService() {
      if (this._service) return this._service;
      if (typeof TurndownService !== 'function') throw new Error('Turndown 未加载');

      const service = new TurndownService({
        headingStyle: 'atx',
        hr: '---',
        bulletListMarker: '-',
        codeBlockStyle: 'fenced',
        emDelimiter: '*',
        strongDelimiter: '**',
        linkStyle: 'inlined',
        preformattedCode: true,
      });

      if (typeof turndownPluginGfm !== 'undefined') service.use(turndownPluginGfm.gfm);

      // 移除无意义节点
      service.remove(['script', 'style', 'noscript', 'iframe', 'object', 'embed']);

      // 图片：优先取懒加载的 data-src
      service.addRule('lazyImage', {
        filter: 'img',
        replacement: (_content, node) => {
          const src = node.getAttribute('data-src') || node.getAttribute('src') || '';
          if (!src || src.startsWith('data:image/svg')) return '';
          const alt = (node.getAttribute('alt') || '').replace(/[\r\n]+/g, ' ').trim();
          return `\n\n![${alt}](${src})\n\n`;
        },
      });

      // 代码块：微信编辑器常将每行包成 <code> 的子节点
      service.addRule('wechatPre', {
        filter: 'pre',
        replacement: (_content, node) => {
          const codeEl = node.querySelector('code') || node;
          let lang = (codeEl.getAttribute?.('data-lang') || codeEl.className.match(/language-([\w-]+)/)?.[1] || '').trim();
          const lines = [...codeEl.childNodes].map(n => {
            const t = n.textContent ?? '';
            return t === '' ? '\n' : t.endsWith('\n') ? t : `${t}\n`;
          });
          const code = (lines.length ? lines.join('') : codeEl.textContent || '').replace(/\n{3,}/g, '\n\n').replace(/\s+$/, '');
          if (!lang) {
            // 根据 code 内容判断语言
            if (code.match(/^\s*</)) lang = 'html';
            else if (code.match(/^\s*export\s+default\s+\{/) || code.match(/^\s*module\.exports\s*=\s*{/)) lang = 'ts';
            else if (code.match(/^\s*export\s+default\s+\(/)) lang = 'jsx';
            else if (code.match(/^\s*module\.exports\s*=\s*\(/)) lang = 'jsx';
            // python
            else if (code.match(/^\s*(def|class)\s+.+:$/)) lang = 'python';
          }

          return `\n\n\`\`\`${lang}\n${code}\n\`\`\`\n\n`;
        },
      });

      // 微信小程序卡片 / 视频等富媒体节点，转为提示占位
      service.addRule('wechatCard', {
        filter: node => ['MPVOICE', 'MP-COMMON-MPAUDIO', 'MPPROFILE', 'MPCPS'].includes(node.nodeName),
        replacement: () => '',
      });

      this._service = service;
      return service;
    },

    /** 提取文章元信息 */
    getMeta() {
      const title = utils.text(utils.pick(CONFIG.titleSelectors)) || document.title.trim();
      const author = utils.text(utils.pick(CONFIG.authorSelectors));
      const time = utils.text(utils.pick(CONFIG.timeSelectors));
      return { title, author, time, url: location.href.split('#')[0] };
    },

    /** 转换为 Markdown 全文（含 front matter 风格头部） */
    toMarkdown() {
      const contentEl = utils.pick(CONFIG.contentSelectors);
      if (!contentEl) throw new Error('未找到文章正文，请确认当前为公众号文章页');

      // 克隆节点避免污染原页面
      const clone = contentEl.cloneNode(true);
      const body = this.getService().turndown(clone).replace(/\n{3,}/g, '\n\n').replace(/[ \t]+$/gm, '').trim();
      if (!body) throw new Error('文章内容为空');

      const meta = this.getMeta();
      const head = [`# ${meta.title}`, ''];
      const info = [meta.author && `作者：${meta.author}`, meta.time && `时间：${meta.time}`].filter(Boolean).join(' · ');
      if (info) head.push(`> ${info}`, '');
      head.push(`> 原文：${meta.url}`, '', '---', '');

      return { meta, markdown: `${head.join('\n')}\n${body}\n` };
    },
  };

  // ---------------------------------------------------------------------------
  // 主流程
  // ---------------------------------------------------------------------------
  let running = false;

  async function handleExport(fab) {
    if (running) return;
    running = true;
    try {
      const { meta, markdown } = converter.toMarkdown();
      const fileName = `${utils.safeFileName(meta.title)}.md`;

      const action = await ui.confirm({
        title: '导出为 Markdown',
        desc: `共约 ${markdown.length.toLocaleString()} 字符，确认后将保存为文件：`,
        fileName,
      });
      if (!action) return;

      fab?.setBusy(true);
      await utils.sleep(120);

      if (action === 'copy') {
        const ok = await utils.copy(markdown);
        ui.toast(ok ? '已复制到剪贴板' : '复制失败，请改用下载');
      } else {
        utils.download(fileName, markdown);
        ui.toast('已开始下载');
      }
    } catch (err) {
      console.error('[mp2md]', err);
      ui.toast(err?.message || '转换失败');
    } finally {
      fab?.setBusy(false);
      running = false;
    }
  }

  // ---------------------------------------------------------------------------
  // 初始化（延迟注入，规避页面初始化阶段的检测）
  // ---------------------------------------------------------------------------
  function isArticlePage() {
    return !!utils.pick(CONFIG.contentSelectors) && !!utils.pick(CONFIG.titleSelectors);
  }

  async function bootstrap() {
    // 等待页面空闲 + 固定延迟，降低被注入检测识别的概率
    await new Promise(resolve => {
      if (document.readyState === 'complete') return resolve();
      window.addEventListener('load', resolve, { once: true });
    });
    await utils.sleep(CONFIG.injectDelay);

    // 正文可能异步渲染，做有限次重试
    for (let i = 0; i < 10 && !isArticlePage(); i++) await utils.sleep(500);
    if (!isArticlePage()) return;

    ui.injectStyle();
    const fab = createFab(() => handleExport(fab));

    if (typeof GM_registerMenuCommand === 'function') {
      GM_registerMenuCommand('导出为 Markdown', () => handleExport(fab));
      GM_registerMenuCommand('重置按钮位置', () => {
        utils.store.set(CONFIG.posKey, null);
        location.reload();
      });
    }
  }

  bootstrap();
})();
