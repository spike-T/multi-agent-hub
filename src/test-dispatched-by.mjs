// DS-129 unit tests: native dispatchedBy (派单方署名) support across worktree-board / queue-runner / server / template.
// Pure unit + temp-data tests only: never touches live 18900 server, never calls CDP.
// Restores .hub/kanban.json byte-for-byte and removes every temp task dir created by this run.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createCard, updateCard, listCards } from './worktree-board.mjs';
import { dispatchTask, HUB_ROOT, TASKS_DIR } from './queue-runner.mjs';
import { getLiveSnapshot } from './event-bus.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const KANBAN_PATH = path.join(HUB_ROOT, '.hub', 'kanban.json');
const TEMPLATE_PATH = path.join(HUB_ROOT, 'templates', 'dispatch-contract-6.md');
const QUEUE_RUNNER_SRC = path.join(__dirname, 'queue-runner.mjs');
const SERVER_SRC = path.join(__dirname, 'server.mjs');
const BOARD_SRC = path.join(__dirname, 'worktree-board.mjs');

let passed = 0;
let failed = 0;
const failures = [];
function ok(cond, name, extra = '') {
  if (cond) { passed++; console.log(`PASS  ${name}`); }
  else { failed++; failures.push(name + (extra ? ` :: ${extra}` : '')); console.log(`FAIL  ${name}${extra ? ' :: ' + extra : ''}`); }
}

const kanbanExistedBefore = fs.existsSync(KANBAN_PATH);
const kanbanBackup = kanbanExistedBefore ? fs.readFileSync(KANBAN_PATH) : null;
const preexistingTaskDirs = fs.existsSync(TASKS_DIR) ? new Set(fs.readdirSync(TASKS_DIR)) : new Set();
const tempTaskIds = [];
const stamp = Date.now().toString(36).toUpperCase();

function readBoardRaw() {
  return JSON.parse(fs.readFileSync(KANBAN_PATH, 'utf8'));
}
function writeBoardRaw(board) {
  fs.writeFileSync(KANBAN_PATH, JSON.stringify(board, null, 2), 'utf8');
}

