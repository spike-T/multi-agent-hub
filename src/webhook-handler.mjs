// HUB-43: Webhook handler for "完工敲门" callbacks (/api/webhook/done)
// ESM module. Only loopback-facing routes are wired in server.mjs.
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { spawn } from 'node:child_process';
import { HUB_ROOT } from './queue-runner.mjs';
import { updateCard } from './worktree-board.mjs';
import { pushEvent as defaultPushEvent } from './event-bus.mjs';

export const WEBHOOK_DIR = path.join(HUB_ROOT, '.hub', 'webhooks');
export const REPORT_MAX_BYTES = 8 * 1024;
export const VERIFY_DEFAULT_TIMEOUT_MS = 120000;
export const VERIFY_OUTPUT_MAX_CHARS = 4000;

function safeStr(v, max = 4000) {
  if (v === undefined || v === null) return '';
  if (typeof v === 'string') return v.trim().slice(0, max);
  try { return String(v).slice(0, max); } catch { return ''; }
}

/** Sanitize taskId into a safe single filename segment (prevents traversal / illegal chars). */
export function sanitizeTaskId(input) {
  let s = safeStr(input, 200);
  if (!s) return 'unknown';
  s = s.replace(/[\\/:*?"<>|\x00-\x1f\x7f]/g, '_'); // path separators + reserved Windows chars + control chars
  s = s.replace(/\.+/g, '_');                      // neutralize "." / ".."
  s = s.replace(/\s+/g, '_');
  s = s.replace(/^[_.-]+|[_.-]+$/g, '');
  if (!s) return 'unknown';
  if (/^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/i.test(s)) s = `_${s}`;
  return s.slice(0, 80);
}

function makeTimestamp(date = new Date()) {
  // 20261227T021530123Z — sortable, filename-safe
  return date.toISOString().replace(/[-:.]/g, '');
}

function normalizeStatus(raw) {
  const s = safeStr(raw, 20).toLowerCase();
  if (s === 'failed' || s === 'fail' || s === 'error') return 'failed';
  return 'done';
}

/** Read-only first 8KB of a regular file; never throws. */
export function readReportHead(reportPath) {
  const out = { provided: false, exists: false, isFile: false, bytesRead: 0, truncated: false, size: 0, summary: '' };
  const p = safeStr(reportPath, 2000);
  if (!p) return out;
  out.provided = true;
  let st;
  try {
    st = fs.statSync(p);
  } catch {
    return out;
  }
  out.exists = true;
  if (!st.isFile()) return out;
  out.isFile = true;
  out.size = st.size;
  let fd = null;
  try {
    fd = fs.openSync(p, 'r'); // read-only
    const buf = Buffer.alloc(REPORT_MAX_BYTES);
    const n = fs.readSync(fd, buf, 0, REPORT_MAX_BYTES, 0);
    out.bytesRead = n;
    out.truncated = st.size > n;
    out.summary = buf.subarray(0, n).toString('utf8');
  } catch {
    // keep whatever we have; ignore read errors
  } finally {
    if (fd !== null) {
      try { fs.closeSync(fd); } catch {}
    }
  }
  return out;
}

export function summarizeOutput(stdout, stderr, maxChars = VERIFY_OUTPUT_MAX_CHARS) {
  const parts = [];
  const o = safeStr(stdout, 200000);
  const e = safeStr(stderr, 200000);
  if (o) parts.push(`[stdout]\n${o}`);
  if (e) parts.push(`[stderr]\n${e}`);
  if (!parts.length) return '(no output)';
  let text = parts.join('\n');
  if (text.length <= maxChars) return text;
  const headLen = Math.floor(maxChars * 0.6);
  const tailLen = maxChars - headLen - 40;
  return `${text.slice(0, headLen)}\n...[truncated ${text.length - headLen - tailLen} chars]...\n${text.slice(-tailLen)}`;
}

function psSingleQuote(s) {
  return `'${String(s).replace(/[\r\n]+/g, ' ').replace(/'/g, "''")}'`;
}

/** Non-blocking Windows balloon notification via PowerShell NotifyIcon. Never throws, never blocks. */
export function spawnDesktopToast(title, text, timeoutMs = 12000) {
  if (process.platform !== 'win32') return { attempted: false, reason: 'non-windows' };
  if (process.env.HUB_WEBHOOK_NO_TOAST === '1') return { attempted: false, reason: 'disabled-by-env' };
  try {
    const ps = [
      "$ErrorActionPreference='SilentlyContinue'",
      'Add-Type -AssemblyName System.Windows.Forms',
      'Add-Type -AssemblyName System.Drawing',
      '$n=New-Object System.Windows.Forms.NotifyIcon',
      '$n.Icon=[System.Drawing.SystemIcons]::Information',
      `$n.BalloonTipTitle=${psSingleQuote(title)}`,
      `$n.BalloonTipText=${psSingleQuote(text)}`,
      '$n.Visible=$true',
      '$n.ShowBalloonTip(6000)',
      'Start-Sleep -Seconds 6',
      '$n.Dispose()',
    ].join('; ');
    const encoded = Buffer.from(ps, 'utf16le').toString('base64');
    const child = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden', '-EncodedCommand', encoded], {
      windowsHide: true,
      detached: true,
      stdio: 'ignore',
    });
    child.on('error', () => {});
    const timer = setTimeout(() => {
      try { child.kill(); } catch {}
    }, timeoutMs);
    if (typeof timer.unref === 'function') timer.unref();
    child.unref();
    return { attempted: true, method: 'powershell-notifyicon' };
  } catch {
    return { attempted: false, reason: 'spawn-failed' };
  }
}

