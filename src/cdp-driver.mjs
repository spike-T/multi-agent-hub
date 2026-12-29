import { findTargetPage, CdpSession } from './cdp-client.mjs';

const sleep = (ms) => new Promise(r => setTimeout(r, ms));

// --- Pure generation-completion helpers (DS-130, unit-testable, no CDP needed) ---

const TRANSIENT_OPENING_KEYWORDS = [
  '开始执行', '先查看', '正在查看', '先检查', '正在检查', '正在执行',
  '先读取', '稍等', '马上', '先备份', '先定位', '我来看看', '让我先',
];

/**
 * True when `text` is a short transitional opening reply (e.g. "我现在开始执行…").
 * Length must be > 0 and < 120 chars after trimming, and hit a known opening keyword.
 */
export function isTransientOpeningReply(text) {
  const t = (text || '').trim();
  if (!t || t.length >= 120) return false;
  return TRANSIENT_OPENING_KEYWORDS.some(k => t.includes(k));
}

/**
 * DS-131: standard task-code pattern shared by extractTaskCode / isForeignTaskReply.
 * Boundaries use lookaround (not \b) so "DS-130已完成" (CJK right after a digit)
 * still matches, while filenames like "ds-130-report.md" are not mis-split.
 */
const TASK_CODE_SOURCE = '(?:DS-\\d+|ALG-\\d+[A-Z]?|RUST-\\d+[A-Z]?|TOOL-\\d+)';
const TASK_CODE_NEXT_GUARD = '(?![A-Za-z0-9]|-[A-Za-z0-9])';

/**
 * Extract a standard task code (DS-xxx / ALG-xxx[A] / RUST-xxx[A] / TOOL-xxx)
 * from a prompt header or a reply opening. Returns the upper-cased code or ''.
 * 1) Prefer the line that carries 「【任务编号】」.
 * 2) Otherwise accept a task code located at the very start of the text.
 */
