import { spawn, execFileSync } from 'node:child_process';

function detectWindowsProxy() {
  try {
    const out = execFileSync(
      'reg',
      ['query', 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings'],
      { encoding: 'utf8', windowsHide: true }
    );
    if (!/ProxyEnable\s+REG_DWORD\s+0x1/i.test(out)) return '';
    const m = out.match(/ProxyServer\s+REG_SZ\s+(\S+)/i);
    if (!m) return '';
    const raw = m[1].trim();
    return /^https?:\/\//i.test(raw) ? raw : `http://${raw}`;
  } catch {
    return '';
  }
}

/**
 * Headless CLI Driver (Codex CLI, Claude Code CLI, etc.)
 * Automatically inherits Windows system proxy and supports dynamic model & reasoning effort flags.
 */
export function runCliTask(workerCfg, taskOpts) {
  const {
    prompt,
    cwd = process.cwd(),
    timeoutSec = 300,
    model = '',
    effort = '',
    onProgress = () => {},
  } = taskOpts;

  return new Promise((resolve, reject) => {
    const startTs = Date.now();
    const baseArgs = (workerCfg.argsTemplate || ['{{prompt}}']).map(a =>
      a.replace('{{prompt}}', prompt)
    );

    // Insert dynamic model / effort flags before the final prompt arg
    const extraFlags = [];
    const cleanModel = (model || '').trim();
    const isDefaultModel = !cleanModel || cleanModel.startsWith('(');

    if (workerCfg.cliKind === 'codex') {
      if (!isDefaultModel) {
        extraFlags.push('--model', cleanModel);
      }
      const eff = (effort || workerCfg.defaultEffort || '').trim();
      if (eff && !eff.startsWith('(')) {
        extraFlags.push('--effort', eff);
      }
    } else if (workerCfg.cliKind === 'claude') {
      if (!isDefaultModel) {
        extraFlags.push('--model', cleanModel);
      }
    }

    const args = extraFlags.length
      ? [...baseArgs.slice(0, -1), ...extraFlags, baseArgs[baseArgs.length - 1]]
      : baseArgs;

    const proxyUrl = detectWindowsProxy();
    const env = { ...process.env };
    if (proxyUrl) {
      env.HTTP_PROXY = env.HTTP_PROXY || proxyUrl;
      env.HTTPS_PROXY = env.HTTPS_PROXY || proxyUrl;
      env.ALL_PROXY = env.ALL_PROXY || proxyUrl;
    }

    const descParts = [workerCfg.label];
    if (!isDefaultModel) descParts.push(`model=${cleanModel}`);
    if (effort) descParts.push(`effort=${effort}`);
    onProgress({ stage: 'spawning', message: `正在后台启动 ${descParts.join(' · ')}...` });

    const isCmd = /\.(cmd|bat)$/i.test(workerCfg.command);
    const child = spawn(workerCfg.command, args, {
      cwd,
      shell: isCmd,
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
      env,
    });

    let stdout = '';
    let stderr = '';
    let finished = false;
    let lastEmitAt = 0;

    const emitChunk = () => {
      const now = Date.now();
      if (now - lastEmitAt < 450) return;
      lastEmitAt = now;
      onProgress({
        stage: 'generating',
        message: `${workerCfg.label} 正在输出（${stdout.length} 字符）...`,
        charCount: stdout.length,
        partialText: stdout.slice(-1500),
        elapsedMs: now - startTs,
      });
    };

    const timer = setTimeout(() => {
      if (!finished) {
        finished = true;
        try { child.kill('SIGTERM'); } catch {}
        resolve({
          ok: false,
          timedOut: true,
          worker: workerCfg.label,
          activeModel: isDefaultModel ? (workerCfg.defaultModel || 'default') : cleanModel,
          elapsedMs: Date.now() - startTs,
          reply: stdout.trim(),
          stderr: stderr.trim(),
        });
      }
    }, timeoutSec * 1000);

    child.stdout?.on('data', (d) => {
      stdout += d.toString('utf8');
      emitChunk();
    });
    child.stderr?.on('data', (d) => { stderr += d.toString('utf8'); });

    child.on('error', (err) => {
      if (!finished) {
        finished = true;
        clearTimeout(timer);
        reject(err);
      }
    });

    child.on('close', (code) => {
      if (!finished) {
        finished = true;
        clearTimeout(timer);
        onProgress({
          stage: code === 0 ? 'done' : 'failed',
          message: code === 0 ? `执行完成（${stdout.length} 字符）` : `退出码 ${code}`,
          charCount: stdout.length,
          partialText: stdout.slice(-1500),
          elapsedMs: Date.now() - startTs,
        });
        resolve({
          ok: code === 0,
          exitCode: code,
          worker: workerCfg.label,
          activeModel: `${isDefaultModel ? (workerCfg.defaultModel || 'default') : cleanModel}${effort ? ` (${effort})` : ''}`,
          elapsedMs: Date.now() - startTs,
          reply: stdout.trim(),
          stderr: stderr.trim(),
        });
      }
    });
  });
}
