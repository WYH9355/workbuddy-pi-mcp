#!/usr/bin/env node
// scripts/watch.mjs — read-only live viewer for Pi session JSONL files.
// Node built-ins only, zero deps. Binds 127.0.0.1 only.
// Usage: node scripts/watch.mjs [--port 8899] [--session <id|latest>] [--no-open]

import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';

const argv = process.argv.slice(2);
function flagVal(name, def) {
  const i = argv.indexOf(name);
  if (i >= 0 && i + 1 < argv.length) return argv[i + 1];
  const eq = argv.find((a) => a.startsWith(name + '='));
  if (eq) return eq.slice(name.length + 1);
  return def;
}
const PORT = parseInt(flagVal('--port', '8899'), 10) || 8899;
const SESSION_ARG = flagVal('--session', 'latest') || 'latest';
const NO_OPEN = argv.includes('--no-open');
const HOST = '127.0.0.1';
const SESSION_ROOT = path.join(os.homedir(), '.pi', 'agent', 'sessions');
const MAX_BYTES_PER_POLL = 2 * 1024 * 1024;

// ---------- session discovery ----------

function walkJsonl(dir, out) {
  let entries;
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const e of entries) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) walkJsonl(p, out);
    else if (e.isFile() && e.name.endsWith('.jsonl')) out.push(p);
  }
  return out;
}

function listSessions() {
  const files = walkJsonl(SESSION_ROOT, []);
  const rows = [];
  for (const full of files) {
    try {
      const st = fs.statSync(full);
      rows.push({
        full,
        file: path.basename(full),
        sid: path.basename(full, '.jsonl'),
        mtimeMs: st.mtimeMs,
        size: st.size,
      });
    } catch {
      /* file vanished between walk and stat */
    }
  }
  return rows;
}

function resolveSession(sidParam) {
  const rows = listSessions();
  if (rows.length === 0) return null;
  const sid = (sidParam || '').trim();
  if (!sid || sid === 'latest') {
    rows.sort((a, b) => b.mtimeMs - a.mtimeMs || b.size - a.size);
    return rows[0];
  }
  const q = sid.endsWith('.jsonl') ? sid.slice(0, -6) : sid;
  const hits = rows.filter((r) => r.sid.includes(q) || r.file.includes(sid));
  if (hits.length === 0) return null;
  // exact uuid suffix match wins, else newest mtime
  const exact = hits.filter((r) => r.sid.endsWith('_' + q) || r.sid === q);
  const pool = exact.length ? exact : hits;
  pool.sort((a, b) => b.mtimeMs - a.mtimeMs);
  return pool[0];
}