function writeJsonAtomic(filePath, data) {
  const tmp = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2), 'utf8');
  fs.renameSync(tmp, filePath);
}

function uniqueReceiptPath(dir, timestamp, safeId) {
  let candidate = path.join(dir, `${timestamp}-${safeId}.json`);
  if (!fs.existsSync(candidate)) return candidate;
  candidate = path.join(dir, `${timestamp}-${safeId}-${Math.random().toString(16).slice(2, 6)}.json`);
  return candidate;
}

/**
 * Handle a "done" webhook payload.
 * opts (for tests): { webhooksDir, pushEvent, updateCard, notify, notifier, verifyTimeoutMs, waitForVerify }
 */
export async function handleWebhookDone(rawBody, opts = {}) {
  const body = (rawBody && typeof rawBody === 'object' && !Array.isArray(rawBody)) ? rawBody : {};
  const webhooksDir = opts.webhooksDir || WEBHOOK_DIR;
  const pushEvent = typeof opts.pushEvent === 'function' ? opts.pushEvent : defaultPushEvent;
  const updateCardFn = typeof opts.updateCard === 'function' ? opts.updateCard : updateCard;

  const now = new Date();
  const receivedAt = now.toISOString();
  const timestamp = makeTimestamp(now);
  const rawTaskId = safeStr(body.taskId, 200);
  const safeTaskId = sanitizeTaskId(rawTaskId);
  const taskId = rawTaskId || safeTaskId;
  const status = normalizeStatus(body.status);
  const cardId = safeStr(body.cardId, 200);
  const branch = safeStr(body.branch, 300);
  const commitId = safeStr(body.commitId, 200);
  const worktreePath = safeStr(body.worktreePath, 2000);
  const reportPath = safeStr(body.reportPath, 2000);
  const summary = safeStr(body.summary, 4000);
  const verifyCmd = safeStr(body.verifyCmd, 4000);
  const nextQueueId = safeStr(body.nextQueueId, 200);

  // ① report head (read-only, first 8KB) + persist receipt
  const report = readReportHead(reportPath);
  const record = {
    id: `${timestamp}-${safeTaskId}`,
    receivedAt,
    timestamp,
    taskId,
    safeTaskId,
    status,
    cardId,
    branch,
    commitId,
    worktreePath,
    reportPath,
    reportExists: report.exists && report.isFile,
    report,
    summary,
    verifyCmd,
    nextQueueId,
    verify: { scheduled: false, pending: false, skipped: false, reason: '', exitCode: null, ok: null, timedOut: false, outputSummary: '', startedAt: null, finishedAt: null },
    cardUpdate: null,
    notification: null,
  };

  let receiptPath = '';
  let persisted = false;
  try {
    fs.mkdirSync(webhooksDir, { recursive: true });
    receiptPath = uniqueReceiptPath(webhooksDir, timestamp, safeTaskId);
    writeJsonAtomic(receiptPath, record);
    persisted = true;
  } catch (err) {
    record.persistError = err && err.message ? err.message : String(err);
  }

  // ② SSE pushEvent + kanban card update
  const level = status === 'failed' ? 'error' : 'success';
  const tag = status === 'failed' ? 'FAILED' : 'DONE';
  const msgBits = [`完工敲门 [${tag}] ${taskId}`];
  if (branch) msgBits.push(`branch=${branch}`);
  if (commitId) msgBits.push(`commit=${commitId}`);
  if (summary) msgBits.push(summary.slice(0, 160));
  try {
    pushEvent(level, 'Webhook', msgBits.join(' · '), {
      taskId, safeTaskId, cardId, branch, commitId, status, receiptPath: receiptPath || null, reportPath: reportPath || null, nextQueueId: nextQueueId || null,
    });
  } catch {}

  if (cardId) {
    const cardUpdate = { attempted: true, updated: false, cardStatus: null, cardId, error: null };
    try {
      const patch = {};
      if (status === 'failed') {
        patch.status = 'todo';
        patch.lastError = summary || 'webhook reported failed';
      } else {
        patch.status = 'review';
        patch.lastError = null;
      }
      if (rawTaskId) patch.lastTaskId = taskId;
      if (receiptPath) patch.lastReceiptPath = receiptPath;
      if (branch) patch.branch = branch;
      if (worktreePath) patch.worktreePath = worktreePath;
      if (verifyCmd) patch.verifyCmd = verifyCmd;
      const updated = updateCardFn(cardId, patch);
      if (updated) {
        cardUpdate.updated = true;
        cardUpdate.cardStatus = updated.status;
      } else {
        cardUpdate.error = 'Card not found';
      }
    } catch (err) {
      cardUpdate.error = err && err.message ? err.message : String(err);
    }
    record.cardUpdate = cardUpdate;
  }

  // ③ async verify command (only when worktreePath is an existing directory)
  let verifyPromise = null;
  if (verifyCmd) {
    let dirOk = false;
    let dirReason = '';
    if (!worktreePath) {
      dirReason = 'worktreePath not provided';
    } else {
      try {
        const st = fs.statSync(worktreePath);
        dirOk = st.isDirectory();
        if (!dirOk) dirReason = 'worktreePath is not a directory';
      } catch {
        dirReason = 'worktreePath does not exist';
      }
    }
    if (!dirOk) {
      record.verify = { scheduled: false, pending: false, skipped: true, reason: dirReason, exitCode: null, ok: null, timedOut: false, outputSummary: '', startedAt: null, finishedAt: null };
      try { pushEvent('warn', 'Webhook', `跳过验收命令（${taskId}）：${dirReason}`, { taskId, safeTaskId, worktreePath, verifyCmd }); } catch {}
    } else {
      const timeoutMs = Number(opts.verifyTimeoutMs) > 0 ? Number(opts.verifyTimeoutMs) : VERIFY_DEFAULT_TIMEOUT_MS;
      record.verify = { scheduled: true, pending: true, skipped: false, reason: '', exitCode: null, ok: null, timedOut: false, outputSummary: '', startedAt: new Date().toISOString(), finishedAt: null, timeoutMs };
      verifyPromise = runVerifyCommand(verifyCmd, worktreePath, timeoutMs).then((res) => {
        record.verify = { ...record.verify, ...res, pending: false, finishedAt: new Date().toISOString() };
        const vLevel = res.ok ? 'success' : 'error';
        try {
          pushEvent(vLevel, 'Webhook', `验收命令 ${res.ok ? '通过' : '失败'} ${taskId} · exit=${res.exitCode === null ? 'null' : res.exitCode}${res.timedOut ? ' (超时)' : ''}`, {
            taskId, safeTaskId, exitCode: res.exitCode, ok: res.ok, timedOut: res.timedOut, outputSummary: res.outputSummary,
          });
        } catch {}
        // append write-back to the same receipt file
        if (receiptPath) {
          try {
            let current = record;
            try {
              if (fs.existsSync(receiptPath)) current = JSON.parse(fs.readFileSync(receiptPath, 'utf8'));
            } catch {}
            current.verify = record.verify;
            current.cardUpdate = record.cardUpdate;
            current.notification = record.notification || current.notification || null;
            writeJsonAtomic(receiptPath, current);
          } catch {}
        }
        return record.verify;
      });
    }
  }

  // ④ non-blocking desktop toast (failures silently degrade, never block 200)
  if (opts.notify !== false) {
    try {
      const notifier = typeof opts.notifier === 'function' ? opts.notifier : spawnDesktopToast;
      const title = `Hub 完工敲门 · ${tag}`;
      const text = [taskId, branch, summary].filter(Boolean).join(' · ').slice(0, 180) || '任务回调已到达';
      const nres = notifier(title, text);
      record.notification = nres && typeof nres === 'object' ? nres : { attempted: true };
    } catch (err) {
      record.notification = { attempted: true, failed: true, reason: err && err.message ? err.message : String(err) };
    }
  } else {
    record.notification = { attempted: false, reason: 'notify-disabled' };
  }

  // persist final record (cardUpdate / notification / verify scheduled state)
  if (receiptPath) {
    try {
      const current = fs.existsSync(receiptPath) ? JSON.parse(fs.readFileSync(receiptPath, 'utf8')) : record;
      current.verify = record.verify;
      current.cardUpdate = record.cardUpdate;
      current.notification = record.notification;
      writeJsonAtomic(receiptPath, current);
    } catch {}
  }

  if (opts.waitForVerify === true && verifyPromise) {
    try { await verifyPromise; } catch {}
  }

  return {
    ok: true,
    id: record.id,
    receivedAt,
    persisted,
    receiptPath: receiptPath || null,
    receiptFile: receiptPath ? path.basename(receiptPath) : null,
    taskId,
    safeTaskId,
    status,
    cardId: cardId || null,
    branch,
    commitId,
    worktreePath,
    reportPath,
    reportExists: record.reportExists,
    report: { bytesRead: report.bytesRead, truncated: report.truncated, size: report.size, summary: report.summary },
    summary,
    nextQueueId: nextQueueId || null,
    verify: record.verify,
    cardUpdate: record.cardUpdate,
    notification: record.notification,
  };
}

