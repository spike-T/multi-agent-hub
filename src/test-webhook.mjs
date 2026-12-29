// HUB-43 end-to-end tests for webhook-handler.mjs
// Runs on an ephemeral port (port 0) — never touches the live 18900 listener.
// Cleans up every temp webhook file and restores .hub/kanban.json byte-for-byte.
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  handleWebhookRoute, handleWebhookDone, listRecentWebhooks, sanitizeTaskId,
  runVerifyCommand, spawnDesktopToast, WEBHOOK_DIR,
} from './webhook-handler.mjs';
import { createCard, listCards } from './worktree-board.mjs';
import { getLiveSnapshot } from './event-bus.mjs';
import { HUB_ROOT } from './queue-runner.mjs';

let passed = 0;
let failed = 0;
const failures = [];
function ok(cond, name, extra = '') {
  if (cond) { passed++; console.log(`PASS  ${name}`); }
  else { failed++; failures.push(name + (extra ? ` :: ${extra}` : '')); console.log(`FAIL  ${name}${extra ? ' :: ' + extra : ''}`); }
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function sendJson(res, status, data) {
  const body = JSON.stringify(data);
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(body);
}
function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    let raw = '';
    req.on('data', (c) => { raw += c; if (raw.length > 5 * 1024 * 1024) reject(new Error('Body too large')); });
    req.on('end', () => { try { resolve(raw ? JSON.parse(raw) : {}); } catch { reject(new Error('Invalid JSON body')); } });
    req.on('error', reject);
  });
}

function startTestServer(options = {}) {
  return new Promise((resolve) => {
    const srv = http.createServer(async (req, res) => {
      try {
        const url = new URL(req.url, 'http://localhost');
        if (await handleWebhookRoute(req, res, url.pathname, { sendJson, readJsonBody, options })) return;
        sendJson(res, 404, { ok: false, error: 'Not found' });
      } catch (err) {
        sendJson(res, 500, { ok: false, error: err.message });
      }
    });
    srv.listen(0, '127.0.0.1', () => resolve({ srv, base: `http://127.0.0.1:${srv.address().port}` }));
  });
}

async function postJson(url, obj) {
  const r = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(obj) });
  let data = null;
  try { data = await r.json(); } catch {}
  return { status: r.status, data };
}
async function postRaw(url, raw) {
  const r = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: raw });
  let data = null;
  try { data = await r.json(); } catch {}
  return { status: r.status, data };
}

const kanbanPath = path.join(HUB_ROOT, '.hub', 'kanban.json');
const kanbanBackup = fs.existsSync(kanbanPath) ? fs.readFileSync(kanbanPath) : null;
const webhooksDirExisted = fs.existsSync(WEBHOOK_DIR);
const preexistingFiles = webhooksDirExisted ? new Set(fs.readdirSync(WEBHOOK_DIR)) : new Set();
const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'hub43-test-'));
const tmpWorktree = path.join(tmpRoot, 'worktree');
fs.mkdirSync(tmpWorktree, { recursive: true });

let serverA = null;
let serverB = null;