function readCwd(full) {
  try {
    const fd = fs.openSync(full, 'r');
    try {
      const buf = Buffer.allocUnsafe(65536);
      const n = fs.readSync(fd, buf, 0, buf.length, 0);
      const text = buf.subarray(0, n).toString('utf8');
      const nl = text.indexOf('\n');
      const first = nl >= 0 ? text.slice(0, nl) : text;
      const o = JSON.parse(first);
      return o && o.cwd ? String(o.cwd) : '';
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return '';
  }
}

// ---------- event extraction (Pi 1.x session JSONL) ----------
// Observed structures:
//   {type:"session", id, timestamp, cwd}
//   {type:"model_change", provider, modelId}
//   {type:"message", message:{role:"user", content:[{type:"text", text}]}}
//   {type:"message", message:{role:"assistant", content:[
//       {type:"thinking", thinking, thinkingSignature},
//       {type:"text", text},
//       {type:"toolCall", id, name, arguments}]}}
//   {type:"message", message:{role:"toolResult", toolCallId, toolName,
//       content:[{type:"text", text}], isError, durationMs}}

function truncate(s, n) {
  s = String(s == null ? '' : s);
  if (s.length <= n) return s;
  return s.slice(0, n) + '\u2026(+' + (s.length - n) + ')';
}

function summarizeArgs(a) {
  if (a == null) return '';
  if (typeof a === 'string') return a.replace(/\s+/g, ' ');
  if (typeof a !== 'object') return String(a);
  const parts = [];
  for (const [k, v] of Object.entries(a)) {
    let s = typeof v === 'string' ? v : JSON.stringify(v);
    s = String(s).replace(/\s+/g, ' ');
    parts.push(k + '=' + s);
  }
  return parts.join(' ');
}

function joinText(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  const chunks = [];
  for (const b of content) {
    if (!b) continue;
    if (typeof b === 'string') chunks.push(b);
    else if (b.type === 'text' && typeof b.text === 'string') chunks.push(b.text);
    else if (b.type === 'image') chunks.push('[image]');
  }
  return chunks.join('\n');
}

function headLines(s, maxLines, maxChars) {
  s = String(s == null ? '' : s);
  const lines = s.split('\n');
  let out = lines.slice(0, maxLines).join('\n');
  const totalLines = lines.length;
  if (out.length > maxChars) {
    out = out.slice(0, maxChars) + '\u2026';
  } else if (totalLines > maxLines) {
    out += '\n\u2026(+' + (totalLines - maxLines) + ' lines)';
  }
  return out;
}

function eventsFromRecord(o) {
  const out = [];
  if (!o || typeof o !== 'object') return out;
  if (o.type === 'session') {
    out.push({ kind: 'session', role: 'session', text: o.cwd || '', ts: o.timestamp || null });
    return out;
  }
  if (o.type === 'model_change') {
    out.push({
      kind: 'meta',
      role: 'meta',
      text: 'model: ' + [o.provider, o.modelId].filter(Boolean).join('/'),
      ts: o.timestamp || null,
    });
    return out;
  }
  if (o.type !== 'message' || !o.message) return out;
  const m = o.message;
  const ts = o.timestamp || null;
  if (m.role === 'user') {
    out.push({ kind: 'user', role: 'user', text: truncate(joinText(m.content), 8000), ts });
  } else if (m.role === 'assistant') {
    const content = Array.isArray(m.content) ? m.content : [{ type: 'text', text: String(m.content || '') }];
    for (const b of content) {
      if (!b || typeof b !== 'object') continue;
      if (b.type === 'thinking') {
        out.push({ kind: 'thinking', role: 'assistant', text: truncate(b.thinking || '', 6000), ts });
      } else if (b.type === 'text') {
        if (!b.text) continue;
        out.push({ kind: 'assistant', role: 'assistant', text: truncate(b.text, 8000), ts });
      } else if (b.type === 'toolCall') {
        out.push({
          kind: 'tool_call',
          role: 'assistant',
          tool: b.name || '?',
          id: b.id || null,
          text: truncate(summarizeArgs(b.arguments), 500),
          ts,
        });
      }
    }
  } else if (m.role === 'toolResult') {
    out.push({
      kind: 'tool_result',
      role: 'toolResult',
      tool: m.toolName || '?',
      id: m.toolCallId || null,
      isError: !!m.isError,
      durationMs: m.durationMs || 0,
      text: headLines(joinText(m.content), 30, 3000),
      ts,
    });
  }
  return out;
}

function readIncrement(full, off) {
  const size = fs.statSync(full).size;
  if (off > size) off = 0; // rotated/truncated: start over
  const avail = size - off;
  if (avail <= 0) return { size, off, events: [] };
  const len = Math.min(avail, MAX_BYTES_PER_POLL);
  const buf = Buffer.allocUnsafe(len);
  const fd = fs.openSync(full, 'r');
  try {
    fs.readSync(fd, buf, 0, len, off);
  } finally {
    fs.closeSync(fd);
  }
  // Only consume complete lines (up to+including last '\n'); 0x0a never appears
  // inside a multi-byte UTF-8 sequence, so this also avoids split chars.
  const nl = buf.lastIndexOf(0x0a);
  if (nl < 0) return { size, off, events: [] };
  const complete = buf.subarray(0, nl + 1);
  const nextOff = off + nl + 1;
  const events = [];
  const text = complete.toString('utf8');
  for (const line of text.split('\n')) {
    const t = line.trim();
    if (!t) continue;
    try {
      const evs = eventsFromRecord(JSON.parse(t));
      for (const ev of evs) events.push(ev);
    } catch {
      /* ignore malformed/partial record */
    }
  }
  return { size, off: nextOff, events };
}

// ---------- HTTP server ----------

const PAGE = `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>Pi Watch</title>
<style>
  :root{--bg:#0d1117;--panel:#161b22;--border:#30363d;--fg:#c9d1d9;--dim:#8b949e;
        --user:#58a6ff;--think:#8b949e;--text:#e6edf3;--tool:#d29922;--ok:#3fb950;--err:#f85149}
  *{box-sizing:border-box}
  html,body{margin:0;height:100%;background:var(--bg);color:var(--fg);
      font:14px/1.5 ui-monospace,SFMono-Regular,Consolas,"Liberation Mono",Menlo,monospace}
  body{display:flex;flex-direction:column}
  header{flex:0 0 auto;background:var(--panel);border-bottom:1px solid var(--border);
      padding:8px 12px;display:flex;flex-wrap:wrap;gap:6px 16px;align-items:center;font-size:12px}
  header .f{color:var(--text);font-weight:600;max-width:52ch;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
  header .c{color:var(--dim);max-width:48ch;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
  header .s{color:var(--ok)}
  header .s.paused{color:var(--tool)}
  header .s.err{color:var(--err)}
  button{background:#21262d;color:var(--fg);border:1px solid var(--border);border-radius:6px;
      padding:2px 10px;cursor:pointer;font:inherit;font-size:12px}
  button:hover{border-color:#8b949e}
  #wrap{flex:1 1 auto;overflow-y:auto;padding:10px 12px 24px}
  .ev{border:1px solid var(--border);border-left:3px solid var(--border);border-radius:6px;
      padding:6px 10px;margin-bottom:8px;background:#0f141b}
  .ev .h{font-size:11px;color:var(--dim);margin-bottom:3px;display:flex;gap:8px;align-items:center}
  .ev pre{margin:0;white-space:pre-wrap;word-break:break-word;font:inherit}
  .ev.k-user{border-left-color:var(--user)} .ev.k-user .h{color:var(--user)}
  .ev.k-thinking{border-left-color:#484f58;background:#0b0f14}
  .ev.k-thinking pre{color:var(--think);font-style:italic}
  .ev.k-assistant{border-left-color:var(--text)} .ev.k-assistant .h{color:var(--text)}
  .ev.k-tool_call{border-left-color:var(--tool)} .ev.k-tool_call .h{color:var(--tool)}
  .ev.k-tool_call pre{color:#e3b341}
  .ev.k-tool_result{border-left-color:var(--ok)}
  .ev.k-tool_result pre{color:#adbac7}
  .ev.k-tool_result.err{border-left-color:var(--err)} .ev.k-tool_result.err .h{color:var(--err)}
  .ev.k-tool_result.err pre{color:#ff7b72}
  .ev.k-meta,.ev.k-session{border-left-color:#484f58;background:transparent;padding:3px 10px}
  .ev.k-meta pre,.ev.k-session pre{color:var(--dim);font-size:12px}
  .badge{background:#3d1418;color:var(--err);border-radius:4px;padding:0 5px;font-size:10px}
  .note{color:var(--tool);font-size:12px;text-align:center;margin:8px 0}
</style>
</head>
<body>
<header>
  <span class="f" id="fname">session: —</span>
  <span class="c" id="cwd"></span>
  <span class="s" id="status">connecting…</span>
  <span id="stat2" style="color:var(--dim)"></span>
  <button id="pause">暂停滚动</button>
</header>
<div id="wrap"></div>
<script>
(function(){
  var params = new URLSearchParams(location.search);
  var mode = params.get('sid') || '__MODE__';
  var state = { sid: mode, file: '', off: 0, paused: false, count: 0 };
  var wrap = document.getElementById('wrap');
  var fnameEl = document.getElementById('fname');
  var cwdEl = document.getElementById('cwd');
  var statusEl = document.getElementById('status');
  var stat2El = document.getElementById('stat2');
  var pauseBtn = document.getElementById('pause');
  var lastSize = -1;

  function hhmmss(ts){
    if(!ts) return '';
    var d = new Date(ts);
    if(isNaN(d.getTime())) return '';
    function p(n){ return n<10 ? '0'+n : ''+n; }
    return p(d.getHours())+':'+p(d.getMinutes())+':'+p(d.getSeconds());
  }

  function addItem(ev){
    var div = document.createElement('div');
    var cls = 'ev k-' + (ev.kind || 'meta');
    if (ev.kind === 'tool_result' && ev.isError) cls += ' err';
    div.className = cls;
    var h = document.createElement('div');
    h.className = 'h';
    var label = ev.kind;
    if (ev.kind === 'user') label = '用户';
    else if (ev.kind === 'thinking') label = '思考';
    else if (ev.kind === 'assistant') label = 'assistant';
    else if (ev.kind === 'tool_call') label = '工具调用 · ' + (ev.tool || '?');
    else if (ev.kind === 'tool_result') label = '工具结果 · ' + (ev.tool || '?');
    else if (ev.kind === 'session') label = '会话开始';
    else if (ev.kind === 'meta') label = 'meta';
    var title = document.createElement('span');
    title.textContent = label;
    h.appendChild(title);
    var ts = hhmmss(ev.ts);
    if (ts) {
      var t = document.createElement('span');
      t.textContent = ts;
      h.appendChild(t);
    }
    if (ev.kind === 'tool_result' && ev.isError) {
      var b = document.createElement('span');
      b.className = 'badge';
      b.textContent = 'ERROR';
      h.appendChild(b);
    }
    div.appendChild(h);
    var pre = document.createElement('pre');
    pre.textContent = ev.text || '';
    div.appendChild(pre);
    wrap.appendChild(div);
    state.count++;
  }

  function addNote(text){
    var n = document.createElement('div');
    n.className = 'note';
    n.textContent = text;
    wrap.appendChild(n);
  }

  function scrollDown(){
    if (!state.paused) wrap.scrollTop = wrap.scrollHeight;
  }

  pauseBtn.addEventListener('click', function(){
    state.paused = !state.paused;
    pauseBtn.textContent = state.paused ? '恢复滚动' : '暂停滚动';
    updateStatus();
    if (!state.paused) scrollDown();
  });

  function updateStatus(err){
    var bits = [];
    if (err) {
      statusEl.className = 's err';
      statusEl.textContent = 'error: ' + err;
      return;
    }
    statusEl.className = state.paused ? 's paused' : 's';
    statusEl.textContent = state.paused ? 'paused' : 'live';
    stat2El.textContent = 'events ' + state.count + ' · off ' + state.off + ' · size ' + lastSize;
  }

  var timer = null;
  function poll(){
    var q = 'sid=' + encodeURIComponent(state.sid) + '&off=' + state.off;
    if (state.file) q += '&file=' + encodeURIComponent(state.file);
    fetch('/api/events?' + q, { cache: 'no-store' })
      .then(function(r){ return r.json().then(function(j){ return { ok: r.ok, j: j }; }); })
      .then(function(res){
        var j = res.j;
        if (!res.ok || j.error) {
          updateStatus(j && j.error ? j.error : ('HTTP ' + (j && j.status ? j.status : 'error')));
          schedule();
          return;
        }
        if (state.file && j.file && j.file !== state.file) {
          wrap.innerHTML = '';
          state.count = 0;
          addNote('已切换到新会话: ' + j.file);
        }
        if (!state.file && j.events && j.events.length && mode === 'latest') {
          // first load: nothing special
        }
        if (j.file) {
          state.file = j.file;
          fnameEl.textContent = 'session: ' + j.file;
        }
        if (j.cwd) {
          cwdEl.textContent = 'cwd: ' + j.cwd;
          cwdEl.title = j.cwd;
        }
        lastSize = j.size;
        state.off = j.off;
        if (j.events && j.events.length) {
          for (var i = 0; i < j.events.length; i++) addItem(j.events[i]);
          scrollDown();
        }
        updateStatus();
        schedule();
      })
      .catch(function(e){
        updateStatus(String(e && e.message ? e.message : e));
        schedule();
      });
  }
  function schedule(){
    if (timer) clearTimeout(timer);
    timer = setTimeout(poll, 650);
  }
  updateStatus();
  poll();
})();
</script>
</body>
</html>`;

const PAGE_BYTES = Buffer.from(PAGE.replace('__MODE__', SESSION_ARG), 'utf8');

function sendJson(res, code, obj) {
  const body = Buffer.from(JSON.stringify(obj), 'utf8');
  res.writeHead(code, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'Content-Length': body.length,
  });
  res.end(body);
}

