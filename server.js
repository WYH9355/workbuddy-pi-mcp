#!/usr/bin/env node
// workbuddy-pi-mcp — expose the Pi coding agent as a stdio MCP tool for WorkBuddy / any MCP client.
// Protocol: JSON-RPC 2.0 over stdio (newline-delimited). Tool: pi_run.
// Sessions: persistent by default (stored under ~/.pi/agent/sessions, shared with Pi CLI / Desktop).
//   session: "new" (default) | "continue" | "<session-id>" | "ephemeral"
'use strict';
const { spawn, execFileSync } = require('child_process');
const net = require('net');
const fs = require('fs');
const os = require('os');
const path = require('path');

const DEFAULT_PROVIDER = process.env.PI_PROVIDER || 'codebuddy';
const DEFAULT_MODEL = process.env.PI_MODEL || 'deepseek-v4.1-flash';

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

// ---------- auto watch board (scripts/watch.mjs on 127.0.0.1:8899) ----------
const WATCH_PORT = 8899;
const WATCH_SCRIPT = path.join(__dirname, 'scripts', 'watch.mjs');

function probeWatch(port, timeoutMs) {
  return new Promise((resolve) => {
    let done = false;
    const sock = net.connect({ host: '127.0.0.1', port });
    const finish = (up) => {
      if (done) return;
      done = true;
      clearTimeout(t);
      try { sock.destroy(); } catch (_) {}
      resolve(up);
    };
    const t = setTimeout(() => finish(false), timeoutMs);
    sock.setTimeout(timeoutMs);
    sock.once('connect', () => finish(true));
    sock.on('error', () => finish(false));
    sock.once('timeout', () => finish(false));
  });
}

// Fire-and-forget: never blocks or fails the main pi_run path.
async function ensureWatcher(args) {
  try {
    if (args && args.watch === false) return;
    if (process.env.PI_WATCH === '0') return;
    if (await probeWatch(WATCH_PORT, 300)) return; // already running
    // Default: let watch.mjs open the browser; only PI_WATCH_OPEN=0 suppresses it.
    const extra = process.env.PI_WATCH_OPEN === '0' ? ['--no-open'] : [];
    const child = spawn(process.execPath, [WATCH_SCRIPT, '--port', String(WATCH_PORT), ...extra], {
      cwd: path.dirname(__filename),
      detached: true,
      stdio: 'ignore',
      windowsHide: false,
    });
    child.on('error', () => {});
    child.unref();
  } catch (_) {
    /* ignore: watcher is best-effort */
  }
}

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
      model: { type: 'string', description: 'Override model / model pattern (default: env PI_MODEL or "deepseek-v4.1-flash")' },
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
      watch: {
        type: 'boolean',
        description:
          'Auto-start the read-only live watch board (scripts/watch.mjs on http://127.0.0.1:8899/) when it is not already running. Default true; false disables it (env PI_WATCH=0 does the same). Never changes the return value.',
      },
      trace: {
        type: 'string',
        enum: ['off', 'summary'],
        description:
          '"off" (default, no change in output) or "summary": parse the Pi JSON event stream and append a compact numbered step list ' +
          '"--- 执行步骤 (N) ---" (tool + key arg + result digest, capped at 1200 chars, tail "…(+N 步省略)"); ' +
          'the step objects are also returned in structuredContent.trace: [{i, tool, arg, result, isError}]. Kept on error/empty output.',
      },
      usage: {
        type: 'boolean',
        description:
          'Default false (no change in output). If true, append two lines to the text: "--- 用量 ---" and ' +
          '"steps=N input=X (cacheRead=Y) output=Z total=T" (token usage summed over the assistant steps of this call). ' +
          'The same numbers are always available in structuredContent.usage when the Pi event stream reported usage.',
      },
    },
    required: ['prompt'],
  },
};

const send = (o) => process.stdout.write(JSON.stringify(o) + '\n');

const TRACE_MAX_CHARS = 1200;
const cut = (s, n) => { const a = Array.from(String(s == null ? '' : s)); return a.length > n ? a.slice(0, n - 1).join('') + '…' : a.join(''); };
const oneLine = (s) => String(s == null ? '' : s).replace(/\s+/g, ' ').trim();

const textOf = (o) => {
  if (!o) return '';
  if (typeof o === 'string') return o;
  const content = o.content !== undefined ? o.content : o;
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content.filter((c) => c && c.type === 'text' && typeof c.text === 'string').map((c) => c.text).join('');
  }
  return '';
};

function traceArg(tool, args) {
  if (args && typeof args === 'object') {
    const k = ['command', 'path', 'file_path', 'pattern', 'prompt'];
    for (const key of k) if (typeof args[key] === 'string' && args[key]) return cut(tool === 'bash' ? oneLine(args[key]) : args[key], 80);
    return cut(oneLine(JSON.stringify(args)), 80);
  }
  return cut(oneLine(args || ''), 80);
}

function traceResult(tool, result, isError) {
  const text = textOf(result);
  const firstLine = cut((text.split(/\r?\n/).find((l) => l.trim()) || '').trim(), 80);
  if (isError) return cut('ERROR: ' + (firstLine || 'failed'), 80);
  if (tool === 'read') {
    const n = text ? text.replace(/\n$/, '').split('\n').length : 0;
    return n ? `${n} 行` : '';
  }
  if (tool === 'write' || tool === 'edit') return '';
  return firstLine;
}

