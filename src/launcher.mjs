import { execFile, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { getCdpVersion } from './cdp-client.mjs';

const sleep = (ms) => new Promise(r => setTimeout(r, ms));

// 豆包等桌面端新版为「外层启动器 Application\X.exe + 内层 app\X.exe」：
// 直接启动内层 exe 会被启动器重新拉起并丢掉 --remote-debugging-port，
// 所以若 exePath 指向 app\ 目录且上层存在同名启动器，则改用外层启动器（参数会被原样透传）。
function resolveLaunchTarget(exePath) {
  try {
    const dir = path.dirname(exePath);
    if (path.basename(dir).toLowerCase() === 'app') {
      const outer = path.join(path.dirname(dir), path.basename(exePath));
      if (fs.existsSync(outer)) return outer;
    }
  } catch {}
  return exePath;
}

function getRunningProcesses() {
  return new Promise((resolve) => {
    execFile('powershell.exe', [
      '-NoProfile', '-Command',
      'Get-Process | Select-Object -ExpandProperty ProcessName -Unique'
    ], { windowsHide: true }, (err, stdout) => {
      if (err) return resolve(new Set());
      const set = new Set(stdout.split(/\r?\n/).map(s => s.trim().toLowerCase()).filter(Boolean));
      resolve(set);
    });
  });
}

function stopProcessByName(procName) {
  return new Promise((resolve) => {
    execFile('powershell.exe', [
      '-NoProfile', '-Command',
      `Stop-Process -Name "${procName.replace(/"/g, '')}" -Force -ErrorAction SilentlyContinue`
    ], { windowsHide: true }, () => resolve());
  });
}

/**
 * Inspect real-time status of all configured workers WITHOUT launching anything.
 */
export async function getAllWorkerStatuses(config) {
  const runningProcs = await getRunningProcesses();
  const entries = await Promise.all(
    Object.entries(config.workers).map(async ([id, w]) => {
      if (w.driver === 'cdp_desktop') {
        const ver = await getCdpVersion(w.cdpPort);
        const procRunning = w.processName ? runningProcs.has(w.processName.toLowerCase()) : false;
        let state = 'stopped'; // stopped | running_no_cdp | ready
        if (ver) state = 'ready';
        else if (procRunning) state = 'running_no_cdp';
        return [id, {
          id,
          label: w.label,
          driver: w.driver,
          cdpPort: w.cdpPort,
          state,
          browser: ver?.Browser || null,
          targetModelKeyword: w.targetModelKeyword || '',
        }];
      }
      if (w.driver === 'cli') {
        const installed = w.command ? fs.existsSync(w.command) : false;
        return [id, {
          id,
          label: w.label,
          driver: w.driver,
          state: installed ? 'ready' : 'not_installed',
          command: w.command,
        }];
      }
      const procRunning = w.processName ? runningProcs.has(w.processName.toLowerCase()) : false;
      return [id, {
        id,
        label: w.label,
        driver: w.driver,
        state: procRunning ? 'ready' : 'stopped',
      }];
    })
  );
  return Object.fromEntries(entries);
}

/**
 * On-demand launch & connect a SINGLE worker (never touches other apps).
 * If already running without CDP, restarts only that app with its dedicated CDP port.
 */
export async function launchAndConnectWorker(config, workerId) {
  const w = config.workers[workerId];
  if (!w) throw new Error(`Unknown worker: ${workerId}`);
  if (w.driver !== 'cdp_desktop') {
    return { ok: true, workerId, message: `Worker "${w.label}" uses ${w.driver} driver (no CDP launch needed).` };
  }

  const existing = await getCdpVersion(w.cdpPort);
  if (existing) {
    return { ok: true, workerId, alreadyReady: true, browser: existing.Browser };
  }

  if (!w.exePath || !fs.existsSync(w.exePath)) {
    throw new Error(`Executable not found for "${w.label}": ${w.exePath}`);
  }

  // Stop existing non-CDP instance of THIS app only so single-instance lock won't ignore --remote-debugging-port
  if (w.processName) {
    await stopProcessByName(w.processName);
    await sleep(1500);
  }

  const safeName = workerId.replace(/[^a-z0-9_-]/gi, '_');
  const outLog = fs.openSync(path.join(os.tmpdir(), `hub_${safeName}_out.log`), 'a');
  const errLog = fs.openSync(path.join(os.tmpdir(), `hub_${safeName}_err.log`), 'a');

  const child = spawn(resolveLaunchTarget(w.exePath), [`--remote-debugging-port=${w.cdpPort}`], {
    detached: true,
    stdio: ['ignore', outLog, errLog],
    windowsHide: false,
  });
  child.unref();

  // Wait up to 12 seconds for CDP port to come online
  for (let i = 0; i < 24; i++) {
    await sleep(500);
    const ver = await getCdpVersion(w.cdpPort);
    if (ver) {
      return { ok: true, workerId, launched: true, browser: ver.Browser, cdpPort: w.cdpPort };
    }
  }

  throw new Error(`Launched "${w.label}", but CDP port :${w.cdpPort} did not respond within 12s.`);
}
