'use strict';
/**
 * FORGE — Genspark CoGPT's super power.
 * A plan → build → verify → secure loop for the agentic engineer.
 *
 *   forge.plan      write an architecture brief (persisted under superagi/plans)
 *   forge.scaffold  generate a file tree from a tiny inline template spec
 *   forge.lint      best-effort static check: node --check on .js, json parse on .json
 *   forge.test      discover and run package.json "test"; otherwise report no tests
 *   forge.audit     security audit of cwd: blocked patterns, secrets in files, perms
 */
const fs = require('fs');
const fsp = require('fs/promises');
const path = require('path');
const { exec } = require('child_process');

const ROOT = path.resolve(__dirname, '..', '..');
const PLANS_DIR = path.join(ROOT, 'plans');

function result(ok, data, meta = {}) { return { ok, ...(ok ? { result: data } : { error: data }), ...meta }; }

function run(cmd, cwd, timeoutMs = 60000) {
  return new Promise((resolve) => {
    exec(cmd, { cwd, timeout: timeoutMs, maxBuffer: 4 * 1024 * 1024, env: { ...process.env, FORCE_COLOR: '0' } }, (err, stdout, stderr) => {
      if (err) return resolve({ ok: false, code: err.code, stdout: String(stdout || '').slice(0, 4000), stderr: String(stderr || '').slice(0, 4000) });
      resolve({ ok: true, stdout: String(stdout || '').slice(0, 4000), stderr: String(stderr || '').slice(0, 2000) });
    });
  });
}

const plan = {
  definition: {
    name: 'forge.plan',
    description: 'Write an architecture/implementation brief for a change. Saves to superagi/plans/.',
    category: 'forge',
    schema: {
      type: 'object', required: ['title', 'steps'],
      properties: {
        title: { type: 'string' },
        goal: { type: 'string' },
        steps: { type: 'array', items: { type: 'string' } },
        files: { type: 'array', items: { type: 'string' }, description: 'files expected to change' },
        risks: { type: 'array', items: { type: 'string' } },
      },
    },
  },
  async run({ title, goal = '', steps, files = [], risks = [] }, _ctx) {
    await fsp.mkdir(PLANS_DIR, { recursive: true });
    const slug = title.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 60) || 'plan';
    const file = path.join(PLANS_DIR, `${slug}.md`);
    const md = [
      `# ${title}`, '',
      goal ? `**Goal:** ${goal}` : null,
      '## Steps',
      ...steps.map((s, i) => `${i + 1}. ${s}`), '',
      files.length ? `## Files\n${files.map((f) => `- \`${f}\``).join('\n')}` : null,
      risks.length ? `## Risks\n${risks.map((r) => `- ${r}`).join('\n')}` : null,
    ].filter(Boolean).join('\n');
    await fsp.writeFile(file, md, 'utf8');
    return result(true, { plan: file, title });
  },
};

const scaffold = {
  definition: {
    name: 'forge.scaffold',
    description: 'Create multiple files at once from an inline {path: content} map. Parent dirs are created.',
    category: 'forge', dangerous: true,
    schema: {
      type: 'object', required: ['files'],
      properties: {
        files: { type: 'object', additionalProperties: { type: 'string' }, description: 'map of relative path -> file content' },
        overwrite: { type: 'boolean', default: false },
      },
    },
  },
  async run({ files, overwrite = false }, { config }) {
    const root = config.runtime.cwd;
    const created = []; const skipped = [];
    for (const [rel, content] of Object.entries(files)) {
      const abs = path.resolve(root, rel);
      if (!abs.startsWith(root)) return result(false, `refusing to write outside workspace: ${rel}`);
      if (!overwrite && fs.existsSync(abs)) { skipped.push(rel); continue; }
      await fsp.mkdir(path.dirname(abs), { recursive: true });
      await fsp.writeFile(abs, content, 'utf8');
      created.push(rel);
    }
    return result(true, { created, skipped });
  },
};

