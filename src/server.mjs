import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { getAllWorkerStatuses, launchAndConnectWorker } from './launcher.mjs';
import { listWorkerProjects } from './cdp-driver.mjs';
import {
  loadConfig, saveConfig, dispatchTask, runSerialQueue,
  pauseQueue, resumeQueue, approveQueue, rejectQueue, listRecentTasks, getTaskDetail, HUB_ROOT
} from './queue-runner.mjs';
import {
  listTemplates, saveTemplate, deleteTemplate,
  listSchedules, saveSchedule, deleteSchedule, triggerSchedule, startScheduler
} from './scheduler.mjs';
import {
  listCards, createCard, updateCard, deleteCard, inspectWorktree
} from './worktree-board.mjs';
import { attachSseClient, getLiveSnapshot, pushEvent } from './event-bus.mjs';
import { handleWebhookRoute } from './webhook-handler.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC_DIR = path.join(HUB_ROOT, 'public');

function sendJson(res, status, data) {
  const body = JSON.stringify(data);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
  });
  res.end(body);
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    let raw = '';
    req.on('data', chunk => {
      raw += chunk;
      if (raw.length > 5 * 1024 * 1024) reject(new Error('Body too large'));
    });
    req.on('end', () => {
      try { resolve(raw ? JSON.parse(raw) : {}); }
      catch { reject(new Error('Invalid JSON body')); }
    });
    req.on('error', reject);
  });
}

async function checkMasterHub(url) {
  if (!url) return false;
  const ac = new AbortController();
  const t = setTimeout(() => ac.abort(), 1500);
  try {
    const r = await fetch(url, { signal: ac.signal });
    return r.ok;
  } catch {
    return false;
  } finally {
    clearTimeout(t);
  }
}

function runProbeScript() {
  return new Promise((resolve, reject) => {
    execFile(process.execPath, [path.join(__dirname, 'probe.mjs')], {
      cwd: HUB_ROOT,
      windowsHide: true,
      timeout: 30000,
    }, (err, stdout, stderr) => {
      if (err) return reject(new Error(stderr || err.message));
      resolve(stdout);
    });
  });
}

const cfg = loadConfig();
const PORT = cfg.panelPort || 18900;
const HOST = 'localhost';
// HUB-43: bind loopback explicitly on BOTH IPv4 and IPv6 so http://localhost:PORT and http://127.0.0.1:PORT
// both work (Node resolves 'localhost' to ::1 only on this host). Still strictly loopback-only, never public.
const LOOPBACK_HOSTS = ['127.0.0.1', '::1'];

