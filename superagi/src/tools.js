'use strict';
const fs = require('fs');
const fsp = require('fs/promises');
const path = require('path');
const { spawn, exec } = require('child_process');
const https = require('https');
const http = require('http');
const { URL } = require('url');
const { logAudit, isInside, isPathBlocked, resolveInWorkspace, truncate, maskSecrets } = require('./util');
const { skillFor } = require('./skills');

/**
 * Tools available to the agent. Each tool exports:
 *   - definition: { name, description, schema (JSON Schema), dangerous, category }
 *   - run(input, ctx): Promise<string|object>
 *
 * ctx = { config, cwd, persona, audit, askApproval, workflows }
 */

function result(ok, data, meta = {}) {
  return { ok, ...(ok ? { result: data } : { error: data }), ...meta };
}

function coreTools() {
  return [
    file_list,
    file_read,
    file_write,
    file_edit,
    file_search,
    file_remove,
    file_move,
    shell_exec,
    git_status,
    git_diff,
    memory_recall,
    memory_remember,
    net_fetch,
    app_open,
    workflow_list,
    workflow_run,
    plan,
    finish,
  ];
}

function toolDefs(persona) {
  const base = coreTools();
  const skill = skillFor(persona);
  if (skill && Array.isArray(skill.tools)) {
    return [...base, ...skill.tools];
  }
  return base;
}

function definitions(persona) {
  return toolDefs(persona).map((t) => t.definition);
}

async function run(name, input, ctx) {
  const persona = (ctx && ctx.persona) || 'superagi';
  const t = toolDefs(persona).find((x) => x.definition.name === name);
  if (!t) throw new Error('Unknown tool: ' + name);
  ctx.audit({ event: 'tool.invoke', tool: name, input: maskSecrets(JSON.stringify(input)).slice(0, 1000) });
  try {
    if (t.definition.dangerous) {
      const allowed = await ctx.askApproval(name, input);
      if (!allowed) return result(false, 'User denied approval for ' + name);
    }
    const out = await t.run(input, ctx);
    ctx.audit({ event: 'tool.result', tool: name, ok: true });
    return out;
  } catch (e) {
    ctx.audit({ event: 'tool.result', tool: name, ok: false, error: String(e && e.message || e).slice(0, 500) });
    return result(false, String(e && e.message || e));
  }
}

// ---------------------------------------------------------------- fs tools

const file_list = {
  definition: {
    name: 'fs.list',
    description: 'List files and directories at a path inside the workspace.',
    category: 'file',
    schema: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'Directory path relative to workspace, default "."' },
        depth: { type: 'integer', minimum: 0, maximum: 4, default: 1 },
      },
    },
  },
  async run({ path: p = '.', depth = 1 }, { config }) {
    const root = config.runtime.cwd;
    const abs = resolveInWorkspace(root, p);
    if (!isInside(root, abs)) return result(false, 'Path is outside the workspace: ' + p);
    if (isPathBlocked(config, abs)) return result(false, 'Path is blocked by security policy: ' + p);
    async function walk(dir, d) {
      const entries = await fsp.readdir(dir, { withFileTypes: true });
      const out = [];
      for (const e of entries) {
        if (e.name.startsWith('.git')) continue;
        const full = path.join(dir, e.name);
        if (isPathBlocked(config, full)) continue;
        const item = { name: e.name, type: e.isDirectory() ? 'dir' : 'file' };
        if (e.isDirectory() && d > 0) item.children = await walk(full, d - 1);
        out.push(item);
      }
      out.sort((a, b) => a.type.localeCompare(b.type) || a.name.localeCompare(b.name));
      return out;
    }
    const tree = await walk(abs, Math.max(0, Math.min(4, depth)));
    return result(true, tree);
  },
};

