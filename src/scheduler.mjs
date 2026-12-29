import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { runSerialQueue } from './queue-runner.mjs';
import { pushEvent } from './event-bus.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const HUB_ROOT = path.resolve(__dirname, '..');
const TEMPLATES_PATH = path.join(HUB_ROOT, '.hub', 'templates.json');
const SCHEDULES_PATH = path.join(HUB_ROOT, '.hub', 'schedules.json');

fs.mkdirSync(path.dirname(TEMPLATES_PATH), { recursive: true });

function readJson(p, fallback) {
  if (!fs.existsSync(p)) return fallback;
  try { return JSON.parse(fs.readFileSync(p, 'utf8')); } catch { return fallback; }
}
function writeJson(p, data) {
  fs.writeFileSync(p, JSON.stringify(data, null, 2), 'utf8');
}

// --- Workflow Templates ---
export function listTemplates() {
  return readJson(TEMPLATES_PATH, []);
}

export function saveTemplate(tpl) {
  const list = listTemplates();
  const id = tpl.id || `TPL_${Date.now().toString(36).toUpperCase()}`;
  const entry = {
    id,
    title: String(tpl.title || '未命名流水线').trim(),
    delayMs: Number(tpl.delayMs ?? 2000),
    items: Array.isArray(tpl.items) ? tpl.items : [],
    updatedAt: new Date().toISOString(),
  };
  const idx = list.findIndex(x => x.id === id);
  if (idx >= 0) list[idx] = entry;
  else list.unshift(entry);
  writeJson(TEMPLATES_PATH, list);
  return entry;
}

export function deleteTemplate(id) {
  const list = listTemplates();
  const next = list.filter(x => x.id !== id);
  if (next.length === list.length) return false;
  writeJson(TEMPLATES_PATH, next);
  return true;
}

// --- Cron / Periodic Schedules ---
export function listSchedules() {
  return readJson(SCHEDULES_PATH, []);
}

export function saveSchedule(sch) {
  const list = listSchedules();
  const id = sch.id || `SCH_${Date.now().toString(36).toUpperCase()}`;
  const entry = {
    id,
    name: String(sch.name || '定时任务').trim(),
    templateId: sch.templateId || '',
    mode: sch.mode === 'interval' ? 'interval' : 'daily', // 'daily' (HH:MM) | 'interval' (minutes)
    timeOfDay: sch.timeOfDay || '09:00',
    intervalMinutes: Math.max(1, Number(sch.intervalMinutes || 60)),
    enabled: sch.enabled !== false,
    lastRunAt: sch.lastRunAt || null,
    lastQueueId: sch.lastQueueId || null,
    updatedAt: new Date().toISOString(),
  };
  const idx = list.findIndex(x => x.id === id);
  if (idx >= 0) list[idx] = { ...list[idx], ...entry };
  else list.unshift(entry);
  writeJson(SCHEDULES_PATH, list);
  return entry;
}

export function deleteSchedule(id) {
  const list = listSchedules();
  const next = list.filter(x => x.id !== id);
  if (next.length === list.length) return false;
  writeJson(SCHEDULES_PATH, next);
  return true;
}

export function triggerSchedule(scheduleId) {
  const list = listSchedules();
  const sch = list.find(s => s.id === scheduleId);
  if (!sch) throw new Error(`Schedule ${scheduleId} not found`);
  const tpl = listTemplates().find(t => t.id === sch.templateId);
  if (!tpl || !tpl.items?.length) throw new Error(`Template ${sch.templateId} not found or empty`);

  const queueId = `Q_CRON_${new Date().toISOString().replace(/[-:T.Z]/g, '').slice(0, 14)}`;
  sch.lastRunAt = new Date().toISOString();
  sch.lastQueueId = queueId;
  writeJson(SCHEDULES_PATH, list);

  pushEvent('info', 'Cron', `触发定时任务「${sch.name}」-> 队列 ${queueId}`);
  runSerialQueue({ queueId, title: `[定时] ${sch.name}`, delayMs: tpl.delayMs, items: tpl.items }).catch(err => {
    pushEvent('error', 'Cron', `定时队列 ${queueId} 异常: ${err.message}`);
  });
  return { ok: true, queueId, schedule: sch };
}

let timer = null;
export function startScheduler() {
  if (timer) return;
  timer = setInterval(() => {
    const now = new Date();
    const hh = String(now.getHours()).padStart(2, '0');
    const mm = String(now.getMinutes()).padStart(2, '0');
    const todayKey = now.toISOString().slice(0, 10);
    const list = listSchedules();

    for (const sch of list) {
      if (!sch.enabled) continue;
      let shouldRun = false;
      if (sch.mode === 'daily') {
        const target = `${hh}:${mm}`;
        const alreadyRanToday = sch.lastRunAt && sch.lastRunAt.slice(0, 10) === todayKey;
        if (target === sch.timeOfDay && !alreadyRanToday) shouldRun = true;
      } else if (sch.mode === 'interval') {
        const lastTs = sch.lastRunAt ? new Date(sch.lastRunAt).getTime() : 0;
        if (Date.now() - lastTs >= sch.intervalMinutes * 60 * 1000) shouldRun = true;
      }
      if (shouldRun) {
        try {
          triggerSchedule(sch.id);
        } catch (e) {
          pushEvent('error', 'Cron', `定时任务「${sch.name}」触发失败: ${e.message}`);
        }
      }
    }
  }, 15000);
}