try {
  // ---------- T1 createCard keeps dispatchedBy (trimmed) and defaults to "" ----------
  {
    const c1 = createCard({ id: `CARD_DS129_T1A_${stamp}`, title: 'DS129 T1 带署名', dispatchedBy: '  Antigravity  ' });
    ok(c1.dispatchedBy === 'Antigravity', 'T1 createCard trims dispatchedBy', JSON.stringify(c1.dispatchedBy));
    const raw = readBoardRaw().cards.find((c) => c.id === c1.id);
    ok(raw && raw.dispatchedBy === 'Antigravity', 'T1 dispatchedBy persisted to kanban.json');

    const c2 = createCard({ id: `CARD_DS129_T1B_${stamp}`, title: 'DS129 T1 无署名' });
    ok(c2.dispatchedBy === '', 'T1 createCard without dispatchedBy defaults to empty string', JSON.stringify(c2.dispatchedBy));
    const c3 = createCard({ id: `CARD_DS129_T1C_${stamp}`, title: 'DS129 T1 空白署名', dispatchedBy: '   ' });
    ok(c3.dispatchedBy === '', 'T1 whitespace-only dispatchedBy becomes empty string', JSON.stringify(c3.dispatchedBy));
  }

  // ---------- T2 legacy cards (no dispatchedBy field) remain 100% compatible ----------
  {
    const legacyA = { id: `CARD_DS129_LEGACY_A_${stamp}`, title: '旧卡A', workerId: 'claude_cli', status: 'todo', createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z' };
    const legacyB = { id: `CARD_DS129_LEGACY_B_${stamp}`, title: '旧卡B', workerId: 'claude_cli', status: 'todo', createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z' };
    const board = readBoardRaw();
    board.cards.push(legacyA, legacyB);
    writeBoardRaw(board);

    const listed = listCards();
    ok(listed.some((c) => c.id === legacyA.id) && listed.some((c) => c.id === legacyB.id), 'T2 listCards loads legacy cards without dispatchedBy');
    const la = listed.find((c) => c.id === legacyA.id);
    ok(la && !('dispatchedBy' in la), 'T2 legacy card without dispatchedBy is untouched on read');

    // unrelated update on a legacy card must not crash nor fabricate dispatchedBy
    const ua = updateCard(legacyA.id, { title: '旧卡A-改', status: 'review' });
    ok(ua && ua.title === '旧卡A-改' && ua.status === 'review', 'T2 updateCard unrelated fields works on legacy card');
    const uaDisk = readBoardRaw().cards.find((c) => c.id === legacyA.id);
    ok(uaDisk && uaDisk.title === '旧卡A-改' && uaDisk.status === 'review', 'T2 legacy card update persisted');
    ok(uaDisk && uaDisk.dispatchedBy === undefined, 'T2 legacy card keeps no dispatchedBy when patch omits it');

    // legacy card can later receive dispatchedBy explicitly
    const ub = updateCard(legacyB.id, { dispatchedBy: '  Codex  ' });
    ok(ub && ub.dispatchedBy === 'Codex', 'T2 legacy card accepts dispatchedBy via updateCard', JSON.stringify(ub && ub.dispatchedBy));
    const ubDisk = readBoardRaw().cards.find((c) => c.id === legacyB.id);
    ok(ubDisk && ubDisk.dispatchedBy === 'Codex', 'T2 legacy card dispatchedBy persisted');
  }

  // ---------- T3 updateCard updates dispatchedBy (trim) and preserves it when omitted ----------
  {
    const c = createCard({ id: `CARD_DS129_T3_${stamp}`, title: 'DS129 T3 更新', dispatchedBy: 'Antigravity' });
    const u1 = updateCard(c.id, { dispatchedBy: '  Gemini  ' });
    ok(u1 && u1.dispatchedBy === 'Gemini', 'T3 updateCard trims + updates dispatchedBy', JSON.stringify(u1 && u1.dispatchedBy));
    const u2 = updateCard(c.id, { status: 'in_progress' });
    ok(u2 && u2.dispatchedBy === 'Gemini' && u2.status === 'in_progress', 'T3 updateCard without dispatchedBy keeps previous value');
    const u3 = updateCard(c.id, { dispatchedBy: '' });
    ok(u3 && u3.dispatchedBy === '', 'T3 updateCard allows clearing dispatchedBy to empty string');
    const u4 = updateCard(c.id, { dispatchedBy: '  Antigravity  ' });
    const disk = readBoardRaw().cards.find((x) => x.id === c.id);
    ok(u4 && u4.dispatchedBy === 'Antigravity' && disk && disk.dispatchedBy === 'Antigravity', 'T3 dispatchedBy update persisted to kanban.json');
  }

  // ---------- T4 template contains 派单方 field inside ## 任务头 ----------
  {
    const tpl = fs.readFileSync(TEMPLATE_PATH, 'utf8');
    const headStart = tpl.indexOf('## 任务头');
    const nextSec = tpl.indexOf('## 一、');
    ok(headStart >= 0 && nextSec > headStart, 'T4 template has ## 任务头 section before ## 一、');
    const headBlock = tpl.slice(headStart, nextSec);
    ok(/- 派单方：/.test(headBlock), 'T4 ## 任务头 contains "- 派单方：" line');
    ok(headBlock.includes('Antigravity') && headBlock.includes('Gemini') && headBlock.includes('Codex'), 'T4 派单方 line lists Antigravity / Gemini / Codex examples');
  }

  // ---------- T5 static source wiring (queue-runner / server) ----------
  {
    const qr = fs.readFileSync(QUEUE_RUNNER_SRC, 'utf8');
    const sv = fs.readFileSync(SERVER_SRC, 'utf8');
    const wb = fs.readFileSync(BOARD_SRC, 'utf8');

    ok(/const dispatchedBy = String\(opts\.dispatchedBy \|\| ''\)\.trim\(\);/.test(qr), 'T5 queue-runner dispatchTask normalizes opts.dispatchedBy with trim');
    ok(/dispatchedBy,\s*\n\s*status: 'RUNNING'/.test(qr), 'T5 queue-runner meta.json includes dispatchedBy');
    ok(/projectName: meta\.projectName,\s*\n\s*dispatchedBy,/.test(qr), 'T5 queue-runner liveTask includes dispatchedBy');
    ok(/\[派单方: \$\{dispatchedBy\}\]/.test(qr), 'T5 queue-runner pushEvent log appends [派单方: <xxx>]');
    ok(/- \*\*Dispatched By\*\*: \$\{dispatchedBy\}/.test(qr), 'T5 queue-runner receipt.done.md emits "- **Dispatched By**: <xxx>" header line');
    ok(/dispatchedBy \? `- \*\*Dispatched By\*\*: \$\{dispatchedBy\}` : null/.test(qr), 'T5 queue-runner receipt header line is conditional (no regression when empty)');
    ok(/runSerialQueue[\s\S]*?dispatchTask\(\{\s*\n\s*\.\.\.item,/.test(qr), 'T5 runSerialQueue forwards queue item fields (incl. dispatchedBy) via ...item');

    ok(/dispatchedBy: card\.dispatchedBy \|\| ''/.test(sv), 'T5 server.mjs passes dispatchedBy: card.dispatchedBy || ""');
    const blockStart = sv.indexOf('const cardDispatchMatch');
    const blockEnd = sv.indexOf('const cardPatchMatch');
    const kanbanDispatchBlock = blockStart >= 0 && blockEnd > blockStart ? sv.slice(blockStart, blockEnd) : '';
    ok(/dispatchedBy: card\.dispatchedBy \|\| ''/.test(kanbanDispatchBlock) && /kanbanCardId: card\.id/.test(kanbanDispatchBlock), 'T5 server.mjs dispatchedBy passthrough lives inside kanban dispatch route');

    ok(/dispatchedBy: String\(input\.dispatchedBy \|\| ''\)\.trim\(\)/.test(wb), 'T5 worktree-board createCard saves trimmed dispatchedBy');
    ok(/'dispatchedBy'/.test(wb) && /k === 'dispatchedBy' \? String\(patch\[k\] \|\| ''\)\.trim\(\)/.test(wb), 'T5 worktree-board updateCard allows + trims dispatchedBy');

    const relImports = [...qr.matchAll(/from\s+'(\.[^']+)'/g), ...sv.matchAll(/from\s+'(\.[^']+)'/g), ...wb.matchAll(/from\s+'(\.[^']+)'/g)].map((m) => m[1]);
    ok(relImports.length > 0 && relImports.every((s) => s.endsWith('.mjs')), 'T5 all relative imports in changed modules end with .mjs', relImports.join(','));
  }

  // ---------- T6 temp-disk integration: dispatchTask with dispatchedBy (safe orchestrator driver, no CDP) ----------
  {
    const taskId = `T_DS129_TEST_A_${stamp}`;
    tempTaskIds.push(taskId);
    const res = await dispatchTask({
      workerId: 'gemini_main',
      taskId,
      prompt: 'DS-129 unit test prompt A',
      reply: 'DS-129 unit test reply A',
      dispatchedBy: '  Antigravity  ',
      noFallback: true,
    });
    ok(res.ok === true && res.taskId === taskId, 'T6 dispatchTask completes with safe orchestrator worker');

    const taskDir = path.join(TASKS_DIR, taskId);
    const metaDisk = JSON.parse(fs.readFileSync(path.join(taskDir, 'meta.json'), 'utf8'));
    ok(res.meta.dispatchedBy === 'Antigravity' && metaDisk.dispatchedBy === 'Antigravity', 'T6 meta.json dispatchedBy trimmed + persisted', JSON.stringify(metaDisk.dispatchedBy));

    const receipt = fs.readFileSync(res.receiptPath, 'utf8');
    const headerBlock = receipt.slice(0, receipt.indexOf('\n---\n'));
    ok(headerBlock.includes('- **Dispatched By**: Antigravity'), 'T6 receipt.done.md header contains "- **Dispatched By**: Antigravity"');
    ok(headerBlock.indexOf('- **Dispatched By**:') > headerBlock.indexOf('- **Role**:') && headerBlock.includes('- **Worker**:'), 'T6 receipt header line sits with Status/Role/Worker fields');

    const evs = getLiveSnapshot().recentEvents;
    ok(evs.some((e) => e.message.includes(`接收任务 ${taskId} [派单方: Antigravity]`)), 'T6 pushEvent accept-task log carries [派单方: Antigravity]');
    const live = getLiveSnapshot().liveTasks.find((t) => t.taskId === taskId);
    ok(live && live.dispatchedBy === 'Antigravity', 'T6 liveTask carries dispatchedBy', JSON.stringify(live && live.dispatchedBy));
  }

  // ---------- T7 zero-regression: dispatchTask without dispatchedBy ----------
  {
    const taskId = `T_DS129_TEST_B_${stamp}`;
    tempTaskIds.push(taskId);
    const res = await dispatchTask({
      workerId: 'gemini_main',
      taskId,
      prompt: 'DS-129 unit test prompt B',
      reply: 'DS-129 unit test reply B',
      noFallback: true,
    });
    ok(res.ok === true, 'T7 dispatchTask without dispatchedBy still succeeds');
    const taskDir = path.join(TASKS_DIR, taskId);
    const metaDisk = JSON.parse(fs.readFileSync(path.join(taskDir, 'meta.json'), 'utf8'));
    ok(res.meta.dispatchedBy === '' && metaDisk.dispatchedBy === '', 'T7 meta.json dispatchedBy defaults to empty string');
    const receipt = fs.readFileSync(res.receiptPath, 'utf8');
    ok(!receipt.includes('Dispatched By'), 'T7 receipt.done.md has no Dispatched By line when unset (zero regression)');
    const evs = getLiveSnapshot().recentEvents;
    ok(evs.some((e) => e.message.includes(`接收任务 ${taskId}（`)) && !evs.some((e) => e.message.includes(`接收任务 ${taskId} [派单方`)), 'T7 accept-task log format unchanged when dispatchedBy empty');
    const live = getLiveSnapshot().liveTasks.find((t) => t.taskId === taskId);
    ok(live && live.dispatchedBy === '', 'T7 liveTask dispatchedBy defaults to empty string');
  }
} catch (err) {
  failed++;
  failures.push(`UNCAUGHT: ${err && err.stack ? err.stack : err}`);
  console.log(`FAIL  uncaught error: ${err && err.message ? err.message : err}`);
} finally {
  // Restore kanban.json byte-for-byte (removes every test card, including synthesized legacy cards)
  try {
    if (kanbanExistedBefore && kanbanBackup !== null) fs.writeFileSync(KANBAN_PATH, kanbanBackup);
    else if (!kanbanExistedBefore && fs.existsSync(KANBAN_PATH)) fs.unlinkSync(KANBAN_PATH);
  } catch (err) { console.log(`WARN  kanban restore failed: ${err.message}`); }
  // Remove only the temp task dirs created by this test run
  for (const id of tempTaskIds) {
    try {
      if (!preexistingTaskDirs.has(id)) fs.rmSync(path.join(TASKS_DIR, id), { recursive: true, force: true });
    } catch (err) { console.log(`WARN  temp task cleanup failed (${id}): ${err.message}`); }
  }
}

const boardAfter = kanbanExistedBefore && kanbanBackup !== null && fs.existsSync(KANBAN_PATH)
  ? Buffer.compare(fs.readFileSync(KANBAN_PATH), kanbanBackup) === 0
  : !fs.existsSync(KANBAN_PATH);
ok(boardAfter, 'CLEANUP kanban.json restored byte-for-byte');
const leftover = tempTaskIds.filter((id) => fs.existsSync(path.join(TASKS_DIR, id)));
ok(leftover.length === 0, 'CLEANUP temp task dirs removed', leftover.join(','));

console.log(`\nSUMMARY: ${passed} passed, ${failed} failed, total ${passed + failed}`);
if (failed) {
  console.log('FAILURES:\n - ' + failures.join('\n - '));
  process.exitCode = 1;
} else {
  console.log('ALL PASS');
  process.exitCode = 0;
}