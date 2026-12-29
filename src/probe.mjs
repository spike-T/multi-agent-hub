import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const HUB_ROOT = path.resolve(__dirname, '..');

const TARGETS = [
  { id: 'doubao_ds1214', name: 'Doubao', port: 9231 },
  { id: 'deepseek_harness', name: 'DeepSeek Harness', port: 9232 },
  { id: 'qwen_work', name: 'QwenWorkCN', port: 9233 },
  { id: 'workbuddy', name: 'WorkBuddy-app', port: 9234 },
];

class MiniCDP {
  constructor(wsUrl) {
    this.wsUrl = wsUrl;
    this.id = 0;
    this.pending = new Map();
  }
  async connect() {
    this.ws = new WebSocket(this.wsUrl);
    await new Promise((resolve, reject) => {
      const t = setTimeout(() => reject(new Error('WS connect timeout')), 5000);
      this.ws.addEventListener('open', () => { clearTimeout(t); resolve(); });
      this.ws.addEventListener('error', (e) => { clearTimeout(t); reject(new Error(e.message || 'WS error')); });
    });
    this.ws.addEventListener('message', (ev) => {
      try {
        const msg = JSON.parse(typeof ev.data === 'string' ? ev.data : ev.data.toString());
        if (msg.id && this.pending.has(msg.id)) {
          const { resolve, reject } = this.pending.get(msg.id);
          this.pending.delete(msg.id);
          if (msg.error) reject(new Error(msg.error.message || JSON.stringify(msg.error)));
          else resolve(msg.result);
        }
      } catch {}
    });
  }
  send(method, params = {}) {
    return new Promise((resolve, reject) => {
      const id = ++this.id;
      const t = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`CDP timeout: ${method}`));
      }, 8000);
      this.pending.set(id, {
        resolve: (v) => { clearTimeout(t); resolve(v); },
        reject: (e) => { clearTimeout(t); reject(e); },
      });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }
  async evalExpr(expression) {
    const res = await this.send('Runtime.evaluate', {
      expression,
      returnByValue: true,
      awaitPromise: true,
    });
    if (res.exceptionDetails) {
      throw new Error(res.exceptionDetails.text || 'Eval exception');
    }
    return res.result?.value;
  }
  close() {
    try { this.ws?.close(); } catch {}
  }
}

const PROBE_EXPRESSION = `(() => {
  const isVisible = (el) => {
    if (!el) return false;
    const r = el.getBoundingClientRect();
    const s = getComputedStyle(el);
    return r.width > 4 && r.height > 4 && s.visibility !== 'hidden' && s.display !== 'none' && s.opacity !== '0';
  };
  const cssPath = (el) => {
    if (!el) return '';
    if (el.getAttribute('data-testid')) return '[data-testid="' + el.getAttribute('data-testid') + '"]';
    if (el.id && !/^\\d/.test(el.id) && el.id.length < 40) return '#' + CSS.escape(el.id);
    const tag = el.tagName.toLowerCase();
    const attrs = ['aria-label', 'placeholder', 'role', 'contenteditable', 'type'];
    for (const a of attrs) {
      const v = el.getAttribute(a);
      if (v && v.length < 40) return tag + '[' + a + '="' + v.replace(/"/g, '\\\\"') + '"]';
    }
    const cls = (typeof el.className === 'string' ? el.className : '')
      .split(/\\s+/).filter(c => c && !/^[a-z0-9_-]{12,}$/i.test(c) && !/^css-/.test(c)).slice(0, 2);
    return cls.length ? tag + '.' + cls.map(c => CSS.escape(c)).join('.') : tag;
  };
  const info = (el) => {
    const r = el.getBoundingClientRect();
    return {
      tag: el.tagName.toLowerCase(),
      selector: cssPath(el),
      dataTestId: el.getAttribute('data-testid') || '',
      ariaLabel: el.getAttribute('aria-label') || '',
      placeholder: el.getAttribute('placeholder') || el.getAttribute('data-placeholder') || '',
      role: el.getAttribute('role') || '',
      text: (el.innerText || el.textContent || '').trim().replace(/\\s+/g, ' ').slice(0, 60),
      className: (typeof el.className === 'string' ? el.className : '').slice(0, 100),
      rect: { x: Math.round(r.x), y: Math.round(r.y), w: Math.round(r.width), h: Math.round(r.height) },
    };
  };

  // 1. Inputs
  const inputs = Array.from(document.querySelectorAll('textarea, [contenteditable="true"], [role="textbox"], input[type="text"]'))
    .filter(isVisible)
    .map(info)
    .sort((a, b) => (b.rect.w * b.rect.h) - (a.rect.w * a.rect.h))
    .slice(0, 8);

  // 2. Key buttons (new chat, model switch, send, stop, deepseek)
  const keywords = /新对话|新建|开启新|new chat|new thread|模型|deepseek|flash|1214|发送|send|停止|stop|暂停|深度思考|r1|v3|豆包|千问|qwen/i;
  const clickables = Array.from(document.querySelectorAll('button, [role="button"], [data-testid], a, div[class*="model"], span[class*="model"], div[class*="send"], div[class*="new"]'))
    .filter(isVisible)
    .map(info)
    .filter(x => keywords.test(x.text + ' ' + x.ariaLabel + ' ' + x.dataTestId + ' ' + x.className))
    .slice(0, 35);

  // 3. Message containers
  const msgCandidates = Array.from(document.querySelectorAll('[data-testid*="message"], [data-testid*="chat"], [class*="message"], [class*="markdown"], [class*="prose"], article'))
    .filter(isVisible)
    .map(el => ({
      ...info(el),
      textLen: (el.innerText || '').trim().length,
    }))
    .filter(x => x.textLen > 10)
    .slice(-10);

  return {
    title: document.title,
    url: location.href,
    viewport: { w: window.innerWidth, h: window.innerHeight },
    inputs,
    clickables,
    msgCandidates,
  };
})()`;

