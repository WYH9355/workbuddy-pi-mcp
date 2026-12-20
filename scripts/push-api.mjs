#!/usr/bin/env node
// Direct push to GitHub via REST Git Data API (api.github.com), no proxy needed.
// Usage: GITHUB_TOKEN=ghp_xxx node scripts/push-api.mjs [owner/repo] [branch]
// Only Node built-ins + local `git` CLI. Token is read from env only, never stored.

import { execFileSync } from 'node:child_process';
import https from 'node:https';

const REPO = process.argv[2] || 'WYH9355/workbuddy-pi-mcp';
const BRANCH = process.argv[3] || 'main';
const [OWNER, NAME] = REPO.split('/');
const TOKEN = process.env.GITHUB_TOKEN;
const API_HOST = 'api.github.com';

if (!TOKEN) {
  console.error('ERROR: GITHUB_TOKEN env var is required');
  process.exit(2);
}
if (!OWNER || !NAME) {
  console.error(`ERROR: invalid repo "${REPO}", expected owner/name`);
  process.exit(2);
}

function git(args, opts = {}) {
  return execFileSync('git', args, { maxBuffer: 256 * 1024 * 1024, ...opts });
}

function gitText(args) {
  return git(args, { encoding: 'utf8' }).trim();
}

function api(method, path, body) {
  const payload = body === undefined ? null : JSON.stringify(body);
  return new Promise((resolve, reject) => {
    const req = https.request(
      {
        host: API_HOST,
        path,
        method,
        agent: false, // direct TLS connection, ignore any proxy env
        headers: {
          Authorization: `Bearer ${TOKEN}`,
          Accept: 'application/vnd.github+json',
          'X-GitHub-Api-Version': '2022-11-28',
          'User-Agent': 'push-api-direct',
          ...(payload ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) } : {}),
        },
      },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          let data = null;
          try { data = text ? JSON.parse(text) : null; } catch { /* non-json */ }
          if (res.statusCode >= 200 && res.statusCode < 300) resolve(data);
          else reject(new Error(`${method} ${path} -> HTTP ${res.statusCode}: ${(data && data.message) || text.slice(0, 300)}`));
        });
      },
    );
    req.on('error', reject);
    req.setTimeout(30000, () => req.destroy(new Error(`timeout: ${method} ${path}`)));
    if (payload) req.write(payload);
    req.end();
  });
}

const localHead = gitText(['rev-parse', 'HEAD']);
const localTree = gitText(['rev-parse', 'HEAD^{tree}']);

// 1) remote ref
let remoteSha = null;
try {
  const ref = await api('GET', `/repos/${OWNER}/${NAME}/git/ref/heads/${BRANCH}`);
  remoteSha = ref.object.sha;
} catch (e) {
  if (!/HTTP 404/.test(e.message)) throw e;
}

if (remoteSha === localHead) {
  console.log(`up-to-date: ${remoteSha}`);
  process.exit(0);
}

// Remote must be known locally and be an ancestor of local HEAD (fast-forward only).
if (remoteSha) {
  try {
    git(['cat-file', '-e', `${remoteSha}^{commit}`]);
  } catch {
    console.error(`ERROR: remote ${BRANCH} sha ${remoteSha} not found in local repo; run "git fetch" first or use git push`);
    process.exit(3);
  }
  try {
    git(['merge-base', '--is-ancestor', remoteSha, localHead]);
  } catch {
    console.error(`ERROR: remote ${BRANCH} (${remoteSha}) is NOT an ancestor of local HEAD (${localHead}); fast-forward only, refusing to force-push`);
    process.exit(3);
  }
}

// 2) commits to replay (oldest -> newest)
const range = remoteSha ? `${remoteSha}..${localHead}` : localHead;
const shas = gitText(['rev-list', '--reverse', range]).split('\n').filter(Boolean);

