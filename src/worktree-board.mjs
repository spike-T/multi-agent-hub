import fs from 'node:fs';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const HUB_ROOT = path.resolve(__dirname, '..');
const KANBAN_PATH = path.join(HUB_ROOT, '.hub', 'kanban.json');

fs.mkdirSync(path.dirname(KANBAN_PATH), { recursive: true });

const VALID_COLUMNS = new Set(['todo', 'in_progress', 'review', 'done']);

function loadBoard() {
  if (!fs.existsSync(KANBAN_PATH)) return { cards: [] };
  try {
    const d = JSON.parse(fs.readFileSync(KANBAN_PATH, 'utf8'));
    return { cards: Array.isArray(d.cards) ? d.cards : [] };
  } catch {
    return { cards: [] };
  }
}

function saveBoard(board) {
  fs.writeFileSync(KANBAN_PATH, JSON.stringify(board, null, 2), 'utf8');
}

function runGit(cwd, args, timeoutMs = 8000) {
  return new Promise((resolve) => {
    execFile('git', args, { cwd, windowsHide: true, timeout: timeoutMs }, (err, stdout, stderr) => {
      if (err) return resolve({ ok: false, output: (stderr || err.message || '').trim() });
      resolve({ ok: true, output: (stdout || '').trim() });
    });
  });
}

export async function inspectWorktree(worktreePath) {
  if (!worktreePath || !fs.existsSync(worktreePath)) {
    return { exists: false, isGit: false, branch: '', dirtyCount: 0, statusShort: '', diffStat: '', junctionWarning: false };
  }
  const [branchRes, statusRes, diffRes] = await Promise.all([
    runGit(worktreePath, ['branch', '--show-current']),
    runGit(worktreePath, ['status', '--short']),
    runGit(worktreePath, ['diff', '--stat']),
  ]);

  // Check node_modules isolation (warn if symlink/junction)
  let junctionWarning = false;
  const nmPath = path.join(worktreePath, 'node_modules');
  try {
    if (fs.existsSync(nmPath)) {
      const st = fs.lstatSync(nmPath);
      if (st.isSymbolicLink()) junctionWarning = true;
    }
  } catch {}

  const statusLines = statusRes.ok && statusRes.output ? statusRes.output.split(/\r?\n/).filter(Boolean) : [];
  return {
    exists: true,
    isGit: branchRes.ok,
    branch: branchRes.ok ? branchRes.output : '',
    dirtyCount: statusLines.length,
    statusShort: statusRes.ok ? statusRes.output.slice(0, 2000) : statusRes.output,
    diffStat: diffRes.ok ? diffRes.output.slice(0, 2000) : '',
    junctionWarning,
  };
}

export function listCards() {
  return loadBoard().cards;
}

export function createCard(input) {
  const board = loadBoard();
  const id = input.id || `CARD_${Date.now().toString(36).toUpperCase()}_${Math.random().toString(16).slice(2, 5).toUpperCase()}`;
  const now = new Date().toISOString();
  const card = {
    id,
    title: String(input.title || '未命名任务').trim(),
    workerId: input.workerId || 'claude_cli',
    model: input.model || '',
    effort: input.effort || '',
    projectName: input.projectName || '',
    sessionMode: input.sessionMode === 'new' ? 'new' : 'continue',
    worktreePath: String(input.worktreePath || '').trim(),
    branch: String(input.branch || '').trim(),
    prompt: String(input.prompt || '').trim(),
    verifyCmd: String(input.verifyCmd || '').trim(),
    dispatchedBy: String(input.dispatchedBy || '').trim(),
    status: VALID_COLUMNS.has(input.status) ? input.status : 'todo',
    lastTaskId: null,
    lastReceiptPath: null,
    lastError: null,
    createdAt: now,
    updatedAt: now,
  };
  board.cards.unshift(card);
  saveBoard(board);
  return card;
}

export function updateCard(id, patch) {
  const board = loadBoard();
  const card = board.cards.find(c => c.id === id);
  if (!card) return null;
  const allowed = ['title', 'workerId', 'model', 'effort', 'projectName', 'sessionMode', 'worktreePath', 'branch', 'prompt', 'verifyCmd', 'dispatchedBy', 'lastTaskId', 'lastReceiptPath', 'lastError'];
  for (const k of allowed) {
    if (patch[k] !== undefined) {
      card[k] = k === 'dispatchedBy' ? String(patch[k] || '').trim() : patch[k];
    }
  }
  if (patch.status && VALID_COLUMNS.has(patch.status)) {
    card.status = patch.status;
  }
  card.updatedAt = new Date().toISOString();
  saveBoard(board);
  return card;
}

export function deleteCard(id) {
  const board = loadBoard();
  const before = board.cards.length;
  board.cards = board.cards.filter(c => c.id !== id);
  if (board.cards.length === before) return false;
  saveBoard(board);
  return true;
}