function buildTrace(jsonl) {
  const steps = [];
  const byId = new Map();
  const findOrAdd = (toolCallId, tool, args) => {
    let st = toolCallId ? byId.get(toolCallId) : null;
    if (!st) {
      st = { i: steps.length + 1, tool: tool || '?', arg: traceArg(tool, args), result: '', isError: false, _done: false };
      steps.push(st);
      if (toolCallId) byId.set(toolCallId, st);
    }
    return st;
  };
  for (const line of jsonl.split('\n')) {
    const s = line.trim();
    if (!s) continue;
    let ev;
    try { ev = JSON.parse(s); } catch (_) { continue; }
    if (ev.type === 'tool_execution_start') {
      findOrAdd(ev.toolCallId, ev.toolName, ev.args);
    } else if (ev.type === 'tool_execution_end') {
      const st = findOrAdd(ev.toolCallId, ev.toolName, null);
      st.isError = !!ev.isError;
      st.result = traceResult(ev.toolName || st.tool, ev.result, st.isError);
      st._done = true;
    } else if (ev.type === 'message_end' && ev.message) {
      const m = ev.message;
      if (m.role === 'assistant' && Array.isArray(m.content)) {
        for (const c of m.content) {
          if (c && c.type === 'toolCall' && !byId.has(c.id)) {
            const st = findOrAdd(c.id, c.name, c.arguments);
            st._fallback = true;
          }
        }
      } else if (m.role === 'toolResult' && m.toolCallId) {
        const st = byId.get(m.toolCallId);
        if (st && !st._done) {
          st.isError = !!m.isError;
          st.result = traceResult(st.tool, m.content, st.isError);
          st._done = true;
        }
      }
    }
  }
  const clean = steps.map(({ i, tool, arg, result, isError }) => ({ i, tool, arg, result, isError }));
  const render = (st) => {
    let line = `${st.i}. ${st.tool}: ${st.arg}`;
    if (st.result) {
      line += (st.tool === 'bash' ? ' → ' : st.tool === 'read' ? ' (' : ' → ') + st.result + (st.tool === 'read' && !st.isError ? ')' : '');
    }
    return line;
  };
  let lines = clean.map(render);
  let section = '';
  const header = `--- 执行步骤 (${clean.length}) ---`;
  while (lines.length > 0) {
    const omitted = clean.length - lines.length;
    const tail = omitted > 0 ? `\n…(+${omitted} 步省略)` : '';
    section = `${header}\n${lines.join('\n')}${tail}`;
    if (Array.from(section).length <= TRACE_MAX_CHARS || lines.length === 0) break;
    lines = lines.slice(0, -1);
  }
  if (clean.length === 0) section = '';
  return { steps: clean, section };
}

const num = (v) => { const n = Number(v); return Number.isFinite(n) && n > 0 ? n : 0; };

function accumulateUsage(acc, u) {
  if (!u || typeof u !== 'object') return false;
  const input = num(u.input), output = num(u.output), cacheRead = num(u.cacheRead);
  const total = num(u.totalTokens) || input + output + cacheRead + num(u.cacheWrite) + num(u.reasoning);
  acc.steps += 1;
  acc.input += input;
  acc.cacheRead += cacheRead;
  acc.output += output;
  acc.total += total;
  return true;
}

function extractResult(jsonl) {
  let sessionId = '';
  let lastText = '';
  const acc = { steps: 0, input: 0, cacheRead: 0, output: 0, total: 0 };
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
      accumulateUsage(acc, ev.message.usage);
    }
  }
  const usage = acc.steps > 0 ? acc : null;
  return { sessionId, text: lastText, usage };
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
    ensureWatcher(args).catch(() => {}); // not awaited: at most a 300ms probe, no effect on output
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
    const traceMode = args.trace === 'summary';
    const finish = (text, isError, sessionId) => {
      const res = extractResult(out);
      const usage = res.usage;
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
      let body = sessionId && shown ? `${shown}\n\n[session id: ${sessionId}]` : shown;
      let traceSteps = null;
      if (traceMode) {
        const t = buildTrace(out);
        traceSteps = t.steps;
        if (t.section) body += (body ? '\n\n' : '') + t.section;
      }
      if (args.usage === true && usage) {
        body += `\n\n--- 用量 ---\nsteps=${usage.steps} input=${usage.input} (cacheRead=${usage.cacheRead}) output=${usage.output} total=${usage.total}`;
      }
      resolve({ text: body, sessionId: sessionId || '', isError, trace: traceSteps, usage });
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
      serverInfo: { name: 'pi-mcp', version: '0.6.2' },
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
    if (r.sessionId || r.trace || r.usage) {
      result.structuredContent = {};
      if (r.sessionId) result.structuredContent.sessionId = r.sessionId;
      if (Array.isArray(r.trace)) result.structuredContent.trace = r.trace;
      if (r.usage) result.structuredContent.usage = r.usage;
    }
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
