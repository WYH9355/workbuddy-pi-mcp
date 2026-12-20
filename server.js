#!/usr/bin/env node
// workbuddy-pi-mcp — expose the Pi coding agent as a stdio MCP tool for WorkBuddy / any MCP client.
// Protocol: JSON-RPC 2.0 over stdio (newline-delimited). Tool: pi_run.
// Sessions: persistent by default (stored under ~/.pi/agent/sessions, shared with Pi CLI / Desktop).
//   session: "new" (default) | "continue" | "<session-id>" | "ephemeral"
'use strict';
const { spawn, execFileSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

const DEFAULT_PROVIDER = process.env.PI_PROVIDER || 'codebuddy';
const DEFAULT_MODEL = process.env.PI_MODEL || 'auto';

function firstExisting(paths) {
  for (const p of paths) {
    try { if (p && fs.existsSync(p)) return p; } catch (_) {}
  }
  return null;
}

// Locate the Pi CLI entry (pi >= 1.x, npm package @earendil-works/pi-coding-agent).
// Old @mariozechner/pi-coding-agent (0.x) is NOT compatible with pi-codebuddy-oauth 1.x:
// the provider request loses system prompt + tools.
function resolvePiCli() {
  if (process.env.PI_CLI) return process.env.PI_CLI;
  const rel = ['node_modules', '@earendil-works', 'pi-coding-agent', 'dist', 'bundle', 'cli.js'];
  const nodeDir = path.dirname(process.execPath);
  const candidates = [
    path.join(nodeDir, ...rel),
    path.join(nodeDir, '..', 'lib', ...rel),
    path.join('/usr/local/lib', ...rel),
    path.join('/opt/homebrew/lib', ...rel),
    ...(process.env.APPDATA ? [path.join(process.env.APPDATA, 'npm', ...rel)] : []),
  ];
  return firstExisting(candidates);
}
const PI_CLI = resolvePiCli();

// WorkBuddy spawns MCP servers without forwarding custom env vars, so fall back to
// (1) Windows user-level registry value, (2) a local key file.
function readWindowsUserEnv(name) {
  try {
    const out = execFileSync('reg', ['query', 'HKCU\\Environment', '/v', name], { encoding: 'utf8', windowsHide: true });
    const m = out.match(/REG_(?:SZ|EXPAND_SZ)\s+(\S+)/);
    return m ? m[1].trim() : '';
  } catch (_) {
    return '';
  }
}

function resolveApiKey() {
  if (process.env.CODEBUDDY_API_KEY) return process.env.CODEBUDDY_API_KEY;
  if (process.platform === 'win32') {
    const k = readWindowsUserEnv('CODEBUDDY_API_KEY');
    if (k) return k;
  }
  const files = [
    path.join(os.homedir(), '.config', 'pi-mcp', 'key'),
    path.join(os.homedir(), '.pi-mcp-key'),
  ];
  for (const f of files) {
    try {
      const k = fs.readFileSync(f, 'utf8').trim();
      if (k) return k;
    } catch (_) {}
  }
  return '';
}
const API_KEY = resolveApiKey();

const TOOL = {
  name: 'pi_run',
  description:
    'Run the Pi coding agent non-interactively (-p) on a task inside a working directory and return its final text output. ' +
    'Pi uses its own minimal system prompt, tool loop (read / bash / edit / write) and model provider. ' +
    'Sessions are persistent and shared with Pi CLI/Desktop (~/.pi/agent/sessions): default starts a new one; ' +
    'pass session="continue" to continue the latest session of that cwd, or session="<session-id>" to resume a specific one. ' +
    'The reply ends with a "[session id: ...]" line.',
  inputSchema: {
    type: 'object',
    properties: {
      prompt: { type: 'string', description: 'Task for the Pi agent' },
      cwd: { type: 'string', description: 'Working directory (absolute path). Defaults to the MCP server process cwd.' },
      model: { type: 'string', description: 'Override model / model pattern (default: env PI_MODEL or "auto")' },
      session: {
        type: 'string',
        description: '"new" (default, persisted), "continue" (latest session in cwd), "<session-id>" to resume, or "ephemeral" (do not save).',
      },
      timeoutSec: { type: 'number', description: 'Timeout in seconds. Default 300, max 1800.' },
      brief: {
        type: 'boolean',
        description: 'If true, append a Chinese brevity constraint to the prompt sent to Pi (plain text, conclusion first, <=120 chars). Original prompt text is otherwise unchanged.',
      },
      maxChars: {
        type: 'number',
        description: 'If > 0, truncate Pi final text to the first maxChars characters and append "\\n…[truncated, original N chars]". The [session id: ...] line is never truncated.',
      },
    },
    required: ['prompt'],
  },
};

const send = (o) => process.stdout.write(JSON.stringify(o) + '\n');

function extractResult(jsonl) {
  let sessionId = '';
  let lastText = '';
  for (const line of jsonl.split('\n')) {
    const s = line.trim();
    if (!s) continue;
    let ev;
    try { ev = JSON.parse(s); } catch (_) { continue; }
    if (ev.type === 'session' && ev.id) sessionId = ev.id;
    if (ev.type === 'message_end' && ev.message && ev.message.role === 'assistant') {
      const content = ev.message.content || [];
      const t = content.filter((c) => c && c.type === 'text' && typeof c.text === 'string').map((c) => c.text).join('');
      if (t) lastText = t;
    }
  }
  return { sessionId, text: lastText };
}

function runPi(args) {
  return new Promise((resolve) => {
    const timeoutSec = Math.min(Math.max(Number(args.timeoutSec) || 300, 10), 1800);
    const cwd = args.cwd || process.cwd();
    const session = (args.session || 'new').trim();
    const sessionArgs = [];
    if (session === 'ephemeral') sessionArgs.push('--no-session');
    else if (session === 'continue') sessionArgs.push('--continue');
    else if (session && session !== 'new') sessionArgs.push('--session', session);
    let prompt = String(args.prompt);
    if (args.brief === true) {
      prompt += '\n\n[输出要求：结论先行、纯文本、无 Markdown 标题/表格/列表、不超过 120 字]。';
    }
    const piArgs = [
      '-p', '--mode', 'json',
      '--provider', process.env.PI_PROVIDER || DEFAULT_PROVIDER,
      '--model', String(args.model || process.env.PI_MODEL || DEFAULT_MODEL),
      ...sessionArgs,
      prompt,
    ];
    const baseEnv = { ...process.env };
    if (API_KEY) baseEnv.CODEBUDDY_API_KEY = API_KEY;
    let child;
    try {
      if (PI_CLI) {
        child = spawn(process.execPath, [PI_CLI, ...piArgs], { cwd, env: baseEnv, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
      } else {
        // Fallback: rely on `pi` being on PATH.
        child = spawn(process.platform === 'win32' ? 'pi.cmd' : 'pi', piArgs, { cwd, env: baseEnv, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'], shell: process.platform === 'win32' });
      }
    } catch (e) {
      return resolve({ text: 'SPAWN ERROR: ' + e.message, sessionId: '', isError: true });
    }
    let out = '', err = '', done = false;
    const finish = (text, isError, sessionId) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      const maxChars = Math.max(0, Math.floor(Number(args.maxChars) || 0));
      let shown = text;
      if (maxChars > 0) {
        const chars = Array.from(text);
        if (chars.length > maxChars) {
          shown = chars.slice(0, maxChars).join('') + `\n…[truncated, original ${chars.length} chars]`;
        }
      }
      const body = sessionId && shown ? `${shown}\n\n[session id: ${sessionId}]` : shown;
      resolve({ text: body, sessionId: sessionId || '', isError });
    };
    const timer = setTimeout(() => {
      try { child.kill(); } catch (_) {}
      const r = extractResult(out);
      finish('TIMEOUT after ' + timeoutSec + 's\n' + (r.text || (out + '\n' + err)).slice(-4000), true, r.sessionId);
    }, timeoutSec * 1000);
    child.stdout.on('data', (d) => { out += d; });
    child.stderr.on('data', (d) => { err += d; });
    child.on('error', (e) => finish('SPAWN ERROR: ' + e.message + (PI_CLI ? '' : ' (pi CLI not found; run `npm i -g @earendil-works/pi-coding-agent`)'), true, ''));
    child.on('close', (code) => {
      const r = extractResult(out);
      if (code === 0) return finish(r.text || '(empty output)', false, r.sessionId);
      const tail = (err || out).slice(-8000);
      finish('EXIT ' + code + '\n' + (r.text ? r.text + '\n' : '') + tail, true, r.sessionId);
    });
  });
}

async function handle(msg) {
  const { id, method, params } = msg;
  const reply = (result) => send({ jsonrpc: '2.0', id, result });
  const fail = (code, message) => send({ jsonrpc: '2.0', id, error: { code, message } });

  if (method === 'initialize') {
    return reply({
      protocolVersion: (params && params.protocolVersion) || '2024-11-05',
      capabilities: { tools: {} },
      serverInfo: { name: 'pi-mcp', version: '0.4.0' },
    });
  }
  if (method === 'ping') return reply({});
  if (method === 'tools/list') return reply({ tools: [TOOL] });
  if (method === 'tools/call') {
    const a = (params && params.arguments) || {};
    if (!params || params.name !== TOOL.name) return fail(-32602, 'unknown tool: ' + (params && params.name));
    if (!a.prompt) return fail(-32602, 'prompt is required');
    const r = await runPi(a);
    const result = { content: [{ type: 'text', text: r.text }], isError: !!r.isError };
    if (r.sessionId) result.structuredContent = { sessionId: r.sessionId };
    return reply(result);
  }
  if (id !== undefined && id !== null) return fail(-32601, 'method not found: ' + method);
}

let buf = '';
let pending = 0;
let exitWhenDone = false;
const maybeExit = () => { if (exitWhenDone && pending === 0) process.exit(0); };
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => {
  buf += chunk;
  let i;
  while ((i = buf.indexOf('\n')) >= 0) {
    const line = buf.slice(0, i).trim();
    buf = buf.slice(i + 1);
    if (!line) continue;
    let msg;
    try { msg = JSON.parse(line); } catch (_) { continue; }
    pending++;
    Promise.resolve(handle(msg))
      .catch((e) => {
        if (msg.id !== undefined && msg.id !== null) {
          send({ jsonrpc: '2.0', id: msg.id, error: { code: -32603, message: String((e && e.message) || e) } });
        }
      })
      .finally(() => { pending--; maybeExit(); });
  }
});
process.stdin.on('end', () => { exitWhenDone = true; maybeExit(); });
