#!/usr/bin/env node
/**
 * Multi-Agent Hub Standard MCP Server (stdio JSON-RPC 2.0, zero external dependencies)
 * Allows Antigravity, Claude Code, Codex, or Gemini to dispatch tasks/queues directly to http://localhost:18900
 */
import readline from 'node:readline';

const HUB_URL = process.env.MULTI_AGENT_HUB_URL || 'http://localhost:18900';

const TOOLS = [
  {
    name: 'hub_status',
    description: 'Get live status of all local Multi-Agent Hub workers (Doubao, Antigravity, Claude CLI, Codex CLI, DeepSeek Harness, WorkBuddy), available models, Doubao project groups, and active queues.',
    inputSchema: { type: 'object', properties: {} },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  },
  {
    name: 'hub_dispatch',
    description: 'Dispatch a single task to a specific worker or role in Multi-Agent Hub. Supports auto-fallback on quota/error, model/effort selection, Doubao project group targeting, worktree cwd, and optional local verifyCmd gate.',
    inputSchema: {
      type: 'object',
      properties: {
        workerId: { type: 'string', description: 'Worker ID (doubao_ds1214, claude_cli, codex_cli, antigravity, deepseek_harness, workbuddy, gemini_main)' },
        role: { type: 'string', description: 'Optional role name (architect, debate_partner, coder, reviewer, fast_worker, office_ops)' },
        prompt: { type: 'string', description: 'Task instruction prompt' },
        sessionMode: { type: 'string', enum: ['new', 'continue'], default: 'new' },
        model: { type: 'string', description: 'Optional model override' },
        effort: { type: 'string', description: 'Optional reasoning effort (low, medium, high, ultra)' },
        projectName: { type: 'string', description: 'Doubao project group name (e.g. 主对话)' },
        cwd: { type: 'string', description: 'Optional isolated git worktree directory path' },
        verifyCmd: { type: 'string', description: 'Optional local shell verification command after reply' },
        noFallback: { type: 'boolean', description: 'Disable automatic fallback chain if true' },
      },
      required: ['prompt'],
    },
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
  },
  {
    name: 'hub_start_queue',
    description: 'Start a multi-step serial pipeline queue in Multi-Agent Hub. Supports {{step1.reply}} / {{prev.reply}} variable passing, verification gates (expectContains / verifyCmd / maxRetries), and human-in-the-loop requireApproval pauses.',
    inputSchema: {
      type: 'object',
      properties: {
        title: { type: 'string', description: 'Pipeline title' },
        async: { type: 'boolean', default: true, description: 'If true, returns queueId immediately while running in background' },
        delayMs: { type: 'number', default: 2000 },
        items: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              workerId: { type: 'string' },
              role: { type: 'string' },
              prompt: { type: 'string' },
              sessionMode: { type: 'string', enum: ['new', 'continue'] },
              model: { type: 'string' },
              effort: { type: 'string' },
              projectName: { type: 'string' },
              cwd: { type: 'string' },
              requireApproval: { type: 'boolean' },
              gate: {
                type: 'object',
                properties: {
                  expectContains: { type: 'string' },
                  verifyCmd: { type: 'string' },
                  maxRetries: { type: 'number' },
                },
              },
            },
            required: ['prompt'],
          },
        },
      },
      required: ['items'],
    },
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
  },
  {
    name: 'hub_queue_control',
    description: 'Pause, resume, approve (for HITL waiting step), or reject an active queue.',
    inputSchema: {
      type: 'object',
      properties: {
        queueId: { type: 'string' },
        action: { type: 'string', enum: ['pause', 'resume', 'approve', 'reject'] },
      },
      required: ['queueId', 'action'],
    },
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
  },
  {
    name: 'hub_worktree_board',
    description: 'Manage the isolated Git Worktree Kanban board: list cards, create a card, inspect git status/diff of a card, or dispatch a card to its assigned agent.',
    inputSchema: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['list', 'create', 'inspect', 'dispatch'], default: 'list' },
        cardId: { type: 'string' },
        card: { type: 'object', description: 'Card fields for action=create (title, workerId, worktreePath, prompt, verifyCmd)' },
      },
    },
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
  },
];

async function api(method, endpoint, body) {
  const res = await fetch(HUB_URL + endpoint, {
    method,
    headers: body ? { 'Content-Type': 'application/json' } : undefined,
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  try { return JSON.parse(text); } catch { return { ok: res.ok, raw: text }; }
}

async function handleToolCall(name, args = {}) {
  if (name === 'hub_status') {
    const [st, pr] = await Promise.all([
      api('GET', '/api/status'),
      api('GET', '/api/workers/doubao_ds1214/projects').catch(() => ({ projects: [] })),
    ]);
    return { ...st, doubaoProjects: pr.projects || [] };
  }
  if (name === 'hub_dispatch') {
    return await api('POST', '/api/dispatch', args);
  }
  if (name === 'hub_start_queue') {
    const ep = args.async === false ? '/api/queue' : '/api/queue/start';
    return await api('POST', ep, args);
  }
  if (name === 'hub_queue_control') {
    return await api('POST', `/api/queue/${encodeURIComponent(args.queueId)}/${args.action}`, {});
  }
  if (name === 'hub_worktree_board') {
    const act = args.action || 'list';
    if (act === 'list') return await api('GET', '/api/kanban');
    if (act === 'create') return await api('POST', '/api/kanban', args.card || {});
    if (act === 'inspect') return await api('GET', `/api/kanban/${encodeURIComponent(args.cardId)}/git`);
    if (act === 'dispatch') return await api('POST', `/api/kanban/${encodeURIComponent(args.cardId)}/dispatch`, {});
  }
  throw new Error(`Unknown tool: ${name}`);
}

function writeMsg(obj) {
  process.stdout.write(JSON.stringify(obj) + '\n');
}

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', async (line) => {
  const trimmed = line.trim();
  if (!trimmed || !trimmed.startsWith('{')) return;
  let req;
  try { req = JSON.parse(trimmed); } catch { return; }

  const { id, method, params } = req;
  if (id === undefined || id === null) return; // Notification

  try {
    if (method === 'initialize') {
      return writeMsg({
        jsonrpc: '2.0',
        id,
        result: {
          protocolVersion: params?.protocolVersion || '2024-11-05',
          capabilities: { tools: {} },
          serverInfo: { name: 'multi-agent-hub-mcp', version: '1.0.0' },
        },
      });
    }
    if (method === 'ping') {
      return writeMsg({ jsonrpc: '2.0', id, result: {} });
    }
    if (method === 'tools/list') {
      return writeMsg({ jsonrpc: '2.0', id, result: { tools: TOOLS } });
    }
    if (method === 'tools/call') {
      const data = await handleToolCall(params?.name, params?.arguments || {});
      return writeMsg({
        jsonrpc: '2.0',
        id,
        result: { content: [{ type: 'text', text: JSON.stringify(data, null, 2) }] },
      });
    }
    writeMsg({ jsonrpc: '2.0', id, error: { code: -32601, message: `Method not found: ${method}` } });
  } catch (err) {
    writeMsg({
      jsonrpc: '2.0',
      id,
      result: { isError: true, content: [{ type: 'text', text: `Error: ${err.message}` }] },
    });
  }
});