function parseCommit(sha) {
  // Parse raw commit object so message (including trailing newline) and dates are preserved byte-exact.
  const raw = git(['cat-file', 'commit', sha]).toString('utf8');
  const sep = raw.indexOf('\n\n');
  const header = raw.slice(0, sep);
  const message = raw.slice(sep + 2);
  const h = {};
  let key = null;
  for (const line of header.split('\n')) {
    if (line.startsWith(' ')) { if (key === 'gpgsig') continue; continue; } // continuation (e.g. gpgsig)
    const sp = line.indexOf(' ');
    key = line.slice(0, sp);
    const val = line.slice(sp + 1);
    if (key === 'tree' || key === 'parent' || key === 'author' || key === 'committer') {
      if (key === 'parent') (h.parents ||= []).push(val);
      else h[key] = val;
    } else key = null;
  }
  function ident(s) {
    const m = /^(.*) <(.*)> (\d+ [+-]\d{4})$/.exec(s);
    if (!m) throw new Error(`cannot parse ident: ${s}`);
    // API expects ISO-8601 date-time; preserve original timezone offset so remote commit bytes/sha match local.
    const sec = Number(m[3].split(' ')[0]);
    const tz = m[3].split(' ')[1];
    const sign = tz[0] === '-' ? -1 : 1;
    const offMin = sign * (Number(tz.slice(1, 3)) * 60 + Number(tz.slice(3, 5)));
    const local = new Date(sec * 1000 + offMin * 60000).toISOString().slice(0, 19);
    const date = `${local}${sign < 0 ? '-' : '+'}${tz.slice(1, 3)}:${tz.slice(3, 5)}`;
    return { name: m[1], email: m[2], date };
  }
  return {
    sha,
    tree: h.tree,
    parents: h.parents || [],
    author: ident(h.author),
    committer: ident(h.committer),
    message,
  };
}

const commits = shas.map(parseCommit);

console.log(`replaying ${commits.length} commit(s): ${remoteSha || '(empty)'}..${localHead}`);

const blobCache = new Map(); // local blob sha -> remote blob sha

function parseLsTree(treeSha) {
  const buf = git(['ls-tree', '-r', '-z', treeSha]);
  const text = buf.toString('utf8');
  const entries = [];
  for (const rec of text.split('\x00')) {
    if (!rec) continue;
    const tab = rec.indexOf('\t');
    const [mode, type, sha] = rec.slice(0, tab).split(' ');
    const path = rec.slice(tab + 1);
    entries.push({ mode, type, sha, path });
  }
  return entries;
}

async function uploadBlob(localSha) {
  if (blobCache.has(localSha)) return blobCache.get(localSha);
  const content = git(['cat-file', 'blob', localSha]).toString('base64');
  const res = await api('POST', `/repos/${OWNER}/${NAME}/git/blobs`, { content, encoding: 'base64' });
  blobCache.set(localSha, res.sha);
  return res.sha;
}

async function createTreeForCommit(treeSha) {
  const flat = parseLsTree(treeSha);
  const root = { dirs: new Map(), files: [] };
  for (const e of flat) {
    const parts = e.path.split('/');
    const base = parts.pop();
    let node = root;
    for (const p of parts) {
      if (!node.dirs.has(p)) node.dirs.set(p, { dirs: new Map(), files: [] });
      node = node.dirs.get(p);
    }
    node.files.push({ name: base, mode: e.mode, type: e.type, sha: e.sha });
  }

  async function build(node) {
    const tree = [];
    for (const [name, dir] of node.dirs) {
      tree.push({ path: name, mode: '040000', type: 'tree', sha: await build(dir) });
    }
    for (const f of node.files) {
      if (f.type === 'blob') {
        tree.push({ path: f.name, mode: f.mode, type: 'blob', sha: await uploadBlob(f.sha) });
      } else {
        // submodule (commit) or other non-blob entries: keep sha as-is
        tree.push({ path: f.name, mode: f.mode, type: f.type, sha: f.sha });
      }
    }
    const res = await api('POST', `/repos/${OWNER}/${NAME}/git/trees`, { tree });
    return res.sha;
  }
  return build(root);
}

let parentSha = remoteSha;
let lastSha = remoteSha;
let count = 0;
for (const c of commits) {
  const treeSha = await createTreeForCommit(c.tree);
  const parents = parentSha ? [parentSha] : [];
  const created = await api('POST', `/repos/${OWNER}/${NAME}/git/commits`, {
    message: c.message,
    tree: treeSha,
    parents,
    author: c.author,
    committer: c.committer,
  });
  parentSha = created.sha;
  lastSha = created.sha;
  count++;
  console.log(`  commit ${count}/${commits.length}: ${c.sha.slice(0, 7)} -> ${created.sha.slice(0, 7)}`);
}

// 3) fast-forward branch ref (one patch at the end; dangling objects are harmless if earlier steps fail)
if (remoteSha) {
  await api('PATCH', `/repos/${OWNER}/${NAME}/git/refs/heads/${BRANCH}`, { sha: lastSha, force: false });
} else {
  await api('POST', `/repos/${OWNER}/${NAME}/git/refs`, { ref: `refs/heads/${BRANCH}`, sha: lastSha });
}

console.log(`pushed ${count} commit(s): local HEAD ${localHead} (tree ${localTree}) -> remote refs/heads/${BRANCH} ${lastSha}`);