/** Run verifyCmd inside worktreePath with timeout + windowsHide. Never rejects. */
export function runVerifyCommand(cmd, cwd, timeoutMs) {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (res) => {
      if (settled) return;
      settled = true;
      resolve(res);
    };
    let stdout = '';
    let stderr = '';
    let child;
    try {
      child = spawn(cmd, {
        cwd,
        shell: true,
        windowsHide: true,
        detached: false,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
    } catch (err) {
      return finish({ scheduled: true, pending: false, skipped: false, ok: false, exitCode: null, timedOut: false, outputSummary: `spawn error: ${err.message}` });
    }
    const append = (which, chunk) => {
      const s = chunk.toString('utf8');
      if (which === 'out') stdout = (stdout + s).slice(-100000);
      else stderr = (stderr + s).slice(-100000);
    };
    if (child.stdout) child.stdout.on('data', (c) => append('out', c));
    if (child.stderr) child.stderr.on('data', (c) => append('err', c));
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      try {
        if (process.platform === 'win32' && child.pid) {
          // kill whole process tree so `&&` chains / children don't linger
          spawn('taskkill', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' }).on('error', () => {});
        } else {
          child.kill('SIGKILL');
        }
      } catch {
        try { child.kill(); } catch {}
      }
    }, timeoutMs);
    child.on('error', (err) => {
      clearTimeout(timer);
      finish({ scheduled: true, pending: false, skipped: false, ok: false, exitCode: null, timedOut, outputSummary: `spawn error: ${err.message}` });
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      const exitCode = typeof code === 'number' ? code : null;
      finish({
        scheduled: true,
        pending: false,
        skipped: false,
        exitCode,
        ok: !timedOut && exitCode === 0,
        timedOut,
        outputSummary: summarizeOutput(stdout, stderr),
      });
    });
  });
}