const server = http.createServer((req, res) => {
  let url;
  try {
    url = new URL(req.url, 'http://127.0.0.1');
  } catch {
    sendJson(res, 400, { error: 'bad url' });
    return;
  }
  if (req.method !== 'GET') {
    sendJson(res, 405, { error: 'method not allowed' });
    return;
  }
  if (url.pathname === '/' || url.pathname === '/index.html') {
    res.writeHead(200, {
      'Content-Type': 'text/html; charset=utf-8',
      'Cache-Control': 'no-store',
      'Content-Length': PAGE_BYTES.length,
    });
    res.end(PAGE_BYTES);
    return;
  }
  if (url.pathname === '/api/events') {
    const qSid = url.searchParams.get('sid');
    const qFile = url.searchParams.get('file') || '';
    let off = parseInt(url.searchParams.get('off') || '0', 10);
    if (!Number.isFinite(off) || off < 0) off = 0;
    const sidParam = qSid && qSid !== 'latest' ? qSid : SESSION_ARG;
    let target;
    try {
      target = resolveSession(sidParam);
    } catch (e) {
      sendJson(res, 500, { error: 'scan failed: ' + e.message });
      return;
    }
    if (!target) {
      sendJson(res, 404, { error: 'no session found for "' + sidParam + '"' });
      return;
    }
    let switched = false;
    let useOff = off;
    if (qFile && qFile !== target.file) {
      // latest-mode auto-switch to a newer file: start from byte 0
      useOff = 0;
      switched = true;
    }
    try {
      const r = readIncrement(target.full, useOff);
      sendJson(res, 200, {
        sid: target.sid,
        file: target.file,
        size: r.size,
        off: r.off,
        cwd: readCwd(target.full),
        switched,
        events: r.events,
      });
    } catch (e) {
      sendJson(res, 500, { error: 'read failed: ' + e.message });
    }
    return;
  }
  sendJson(res, 404, { error: 'not found' });
});

server.on('error', (err) => {
  console.error('ERROR: ' + err.message);
  process.exit(1);
});

server.listen(PORT, HOST, () => {
  const url = 'http://' + HOST + ':' + PORT + '/';
  console.log('watch: listening on ' + url + '  session=' + SESSION_ARG);
  if (NO_OPEN) return;
  try {
    const cmd = process.platform === 'win32' ? 'cmd' : process.platform === 'darwin' ? 'open' : 'xdg-open';
    const args = process.platform === 'win32' ? ['/c', 'start', '', url] : [url];
    const child = spawn(cmd, args, { stdio: 'ignore', detached: true });
    child.on('error', () => {});
    child.unref();
  } catch {
    /* ignore browser launch failure */
  }
});
