import fs from 'node:fs';
import path from 'node:path';
import { exec } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { runCdpTask } from './cdp-driver.mjs';
import { runCliTask } from './cli-driver.mjs';
import { pushEvent, setLiveTask, setLiveQueue } from './event-bus.mjs';
import { updateCard } from './worktree-board.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const HUB_ROOT = path.resolve(__dirname, '..');
export const TASKS_DIR = path.join(HUB_ROOT, '.hub', 'tasks');
export const QUEUES_DIR = path.join(HUB_ROOT, '.hub', 'queues');
export const CONFIG_PATH = path.join(HUB_ROOT, 'hub.config.json');
const CONFIG_EXAMPLE_PATH = path.join(HUB_ROOT, 'hub.config.example.json');

fs.mkdirSync(TASKS_DIR, { recursive: true });
fs.mkdirSync(QUEUES_DIR, { recursive: true });

const queueControllers = new Map();

export function loadConfig() {
  try {
    return JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8'));
  } catch (err) {
    if (err.code !== 'ENOENT') throw err;
  }
  // A fresh checkout has only the example. Never overwrite an existing local config.
  try {
    fs.copyFileSync(CONFIG_EXAMPLE_PATH, CONFIG_PATH, fs.constants.COPYFILE_EXCL);
  } catch (err) {
    if (err.code !== 'EEXIST') {
      throw new Error(`无法初始化 hub.config.json：请确认 hub.config.example.json 存在。${err.message}`, { cause: err });
    }
  }
  return JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8'));
}

export function saveConfig(cfg) {
  fs.writeFileSync(CONFIG_PATH, JSON.stringify(cfg, null, 2), 'utf8');
}

function makeTaskId(prefix = 'T') {
  const ts = new Date().toISOString().replace(/[-:T.Z]/g, '').slice(0, 14);
  const rand = Math.random().toString(16).slice(2, 6);
  return `${prefix}_${ts}_${rand}`;
}

function runShellGate(cmd, cwd, timeoutSec = 60) {
  return new Promise((resolve) => {
    exec(cmd, { cwd, windowsHide: true, timeout: timeoutSec * 1000, maxBuffer: 2 * 1024 * 1024 }, (err, stdout, stderr) => {
      resolve({
        ok: !err,
        code: err ? (err.code ?? 1) : 0,
        stdout: (stdout || '').trim(),
        stderr: (stderr || '').trim(),
      });
    });
  });
}

function interpolateTemplate(text, ctx) {
  if (typeof text !== 'string' || !text.includes('{{')) return text;
  return text.replace(/\{\{\s*([a-zA-Z0-9_.-]+)\s*\}\}/g, (match, expr) => {
    const parts = expr.split('.');
    if (parts[0] === 'prev' && ctx.prev) {
      const val = ctx.prev[parts[1]];
      return val !== undefined ? String(val) : match;
    }
    const stepMatch = parts[0].match(/^step(\d+)$/i);
    if (stepMatch) {
      const idx = Number(stepMatch[1]) - 1;
      const st = ctx.steps[idx];
      if (st && st[parts[1]] !== undefined) return String(st[parts[1]]);
      return match;
    }
    if (parts[0] === 'vars' && ctx.vars && ctx.vars[parts[1]] !== undefined) {
      return String(ctx.vars[parts[1]]);
    }
    return match;
  });
}

async function executeSingleWorker(workerId, workerCfg, opts, onProgress) {
  const sessionMode = opts.sessionMode === 'new' ? 'new' : 'continue';
  const model = opts.model || workerCfg.defaultModel || '';
  const effort = opts.effort || workerCfg.defaultEffort || '';
  const projectName = opts.projectName ?? (workerCfg.supportsProjects ? (workerCfg.defaultProject || '') : '');

  if (workerCfg.driver === 'cdp_desktop') {
    return await runCdpTask(workerCfg, {
      prompt: opts.prompt,
      sessionMode,
      projectName,
      model,
      targetModelKeyword: opts.targetModelKeyword ?? workerCfg.targetModelKeyword ?? '',
      timeoutSec: opts.timeoutSec || 180,
      onProgress,
    });
  }
  if (workerCfg.driver === 'cli') {
    return await runCliTask(workerCfg, {
      prompt: opts.prompt,
      cwd: opts.cwd || HUB_ROOT,
      model,
      effort,
      timeoutSec: opts.timeoutSec || 300,
      onProgress,
    });
  }
  if (workerCfg.driver === 'orchestrator') {
    const reply = opts.reply || opts.prompt;
    onProgress({ stage: 'done', message: '总控台已记录调度发言', charCount: reply.length, partialText: reply });
    return {
      ok: true,
      worker: workerCfg.label,
      activeModel: model || 'Gemini (总控台)',
      elapsedMs: 12,
      reply,
    };
  }
  throw new Error(`Driver "${workerCfg.driver}" is not executable.`);
}