const file_read = {
  definition: {
    name: 'fs.read',
    description: 'Read a text file from the workspace. Binary files return metadata only.',
    category: 'file',
    schema: {
      type: 'object',
      required: ['path'],
      properties: { path: { type: 'string' }, maxBytes: { type: 'integer', minimum: 200, maximum: 200000, default: 20000 } },
    },
  },
  async run({ path: p, maxBytes = 20000 }, { config }) {
    const root = config.runtime.cwd;
    const abs = resolveInWorkspace(root, p);
    if (!isInside(root, abs)) return result(false, 'Path is outside the workspace.');
    if (isPathBlocked(config, abs)) return result(false, 'Path is blocked by security policy.');
    const stat = await fsp.stat(abs);
    if (stat.isDirectory()) return result(false, 'Path is a directory; use fs.list.');
    const buf = await fsp.readFile(abs);
    const isText = buf.slice(0, 4000).indexOf(0) === -1;
    if (!isText) return result(true, { binary: true, bytes: buf.length });
    return result(true, { path: p, bytes: buf.length, content: truncate(buf, maxBytes) });
  },
};

const file_write = {
  definition: {
    name: 'fs.write',
    description: 'Create or overwrite a text file. Use for new files and full rewrites.',
    category: 'file',
    dangerous: true,
    schema: {
      type: 'object',
      required: ['path', 'content'],
      properties: { path: { type: 'string' }, content: { type: 'string' } },
    },
  },
  async run({ path: p, content }, { config }) {
    const root = config.runtime.cwd;
    const abs = resolveInWorkspace(root, p);
    if (!isInside(root, abs)) return result(false, 'Path is outside the workspace.');
    if (isPathBlocked(config, abs)) return result(false, 'Path is blocked.');
    await fsp.mkdir(path.dirname(abs), { recursive: true });
    await fsp.writeFile(abs, content, 'utf8');
    return result(true, { wrote: p, bytes: Buffer.byteLength(content) });
  },
};

const file_edit = {
  definition: {
    name: 'fs.edit',
    description: 'Replace a unique block of text in an existing file. oldText must match exactly (whitespace-tolerant).',
    category: 'file',
    dangerous: true,
    schema: {
      type: 'object',
      required: ['path', 'oldText', 'newText'],
      properties: { path: { type: 'string' }, oldText: { type: 'string' }, newText: { type: 'string' } },
    },
  },
  async run({ path: p, oldText, newText }, { config }) {
    const root = config.runtime.cwd;
    const abs = resolveInWorkspace(root, p);
    if (!isInside(root, abs)) return result(false, 'Path is outside the workspace.');
    if (isPathBlocked(config, abs)) return result(false, 'Path is blocked.');
    const original = await fsp.readFile(abs, 'utf8');
    const normalize = (s) => s.replace(/\r\n/g, '\n');
    const hay = normalize(original);
    const needle = normalize(oldText);
    const idx = hay.indexOf(needle);
    if (idx < 0) return result(false, 'oldText not found in file.');
    if (hay.indexOf(needle, idx + 1) >= 0) return result(false, 'oldText matches more than once; make it more specific.');
    const updated = hay.slice(0, idx) + normalize(newText) + hay.slice(idx + needle.length);
    await fsp.writeFile(abs, updated, 'utf8');
    return result(true, { edited: p, deltaBytes: Buffer.byteLength(updated) - Buffer.byteLength(original) });
  },
};

