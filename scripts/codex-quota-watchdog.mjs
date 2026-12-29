// Codex CLI 配额看门狗：每 3 分钟读一次账号额度，状态变化时弹 Windows 桌面通知，状态写到 data/codex-quota-state.json
// 用法：node scripts/codex-quota-watchdog.mjs
// 想指定 codex.exe 路径：set CODEX_BIN=C:\path\to\codex.exe  （不设则自动在 PATH 里找）
import fs from 'node:fs';
import path from 'node:path';
import { spawn, execFile, execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const HUB_ROOT = path.resolve(__dirname, '..');
const DATA_DIR = path.join(HUB_ROOT, 'data');
const STATE_FILE = path.join(DATA_DIR, 'codex-quota-state.json');
const PID_FILE = path.join(DATA_DIR, 'codex-quota-watchdog.pid');
const INTERVAL_MS = 3 * 60 * 1000; // 3 minutes

function resolveCodexBin() {
  if (process.env.CODEX_BIN && fs.existsSync(process.env.CODEX_BIN)) return process.env.CODEX_BIN;
  if (process.platform === 'win32') {
    try {
      const out = execFileSync('where', ['codex'], { encoding: 'utf8', windowsHide: true });
      const first = out.split(/\r?\n/).map((s) => s.trim()).find(Boolean);
      if (first && fs.existsSync(first)) return first;
    } catch {}
  }
  return 'codex';
}

const CODEX_BIN = resolveCodexBin();

fs.mkdirSync(DATA_DIR, { recursive: true });
fs.writeFileSync(PID_FILE, String(process.pid), 'utf8');

function notifyWindows(title, message) {
  const safeTitle = String(title).replace(/'/g, "''");
  const safeMsg = String(message).replace(/'/g, "''");
  const ps = [
    'Add-Type -AssemblyName System.Windows.Forms',
    '$n = New-Object System.Windows.Forms.NotifyIcon',
    '$n.Icon = [System.Drawing.SystemIcons]::Information',
    '$n.Visible = $true',
    `$n.ShowBalloonTip(6000, '${safeTitle}', '${safeMsg}', [System.Windows.Forms.ToolTipIcon]::Info)`,
    'Start-Sleep -Seconds 7',
    '$n.Dispose()'
  ].join('; ');
  execFile('powershell.exe', ['-NoProfile', '-WindowStyle', 'Hidden', '-Command', ps], { windowsHide: true }, () => {});
}

function queryQuota() {
  return new Promise((resolve) => {
    const child = spawn(CODEX_BIN, ['app-server'], {
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
      shell: /\.(cmd|bat)$/i.test(CODEX_BIN),
    });
    let buf = '';
    let settled = false;
    const done = (val) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try { child.kill(); } catch {}
      resolve(val);
    };
    const timer = setTimeout(() => done({ error: 'timeout' }), 10000);
    child.stdout.on('data', (chunk) => {
      buf += chunk.toString('utf8');
      const lines = buf.split('\n');
      buf = lines.pop();
      for (const line of lines) {
        if (!line.trim()) continue;
        try {
          const msg = JSON.parse(line);
          if (msg.id === 2) {
            done(msg.result || msg);
            return;
          }
        } catch {}
      }
    });
    child.on('error', (e) => done({ error: e.message }));
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { clientInfo: { name: 'codex-quota-watchdog', version: '1.0' } } }) + '\n');
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'account/rateLimits/read', params: {} }) + '\n');
  });
}

let prevStatus = null;
try {
  if (fs.existsSync(STATE_FILE)) {
    const prev = JSON.parse(fs.readFileSync(STATE_FILE, 'utf8'));
    prevStatus = prev.status || null;
  }
} catch {}

async function tick() {
  const res = await queryQuota();
  const nowIso = new Date().toISOString();
  if (res.error || !res.rateLimits) {
    const errState = { checkedAt: nowIso, status: 'error', error: res.error || 'no_rate_limits', pid: process.pid };
    fs.writeFileSync(STATE_FILE, JSON.stringify(errState, null, 2), 'utf8');
    return;
  }
  const rl = res.rateLimits;
  const p = rl.primary || {};
  const s = rl.secondary || {};
  const pUsed = Number(p.usedPercent ?? 0);
  const sUsed = Number(s.usedPercent ?? 0);
  const exhausted = (rl.ordinaryUsageAllowed === false) || pUsed >= 98 || sUsed >= 98;
  const low = !exhausted && pUsed >= 90;
  const status = exhausted ? 'exhausted' : (low ? 'low' : 'available');

  const state = {
    checkedAt: nowIso,
    pid: process.pid,
    intervalSec: INTERVAL_MS / 1000,
    planType: rl.planType || null,
    ordinaryUsageAllowed: rl.ordinaryUsageAllowed ?? true,
    status,
    primaryUsedPercent: pUsed,
    primaryRemainingPercent: Math.max(0, 100 - pUsed),
    primaryResetsAtUnix: p.resetsAt || null,
    primaryResetsAtIso: p.resetsAt ? new Date(p.resetsAt * 1000).toISOString() : null,
    secondaryUsedPercent: sUsed,
    secondaryRemainingPercent: Math.max(0, 100 - sUsed),
    secondaryResetsAtUnix: s.resetsAt || null,
    secondaryResetsAtIso: s.resetsAt ? new Date(s.resetsAt * 1000).toISOString() : null
  };

  fs.writeFileSync(STATE_FILE, JSON.stringify(state, null, 2), 'utf8');

  if (prevStatus && prevStatus !== status) {
    if (status === 'exhausted') {
      const resetStr = p.resetsAt ? new Date(p.resetsAt * 1000).toLocaleTimeString('zh-CN', { hour12: false }) : '未知';
      notifyWindows('Codex 额度已耗尽', `5h 已用 ${pUsed}%，预计 ${resetStr} 恢复；可交由其它 worker 接管。`);
    } else if (prevStatus === 'exhausted' && status === 'available') {
      notifyWindows('Codex 额度已恢复', `5h 剩余 ${100 - pUsed}%，7天剩余 ${100 - sUsed}%。`);
    }
  }
  prevStatus = status;
}

tick();
setInterval(tick, INTERVAL_MS);