export async function dispatchTask(opts) {
  const cfg = loadConfig();
  const taskId = opts.taskId || makeTaskId('T');
  const role = opts.role || null;
  const dispatchedBy = String(opts.dispatchedBy || '').trim();
  const primaryWorkerId = opts.workerId || (role ? cfg.roleBindings[role] : null);
  if (!primaryWorkerId || !cfg.workers[primaryWorkerId]) {
    throw new Error(`Cannot resolve worker (role=${role}, workerId=${primaryWorkerId})`);
  }

  // Build candidate chain (Primary + Auto-Fallback)
  const fallbackList = opts.noFallback
    ? []
    : (Array.isArray(opts.fallbackWorkers) ? opts.fallbackWorkers : (cfg.fallbackChains?.[primaryWorkerId] || []));
  const candidates = [primaryWorkerId, ...fallbackList.filter(id => id && id !== primaryWorkerId && cfg.workers[id])];

  const primaryCfg = cfg.workers[primaryWorkerId];
  const sessionMode = opts.sessionMode === 'new' ? 'new' : 'continue';
  const taskDir = path.join(TASKS_DIR, taskId);
  fs.mkdirSync(taskDir, { recursive: true });

  const startedAt = new Date().toISOString();
  const meta = {
    taskId,
    role,
    workerId: primaryWorkerId,
    workerLabel: primaryCfg.label,
    driver: primaryCfg.driver,
    sessionMode,
    model: opts.model || primaryCfg.defaultModel || '',
    effort: opts.effort || primaryCfg.defaultEffort || '',
    projectName: opts.projectName ?? (primaryCfg.supportsProjects ? (primaryCfg.defaultProject || '') : ''),
    cwd: opts.cwd || HUB_ROOT,
    dispatchedBy,
    status: 'RUNNING',
    createdAt: startedAt,
    finishedAt: null,
    elapsedMs: null,
    fallbackHistory: [],
    error: null,
  };

  fs.writeFileSync(path.join(taskDir, 'brief.md'), opts.prompt || '', 'utf8');
  fs.writeFileSync(path.join(taskDir, 'meta.json'), JSON.stringify(meta, null, 2), 'utf8');

  if (opts.kanbanCardId) {
    updateCard(opts.kanbanCardId, { status: 'in_progress', lastTaskId: taskId, lastError: null });
  }

  const projNote = meta.projectName ? ` · 项目组: ${meta.projectName}` : '';
  const dispatchedNote = dispatchedBy ? ` [派单方: ${dispatchedBy}]` : '';
  pushEvent('info', primaryCfg.label, `接收任务 ${taskId}${dispatchedNote}（${sessionMode === 'new' ? '新对话' : '续聊'}${projNote}）`);
  setLiveTask(taskId, {
    taskId,
    role,
    workerId: primaryWorkerId,
    workerLabel: primaryCfg.label,
    driver: primaryCfg.driver,
    sessionMode,
    projectName: meta.projectName,
    dispatchedBy,
    prompt: (opts.prompt || '').slice(0, 4000),
    promptPreview: (opts.prompt || '').slice(0, 220),
    status: 'RUNNING',
    stage: 'starting',
    stageMessage: '任务已启动...',
    charCount: 0,
    partialText: '',
    activeModel: meta.model || '',
    startedAt,
    elapsedMs: 0,
  });

  let finalRes = null;
  let finalWorkerId = primaryWorkerId;
  let finalWorkerCfg = primaryCfg;
  let lastErrorMsg = '';

  for (let idx = 0; idx < candidates.length; idx++) {
    const candId = candidates[idx];
    const candCfg = cfg.workers[candId];
    const isFallback = idx > 0;

    if (isFallback) {
      pushEvent('warn', 'AutoFallback', `[${taskId}] 主节点失败，自动降级切换至备用节点: ${candCfg.label} (${candId})`);
      setLiveTask(taskId, {
        workerId: candId,
        workerLabel: candCfg.label,
        stage: 'fallback',
        stageMessage: `自动降级至 ${candCfg.label}...`,
      });
    }

    const onProgress = (p) => {
      setLiveTask(taskId, {
        workerId: candId,
        workerLabel: candCfg.label,
        stage: p.stage || 'running',
        stageMessage: p.message || '',
        ...(p.charCount !== undefined ? { charCount: p.charCount } : {}),
        ...(p.partialText !== undefined ? { partialText: p.partialText } : {}),
        ...(p.activeModel ? { activeModel: p.activeModel } : {}),
        ...(p.elapsedMs !== undefined ? { elapsedMs: p.elapsedMs } : {}),
      });
      if (p.stage && p.stage !== 'generating') {
        pushEvent('info', candCfg.label, `[${taskId}] ${p.message}`);
      }
    };

    try {
      // For fallback worker, use its own defaults instead of primary's incompatible model name
      const execOpts = isFallback
        ? { ...opts, model: candCfg.defaultModel || '', effort: candCfg.defaultEffort || '', targetModelKeyword: candCfg.targetModelKeyword || '' }
        : opts;
      const res = await executeSingleWorker(candId, candCfg, execOpts, onProgress);
      if (res.ok) {
        finalRes = res;
        finalWorkerId = candId;
        finalWorkerCfg = candCfg;
        break;
      }
      const errReason = (res.stderr || (res.timedOut ? 'execution timeout' : 'non-zero exit')).slice(0, 300);
      lastErrorMsg = errReason;
      meta.fallbackHistory.push({ workerId: candId, label: candCfg.label, reason: errReason, elapsedMs: res.elapsedMs });
      if (idx === candidates.length - 1) {
        finalRes = res;
        finalWorkerId = candId;
        finalWorkerCfg = candCfg;
      }
    } catch (err) {
      lastErrorMsg = err.message;
      meta.fallbackHistory.push({ workerId: candId, label: candCfg.label, reason: err.message });
      if (idx === candidates.length - 1) {
        meta.status = 'FAILED';
        meta.finishedAt = new Date().toISOString();
        meta.error = lastErrorMsg;
        fs.writeFileSync(path.join(taskDir, 'meta.json'), JSON.stringify(meta, null, 2), 'utf8');
        setLiveTask(taskId, { status: 'FAILED', stage: 'failed', stageMessage: lastErrorMsg, finishedAt: meta.finishedAt });
        pushEvent('error', candCfg.label, `[${taskId}] 所有候选节点均失败: ${lastErrorMsg}`);
        if (opts.kanbanCardId) updateCard(opts.kanbanCardId, { status: 'review', lastError: lastErrorMsg });
        throw err;
      }
    }
  }

  // Optional local verification gate on single dispatch
  let gateReport = null;
  if (finalRes?.ok && opts.verifyCmd) {
    setLiveTask(taskId, { stage: 'gate', stageMessage: `执行本地验收卡口: ${opts.verifyCmd}` });
    pushEvent('info', 'Gate', `[${taskId}] 执行本地验收命令: ${opts.verifyCmd}`);
    gateReport = await runShellGate(opts.verifyCmd, opts.cwd || HUB_ROOT);
    if (!gateReport.ok) {
      finalRes.ok = false;
      lastErrorMsg = `Gate failed (exit ${gateReport.code}): ${(gateReport.stderr || gateReport.stdout).slice(0, 300)}`;
      pushEvent('error', 'Gate', `[${taskId}] ${lastErrorMsg}`);
    } else {
      pushEvent('success', 'Gate', `[${taskId}] 本地验收命令通过`);
    }
  }

  meta.workerId = finalWorkerId;
  meta.workerLabel = finalWorkerCfg.label;
  meta.status = finalRes?.ok ? 'DONE' : 'FAILED';
  meta.finishedAt = new Date().toISOString();
  meta.elapsedMs = finalRes?.elapsedMs ?? (Date.now() - new Date(startedAt).getTime());
  if (finalRes?.activeModel) meta.activeModel = finalRes.activeModel;
  if (finalRes?.timedOut) meta.timedOut = true;
  if (!finalRes?.ok) meta.error = lastErrorMsg || finalRes?.stderr?.slice(0, 500) || 'Execution failed';
  if (gateReport) meta.gateReport = gateReport;

  const receipt = [
    `# Task Receipt: ${taskId}`,
    `- **Status**: ${meta.status}`,
    `- **Role**: ${role || '(direct)'}`,
    dispatchedBy ? `- **Dispatched By**: ${dispatchedBy}` : null,
    `- **Worker**: ${finalWorkerCfg.label} (${finalWorkerId})${finalWorkerId !== primaryWorkerId ? ` [Fallback from ${primaryWorkerId}]` : ''}`,
    `- **Session Mode**: ${sessionMode}`,
    meta.projectName ? `- **Project Group**: ${meta.projectName}` : null,
    meta.activeModel ? `- **Verified Model**: ${meta.activeModel}` : null,
    `- **Elapsed**: ${meta.elapsedMs} ms`,
    `- **Finished At**: ${meta.finishedAt}`,
    meta.fallbackHistory.length ? `- **Fallback History**: ${meta.fallbackHistory.map(f => `${f.workerId} (${f.reason.slice(0, 80)})`).join(' -> ')}` : null,
    gateReport ? `- **Gate Command**: \`${opts.verifyCmd}\` -> ${gateReport.ok ? 'PASS' : `FAIL (exit ${gateReport.code})`}` : null,
    '',
    '---',
    '',
    finalRes?.reply || '(empty reply)',
  ].filter(x => x !== null).join('\n');

  const receiptPath = path.join(taskDir, 'receipt.done.md');
  fs.writeFileSync(path.join(taskDir, 'meta.json'), JSON.stringify(meta, null, 2), 'utf8');
  fs.writeFileSync(receiptPath, receipt, 'utf8');

  if (opts.kanbanCardId) {
    updateCard(opts.kanbanCardId, {
      status: meta.status === 'DONE' ? 'review' : 'todo',
      lastTaskId: taskId,
      lastReceiptPath: receiptPath,
      lastError: meta.status === 'DONE' ? null : meta.error,
    });
  }

  setLiveTask(taskId, {
    workerId: finalWorkerId,
    workerLabel: finalWorkerCfg.label,
    status: meta.status,
    stage: meta.status === 'DONE' ? 'done' : 'failed',
    stageMessage: meta.status === 'DONE' ? `已完成，回执已落盘 (${meta.elapsedMs}ms)` : (meta.error || '执行失败'),
    charCount: (finalRes?.reply || '').length,
    partialText: (finalRes?.reply || '').slice(-1500),
    activeModel: meta.activeModel || '',
    elapsedMs: meta.elapsedMs,
    finishedAt: meta.finishedAt,
    receiptPath,
  });

  pushEvent(
    meta.status === 'DONE' ? 'success' : 'error',
    finalWorkerCfg.label,
    `[${taskId}] ${meta.status === 'DONE' ? `完成 (${meta.elapsedMs}ms, ${(finalRes?.reply || '').length}字)` : `失败: ${meta.error || 'unknown'}`}`
  );

  return { ok: Boolean(finalRes?.ok), taskId, meta, reply: finalRes?.reply || '', receiptPath };
}