const requestHandler = async (req, res) => {
  const url = new URL(req.url, `http://${HOST}:${PORT}`);
  const pathname = url.pathname;

  try {
    if (req.method === 'GET' && (pathname === '/' || pathname === '/index.html')) {
      const html = fs.readFileSync(path.join(PUBLIC_DIR, 'index.html'), 'utf8');
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
      return res.end(html);
    }

    if (req.method === 'GET' && pathname === '/api/events') {
      return attachSseClient(req, res);
    }

    if (req.method === 'GET' && pathname === '/api/status') {
      const currentCfg = loadConfig();
      const [workers, masterHubOnline] = await Promise.all([
        getAllWorkerStatuses(currentCfg),
        checkMasterHub(currentCfg.geminiMasterHubHealthUrl),
      ]);
      for (const [id, w] of Object.entries(workers)) {
        const wCfg = currentCfg.workers[id] || {};
        w.availableModels = wCfg.availableModels || [];
        w.defaultModel = wCfg.defaultModel || '';
        w.availableEfforts = wCfg.availableEfforts || [];
        w.defaultEffort = wCfg.defaultEffort || '';
        w.supportsProjects = Boolean(wCfg.supportsProjects);
        w.defaultProject = wCfg.defaultProject || '';
      }
      const live = getLiveSnapshot();
      return sendJson(res, 200, {
        ok: true,
        masterHubOnline,
        roles: currentCfg.roles,
        roleBindings: currentCfg.roleBindings,
        fallbackChains: currentCfg.fallbackChains || {},
        workers,
        recentTasks: listRecentTasks(15),
        ...live,
      });
    }

    // Fallback chains update
    if (req.method === 'POST' && pathname === '/api/config/fallbacks') {
      const body = await readJsonBody(req);
      const currentCfg = loadConfig();
      if (body.workerId && Array.isArray(body.chain)) {
        currentCfg.fallbackChains = currentCfg.fallbackChains || {};
        currentCfg.fallbackChains[body.workerId] = body.chain;
        saveConfig(currentCfg);
        pushEvent('info', 'AutoFallback', `已更新 ${body.workerId} 降级链: ${body.chain.join(' -> ') || '(无)'}`);
        return sendJson(res, 200, { ok: true, fallbackChains: currentCfg.fallbackChains });
      }
      return sendJson(res, 400, { ok: false, error: 'Missing workerId or chain[]' });
    }

    // Doubao projects
    const projMatch = pathname.match(/^\/api\/workers\/([^/]+)\/projects$/);
    if (req.method === 'GET' && projMatch) {
      const workerId = decodeURIComponent(projMatch[1]);
      const currentCfg = loadConfig();
      const wCfg = currentCfg.workers[workerId];
      if (!wCfg) return sendJson(res, 404, { ok: false, error: 'Unknown worker' });
      const projects = await listWorkerProjects(wCfg);
      return sendJson(res, 200, { ok: true, workerId, projects });
    }

    // Worker default model/effort/project
    const cfgMatch = pathname.match(/^\/api\/workers\/([^/]+)\/config$/);
    if (req.method === 'POST' && cfgMatch) {
      const workerId = decodeURIComponent(cfgMatch[1]);
      const body = await readJsonBody(req);
      const currentCfg = loadConfig();
      const wCfg = currentCfg.workers[workerId];
      if (!wCfg) return sendJson(res, 404, { ok: false, error: 'Unknown worker' });
      if (body.defaultModel !== undefined) wCfg.defaultModel = body.defaultModel;
      if (body.defaultEffort !== undefined) wCfg.defaultEffort = body.defaultEffort;
      if (body.defaultProject !== undefined) wCfg.defaultProject = body.defaultProject;
      saveConfig(currentCfg);
      pushEvent('info', 'Config', `已更新 ${wCfg.label} 默认配置`);
      return sendJson(res, 200, { ok: true, workerId, defaultModel: wCfg.defaultModel, defaultEffort: wCfg.defaultEffort, defaultProject: wCfg.defaultProject });
    }

    // Launch worker
    const launchMatch = pathname.match(/^\/api\/workers\/([^/]+)\/launch$/);
    if (req.method === 'POST' && launchMatch) {
      const workerId = decodeURIComponent(launchMatch[1]);
      const currentCfg = loadConfig();
      pushEvent('info', 'Launcher', `按需启动并连接客户端: ${workerId}`);
      const result = await launchAndConnectWorker(currentCfg, workerId);
      pushEvent('success', 'Launcher', `客户端 ${workerId} 已就绪 (${result.browser || 'OK'})`);
      return sendJson(res, 200, result);
    }

    if (req.method === 'POST' && pathname === '/api/probe') {
      pushEvent('info', 'Probe', '开始重新探测所有在线客户端 DOM 选择器...');
      const output = await runProbeScript();
      pushEvent('success', 'Probe', 'DOM 探测完成');
      return sendJson(res, 200, { ok: true, output });
    }

    if (req.method === 'POST' && pathname === '/api/roles') {
      const body = await readJsonBody(req);
      const currentCfg = loadConfig();
      if (body.role && body.workerId && currentCfg.workers[body.workerId]) {
        currentCfg.roleBindings[body.role] = body.workerId;
        saveConfig(currentCfg);
        pushEvent('info', 'Router', `角色 [${body.role}] 已热切换至 ${currentCfg.workers[body.workerId].label}`);
        return sendJson(res, 200, { ok: true, roleBindings: currentCfg.roleBindings });
      }
      return sendJson(res, 400, { ok: false, error: 'Invalid role or workerId' });
    }

    // 自定义角色：新增 / 改职责 / 改绑定（upsert，按 name 定位）
    const ROLE_NAME_RE = /^[\w\u4e00-\u9fa5-]{1,40}$/;
    if (req.method === 'POST' && pathname === '/api/roles/upsert') {
      const body = await readJsonBody(req);
      const name = String(body.name || body.role || '').trim();
      if (!ROLE_NAME_RE.test(name)) {
        return sendJson(res, 400, { ok: false, error: '角色 ID 仅支持 1–40 位字母/数字/下划线/连字符/中文' });
      }
      const currentCfg = loadConfig();
      currentCfg.roles = currentCfg.roles || {};
      currentCfg.roleBindings = currentCfg.roleBindings || {};
      const isNew = !currentCfg.roles[name];
      const label = String(body.label ?? currentCfg.roles[name]?.label ?? '').trim() || name;
      const perms = Array.isArray(body.permissions)
        ? body.permissions.map(s => String(s).trim()).filter(Boolean)
        : (Array.isArray(currentCfg.roles[name]?.permissions) ? currentCfg.roles[name].permissions : ['read_repo']);
      let boundWorker = '';
      if (body.workerId !== undefined) {
        const wid = String(body.workerId || '').trim();
        if (wid && !currentCfg.workers[wid]) {
          return sendJson(res, 400, { ok: false, error: `未知 workerId: ${wid}` });
        }
        boundWorker = wid;
        if (wid) currentCfg.roleBindings[name] = wid;
        else delete currentCfg.roleBindings[name];
      } else {
        boundWorker = currentCfg.roleBindings[name] || '';
      }
      currentCfg.roles[name] = { label, permissions: perms };
      saveConfig(currentCfg);
      const wLabel = boundWorker && currentCfg.workers[boundWorker] ? currentCfg.workers[boundWorker].label : '未绑定';
      pushEvent('info', 'Router', isNew ? `新增角色 [${name}]（${label}）→ ${wLabel}` : `更新角色 [${name}]（${label}）→ ${wLabel}`);
      return sendJson(res, 200, { ok: true, role: { name, ...currentCfg.roles[name] }, roles: currentCfg.roles, roleBindings: currentCfg.roleBindings });
    }

    // 删除自定义角色（同时移除绑定关系）
    const roleDelMatch = pathname.match(/^\/api\/roles\/([^/]+)$/);
    if (req.method === 'DELETE' && roleDelMatch) {
      const name = decodeURIComponent(roleDelMatch[1]);
      const currentCfg = loadConfig();
      if (!currentCfg.roles || !currentCfg.roles[name]) {
        return sendJson(res, 404, { ok: false, error: '角色不存在' });
      }
      delete currentCfg.roles[name];
      if (currentCfg.roleBindings) delete currentCfg.roleBindings[name];
      saveConfig(currentCfg);
      pushEvent('warn', 'Router', `已删除角色 [${name}]`);
      return sendJson(res, 200, { ok: true, roles: currentCfg.roles, roleBindings: currentCfg.roleBindings });
    }

    // Full task detail (brief.md + receipt.done.md + meta.json)
    const taskDetailMatch = pathname.match(/^\/api\/tasks\/([^/]+)$/);
    if (req.method === 'GET' && taskDetailMatch) {
      const detail = getTaskDetail(decodeURIComponent(taskDetailMatch[1]));
      if (!detail) return sendJson(res, 404, { ok: false, error: 'Task not found' });
      return sendJson(res, 200, { ok: true, ...detail });
    }
    if (req.method === 'POST' && pathname === '/api/dispatch') {
      const body = await readJsonBody(req);
      if (!body.prompt) return sendJson(res, 400, { ok: false, error: 'Missing prompt' });
      const result = await dispatchTask(body);
      return sendJson(res, 200, result);
    }

    if (req.method === 'POST' && pathname === '/api/queue') {
      const body = await readJsonBody(req);
      if (!Array.isArray(body.items) || !body.items.length) return sendJson(res, 400, { ok: false, error: 'Missing items[]' });
      const result = await runSerialQueue(body);
      return sendJson(res, 200, { ok: true, result });
    }

    if (req.method === 'POST' && pathname === '/api/queue/start') {
      const body = await readJsonBody(req);
      if (!Array.isArray(body.items) || !body.items.length) return sendJson(res, 400, { ok: false, error: 'Missing items[]' });
      const queueId = body.queueId || `Q_${new Date().toISOString().replace(/[-:T.Z]/g, '').slice(0, 14)}`;
      runSerialQueue({ ...body, queueId }).catch(err => {
        pushEvent('error', 'Queue', `队列 ${queueId} 异常终止: ${err.message}`);
      });
      return sendJson(res, 202, { ok: true, queueId, started: true });
    }

    const qCtrlMatch = pathname.match(/^\/api\/queue\/([^/]+)\/(pause|resume|approve|reject)$/);
    if (req.method === 'POST' && qCtrlMatch) {
      const qid = decodeURIComponent(qCtrlMatch[1]);
      const action = qCtrlMatch[2];
      const fn = { pause: pauseQueue, resume: resumeQueue, approve: approveQueue, reject: rejectQueue }[action];
      const result = fn(qid);
      return sendJson(res, result.ok ? 200 : 404, result);
    }

    // --- Stage 2a: Templates & Cron Schedules ---
    if (req.method === 'GET' && pathname === '/api/templates') {
      return sendJson(res, 200, { ok: true, templates: listTemplates() });
    }
    if (req.method === 'POST' && pathname === '/api/templates') {
      const body = await readJsonBody(req);
      const saved = saveTemplate(body);
      pushEvent('info', 'Pipeline', `保存流水线模板「${saved.title}」（${saved.items.length} 步）`);
      return sendJson(res, 200, { ok: true, template: saved });
    }
    const tplDelMatch = pathname.match(/^\/api\/templates\/([^/]+)$/);
    if (req.method === 'DELETE' && tplDelMatch) {
      const ok = deleteTemplate(decodeURIComponent(tplDelMatch[1]));
      return sendJson(res, ok ? 200 : 404, { ok });
    }

    if (req.method === 'GET' && pathname === '/api/schedules') {
      return sendJson(res, 200, { ok: true, schedules: listSchedules() });
    }
    if (req.method === 'POST' && pathname === '/api/schedules') {
      const body = await readJsonBody(req);
      const saved = saveSchedule(body);
      pushEvent('info', 'Cron', `保存定时任务「${saved.name}」(${saved.mode === 'daily' ? '每天 ' + saved.timeOfDay : '每 ' + saved.intervalMinutes + ' 分钟'})`);
      return sendJson(res, 200, { ok: true, schedule: saved });
    }
    const schRunMatch = pathname.match(/^\/api\/schedules\/([^/]+)\/run$/);
    if (req.method === 'POST' && schRunMatch) {
      const r = triggerSchedule(decodeURIComponent(schRunMatch[1]));
      return sendJson(res, 200, r);
    }
    const schDelMatch = pathname.match(/^\/api\/schedules\/([^/]+)$/);
    if (req.method === 'DELETE' && schDelMatch) {
      const ok = deleteSchedule(decodeURIComponent(schDelMatch[1]));
      return sendJson(res, ok ? 200 : 404, { ok });
    }

    // --- Stage 2b: Worktree Kanban ---
    if (req.method === 'GET' && pathname === '/api/kanban') {
      return sendJson(res, 200, { ok: true, cards: listCards() });
    }
    if (req.method === 'POST' && pathname === '/api/kanban') {
      const body = await readJsonBody(req);
      const card = createCard(body);
      pushEvent('info', 'Kanban', `新建 Worktree 任务卡「${card.title}」`);
      return sendJson(res, 200, { ok: true, card });
    }
    const cardGitMatch = pathname.match(/^\/api\/kanban\/([^/]+)\/git$/);
    if (req.method === 'GET' && cardGitMatch) {
      const id = decodeURIComponent(cardGitMatch[1]);
      const card = listCards().find(c => c.id === id);
      if (!card) return sendJson(res, 404, { ok: false, error: 'Card not found' });
      const git = await inspectWorktree(card.worktreePath);
      return sendJson(res, 200, { ok: true, cardId: id, worktreePath: card.worktreePath, git });
    }
    const cardDispatchMatch = pathname.match(/^\/api\/kanban\/([^/]+)\/dispatch$/);
    if (req.method === 'POST' && cardDispatchMatch) {
      const id = decodeURIComponent(cardDispatchMatch[1]);
      const card = listCards().find(c => c.id === id);
      if (!card) return sendJson(res, 404, { ok: false, error: 'Card not found' });
      dispatchTask({
        workerId: card.workerId,
        model: card.model,
        effort: card.effort,
        projectName: card.projectName,
        sessionMode: card.sessionMode,
        cwd: card.worktreePath || HUB_ROOT,
        prompt: card.prompt,
        verifyCmd: card.verifyCmd,
        dispatchedBy: card.dispatchedBy || '',
        kanbanCardId: card.id,
      }).catch(err => pushEvent('error', 'Kanban', `任务卡 ${card.id} 执行异常: ${err.message}`));
      return sendJson(res, 202, { ok: true, started: true, cardId: card.id });
    }
    const cardPatchMatch = pathname.match(/^\/api\/kanban\/([^/]+)$/);
    if ((req.method === 'PATCH' || req.method === 'POST') && cardPatchMatch) {
      const id = decodeURIComponent(cardPatchMatch[1]);
      const body = await readJsonBody(req);
      const card = updateCard(id, body);
      return sendJson(res, card ? 200 : 404, { ok: Boolean(card), card });
    }
    if (req.method === 'DELETE' && cardPatchMatch) {
      const ok = deleteCard(decodeURIComponent(cardPatchMatch[1]));
      return sendJson(res, ok ? 200 : 404, { ok });
    }

    // --- HUB-43: 完工敲门 Webhook ---
    if (await handleWebhookRoute(req, res, pathname, { sendJson, readJsonBody })) return;

    sendJson(res, 404, { ok: false, error: 'Not found' });
  } catch (err) {
    sendJson(res, 500, { ok: false, error: err.message });
  }
};

startScheduler();

let boundListeners = 0;
for (const host of LOOPBACK_HOSTS) {
  const srv = http.createServer(requestHandler);
  srv.on('error', (err) => {
    console.error(`[Multi-Agent Hub v2] Listen failed on ${host}:${PORT}: ${err.message}`);
    try { pushEvent('warn', 'Hub', `监听 ${host}:${PORT} 失败: ${err.message}`); } catch {}
  });
  srv.listen(PORT, host, () => {
    boundListeners += 1;
    try { pushEvent('success', 'Hub', `Multi-Agent Hub v2 已启动 (http://${host}:${PORT}) · 自动降级 / 验收卡口 / HITL / Cron / Worktree看板 / MCP 就绪`); } catch {}
    console.log(`[Multi-Agent Hub v2] Running at http://${host}:${PORT}`);
  });
}