const file_search = {
  definition: {
    name: 'fs.search',
    description: 'Recursively search file contents for a string or regex in the workspace.',
    category: 'file',
    schema: {
      type: 'object',
      required: ['query'],
      properties: {
        query: { type: 'string' },
        path: { type: 'string', default: '.' },
        glob: { type: 'string', description: 'Optional filename glob, e.g. *.js' },
        maxResults: { type: 'integer', minimum: 1, maximum: 200, default: 50 },
      },
    },
  },
  async run({ query, path: p = '.', glob, maxResults = 50 }, { config }) {
    const root = config.runtime.cwd;
    const abs = resolveInWorkspace(root, p);
    if (!isInside(root, abs)) return result(false, 'Path is outside the workspace.');
    let re;
    try { re = new RegExp(query, 'i'); } catch (_) { re = new RegExp(query.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i'); }
    const globRe = glob ? new RegExp(
      '^' + glob.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.') + '$', 'i'
    ) : null;
    const skip = new Set(['.git', 'node_modules', 'dist', 'build', 'coverage', '.next', '.venv', '__pycache__']);
    const matches = [];
    async function walk(dir) {
      if (matches.length >= maxResults) return;
      let entries;
      try { entries = await fsp.readdir(dir, { withFileTypes: true }); } catch { return; }
      for (const e of entries) {
        if (skip.has(e.name)) continue;
        const full = path.join(dir, e.name);
        if (isPathBlocked(config, full)) continue;
        if (e.isDirectory()) { await walk(full); continue; }
        if (globRe && !globRe.test(e.name)) continue;
        let content;
        try { content = await fsp.readFile(full, 'utf8'); } catch { continue; }
        if (content.indexOf('\u0000') >= 0) continue;
        const lines = content.split(/\r?\n/);
        for (let i = 0; i < lines.length && matches.length < maxResults; i++) {
          if (re.test(lines[i])) {
            matches.push({ file: path.relative(root, full), line: i + 1, text: lines[i].slice(0, 300) });
          }
        }
      }
    }
    await walk(abs);
    return result(true, { matches, truncated: matches.length >= maxResults });
  },
};

const file_remove = {
  definition: {
    name: 'fs.remove',
    description: 'Delete a file or an empty directory inside the workspace.',
    category: 'file', dangerous: true,
    schema: { type: 'object', required: ['path'], properties: { path: { type: 'string' } } },
  },
  async run({ path: p }, { config }) {
    const root = config.runtime.cwd;
    const abs = resolveInWorkspace(root, p);
    if (!isInside(root, abs)) return result(false, 'Path is outside the workspace.');
    if (isPathBlocked(config, abs)) return result(false, 'Path is blocked.');
    const stat = await fsp.stat(abs);
    if (stat.isDirectory()) {
      const entries = await fsp.readdir(abs);
      if (entries.length) return result(false, 'Directory is not empty. Remove files first.');
      await fsp.rmdir(abs);
    } else {
      await fsp.unlink(abs);
    }
    return result(true, { removed: p });
  },
};

const file_move = {
  definition: {
    name: 'fs.move',
    description: 'Move or rename a file or directory inside the workspace.',
    category: 'file', dangerous: true,
    schema: { type: 'object', required: ['from', 'to'], properties: { from: { type: 'string' }, to: { type: 'string' } } },
  },
  async run({ from, to }, { config }) {
    const root = config.runtime.cwd;
    const a = resolveInWorkspace(root, from);
    const b = resolveInWorkspace(root, to);
    if (!isInside(root, a) || !isInside(root, b)) return result(false, 'Paths must be inside the workspace.');
    if (isPathBlocked(config, a) || isPathBlocked(config, b)) return result(false, 'Path is blocked.');
    await fsp.rename(a, b);
    return result(true, { moved: { from, to } });
  },
};

// ---------------------------------------------------------------- shell

const shell_exec = {
  definition: {
    name: 'shell.exec',
    description: 'Run a shell command in the workspace and return stdout/stderr. Use for git, tests, builds, scripts.',
    category: 'shell', dangerous: true,
    schema: {
      type: 'object',
      required: ['command'],
      properties: {
        command: { type: 'string' },
        cwd: { type: 'string', description: 'Optional working dir relative to workspace root.' },
        timeoutMs: { type: 'integer', minimum: 1000, maximum: 120000, default: 30000 },
      },
    },
  },
  async run({ command, cwd, timeoutMs }, { config }) {
    const root = config.runtime.cwd;
    const workDir = cwd ? resolveInWorkspace(root, cwd) : root;
    if (!isInside(root, workDir)) return result(false, 'cwd is outside the workspace.');
    const sec = config.security;
    const trimmed = command.trim();
    const first = (trimmed.split(/\s+/)[0] || '').toLowerCase();
    const denials = (sec.deniedShellCommands || []).filter((d) => new RegExp('^' + d.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/\\\*/g, '.*') + '$', 'i').test(trimmed));
    if (denials.length) return result(false, 'Command blocked by security policy: ' + trimmed);
    // If an allowlist is present and the binary isn't in it, refuse outright
    // (approvals are for destructive intent, not for unknown binaries).
    if (Array.isArray(sec.allowedShellCommands) && sec.allowedShellCommands.length) {
      const allowed = sec.allowedShellCommands.some((c) => c === first || trimmed.toLowerCase().startsWith(c.toLowerCase() + ' '));
      if (!allowed) return result(false, `Binary "${first}" is not in the allowlist. Add it to config.security.allowedShellCommands to run it.`);
    }
    return new Promise((resolve) => {
      const child = exec(command, { cwd: workDir, timeout: timeoutMs || sec.shellTimeoutMs, maxBuffer: 1024 * 1024 * 4, env: { ...process.env, FORCE_COLOR: '0' } }, (err, stdout, stderr) => {
        const out = truncate(stdout || '', sec.maxOutputBytes);
        const errOut = truncate(stderr || '', sec.maxOutputBytes);
        if (err) return resolve(result(false, { code: err.code, killed: err.killed, stdout: out, stderr: errOut }));
        resolve(result(true, { stdout: out, stderr: errOut }));
      });
      child.on('error', (e) => resolve(result(false, String(e.message))));
    });
  },
};

// ---------------------------------------------------------------- git conveniences

const git_status = {
  definition: {
    name: 'git.status',
    description: 'Show git status (branch, changed files).',
    category: 'git',
    schema: { type: 'object', properties: {} },
  },
  async run(_i, ctx) {
    return shell_exec.run({ command: 'git status --short --branch' }, ctx);
  },
};
const git_diff = {
  definition: {
    name: 'git.diff',
    description: 'Show the current working-tree diff.',
    category: 'git',
    schema: { type: 'object', properties: { staged: { type: 'boolean', default: false } } },
  },
  async run({ staged }, ctx) {
    return shell_exec.run({ command: 'git diff' + (staged ? ' --staged' : '') }, ctx);
  },
};

// ---------------------------------------------------------------- memory

function memoryFile(config) { return config.memory.path; }

const memory_remember = {
  definition: {
    name: 'memory.remember',
    description: 'Persist a fact or note about the user/project for future sessions.',
    category: 'memory',
    schema: { type: 'object', required: ['fact'], properties: { fact: { type: 'string' }, tags: { type: 'array', items: { type: 'string' } } } },
  },
  async run({ fact, tags = [] }, { config }) {
    await fsp.appendFile(memoryFile(config), JSON.stringify({ ts: new Date().toISOString(), fact, tags }) + '\n', 'utf8');
    return result(true, { remembered: fact });
  },
};
const memory_recall = {
  definition: {
    name: 'memory.recall',
    description: 'Search persisted facts/notes.',
    category: 'memory',
    schema: { type: 'object', properties: { query: { type: 'string' }, limit: { type: 'integer', default: 20 } } },
  },
  async run({ query = '', limit = 20 }, { config }) {
    let raw = '';
    try { raw = await fsp.readFile(memoryFile(config), 'utf8'); } catch { return result(true, { memories: [] }); }
    const items = raw.split(/\r?\n/).filter(Boolean).map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean);
    const q = query.toLowerCase();
    const filtered = q ? items.filter((m) => (m.fact || '').toLowerCase().includes(q) || (m.tags || []).some((t) => t.toLowerCase().includes(q))) : items;
    return result(true, { memories: filtered.slice(-limit).reverse() });
  },
};