export function pauseQueue(queueId) {
  const ctrl = queueControllers.get(queueId);
  if (!ctrl) return { ok: false, error: 'Queue not active' };
  ctrl.pauseRequested = true;
  pushEvent('warn', 'Queue', `已请求暂停队列 ${queueId}（当前步骤完成后暂停）`);
  return { ok: true, queueId, pauseRequested: true };
}

export function resumeQueue(queueId) {
  const ctrl = queueControllers.get(queueId);
  if (!ctrl) return { ok: false, error: 'Queue not active' };
  ctrl.pauseRequested = false;
  if (ctrl.resumeResolver) {
    const r = ctrl.resumeResolver;
    ctrl.resumeResolver = null;
    r({ approved: true });
  }
  pushEvent('info', 'Queue', `队列 ${queueId} 已恢复继续执行`);
  return { ok: true, queueId, resumed: true };
}

export function approveQueue(queueId) {
  const ctrl = queueControllers.get(queueId);
  if (!ctrl || !ctrl.approvalResolver) return { ok: false, error: 'Queue is not waiting for approval' };
  const r = ctrl.approvalResolver;
  ctrl.approvalResolver = null;
  r({ approved: true });
  pushEvent('success', 'Queue', `人工审批通过，队列 ${queueId} 继续执行`);
  return { ok: true, queueId, approved: true };
}