/** Return latest webhook receipts (newest first). Missing dir => []. */
export function listRecentWebhooks(limit = 20, dir = WEBHOOK_DIR) {
  let names = [];
  try {
    if (!dir || !fs.existsSync(dir)) return [];
    const st = fs.statSync(dir);
    if (!st.isDirectory()) return [];
    names = fs.readdirSync(dir).filter((n) => n.toLowerCase().endsWith('.json'));
  } catch {
    return [];
  }
  const items = [];
  for (const name of names) {
    try {
      const full = path.join(dir, name);
      const raw = fs.readFileSync(full, 'utf8');
      const data = JSON.parse(raw);
      if (!data || typeof data !== 'object') continue;
      data._file = name;
      items.push(data);
    } catch {
      // skip corrupt / partially written files
    }
  }
  items.sort((a, b) => {
    const ta = Date.parse(a.receivedAt || '') || 0;
    const tb = Date.parse(b.receivedAt || '') || 0;
    if (tb !== ta) return tb - ta;
    return String(b._file || '').localeCompare(String(a._file || ''));
  });
  const n = Number.isFinite(Number(limit)) && Number(limit) > 0 ? Math.min(Number(limit), 200) : 20;
  return items.slice(0, n);
}

/**
 * Route helper for server.mjs (and test-webhook.mjs): returns true when the request was handled.
 * Handles POST /api/webhook/done and GET /api/webhooks/recent.
 */
export async function handleWebhookRoute(req, res, pathname, helpers = {}) {
  const { sendJson, readJsonBody, options = {} } = helpers;
  if (req.method === 'POST' && pathname === '/api/webhook/done') {
    let body;
    try {
      body = await readJsonBody(req);
    } catch (err) {
      const msg = err && err.message ? err.message : 'Invalid JSON body';
      const code = /too large/i.test(msg) ? 413 : 400;
      sendJson(res, code, { ok: false, error: code === 413 ? 'Body too large' : 'Invalid JSON body', detail: msg });
      return true;
    }
    try {
      const receipt = await handleWebhookDone(body, options);
      sendJson(res, 200, receipt);
    } catch (err) {
      // absolute last-resort guard: handler is designed not to throw
      sendJson(res, 200, { ok: false, error: err && err.message ? err.message : String(err) });
    }
    return true;
  }
  if (req.method === 'GET' && pathname === '/api/webhooks/recent') {
    const webhooks = listRecentWebhooks(20, options.webhooksDir);
    sendJson(res, 200, { ok: true, count: webhooks.length, webhooks });
    return true;
  }
  return false;
}