export function extractTaskCode(text) {
  const raw = text == null ? '' : String(text);
  if (!raw.trim()) return '';

  const lineCodeRe = new RegExp(`(?<![A-Za-z0-9_-])${TASK_CODE_SOURCE}${TASK_CODE_NEXT_GUARD}`, 'gi');
  for (const line of raw.split(/\r?\n/)) {
    if (!/【\s*任务编号\s*】/.test(line)) continue;
    lineCodeRe.lastIndex = 0;
    const m = lineCodeRe.exec(line);
    if (m) return m[0].toUpperCase();
  }

  const head = raw.replace(/^\s+/, '').replace(/^[【\[（(]\s*/, '');
  const startRe = new RegExp(`^${TASK_CODE_SOURCE}${TASK_CODE_NEXT_GUARD}`, 'i');
  const hm = startRe.exec(head);
  if (hm) return hm[0].toUpperCase();
  return '';
}

const TASK_STATUS_WORDS_ZH = ['已完成', '通过验收', '汇报', '完工', '收口'];
const TASK_STATUS_WORDS_EN_RE = /^(?:done|completed)(?![A-Za-z])/i;
const MENTION_GAP_RE = /^[\s:：,，.。;；、|/\-—–_~*"'“”‘’()（）\[\]【】<>《》]+/;

function followedByTaskStatusWord(after) {
  const gap = MENTION_GAP_RE.exec(after);
  const gapLen = gap ? gap[0].length : 0;
  if (gapLen > 10) return false;
  const rest = after.slice(gapLen);
  if (TASK_STATUS_WORDS_ZH.some(w => rest.startsWith(w))) return true;
  return TASK_STATUS_WORDS_EN_RE.test(rest);
}

/**
 * DS-131: detect that `replyText` is a stale reply from a DIFFERENT task (串台老回执).
 * - No expected task code in promptText -> false.
 * - Empty reply, or reply already mentions expected (case-insensitive) -> false.
 * - Otherwise scan the first 400 chars of the reply for another standard task code
 *   immediately followed by a completion/status word (e.g. "DS-130 已完成").
 */
export function isForeignTaskReply(replyText, promptText) {
  const expected = extractTaskCode(promptText);
  if (!expected) return false;
  const reply = typeof replyText === 'string' ? replyText : '';
  if (!reply.trim()) return false;
  if (reply.toLowerCase().includes(expected.toLowerCase())) return false;

  const head = reply.slice(0, 400);
  const expectedUpper = expected.toUpperCase();
  const codeRe = new RegExp(`(?<![A-Za-z0-9])${TASK_CODE_SOURCE}${TASK_CODE_NEXT_GUARD}`, 'gi');
  let m;
  while ((m = codeRe.exec(head)) !== null) {
    if (m[0].toUpperCase() === expectedUpper) continue;
    const after = head.slice(m.index + m[0].length, m.index + m[0].length + 24);
    if (followedByTaskStatusWord(after)) return true;
  }
  return false;
}

/**
 * Decide whether a CDP generation stream should be considered finished.
 * All conditions must hold. A transient opening reply requires a longer quiet
 * window (max(stableMs, 15000)) to avoid premature "done" while the model is
 * only uttering its transitional "我先看看…" before tool use.
 * DS-131: optional promptText enables cross-talk rejection — a stale reply from
 * another task never counts as this task's completion.
 */
export function shouldConsiderGenerationDone({
  seenActivity,
  isGenerating,
  isBusy,
  lastText,
  beforeLastText,
  quietForMs,
  stableMs,
  consecutiveIdleTicks,
  minIdleTicks = 2,
  promptText = '',
}) {
  if (!seenActivity) return false;
  if (isForeignTaskReply(lastText, promptText)) return false;
  if (isGenerating || isBusy) return false;
  if (!lastText || lastText === beforeLastText) return false;
  if (consecutiveIdleTicks < minIdleTicks) return false;
  const requiredQuietMs = isTransientOpeningReply(lastText)
    ? Math.max(stableMs, 15000)
    : stableMs;
  return quietForMs >= requiredQuietMs;
}

/**
 * Resolve the effective timeout (seconds): explicit taskOpts.timeoutSec wins,
 * then workerCfg.defaultTimeoutSec, finally the DS-130 default of 360.
 */
export function resolveTimeoutSec(taskOpts = {}, workerCfg = {}) {
  const explicit = taskOpts.timeoutSec;
  if (typeof explicit === 'number' && Number.isFinite(explicit) && explicit > 0) return explicit;
  const cfg = workerCfg?.defaultTimeoutSec;
  if (typeof cfg === 'number' && Number.isFinite(cfg) && cfg > 0) return cfg;
  return 360;
}

/**
 * Dynamically list project groups in Doubao sidebar ([data-testid="project-grouped-section"])
 */
export async function listWorkerProjects(workerCfg) {
  if (!workerCfg?.supportsProjects || !workerCfg.cdpPort) return [];
  const page = await findTargetPage(workerCfg.cdpPort, workerCfg.pageUrlIncludes, workerCfg.pageTitleIncludes);
  if (!page) return [];
  const cdp = new CdpSession(page.webSocketDebuggerUrl);
  await cdp.connect();
  try {
    const projects = await cdp.eval(`(() => {
      const sec = document.querySelector('[data-testid="project-grouped-section"]');
      if (!sec) return [];
      const homeBtns = Array.from(sec.querySelectorAll('button[aria-label="项目主页"]'));
      const seen = new Set();
      const out = [];
      for (const btn of homeBtns) {
        let cur = btn.parentElement;
        let name = '';
        for (let i = 0; i < 4 && cur && cur !== sec; i++) {
          const txt = (cur.innerText || '').trim().replace(/\\s+/g, ' ');
          if (txt && txt.length < 60) { name = txt; break; }
          cur = cur.parentElement;
        }
        if (name && !seen.has(name)) {
          seen.add(name);
          out.push({ name, hasNewChatBtn: Boolean(cur && cur.querySelector('button[aria-label="新对话"]')) });
        }
      }
      return out;
    })()`);
    return Array.isArray(projects) ? projects : [];
  } finally {
    cdp.close();
  }
}

/**
 * Universal Electron Desktop CDP Driver with:
 * - Project-scoped new chat (Doubao sidebar project groups, never polluting 主对话)
 * - Model selection & verification via CDP mouse events
 * - Live streaming progress callback
 */
export async function runCdpTask(workerCfg, taskOpts) {
  const {
    prompt,
    sessionMode = 'continue', // 'new' | 'continue'
    projectName = workerCfg.supportsProjects ? (workerCfg.defaultProject || '') : '',
    model = '',
    targetModelKeyword = '',
    timeoutSec,
    stableMs = 2200,
    onProgress = () => {},
  } = taskOpts;

  // Effective timeout: explicit timeoutSec > workerCfg.defaultTimeoutSec > DS-130 default (360s)
  const effectiveTimeoutSec = resolveTimeoutSec(taskOpts, workerCfg);

  // Determine effective model keyword to match/verify
  const requestedModel = (model || '').trim();
  const skipModelSwitch = requestedModel.startsWith('(') || requestedModel === '自动';
  const effectiveModelKw = skipModelSwitch
    ? (requestedModel === '自动' ? '自动' : '')
    : (requestedModel || targetModelKeyword || workerCfg.targetModelKeyword || '');

  onProgress({ stage: 'connecting', message: `正在连接 ${workerCfg.label} CDP (:${workerCfg.cdpPort})...` });
  const page = await findTargetPage(workerCfg.cdpPort, workerCfg.pageUrlIncludes, workerCfg.pageTitleIncludes);
  if (!page) {
    throw new Error(`Worker "${workerCfg.label}" CDP port :${workerCfg.cdpPort} is not reachable or has no open page.`);
  }

  const cdp = new CdpSession(page.webSocketDebuggerUrl);
  await cdp.connect();

  const sel = workerCfg.selectors || {};

  try {
    // 1. Handle sessionMode ('new' vs 'continue'), with project-group targeting for Doubao
    if (sessionMode === 'new') {
      if (workerCfg.supportsProjects && projectName && projectName !== '主对话') {
        onProgress({ stage: 'new_chat', message: `正在豆包项目组「${projectName}」内新建对话...` });
        const projCoords = await cdp.eval(`(() => {
          const sec = document.querySelector('[data-testid="project-grouped-section"]');
          if (!sec) return { ok: false, reason: '未找到项目分组区域' };
          const targetName = ${JSON.stringify(projectName)};
          const homeBtns = Array.from(sec.querySelectorAll('button[aria-label="项目主页"]'));
          for (const btn of homeBtns) {
            let cur = btn.parentElement;
            let name = '';
            for (let i = 0; i < 4 && cur && cur !== sec; i++) {
              const txt = (cur.innerText || '').trim().replace(/\\s+/g, ' ');
              if (txt && txt.length < 60) { name = txt; break; }
              cur = cur.parentElement;
            }
            if (name === targetName || name.includes(targetName)) {
              cur.scrollIntoView({ block: 'center' });
              const rowRect = cur.getBoundingClientRect();
              const newBtn = cur.querySelector('button[aria-label="新对话"]');
              const btnRect = newBtn ? newBtn.getBoundingClientRect() : null;
              return {
                ok: true,
                name,
                row: { x: rowRect.x + rowRect.width / 2, y: rowRect.y + rowRect.height / 2 },
                newBtn: btnRect && btnRect.width > 2 ? { x: btnRect.x + btnRect.width / 2, y: btnRect.y + btnRect.height / 2 } : null,
              };
            }
          }
          return { ok: false, reason: '未找到名为「' + targetName + '」的项目组' };
        })()`);

        if (!projCoords?.ok) {
          throw new Error(`Doubao project targeting failed: ${projCoords?.reason || 'unknown'}`);
        }

        // Hover project row first so action buttons become visible/active
        await cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: projCoords.row.x, y: projCoords.row.y });
        await sleep(300);

        // Re-read new chat button rect after hover and click it
        const clickRes = await cdp.eval(`(() => {
          const sec = document.querySelector('[data-testid="project-grouped-section"]');
          const targetName = ${JSON.stringify(projectName)};
          const homeBtns = Array.from(sec.querySelectorAll('button[aria-label="项目主页"]'));
          for (const btn of homeBtns) {
            let cur = btn.parentElement;
            let name = '';
            for (let i = 0; i < 4 && cur && cur !== sec; i++) {
              const txt = (cur.innerText || '').trim().replace(/\\s+/g, ' ');
              if (txt && txt.length < 60) { name = txt; break; }
              cur = cur.parentElement;
            }
            if (name === targetName || name.includes(targetName)) {
              const newBtn = cur.querySelector('button[aria-label="新对话"]');
              if (newBtn) {
                const r = newBtn.getBoundingClientRect();
                newBtn.click();
                return { ok: true, x: r.x + r.width / 2, y: r.y + r.height / 2 };
              }
            }
          }
          return { ok: false };
        })()`);

        if (!clickRes?.ok) {
          throw new Error(`无法点击项目组「${projectName}」的新对话按钮`);
        }
        await sleep(1200);
      } else if (sel.newChat) {
        onProgress({ stage: 'new_chat', message: '正在开启新对话窗口...' });
        const clickedNew = await cdp.eval(`(() => {
          const list = Array.from(document.querySelectorAll(${JSON.stringify(sel.newChat)}));
          const txtMatch = ${JSON.stringify(sel.newChatTextMatch || '')};
          const btn = txtMatch
            ? list.find(el => (el.innerText || el.textContent || '').includes(txtMatch))
            : list.find(el => {
                const r = el.getBoundingClientRect();
                return r.width > 4 && r.height > 4;
              });
          if (!btn) return false;
          btn.click();
          return true;
        })()`);
        if (clickedNew) {
          await sleep(1200);
        }
      }
    } else {
      onProgress({ stage: 'continue_chat', message: '在当前老对话中继续执行...' });
    }

    // 2. Verify / switch target model if requested
    let activeModel = '';
    if (sel.modelTrigger) {
      activeModel = await cdp.eval(`(() => {
        const el = document.querySelector(${JSON.stringify(sel.modelTrigger)});
        return el ? (el.innerText || el.getAttribute('aria-label') || '').trim() : '';
      })()`);

      // Match helper: handles "DeepSeek V4.1 Flash" vs Doubao's "DeepSeek V4.1 Fla h"
      const matchTokens = effectiveModelKw
        ? effectiveModelKw.toLowerCase().split(/\s+/).filter(t => t.length >= 2 && t !== 'flash')
        : [];
      const isAlreadyMatched = !effectiveModelKw || (
        activeModel.toLowerCase().includes(effectiveModelKw.toLowerCase()) ||
        (matchTokens.length > 0 && matchTokens.every(tok => activeModel.toLowerCase().includes(tok)))
      );

      if (effectiveModelKw && activeModel && !isAlreadyMatched) {
        onProgress({ stage: 'switch_model', message: `当前为「${activeModel.replace(/\s+/g, ' ')}」，正在自动切换到 ${effectiveModelKw}...` });
        const findMenuItemExpr = `(() => {
          const fullKw = ${JSON.stringify(effectiveModelKw.toLowerCase())};
          const tokens = ${JSON.stringify(matchTokens)};
          const wantFlash = /flash|1214/i.test(fullKw);
          const trigger = document.querySelector(${JSON.stringify(sel.modelTrigger)});
          const all = Array.from(document.querySelectorAll('div, span, li, button, [role="menuitem"], [role="option"]')).filter(el => {
            if (trigger && (trigger === el || trigger.contains(el))) return false;
            const r = el.getBoundingClientRect();
            if (r.width < 10 || r.height < 10) return false;
            const t = (el.innerText || '').trim().toLowerCase();
            if (!t || t.length >= 80) return false;
            if (t.includes(fullKw)) return true;
            return tokens.length > 0 && tokens.every(tok => t.includes(tok));
          });
          const leaf = all.filter(el => !all.some(o => o !== el && el.contains(o)));
          const preferred = wantFlash
            ? (leaf.find(el => /1214|fla/i.test(el.innerText || '')) || leaf[0])
            : leaf[0];
          if (!preferred) return null;
          const r = preferred.getBoundingClientRect();
          return {
            text: (preferred.innerText || '').trim().replace(/\\s+/g, ' '),
            x: r.x + r.width / 2,
            y: r.y + r.height / 2,
          };
        })()`;

        let matchItem = await cdp.eval(findMenuItemExpr);
        if (!matchItem) {
          const triggerRect = await cdp.eval(`(() => {
            const el = document.querySelector(${JSON.stringify(sel.modelTrigger)});
            if (!el) return null;
            el.scrollIntoView({ block: 'nearest' });
            const r = el.getBoundingClientRect();
            return { x: r.x + r.width / 2, y: r.y + r.height / 2 };
          })()`);
          if (triggerRect) {
            await cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: triggerRect.x, y: triggerRect.y });
            await cdp.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: triggerRect.x, y: triggerRect.y, button: 'left', clickCount: 1 });
            await cdp.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: triggerRect.x, y: triggerRect.y, button: 'left', clickCount: 1 });
          }
          await sleep(800);
          matchItem = await cdp.eval(findMenuItemExpr);
        }

        if (matchItem) {
          await cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: matchItem.x, y: matchItem.y });
          await cdp.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: matchItem.x, y: matchItem.y, button: 'left', clickCount: 1 });
          await cdp.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: matchItem.x, y: matchItem.y, button: 'left', clickCount: 1 });
        }
        await sleep(800);
        activeModel = await cdp.eval(`(() => {
          const el = document.querySelector(${JSON.stringify(sel.modelTrigger)});
          return el ? (el.innerText || el.getAttribute('aria-label') || '').trim() : '';
        })()`);
        const verified = activeModel.toLowerCase().includes(effectiveModelKw.toLowerCase()) ||
          (matchTokens.length > 0 && matchTokens.every(tok => activeModel.toLowerCase().includes(tok)));
        if (!verified) {
          throw new Error(`Model verification failed on "${workerCfg.label}": expected "${effectiveModelKw}", got "${activeModel}" (auto-switch target: "${matchItem?.text || ''}")`);
        }
      }
      if (activeModel) {
        onProgress({ stage: 'model_verified', activeModel, message: `模型校验通过: ${activeModel.replace(/\s+/g, ' ')}` });
      }
    }

    // 3. Snapshot message state BEFORE sending
    const beforeSnap = await cdp.eval(buildReadMessagesExpr(sel.messageItems));

    // 4. Focus input & inject prompt silently via CDP Input.insertText
    onProgress({ stage: 'injecting', message: `正在后台静默注入指令 (${prompt.length} 字)...` });
    const focused = await cdp.eval(`(() => {
      const inputs = Array.from(document.querySelectorAll(${JSON.stringify(sel.input || 'textarea, [contenteditable="true"]')}));
      const el = inputs.find(x => {
        const r = x.getBoundingClientRect();
        return r.width > 20 && r.height > 10;
      });
      if (!el) return { ok: false, reason: 'Input element not found' };
      el.focus();
      if (el.tagName === 'TEXTAREA' || el.tagName === 'INPUT') {
        el.value = '';
      } else {
        const range = document.createRange();
        range.selectNodeContents(el);
        const s = window.getSelection();
        s.removeAllRanges();
        s.addRange(range);
      }
      return { ok: true, tag: el.tagName };
    })()`);

    if (!focused?.ok) {
      throw new Error(`Cannot locate input box on "${workerCfg.label}": ${focused?.reason || 'unknown'}`);
    }

    await cdp.insertText(prompt);
    await sleep(300);

    // 5. Trigger send
    const clickedSend = sel.sendButton ? await cdp.eval(`(() => {
      const list = Array.from(document.querySelectorAll(${JSON.stringify(sel.sendButton)}));
      const btn = list.find(el => {
        const r = el.getBoundingClientRect();
        return r.width > 4 && r.height > 4 && !el.disabled && el.getAttribute('aria-disabled') !== 'true';
      });
      if (!btn) return false;
      btn.click();
      return true;
    })()`) : false;

    if (!clickedSend) {
      await cdp.pressEnter();
    }

    onProgress({ stage: 'generating', message: '指令已发送，等待模型响应...', charCount: 0, partialText: '' });

    // 6. Wait for generation to start & finish
    const startTs = Date.now();
    const deadline = startTs + effectiveTimeoutSec * 1000;
    let lastText = '';
    let lastChangedAt = Date.now();
    let seenActivity = false;
    let lastReportedLen = -1;
    let consecutiveIdleTicks = 0;

    while (Date.now() < deadline) {
      await sleep(700);
      const state = await cdp.eval(`(() => {
        const stopSel = ${JSON.stringify(sel.stopButton || '')};
        let isGenerating = false;
        if (stopSel) {
          const stopEls = Array.from(document.querySelectorAll(stopSel));
          isGenerating = stopEls.some(el => {
            const r = el.getBoundingClientRect();
            const s = getComputedStyle(el);
            return r.width > 4 && r.height > 4 && s.display !== 'none' && s.visibility !== 'hidden';
          });
        }
        const snap = (${buildReadMessagesExpr(sel.messageItems)});
        // Busy indicators: small visible loading/spinner/aria-busy elements (oversized
        // containers are excluded to avoid永久误报卡死), or a short active hint inside
        // the last message (思考中/执行中/运行中/正在执行/调用工具).
        const isVisibleSmall = (el) => {
          const r = el.getBoundingClientRect();
          if (r.width < 4 || r.height < 4) return false;
          if (r.width > 600 || r.height > 600) return false;
          const s = getComputedStyle(el);
          return s.display !== 'none' && s.visibility !== 'hidden';
        };
        let isBusy = Array.from(document.querySelectorAll(
          '[aria-busy="true"], [data-testid*="loading"], [class*="spinner"], [class*="loading"]'
        )).some(isVisibleSmall);
        if (!isBusy && snap.lastText && snap.lastText.length < 120) {
          const hints = ['思考中', '执行中', '运行中', '正在执行', '调用工具'];
          isBusy = hints.some(h => snap.lastText.includes(h));
        }
        return { isGenerating, isBusy, ...snap };
      })()`);

      // DS-131: a stale reply from a previous task (串台老回执) must not count as
      // activity and must not overwrite lastText — keep waiting for this task's reply.
      const foreignReply = isForeignTaskReply(state.lastText, prompt);
      const hasNewReply = !foreignReply && (state.count > beforeSnap.count || (state.lastText && state.lastText !== beforeSnap.lastText));
      if (state.isGenerating || hasNewReply) {
        seenActivity = true;
      }

      if (!foreignReply && state.lastText !== lastText) {
        lastText = state.lastText;
        lastChangedAt = Date.now();
      }

      if (state.isGenerating || state.isBusy) {
        consecutiveIdleTicks = 0;
      } else {
        consecutiveIdleTicks += 1;
      }

      if (seenActivity && lastText && lastText !== beforeSnap.lastText && lastText.length !== lastReportedLen) {
        lastReportedLen = lastText.length;
        onProgress({
          stage: 'generating',
          message: `正在生成中（已输出 ${lastText.length} 字）...`,
          charCount: lastText.length,
          partialText: lastText.slice(-1500),
          elapsedMs: Date.now() - startTs,
        });
      }

      const quietForMs = Date.now() - lastChangedAt;
      const done = shouldConsiderGenerationDone({
        seenActivity,
        isGenerating: state.isGenerating,
        isBusy: state.isBusy,
        lastText,
        beforeLastText: beforeSnap.lastText,
        quietForMs,
        stableMs,
        consecutiveIdleTicks,
        minIdleTicks: 2,
        promptText: prompt,
      });
      if (done) {
        onProgress({
          stage: 'done',
          message: `生成完成（共 ${lastText.length} 字）`,
          charCount: lastText.length,
          partialText: lastText.slice(-1500),
          elapsedMs: Date.now() - startTs,
        });
        return {
          ok: true,
          worker: workerCfg.label,
          sessionMode,
          projectName,
          activeModel,
          elapsedMs: Date.now() - startTs,
          reply: lastText,
        };
      }
    }

    return {
      ok: Boolean(lastText && lastText !== beforeSnap.lastText),
      timedOut: true,
      worker: workerCfg.label,
      sessionMode,
      projectName,
      activeModel,
      elapsedMs: Date.now() - startTs,
      reply: lastText || '',
    };
  } finally {
    cdp.close();
  }
}

function buildReadMessagesExpr(selector) {
  const selStr = selector || '[data-testid*="message"], [class*="markdown"], [class*="prose"]';
  return `(() => {
    const els = Array.from(document.querySelectorAll(${JSON.stringify(selStr)}))
      .filter(el => {
        const r = el.getBoundingClientRect();
        return r.width > 20 && r.height > 10;
      });
    const leaf = els.filter(el => !els.some(other => other !== el && el.contains(other)));
    const texts = leaf.map(el => (el.innerText || '').trim()).filter(Boolean);
    return {
      count: texts.length,
      lastText: texts.length ? texts[texts.length - 1] : '',
    };
  })()`;
}