export function rejectQueue(queueId) {
  const ctrl = queueControllers.get(queueId);
  if (!ctrl) return { ok: false, error: 'Queue not active' };
  ctrl.aborted = true;
  if (ctrl.approvalResolver) {
    const r = ctrl.approvalResolver;
    ctrl.approvalResolver = null;
    r({ approved: false });
  }
  if (ctrl.resumeResolver) {
    const r = ctrl.resumeResolver;
    ctrl.resumeResolver = null;
    r({ approved: false });
  }
  pushEvent('warn', 'Queue', `人工驳回/终止队列 ${queueId}`);
  return { ok: true, queueId, rejected: true };
}

export async function runSerialQueue(queueSpec) {
  const queueId = queueSpec.queueId || makeTaskId('Q');
  const delayMs = queueSpec.delayMs ?? 2000;
  const items = queueSpec.items || [];
  const statePath = path.join(QUEUES_DIR, `${queueId}.json`);

  const ctrl = { pauseRequested: false, aborted: false, resumeResolver: null, approvalResolver: null };
  queueControllers.set(queueId, ctrl);

  const state = {
    queueId,
    title: queueSpec.title || 'Unnamed Queue',
    status: 'RUNNING',
    currentIndex: 0,
    total: items.length,
    pendingApprovalStep: null,
    startedAt: new Date().toISOString(),
    finishedAt: null,
    steps: items.map((it, idx) => ({
      index: idx,
      taskId: it.taskId || `${queueId}_step${String(idx + 1).padStart(2, '0')}`,
      workerId: it.workerId || it.role || 'auto',
      sessionMode: it.sessionMode === 'new' ? 'new' : 'continue',
      projectName: it.projectName || '',
      requireApproval: Boolean(it.requireApproval),
      hasGate: Boolean(it.gate?.verifyCmd || it.gate?.expectContains),
      promptPreview: (it.prompt || '').slice(0, 80),
      status: 'PENDING',
      receiptPath: null,
      error: null,
    })),
    results: [],
  };

  const ctx = { vars: queueSpec.vars || {}, steps: [], prev: null };

  const persist = () => {
    fs.writeFileSync(statePath, JSON.stringify(state, null, 2), 'utf8');
    setLiveQueue(queueId, state);
  };

  pushEvent('info', 'Queue', `启动串行队列 ${queueId}「${state.title}」（共 ${items.length} 步）`);
  persist();

  for (let i = 0; i < items.length; i++) {
    if (ctrl.aborted) {
      state.status = 'ABORTED';
      persist();
      break;
    }

    if (ctrl.pauseRequested) {
      state.status = 'PAUSED';
      persist();
      pushEvent('warn', 'Queue', `队列 ${queueId} 已在第 ${i + 1} 步前暂停，等待恢复...`);
      const res = await new Promise(resolve => { ctrl.resumeResolver = resolve; });
      if (!res?.approved || ctrl.aborted) {
        state.status = 'ABORTED';
        persist();
        break;
      }
      state.status = 'RUNNING';
      persist();
    }

    const item = items[i];
    const step = state.steps[i];
    state.currentIndex = i;

    // Human-in-the-Loop approval gate before executing this step
    if (item.requireApproval) {
      state.status = 'WAITING_APPROVAL';
      state.pendingApprovalStep = i;
      step.status = 'WAITING_APPROVAL';
      persist();
      pushEvent('warn', 'HITL', `队列 ${queueId} 第 ${i + 1} 步需要人工审批后继续：${step.promptPreview}`);
      const decision = await new Promise(resolve => { ctrl.approvalResolver = resolve; });
      state.pendingApprovalStep = null;
      if (!decision?.approved || ctrl.aborted) {
        step.status = 'REJECTED';
        state.status = 'ABORTED';
        persist();
        break;
      }
      state.status = 'RUNNING';
    }

    step.status = 'RUNNING';
    persist();

    // Interpolate {{stepN.reply}} / {{prev.reply}} / {{vars.X}}
    let resolvedPrompt = interpolateTemplate(item.prompt || '', ctx);
    const resolvedCwd = interpolateTemplate(item.cwd || HUB_ROOT, ctx);
    const resolvedVerifyCmd = item.gate?.verifyCmd ? interpolateTemplate(item.gate.verifyCmd, ctx) : '';
    const maxRetries = Math.max(0, Number(item.gate?.maxRetries ?? 1));

    let attempt = 0;
    let stepResult = null;
    let gateFailureReason = '';

    while (attempt <= maxRetries) {
      attempt++;
      const attemptPrompt = attempt === 1
        ? resolvedPrompt
        : `${resolvedPrompt}\n\n【上一次输出未通过自动验收，请针对性修正】\n失败原因：${gateFailureReason}`;
      const attemptTaskId = attempt === 1 ? step.taskId : `${step.taskId}_r${attempt}`;

      try {
        const r = await dispatchTask({
          ...item,
          taskId: attemptTaskId,
          prompt: attemptPrompt,
          cwd: resolvedCwd,
          verifyCmd: '', // Queue handles gate with retries below
        });
        stepResult = r;

        if (!r.ok) {
          gateFailureReason = r.meta?.error || 'Worker returned failed status';
          if (attempt <= maxRetries) {
            pushEvent('warn', 'Gate', `[${step.taskId}] 执行失败，准备第 ${attempt + 1} 次重试...`);
            continue;
          }
          break;
        }

        // Check expectContains gate
        let gateOk = true;
        gateFailureReason = '';
        if (item.gate?.expectContains) {
          const keywords = Array.isArray(item.gate.expectContains)
            ? item.gate.expectContains
            : String(item.gate.expectContains).split('|').map(s => s.trim()).filter(Boolean);
          const missing = keywords.filter(kw => !(r.reply || '').includes(kw));
          if (missing.length) {
            gateOk = false;
            gateFailureReason = `输出缺少必需关键字: ${missing.join(', ')}`;
          }
        }

        // Check shell verifyCmd gate
        if (gateOk && resolvedVerifyCmd) {
          pushEvent('info', 'Gate', `[${step.taskId}] 校验命令: ${resolvedVerifyCmd}`);
          const gr = await runShellGate(resolvedVerifyCmd, resolvedCwd);
          if (!gr.ok) {
            gateOk = false;
            gateFailureReason = `命令退出码 ${gr.code}: ${(gr.stderr || gr.stdout).slice(0, 260)}`;
          }
        }

        if (gateOk) {
          if (item.gate?.expectContains || resolvedVerifyCmd) {
            pushEvent('success', 'Gate', `[${step.taskId}] 验收卡口通过（第 ${attempt} 次）`);
          }
          break;
        } else {
          pushEvent('warn', 'Gate', `[${step.taskId}] 验收未通过（第 ${attempt}/${maxRetries + 1} 次）: ${gateFailureReason}`);
          stepResult = { ...r, ok: false, gateError: gateFailureReason };
        }
      } catch (e) {
        gateFailureReason = e.message;
        stepResult = { ok: false, taskId: attemptTaskId, error: e.message, reply: '', receiptPath: null };
        if (attempt > maxRetries) break;
      }
    }

    const ok = Boolean(stepResult?.ok);
    step.status = ok ? 'DONE' : 'FAILED';
    step.receiptPath = stepResult?.receiptPath || null;
    step.error = ok ? null : (stepResult?.gateError || stepResult?.error || gateFailureReason || 'Failed');

    const stepCtx = {
      reply: stepResult?.reply || '',
      receiptPath: stepResult?.receiptPath || '',
      taskId: stepResult?.taskId || step.taskId,
      ok,
    };
    ctx.steps[i] = stepCtx;
    ctx.prev = stepCtx;

    state.results.push({ index: i, taskId: stepCtx.taskId, ok, receiptPath: stepCtx.receiptPath, error: step.error });
    persist();

    if (!ok && queueSpec.stopOnError !== false) {
      state.status = 'PAUSED_ON_ERROR';
      persist();
      break;
    }

    if (i < items.length - 1 && delayMs > 0) {
      await new Promise(r => setTimeout(r, delayMs));
    }
  }

  if (state.status === 'RUNNING') state.status = 'DONE';
  state.finishedAt = new Date().toISOString();
  persist();
  queueControllers.delete(queueId);
  pushEvent(state.status === 'DONE' ? 'success' : 'warn', 'Queue', `队列 ${queueId} 结束，状态: ${state.status}`);
  return state;
}