try {
  const a = await startTestServer({ notify: false, verifyTimeoutMs: 20000 });
  serverA = a.srv;
  const base = a.base;
  const doneUrl = `${base}/api/webhook/done`;
  const recentUrl = `${base}/api/webhooks/recent`;

  // ---------- T1 normal callback ----------
  {
    const r = await postJson(doneUrl, {
      taskId: 'HUB-43-TEST-1', branch: 'feat/hub-43', commitId: 'abc1234', status: 'done', summary: '正常回调测试',
    });
    ok(r.status === 200 && r.data.ok === true, 'T1 normal callback returns 200 ok');
    const file = r.data.receiptFile || '';
    ok(file.endsWith('.json') && fs.existsSync(path.join(WEBHOOK_DIR, file)), 'T1 receipt file created in .hub/webhooks', file);
    const disk = JSON.parse(fs.readFileSync(path.join(WEBHOOK_DIR, file), 'utf8'));
    ok(disk.taskId === 'HUB-43-TEST-1' && disk.branch === 'feat/hub-43' && disk.commitId === 'abc1234' && disk.status === 'done' && disk.summary === '正常回调测试' && Boolean(disk.receivedAt), 'T1 receipt file holds request fields + timestamp');
    const evs = getLiveSnapshot().recentEvents.filter((e) => e.source === 'Webhook');
    ok(evs.some((e) => e.level === 'success' && e.message.includes('HUB-43-TEST-1')), 'T1 SSE pushEvent success emitted');
  }

  // ---------- T2 missing fields tolerance ----------
  {
    const r1 = await postJson(doneUrl, {});
    ok(r1.status === 200 && r1.data.ok === true && r1.data.taskId === 'unknown' && r1.data.status === 'done', 'T2 empty object tolerated with defaults');
    const r2 = await postJson(doneUrl, { taskId: null, branch: 123, summary: { a: 1 }, cardId: 'NO_SUCH_CARD_HUB43', status: 'weird', reportPath: 999 });
    ok(r2.status === 200 && r2.data.ok === true && r2.data.cardUpdate && r2.data.cardUpdate.updated === false, 'T2 null/odd types + unknown cardId tolerated without crash');
    const r3 = await postRaw(doneUrl, '[1,2,3]');
    ok(r3.status === 200 && r3.data.ok === true, 'T2 array body tolerated');
    const failedEv = await postJson(doneUrl, { taskId: 'HUB-43-TEST-FAILED', status: 'failed', summary: '失败回调' });
    ok(failedEv.status === 200 && failedEv.data.status === 'failed', 'T2 failed status accepted');
    const evs = getLiveSnapshot().recentEvents.filter((e) => e.source === 'Webhook');
    ok(evs.some((e) => e.level === 'error' && e.message.includes('HUB-43-TEST-FAILED')), 'T2 failed callback pushes error-level SSE');
  }

  // ---------- T3 invalid JSON => 400 ----------
  {
    const r = await postRaw(doneUrl, '{not-json!!');
    ok(r.status === 400 && r.data && r.data.ok === false && /Invalid JSON/i.test(r.data.error || ''), 'T3 invalid JSON returns 400', `status=${r.status}`);
  }

  // ---------- T4 taskId path traversal sanitization ----------
  {
    ok(sanitizeTaskId('../../etc/passwd') === 'etc_passwd', 'T4 sanitizeTaskId strips slashes/dots', sanitizeTaskId('../../etc/passwd'));
    ok(sanitizeTaskId('..\\..\\..\\Windows\\win.ini') === 'Windows_win_ini', 'T4 sanitizeTaskId strips backslash traversal', sanitizeTaskId('..\\..\\..\\Windows\\win.ini'));
    ok(!sanitizeTaskId('CON').includes('CON') || sanitizeTaskId('CON') === '_CON', 'T4 reserved device name guarded');
    ok(sanitizeTaskId('') === 'unknown' && sanitizeTaskId(null) === 'unknown', 'T4 empty taskId -> unknown');
    const r = await postJson(doneUrl, { taskId: '..\\..\\evil/../../pwn-43', status: 'done' });
    const file = r.data.receiptFile || '';
    ok(r.status === 200 && r.data.ok === true && path.dirname(r.data.receiptPath) === WEBHOOK_DIR, 'T4 traversal taskId stays in .hub/webhooks');
    ok(file.length > 0 && !/[\\/]/.test(file) && !file.includes('..'), 'T4 receipt filename is single safe segment', file);
    ok(fs.existsSync(path.join(WEBHOOK_DIR, file)), 'T4 sanitized receipt file exists on disk');
  }

  // ---------- T5 report read first 8KB only ----------
  let lastReceiptWithReport = '';
  {
    const reportFile = path.join(tmpRoot, 'report.md');
    const head = 'REPORT_HEAD_MARKER_43';
    const tail = 'REPORT_TAIL_MARKER_43';
    const content = head + 'A'.repeat(20000) + tail; // > 8KB, tail beyond 8KB
    fs.writeFileSync(reportFile, content, 'utf8');
    const r = await postJson(doneUrl, { taskId: 'HUB-43-TEST-REPORT', reportPath: reportFile, status: 'done' });
    lastReceiptWithReport = r.data.receiptFile || '';
    const rep = r.data.report || {};
    ok(r.status === 200 && r.data.reportExists === true, 'T5 existing report detected');
    ok(rep.bytesRead === 8192 && rep.truncated === true && rep.size === Buffer.byteLength(content), 'T5 only first 8192 bytes read', JSON.stringify({ bytesRead: rep.bytesRead, size: rep.size }));
    ok(typeof rep.summary === 'string' && rep.summary.length === 8192 && rep.summary.startsWith(head) && !rep.summary.includes(tail), 'T5 report summary is exactly first 8KB (no tail leak)');
    const disk = JSON.parse(fs.readFileSync(path.join(WEBHOOK_DIR, lastReceiptWithReport), 'utf8'));
    ok(typeof disk.report.summary === 'string' && disk.report.summary.length === 8192 && disk.reportExists === true, 'T5 report head persisted in receipt file');
    // directory as reportPath must not crash / must not be treated as file
    const rDir = await postJson(doneUrl, { taskId: 'HUB-43-TEST-REPORT-DIR', reportPath: tmpRoot });
    ok(rDir.status === 200 && rDir.data.reportExists === false && (rDir.data.report || {}).bytesRead === 0, 'T5 directory reportPath ignored safely');
    const rMiss = await postJson(doneUrl, { taskId: 'HUB-43-TEST-REPORT-MISS', reportPath: path.join(tmpRoot, 'nope.md') });
    ok(rMiss.status === 200 && rMiss.data.reportExists === false, 'T5 missing reportPath tolerated');
  }

  // ---------- T6 kanban card update ----------
  let cardId = '';
  {
    const card = createCard({ title: 'HUB43 TEST CARD', status: 'in_progress', worktreePath: HUB_ROOT, prompt: 'test' });
    cardId = card.id;
    const r = await postJson(doneUrl, { taskId: 'HUB-43-TEST-CARD', cardId, branch: 'feat/hub-43', status: 'done', summary: '卡片更新测试' });
    ok(r.status === 200 && r.data.cardUpdate && r.data.cardUpdate.updated === true && r.data.cardUpdate.cardStatus === 'review', 'T6 done -> card moves to review');
    let c = listCards().find((x) => x.id === cardId);
    ok(c && c.status === 'review' && c.lastTaskId === 'HUB-43-TEST-CARD' && c.lastReceiptPath === r.data.receiptPath, 'T6 card keeps fields and records taskId/receiptPath');
    ok(c && c.title === 'HUB43 TEST CARD' && c.worktreePath === HUB_ROOT && c.prompt === 'test', 'T6 existing card fields preserved');

    const rFail = await postJson(doneUrl, { taskId: 'HUB-43-TEST-CARD', cardId, status: 'failed', summary: '验收失败原因' });
    ok(rFail.status === 200 && rFail.data.cardUpdate.updated === true && rFail.data.cardUpdate.cardStatus === 'todo', 'T6 failed -> card moves to todo');
    c = listCards().find((x) => x.id === cardId);
    ok(c && c.status === 'todo' && c.lastError === '验收失败原因' && c.title === 'HUB43 TEST CARD', 'T6 failed reason stored in lastError');
  }

  // ---------- T7 async verifyCmd write-back ----------
  {
    const cmd = `"${process.execPath}" -e "console.log('VERIFY_OK_43')"`;
    const r = await postJson(doneUrl, { taskId: 'HUB-43-TEST-VERIFY', worktreePath: tmpWorktree, verifyCmd: cmd, status: 'done' });
    ok(r.status === 200 && r.data.verify && r.data.verify.scheduled === true && r.data.verify.pending === true, 'T7 verify scheduled asynchronously (HTTP returns before verify finishes)');
    const receiptFile = r.data.receiptFile;
    let disk = null;
    const deadline = Date.now() + 15000;
    while (Date.now() < deadline) {
      try { disk = JSON.parse(fs.readFileSync(path.join(WEBHOOK_DIR, receiptFile), 'utf8')); } catch {}
      if (disk && disk.verify && disk.verify.pending === false) break;
      await sleep(150);
    }
    ok(Boolean(disk && disk.verify && disk.verify.pending === false), 'T7 verify result written back to receipt file');
    ok(disk && disk.verify.exitCode === 0 && disk.verify.ok === true && disk.verify.timedOut === false, 'T7 verify exitCode 0 ok=true', JSON.stringify(disk && disk.verify && { exitCode: disk.verify.exitCode, ok: disk.verify.ok }));
    ok(disk && String(disk.verify.outputSummary).includes('VERIFY_OK_43'), 'T7 verify output summary captured');
    const evs = getLiveSnapshot().recentEvents.filter((e) => e.source === 'Webhook');
    ok(evs.some((e) => e.level === 'success' && /验收命令 通过/.test(e.message) && e.message.includes('HUB-43-TEST-VERIFY')), 'T7 verify success pushed to SSE');

    // failing verify command
    const cmdFail = `"${process.execPath}" -e "console.error('VERIFY_FAIL_43'); process.exit(3)"`;
    const rf = await postJson(doneUrl, { taskId: 'HUB-43-TEST-VERIFY-FAIL', worktreePath: tmpWorktree, verifyCmd: cmdFail, status: 'done' });
    let diskF = null;
    const dl = Date.now() + 15000;
    while (Date.now() < dl) {
      try { diskF = JSON.parse(fs.readFileSync(path.join(WEBHOOK_DIR, rf.data.receiptFile), 'utf8')); } catch {}
      if (diskF && diskF.verify && diskF.verify.pending === false) break;
      await sleep(150);
    }
    ok(diskF && diskF.verify.exitCode === 3 && diskF.verify.ok === false && String(diskF.verify.outputSummary).includes('VERIFY_FAIL_43'), 'T7 failing verifyCmd records exit code 3 + stderr summary');
    ok(getLiveSnapshot().recentEvents.some((e) => e.source === 'Webhook' && e.level === 'error' && /验收命令 失败/.test(e.message) && e.message.includes('HUB-43-TEST-VERIFY-FAIL')), 'T7 verify failure pushed to SSE as error');

    // skipped when worktreePath missing / not a directory
    const rs = await postJson(doneUrl, { taskId: 'HUB-43-TEST-VERIFY-SKIP', worktreePath: path.join(tmpRoot, 'no-such-dir'), verifyCmd: cmd });
    ok(rs.status === 200 && rs.data.verify.scheduled === false && rs.data.verify.skipped === true, 'T7 verify skipped when worktreePath invalid');
    const rs2 = await postJson(doneUrl, { taskId: 'HUB-43-TEST-VERIFY-SKIP2', worktreePath: path.join(tmpRoot, 'report.md'), verifyCmd: cmd });
    ok(rs2.status === 200 && rs2.data.verify.skipped === true, 'T7 verify skipped when worktreePath is a file');

    // timeout protection
    const t0 = Date.now();
    const timeoutRes = await runVerifyCommand(`"${process.execPath}" -e "setTimeout(()=>{}, 8000)"`, tmpWorktree, 700);
    ok(timeoutRes.timedOut === true && timeoutRes.ok === false && (Date.now() - t0) < 6000, 'T7 verify timeout kills hung command', JSON.stringify({ timedOut: timeoutRes.timedOut, ms: Date.now() - t0 }));
  }

  // ---------- T8 GET /api/webhooks/recent ordering + empty dir ----------
  {
    const r = await fetch(recentUrl);
    const data = await r.json();
    ok(r.status === 200 && data.ok === true && Array.isArray(data.webhooks) && data.webhooks.length > 0, 'T8 recent returns list');
    ok(data.webhooks.length <= 20, 'T8 recent limited to 20', `len=${data.webhooks.length}`);
    let desc = true;
    for (let i = 1; i < data.webhooks.length; i++) {
      if ((Date.parse(data.webhooks[i - 1].receivedAt) || 0) < (Date.parse(data.webhooks[i].receivedAt) || 0)) { desc = false; break; }
    }
    ok(desc, 'T8 recent sorted newest-first');
    ok(data.webhooks[0].taskId === 'HUB-43-TEST-VERIFY-SKIP2', 'T8 newest record is first', data.webhooks[0].taskId);
    const emptyDir = path.join(tmpRoot, 'empty-webhooks');
    const b = await startTestServer({ notify: false, webhooksDir: emptyDir });
    serverB = b.srv;
    const rb = await fetch(`${b.base}/api/webhooks/recent`);
    const db = await rb.json();
    ok(rb.status === 200 && db.ok === true && Array.isArray(db.webhooks) && db.webhooks.length === 0, 'T8 missing dir returns { ok:true, webhooks:[] }');
    ok(Array.isArray(listRecentWebhooks(20, path.join(tmpRoot, 'not-here'))) && listRecentWebhooks(20, path.join(tmpRoot, 'not-here')).length === 0, 'T8 listRecentWebhooks missing dir => []');
  }

  // ---------- T9 notification degradation / non-blocking ----------
  {
    const tmpWh = path.join(tmpRoot, 'notify-webhooks');
    const rec = await handleWebhookDone({ taskId: 'HUB-43-TEST-NOTIFY', status: 'done', summary: '通知降级测试' }, {
      webhooksDir: tmpWh, notify: true, notifier: () => { throw new Error('toast boom'); },
    });
    ok(rec.ok === true && rec.notification && rec.notification.failed === true, 'T9 notifier throw is swallowed, receipt still ok');
    const rec2 = await handleWebhookDone({ taskId: 'HUB-43-TEST-NOTIFY2', status: 'done' }, { webhooksDir: tmpWh, notify: false });
    ok(rec2.ok === true && rec2.notification && rec2.notification.attempted === false, 'T9 notify=false skips toast cleanly');
    // spawnDesktopToast itself never throws and returns immediately (non-blocking)
    const prevEnv = process.env.HUB_WEBHOOK_NO_TOAST;
    process.env.HUB_WEBHOOK_NO_TOAST = '1';
    let toastRes = null;
    try { toastRes = spawnDesktopToast('Hub 完工敲门 · 测试', 'HUB-43 通知通道自检'); } catch { toastRes = null; }
    if (prevEnv === undefined) delete process.env.HUB_WEBHOOK_NO_TOAST; else process.env.HUB_WEBHOOK_NO_TOAST = prevEnv;
    ok(toastRes && typeof toastRes === 'object', 'T9 spawnDesktopToast does not throw', JSON.stringify(toastRes));
  }

  // ---------- T10 unknown route still 404 from router ----------
  {
    const r = await fetch(`${base}/api/does-not-exist`);
    ok(r.status === 404, 'T10 unrelated path falls through to 404');
  }
} catch (err) {
  failed++;
  failures.push(`UNCAUGHT: ${err && err.stack ? err.stack : err}`);
  console.log(`FAIL  uncaught error: ${err && err.message ? err.message : err}`);
} finally {
  try { if (serverA) await new Promise((r) => serverA.close(r)); } catch {}
  try { if (serverB) await new Promise((r) => serverB.close(r)); } catch {}
  // restore kanban.json byte-for-byte
  try {
    if (kanbanBackup !== null) fs.writeFileSync(kanbanPath, kanbanBackup);
  } catch (err) { console.log(`WARN  kanban restore failed: ${err.message}`); }
  // remove every webhook receipt created by this test run
  try {
    if (fs.existsSync(WEBHOOK_DIR)) {
      for (const name of fs.readdirSync(WEBHOOK_DIR)) {
        if (!preexistingFiles.has(name)) {
          try { fs.unlinkSync(path.join(WEBHOOK_DIR, name)); } catch {}
        }
      }
      if (!webhooksDirExisted && fs.readdirSync(WEBHOOK_DIR).length === 0) {
        try { fs.rmdirSync(WEBHOOK_DIR); } catch {}
      }
    }
  } catch (err) { console.log(`WARN  webhook cleanup failed: ${err.message}`); }
  try { fs.rmSync(tmpRoot, { recursive: true, force: true }); } catch {}
}

console.log(`\nSUMMARY: ${passed} passed, ${failed} failed, total ${passed + failed}`);
if (failed) {
  console.log('FAILURES:\n - ' + failures.join('\n - '));
  process.exitCode = 1;
} else {
  console.log('ALL PASS');
  process.exitCode = 0;
}