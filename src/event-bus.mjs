// In-memory real-time state & SSE broadcaster for Multi-Agent Hub

const clients = new Set();
const liveTasks = new Map();
const liveQueues = new Map();
const recentEvents = [];
const MAX_EVENTS = 80;

export function pushEvent(level, source, message, extra = null) {
  const ev = {
    id: `${Date.now()}_${Math.random().toString(16).slice(2, 6)}`,
    ts: new Date().toISOString(),
    level, // info | success | warn | error
    source,
    message,
    extra,
  };
  recentEvents.unshift(ev);
  if (recentEvents.length > MAX_EVENTS) recentEvents.length = MAX_EVENTS;
  broadcast('log', ev);
  return ev;
}

export function setLiveTask(taskId, patch) {
  const prev = liveTasks.get(taskId) || { taskId };
  const next = { ...prev, ...patch, updatedAt: new Date().toISOString() };
  liveTasks.set(taskId, next);
  // Keep map bounded
  if (liveTasks.size > 30) {
    const oldest = Array.from(liveTasks.keys())[0];
    if (oldest && liveTasks.get(oldest)?.status !== 'RUNNING') {
      liveTasks.delete(oldest);
    }
  }
  broadcast('task', next);
  return next;
}

export function setLiveQueue(queueId, state) {
  const next = { ...state, updatedAt: new Date().toISOString() };
  liveQueues.set(queueId, next);
  if (liveQueues.size > 15) {
    const oldest = Array.from(liveQueues.keys())[0];
    if (oldest && liveQueues.get(oldest)?.status !== 'RUNNING') {
      liveQueues.delete(oldest);
    }
  }
  broadcast('queue', next);
  return next;
}

export function getLiveSnapshot() {
  return {
    liveTasks: Array.from(liveTasks.values()).sort((a, b) => (b.startedAt || '').localeCompare(a.startedAt || '')),
    liveQueues: Array.from(liveQueues.values()).sort((a, b) => (b.startedAt || '').localeCompare(a.startedAt || '')),
    recentEvents: recentEvents.slice(0, 50),
  };
}

export function broadcast(eventName, data) {
  if (!clients.size) return;
  const payload = `event: ${eventName}\ndata: ${JSON.stringify(data)}\n\n`;
  for (const res of clients) {
    try {
      res.write(payload);
    } catch {
      clients.delete(res);
    }
  }
}

export function attachSseClient(req, res) {
  res.writeHead(200, {
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-cache, no-transform',
    Connection: 'keep-alive',
    'X-Accel-Buffering': 'no',
  });
  res.write(`event: snapshot\ndata: ${JSON.stringify(getLiveSnapshot())}\n\n`);
  clients.add(res);

  const hb = setInterval(() => {
    try { res.write(': ping\n\n'); } catch {}
  }, 15000);

  req.on('close', () => {
    clearInterval(hb);
    clients.delete(res);
  });
}