function extractReplyBody(receiptText) {
  if (!receiptText) return '';
  const idx = receiptText.indexOf('\n---\n');
  if (idx >= 0) return receiptText.slice(idx + 5).trim();
  const idxCr = receiptText.indexOf('\r\n---\r\n');
  if (idxCr >= 0) return receiptText.slice(idxCr + 7).trim();
  return receiptText.trim();
}

export function getTaskDetail(taskId) {
  const safeId = path.basename(String(taskId || ''));
  if (!safeId) return null;
  const taskDir = path.join(TASKS_DIR, safeId);
  const metaPath = path.join(taskDir, 'meta.json');
  if (!fs.existsSync(metaPath)) return null;
  const meta = JSON.parse(fs.readFileSync(metaPath, 'utf8'));
  const briefPath = path.join(taskDir, 'brief.md');
  const rcptPath = path.join(taskDir, 'receipt.done.md');
  const prompt = fs.existsSync(briefPath) ? fs.readFileSync(briefPath, 'utf8') : '';
  const receipt = fs.existsSync(rcptPath) ? fs.readFileSync(rcptPath, 'utf8') : '';
  const reply = extractReplyBody(receipt);
  return { meta, prompt, receipt, reply, briefPath, receiptPath: fs.existsSync(rcptPath) ? rcptPath : null };
}