const results = {};

for (const t of TARGETS) {
  try {
    const res = await fetch(`http://localhost:${t.port}/json/list`);
    const list = await res.json();
    const pages = list.filter(x => x.type === 'page' && x.webSocketDebuggerUrl && !x.url.startsWith('devtools://'));
    console.log(`\n=== ${t.name} (:${t.port}) | pages=${pages.length} ===`);
    const pageReports = [];
    for (const p of pages) {
      console.log(`  - page: "${p.title}" | ${p.url.slice(0, 100)}`);
      const cdp = new MiniCDP(p.webSocketDebuggerUrl);
      try {
        await cdp.connect();
        await cdp.send('Runtime.enable');
        const data = await cdp.evalExpr(PROBE_EXPRESSION);
        pageReports.push({ id: p.id, title: p.title, url: p.url, ...data });
      } catch (e) {
        pageReports.push({ id: p.id, title: p.title, url: p.url, error: e.message });
      } finally {
        cdp.close();
      }
    }
    results[t.id] = { ok: true, port: t.port, name: t.name, pages: pageReports };
  } catch (e) {
    console.log(`\n=== ${t.name} (:${t.port}) ERROR: ${e.message} ===`);
    results[t.id] = { ok: false, port: t.port, name: t.name, error: e.message };
  }
}

const outDir = path.join(HUB_ROOT, '.hub');
fs.mkdirSync(outDir, { recursive: true });
const outPath = path.join(outDir, 'probe-report.json');
fs.writeFileSync(outPath, JSON.stringify(results, null, 2), 'utf8');
console.log('\nSaved full probe report to:', outPath);

// Print concise summary
for (const [id, r] of Object.entries(results)) {
  if (!r.ok) { console.log(`[FAIL] ${id}: ${r.error}`); continue; }
  const mainPage = r.pages.find(p => (p.inputs?.length || 0) > 0) || r.pages[0];
  if (!mainPage) { console.log(`[EMPTY] ${id}: no pages`); continue; }
  console.log(`\n[${id}] Main Page: "${mainPage.title}" (${mainPage.url?.slice(0, 80)})`);
  console.log(`  Inputs (${mainPage.inputs?.length || 0}):`, (mainPage.inputs || []).slice(0, 3).map(x => `${x.selector} | ph="${x.placeholder}" | tid="${x.dataTestId}"`));
  console.log(`  Key Buttons (${mainPage.clickables?.length || 0}):`, (mainPage.clickables || []).slice(0, 12).map(x => `${x.selector} | txt="${x.text}" | tid="${x.dataTestId}"`));
  console.log(`  Msg Samples (${mainPage.msgCandidates?.length || 0}):`, (mainPage.msgCandidates || []).slice(-3).map(x => `${x.selector} | tid="${x.dataTestId}" | len=${x.textLen}`));
}
