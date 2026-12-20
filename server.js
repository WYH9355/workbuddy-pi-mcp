#!/usr/bin/env node
// workbuddy-pi-mcp — expose the Pi coding agent as a stdio MCP tool for WorkBuddy / any MCP client.
// Protocol: JSON-RPC 2.0 over stdio (newline-delimited). Tool: pi_run.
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
    'Pi uses its own minimal system prompt, tool loop (read / bash / edit / write) and model provider.',
  inputSchema: {
    type: 'object',
    properties: {
      prompt: { type: 'string', description: 'Task for the Pi agent' },
      cwd: { type: 'string', description: 'Working directory (absolute path). Defaults to the MCP server process cwd.' },
      model: { type: 'string', description: 'Override model / model pattern (default: env PI_MODEL or "auto")' },
      timeoutSec: { type: 'number', description: 'Timeout in seconds. Default 300, max 1800.' },
    },
    required: ['prompt'],
  },
};

const send = (o) => process.stdout.write(JSON.stringify(o) + '\n');

function runPi(args) {
  return new Promise((resolve) => {
    const timeoutSec = Math.min(Math.max(Number(args.timeoutSec) || 300, 10), 1800);
    const cwd = args.cwd || process.cwd();
    const piArgs = [
      '-p', '--no-session',
      '--provider', process.env.PI_PROVIDER || DEFAULT_PROVIDER,
      '--model', String(args.model || process.env.PI_MODEL || DEFAULT_MODEL),
      String(args.prompt),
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
      return resolve({ text: 'SPAWN ERROR: ' + e.message, isError: true });
    }
    let out = '', err = '', done = false;
    const finish = (text, isError) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      resolve({ text, isError });
    };
    const timer = setTimeout(() => {
      try { child.kill(); } catch (_) {}
      finish('TIMEOUT after ' + timeoutSec + 's\n' + (out + '\n' + err).slice(-4000), true);
    }, timeoutSec * 1000);
    child.stdout.on('data', (d) => { out += d; });
    child.stderr.on('data', (d) => { err += d; });
    child.on('error', (e) => finish('SPAWN ERROR: ' + e.message + (PI_CLI ? '' : ' (pi CLI not found; run `npm i -g @earendil-works/pi-coding-agent`)'), true));
    child.on('close', (code) => {
      if (code === 0) return finish(out.trim() || '(empty output)', false);
      finish(('EXIT ' + code + '\n' + (err || out)).slice(-8000), true);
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
      serverInfo: { name: 'pi-mcp', version: '0.2.0' },
    });
  }
  if (method === 'ping') return reply({});
  if (method === 'tools/list') return reply({ tools: [TOOL] });
  if (method === 'tools/call') {
    const a = (params && params.arguments) || {};
    if (!params || params.name !== TOOL.name) return fail(-32602, 'unknown tool: ' + (params && params.name));
    if (!a.prompt) return fail(-32602, 'prompt is required');
    const r = await runPi(a);
    return reply({ content: [{ type: 'text', text: r.text }], isError: !!r.isError });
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