export function listRecentTasks(limit = 25) {
  if (!fs.existsSync(TASKS_DIR)) return [];
  return fs.readdirSync(TASKS_DIR, { withFileTypes: true })
    .filter(d => d.isDirectory())
    .map(d => {
      const taskDir = path.join(TASKS_DIR, d.name);
      const metaPath = path.join(taskDir, 'meta.json');
      if (!fs.existsSync(metaPath)) return null;
      try {
        const meta = JSON.parse(fs.readFileSync(metaPath, 'utf8'));
        const briefPath = path.join(taskDir, 'brief.md');
        const rcptPath = path.join(taskDir, 'receipt.done.md');
        const promptFull = fs.existsSync(briefPath) ? fs.readFileSync(briefPath, 'utf8').trim() : '';
        const receiptFull = fs.existsSync(rcptPath) ? fs.readFileSync(rcptPath, 'utf8') : '';
        const replyFull = extractReplyBody(receiptFull);
        return {
          ...meta,
          promptPreview: promptFull.slice(0, 320),
          promptLength: promptFull.length,
          replyPreview: replyFull.slice(0, 500),
          replyLength: replyFull.length,
          preview: receiptFull.slice(0, 600),
        };
      } catch {
        return null;
      }
    })
    .filter(Boolean)
    .sort((a, b) => (b.createdAt || '').localeCompare(a.createdAt || ''))
    .slice(0, limit);
}
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const file = process.argv[2];
  if (!file) {
    console.error('Usage: node src/queue-runner.mjs <path-to-queue.json>');
    process.exit(1);
  }
  const spec = JSON.parse(fs.readFileSync(file, 'utf8'));
  const res = await runSerialQueue(spec);
  console.log(JSON.stringify(res, null, 2));
}