// ---------------------------------------------------------------- network

const net_fetch = {
  definition: {
    name: 'network.fetch',
    description: 'Fetch a URL and return its text content (HTML/JSON/markdown). Use for docs/APIs.',
    category: 'network', dangerous: true,
    schema: { type: 'object', required: ['url'], properties: { url: { type: 'string' }, maxBytes: { type: 'integer', default: 200000 } } },
  },
  async run({ url, maxBytes = 200000 }, { config }) {
    return new Promise((resolve) => {
      let parsed;
      try { parsed = new URL(url); } catch (e) { return resolve(result(false, 'Invalid URL: ' + e.message)); }
      if (!/^https?:$/.test(parsed.protocol)) return resolve(result(false, 'Only http/https URLs are allowed.'));
      const lib = parsed.protocol === 'http:' ? http : https;
      const req = lib.get(url, { headers: { 'user-agent': 'superagi-agent/1.0', accept: 'text/html,application/json,text/plain,*.*' } }, (res) => {
        if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
          res.resume();
          return net_fetch.run({ url: new URL(res.headers.location, url).toString(), maxBytes }, { config }).then(resolve);
        }
        if (res.statusCode >= 400) { res.resume(); return resolve(result(false, 'HTTP ' + res.statusCode)); }
        const chunks = [];
        let size = 0;
        res.on('data', (c) => { size += c.length; chunks.push(c); if (size > maxBytes) { req.destroy(); } });
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8').slice(0, maxBytes);
          resolve(result(true, { url, statusCode: res.statusCode, contentType: res.headers['content-type'] || '', content: text }));
        });
      });
      req.on('error', (e) => resolve(result(false, String(e.message))));
      req.setTimeout(20000, () => req.destroy(new Error('network.fetch timeout')));
    });
  },
};