const lint = {
  definition: {
    name: 'forge.lint',
    description: 'Best-effort lint: node --check for .js files, JSON.parse for .json. Targets a path or the whole workspace.',
    category: 'forge',
    schema: { type: 'object', properties: { path: { type: 'string', default: '.' } } },
  },
  async run({ path: p = '.' }, { config }) {
    const root = config.runtime.cwd;
    const target = path.resolve(root, p);
    const findings = [];
    const skip = new Set(['.git', 'node_modules', 'dist', 'build', '.next', '.venv', '__pycache__']);
    async function walk(dir) {
      let entries; try { entries = await fsp.readdir(dir, { withFileTypes: true }); } catch { return; }
      for (const e of entries) {
        if (skip.has(e.name)) continue;
        const full = path.join(dir, e.name);
        if (e.isDirectory()) { await walk(full); continue; }
        if (e.name.endsWith('.json')) {
          try { JSON.parse(await fsp.readFile(full, 'utf8')); } catch (err) { findings.push({ file: path.relative(root, full), issue: 'invalid JSON: ' + err.message }); }
        } else if (e.name.endsWith('.js')) {
          const r = await run(`node --check "${full}"`, root, 15000);
          if (!r.ok) findings.push({ file: path.relative(root, full), issue: (r.stderr || r.stdout || 'syntax error').slice(0, 300) });
        }
      }
    }
    const stat = await fsp.stat(target);
    if (stat.isDirectory()) await walk(target);
    else if (target.endsWith('.js')) {
      const r = await run(`node --check "${target}"`, root, 15000);
      if (!r.ok) findings.push({ file: path.relative(root, target), issue: r.stderr || r.stdout });
    }
    return result(true, { findings, ok: findings.length === 0 });
  },
};

const test = {
  definition: {
    name: 'forge.test',
    description: 'Run the workspace test suite (npm test) if a package.json exists.',
    category: 'forge',
    schema: { type: 'object', properties: { command: { type: 'string', description: 'override test command' } } },
  },
  async run({ command } = {}, { config }) {
    const root = config.runtime.cwd;
    const pkgPath = path.join(root, 'package.json');
    if (!fs.existsSync(pkgPath)) return result(true, { ran: false, reason: 'no package.json in workspace' });
    let pkg; try { pkg = JSON.parse(await fsp.readFile(pkgPath, 'utf8')); } catch (e) { return result(false, 'invalid package.json: ' + e.message); }
    const cmd = command || (pkg.scripts && pkg.scripts.test);
    if (!cmd) return result(true, { ran: false, reason: 'no "test" script in package.json' });
    const r = await run(cmd, root, 120000);
    return result(r.ok, { ran: true, command: cmd, ...r });
  },
};

const audit = {
  definition: {
    name: 'forge.audit',
    description: 'Security audit: scan for obvious secret patterns and dangerous shell snippets in tracked-ish files.',
    category: 'forge',
    schema: { type: 'object', properties: { path: { type: 'string', default: '.' } } },
  },
  async run({ path: p = '.' }, { config }) {
    const root = config.runtime.cwd;
    const target = path.resolve(root, p);
    const patterns = [
      { name: 'aws-access-key', re: /AKIA[0-9A-Z]{16}/ },
      { name: 'private-key-block', re: /-----BEGIN (RSA|EC|OPENSSH|DSA) PRIVATE KEY-----/ },
      { name: 'github-token', re: /ghp_[A-Za-z0-9]{20,}/ },
      { name: 'slack-token', re: /xox[abp]-[A-Za-z0-9-]{10,}/ },
      { name: 'curl-pipe-sh', re: /curl[^|\n]*\|\s*(sudo\s+)?(sh|bash|zsh)/i },
      { name: 'wget-pipe-sh', re: /wget[^|\n]*\|\s*(sudo\s+)?(sh|bash|zsh)/i },
      { name: 'eval-remote', re: /eval\s*\(\s*(atob|Buffer)/i },
    ];
    const findings = [];
    const skip = new Set(['.git', 'node_modules', 'dist', 'build', '.next', '.venv', '__pycache__', 'logs', 'state']);
    async function walk(dir) {
      let entries; try { entries = await fsp.readdir(dir, { withFileTypes: true }); } catch { return; }
      for (const e of entries) {
        if (skip.has(e.name)) continue;
        const full = path.join(dir, e.name);
        if (e.isDirectory()) { await walk(full); continue; }
        let content; try { content = await fsp.readFile(full, 'utf8'); } catch { continue; }
        if (content.indexOf('\u0000') >= 0) continue;
        const lines = content.split(/\r?\n/);
        for (let i = 0; i < lines.length; i++) {
          for (const pat of patterns) {
            if (pat.re.test(lines[i])) findings.push({ file: path.relative(root, full), line: i + 1, rule: pat.name, sample: lines[i].slice(0, 120) });
          }
        }
      }
    }
    const stat = await fsp.stat(target);
    if (stat.isDirectory()) await walk(target);
    else {
      const content = await fsp.readFile(target, 'utf8');
      content.split(/\r?\n/).forEach((ln, i) => patterns.forEach((pat) => { if (pat.re.test(ln)) findings.push({ file: path.relative(root, target), line: i + 1, rule: pat.name, sample: ln.slice(0, 120) }); }));
    }
    return result(true, { findings, count: findings.length });
  },
};

module.exports = {
  name: 'forge',
  persona: 'cogpt',
  superPower: 'Forge',
  description: 'Plan, scaffold, lint, test and audit changes as the agentic engineer.',
  tools: [plan, scaffold, lint, test, audit],
};
