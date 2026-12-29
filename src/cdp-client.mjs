// Zero-dependency CDP client using Node 22/24 built-in fetch & WebSocket

export async function getCdpVersion(port, timeoutMs = 1500) {
  const ac = new AbortController();
  const t = setTimeout(() => ac.abort(), timeoutMs);
  try {
    const res = await fetch(`http://localhost:${port}/json/version`, { signal: ac.signal });
    if (!res.ok) return null;
    return await res.json();
  } catch {
    return null;
  } finally {
    clearTimeout(t);
  }
}

export async function listCdpPages(port, timeoutMs = 2000) {
  const ac = new AbortController();
  const t = setTimeout(() => ac.abort(), timeoutMs);
  try {
    const res = await fetch(`http://localhost:${port}/json/list`, { signal: ac.signal });
    if (!res.ok) return [];
    const list = await res.json();
    return list.filter(x => x.type === 'page' && x.webSocketDebuggerUrl && !x.url.startsWith('devtools://'));
  } catch {
    return [];
  } finally {
    clearTimeout(t);
  }
}

export async function findTargetPage(port, urlIncludes = '', titleIncludes = '') {
  const pages = await listCdpPages(port);
  if (!pages.length) return null;
  if (titleIncludes) {
    const matchedTitle = pages.find(p => (p.title || '').includes(titleIncludes));
    if (matchedTitle) return matchedTitle;
  }
  if (urlIncludes) {
    const matched = pages.find(p => (p.url || '').includes(urlIncludes));
    if (matched) return matched;
  }
  const nonBg = pages.find(p => !(p.url || '').includes('background') && !(p.url || '').startsWith('data:'));
  return nonBg || pages[0];
}

export class CdpSession {
  constructor(wsUrl) {
    this.wsUrl = wsUrl;
    this.seq = 0;
    this.pending = new Map();
    this.ws = null;
  }

  async connect(timeoutMs = 5000) {
    this.ws = new WebSocket(this.wsUrl);
    await new Promise((resolve, reject) => {
      const t = setTimeout(() => reject(new Error('CDP WebSocket connect timeout')), timeoutMs);
      this.ws.addEventListener('open', () => { clearTimeout(t); resolve(); });
      this.ws.addEventListener('error', (e) => { clearTimeout(t); reject(new Error(e.message || 'CDP WS error')); });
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
    await this.send('Runtime.enable');
  }

  send(method, params = {}, timeoutMs = 15000) {
    return new Promise((resolve, reject) => {
      const id = ++this.seq;
      const t = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`CDP timeout on ${method}`));
      }, timeoutMs);
      this.pending.set(id, {
        resolve: (v) => { clearTimeout(t); resolve(v); },
        reject: (e) => { clearTimeout(t); reject(e); },
      });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }

  async eval(expression) {
    const res = await this.send('Runtime.evaluate', {
      expression,
      returnByValue: true,
      awaitPromise: true,
    });
    if (res.exceptionDetails) {
      const detail = res.exceptionDetails.exception?.description || res.exceptionDetails.text || 'Eval failed';
      throw new Error(detail);
    }
    return res.result?.value;
  }

  async insertText(text) {
    await this.send('Input.insertText', { text });
  }

  async pressEnter() {
    await this.send('Input.dispatchKeyEvent', {
      type: 'keyDown',
      windowsVirtualKeyCode: 13,
      nativeVirtualKeyCode: 13,
      key: 'Enter',
      code: 'Enter',
      text: '\r',
    });
    await this.send('Input.dispatchKeyEvent', {
      type: 'keyUp',
      windowsVirtualKeyCode: 13,
      nativeVirtualKeyCode: 13,
      key: 'Enter',
      code: 'Enter',
    });
  }

  close() {
    try { this.ws?.close(); } catch {}
  }
}