// ---------------------------------------------------------------- apps

const app_open = {
  definition: {
    name: 'app.open',
    description: 'Open a URL, file, or application on the host machine (uses xdg-open/open).',
    category: 'apps', dangerous: true,
    schema: { type: 'object', required: ['target'], properties: { target: { type: 'string', description: 'URL, file path, or app URI' } } },
  },
  async run({ target }, { config }) {
    const cmd = process.platform === 'darwin' ? 'open' : (process.platform === 'win32' ? 'start ""' : 'xdg-open');
    return shell_exec.run({ command: `${cmd} ${JSON.stringify(target)}` }, { config, askApproval: async () => true });
  },
};

// ---------------------------------------------------------------- workflows

const workflow_list = {
  definition: {
    name: 'workflow.list',
    description: 'List available automation workflows.',
    category: 'automation',
    schema: { type: 'object', properties: {} },
  },
  async run(_i, { workflows }) {
    return result(true, { workflows: workflows.list() });
  },
};
const workflow_run = {
  definition: {
    name: 'workflow.run',
    description: 'Execute a saved automation workflow by name, returning each step result.',
    category: 'automation',
    schema: { type: 'object', required: ['name'], properties: { name: { type: 'string' }, input: { type: 'object' } } },
  },
  async run({ name, input }, { workflows }) {
    const wf = await workflows.load(name);
    if (!wf) return result(false, 'Workflow not found: ' + name);
    const results = await workflows.execute(wf, input || {});
    return result(true, { workflow: name, results });
  },
};

// ---------------------------------------------------------------- meta tools

const plan = {
  definition: {
    name: 'plan',
    description: 'Record the plan you will follow for the current task. Use before a multi-step change.',
    category: 'meta',
    schema: { type: 'object', required: ['steps'], properties: { steps: { type: 'array', items: { type: 'string' } } } },
  },
  async run({ steps }) { return result(true, { planned: steps }); },
};
const finish = {
  definition: {
    name: 'finish',
    description: 'Call when the task is complete. summary is shown to the user.',
    category: 'meta',
    schema: { type: 'object', required: ['summary'], properties: { summary: { type: 'string' }, filesChanged: { type: 'array', items: { type: 'string' } } } },
  },
  async run({ summary, filesChanged = [] }) { return result(true, { done: true, summary, filesChanged }); },
};

module.exports = { definitions, run };
