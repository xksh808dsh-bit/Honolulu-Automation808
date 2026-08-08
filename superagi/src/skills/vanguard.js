'use strict';
/**
 * VANGUARD — Viktor808's super power.
 * Safe deploy, release, rollback, localhost recon and hardening.
 *
 *   vanguard.deploy     run a deploy command inside the workspace (dry-run by default)
 *   vanguard.release    create a git tag + changelog entry for the next version
 *   vanguard.rollback   `git revert` the most recent commit on the current branch
 *   vanguard.portscan   TCP-connect scan of localhost ports 1-1024 (no external hosts)
 *   vanguard.loadtest   hammer a localhost URL with N sequential requests, report stats
 *   vanguard.headers    fetch a URL and report its security headers
 *
 * All probes are scoped to 127.0.0.1/localhost unless an explicit allowlist entry
 * is present in config.security.scanAllowlist.
 */
const net = require('net');
const http = require('http');
const https = require('https');
const { URL } = require('url');
const { exec } = require('child_process');
const fsp = require('fs/promises');
const fs = require('fs');
const path = require('path');

function result(ok, data, meta = {}) { return { ok, ...(ok ? { result: data } : { error: data }), ...meta }; }

function shell(cmd, cwd, timeoutMs = 120000) {
  return new Promise((resolve) => {
    exec(cmd, { cwd, timeout: timeoutMs, maxBuffer: 4 * 1024 * 1024, env: { ...process.env, FORCE_COLOR: '0' } }, (err, stdout, stderr) => {
      resolve({ ok: !err, code: err && err.code, stdout: String(stdout || '').slice(0, 4000), stderr: String(stderr || '').slice(0, 2000) });
    });
  });
}

function isLocal(urlOrHost) {
  if (/^127\./.test(urlOrHost)) return true;
  if (/^localhost(:|\/|$)/i.test(urlOrHost)) return true;
  if (/^0\.0\.0\.0(:|\/|$)/.test(urlOrHost)) return true;
  try {
    const u = new URL(urlOrHost);
    return u.hostname === 'localhost' || u.hostname === '127.0.0.1' || u.hostname === '0.0.0.0' || /^127\./.test(u.hostname);
  } catch { return false; }
}

function checkHostAllowed(target, config) {
  if (isLocal(target)) return true;
  const allow = (config.security && config.security.scanAllowlist) || [];
  return allow.some((h) => target === h || target.startsWith(h + '/') || target.endsWith('.' + h));
}

const deploy = {
  definition: {
    name: 'vanguard.deploy',
    description: 'Run a deploy command. Defaults to dry-run; pass confirm:true to actually execute.',
    category: 'vanguard', dangerous: true,
    schema: {
      type: 'object', required: ['command'],
      properties: {
        command: { type: 'string', description: 'deploy command, e.g. "npm run build && node server.js"' },
        confirm: { type: 'boolean', default: false },
      },
    },
  },
  async run({ command, confirm = false }, { config }) {
    if (!confirm) return result(true, { dryRun: true, wouldRun: command, cwd: config.runtime.cwd });
    const r = await shell(command, config.runtime.cwd, 180000);
    return result(r.ok, { ran: command, ...r });
  },
};

const release = {
  definition: {
    name: 'vanguard.release',
    description: 'Cut a release: compute the next semver tag, write a changelog section, and (with confirm) tag git.',
    category: 'vanguard', dangerous: true,
    schema: {
      type: 'object',
      properties: {
        level: { type: 'string', enum: ['patch', 'minor', 'major'], default: 'patch' },
        confirm: { type: 'boolean', default: false },
        notes: { type: 'string' },
      },
    },
  },
  async run({ level = 'patch', confirm = false, notes = '' }, { config }) {
    const cwd = config.runtime.cwd;
    const desc = await shell('git describe --tags --abbrev=0 2>/dev/null || echo v0.0.0', cwd);
    const last = (desc.stdout || 'v0.0.0').trim();
    const [maj, min, pat] = last.replace(/^v/, '').split('.').map((n) => parseInt(n, 10) || 0);
    let next;
    if (level === 'major') next = `v${maj + 1}.0.0`;
    else if (level === 'minor') next = `v${maj}.${min + 1}.0`;
    else next = `v${maj}.${min}.${pat + 1}`;
    const log = await shell('git log --pretty=format:"- %s" ' + last + '..HEAD', cwd);
    const section = `\n## ${next} — ${new Date().toISOString().slice(0, 10)}\n${notes ? notes + '\n' : ''}${log.stdout || '- (no commits since ' + last + ')'}\n`;
    const changelog = path.join(cwd, 'CHANGELOG.md');
    if (confirm) {
      let existing = '';
      try { existing = await fsp.readFile(changelog, 'utf8'); } catch {}
      await fsp.writeFile(changelog, '# Changelog\n' + section + '\n' + existing.replace(/^# Changelog\s*/i, ''), 'utf8');
      await shell(`git add CHANGELOG.md && git commit -m "chore: release ${next}" || true`, cwd);
      const tag = await shell(`git tag -a ${next} -m "Release ${next}"`, cwd);
      return result(tag.ok, { released: next, changelog, ...tag });
    }
    return result(true, { dryRun: true, next, previous: last, changelogPreview: section });
  },
};

const rollback = {
  definition: {
    name: 'vanguard.rollback',
    description: 'Revert the most recent commit on the current branch. Defaults to dry-run.',
    category: 'vanguard', dangerous: true,
    schema: { type: 'object', properties: { confirm: { type: 'boolean', default: false } } },
  },
  async run({ confirm = false }, { config }) {
    const cwd = config.runtime.cwd;
    const head = await shell('git rev-parse --short HEAD', cwd);
    if (!confirm) return result(true, { dryRun: true, wouldRevert: (head.stdout || '').trim() });
    const r = await shell('git revert --no-edit HEAD', cwd);
    return result(r.ok, { reverted: (head.stdout || '').trim(), ...r });
  },
};

const portscan = {
  definition: {
    name: 'vanguard.portscan',
    description: 'TCP-connect scan of localhost (127.0.0.1). Scans ports 1-1024 by default. Localhost only.',
    category: 'vanguard',
    schema: {
      type: 'object',
      properties: {
        host: { type: 'string', default: '127.0.0.1' },
        start: { type: 'integer', minimum: 1, maximum: 65535, default: 1 },
        end: { type: 'integer', minimum: 1, maximum: 65535, default: 1024 },
        timeoutMs: { type: 'integer', default: 200 },
      },
    },
  },
  async run({ host = '127.0.0.1', start = 1, end = 1024, timeoutMs = 200 }, { config }) {
    if (!checkHostAllowed(host, config)) return result(false, 'Refusing to scan non-localhost host. Add it to config.security.scanAllowlist.');
    if (end < start) return result(false, 'end must be >= start');
    if (end - start > 2000) return result(false, 'range too large (max 2000 ports per call)');
    const open = [];
    const check = (port) => new Promise((resolve) => {
      const s = new net.Socket();
      s.setTimeout(timeoutMs);
      s.once('connect', () => { s.destroy(); resolve(port); });
      s.once('error', () => { s.destroy(); resolve(null); });
      s.once('timeout', () => { s.destroy(); resolve(null); });
      s.connect(port, host);
    });
    // Batch in groups of 64 to keep it quick.
    for (let i = start; i <= end; i += 64) {
      const slice = [];
      for (let p = i; p < i + 64 && p <= end; p++) slice.push(p);
      const res = await Promise.all(slice.map(check));
      for (const p of res) if (p) open.push(p);
    }
    return result(true, { host, scanned: end - start + 1, open });
  },
};

const loadtest = {
  definition: {
    name: 'vanguard.loadtest',
    description: 'Sequential load test against a localhost URL. Reports status codes, latency p50/p95, errors.',
    category: 'vanguard',
    schema: {
      type: 'object', required: ['url'],
      properties: {
        url: { type: 'string' },
        requests: { type: 'integer', minimum: 1, maximum: 500, default: 50 },
        concurrency: { type: 'integer', minimum: 1, maximum: 20, default: 4 },
      },
    },
  },
  async run({ url, requests = 50, concurrency = 4 }, { config }) {
    if (!checkHostAllowed(url, config)) return result(false, 'Load test target must be localhost or on the scan allowlist.');
    let parsed; try { parsed = new URL(url); } catch (e) { return result(false, 'invalid URL'); }
    const lib = parsed.protocol === 'http:' ? http : https;
    const one = () => new Promise((resolve) => {
      const t0 = process.hrtime.bigint();
      const req = lib.request(url, { method: 'GET', timeout: 10000 }, (res) => {
        res.resume();
        res.on('end', () => {
          const ms = Number(process.hrtime.bigint() - t0) / 1e6;
          resolve({ status: res.statusCode, ms });
        });
      });
      req.on('error', (e) => resolve({ error: e.message }));
      req.on('timeout', () => req.destroy(new Error('timeout')));
      req.end();
    });
    const results = [];
    let cursor = 0;
    async function worker() {
      while (cursor < requests) { const i = cursor++; results.push(await one()); }
    }
    await Promise.all(Array.from({ length: concurrency }, worker));
    const oks = results.filter((r) => r.status && r.status < 400);
    const lat = oks.map((r) => r.ms).sort((a, b) => a - b);
    const p = (q) => lat.length ? lat[Math.min(lat.length - 1, Math.floor(lat.length * q))] : 0;
    const codes = {};
    for (const r of results) { const k = r.status || ('ERR:' + r.error); codes[k] = (codes[k] || 0) + 1; }
    return result(true, {
      url, requests, concurrency,
      success: oks.length, failed: results.length - oks.length,
      statusCodes: codes,
      latencyMs: { min: lat[0] || 0, p50: p(0.5), p95: p(0.95), max: lat[lat.length - 1] || 0, avg: lat.length ? Math.round(lat.reduce((a, b) => a + b, 0) / lat.length) : 0 },
    });
  },
};

const headers = {
  definition: {
    name: 'vanguard.headers',
    description: 'Fetch a URL and report security-relevant response headers (CSP, HSTS, X-Frame-Options, etc.).',
    category: 'vanguard',
    schema: { type: 'object', required: ['url'], properties: { url: { type: 'string' } } },
  },
  async run({ url }) {
    let parsed; try { parsed = new URL(url); } catch (e) { return result(false, 'invalid URL'); }
    const lib = parsed.protocol === 'http:' ? http : https;
    const r = await new Promise((resolve) => {
      const req = lib.request(url, { method: 'GET', timeout: 10000 }, (res) => {
        res.resume();
        const interesting = [
          'content-security-policy', 'strict-transport-security', 'x-frame-options',
          'x-content-type-options', 'referrer-policy', 'permissions-policy',
          'access-control-allow-origin', 'set-cookie', 'server', 'x-powered-by',
        ];
        const out = {};
        for (const h of interesting) if (res.headers[h]) out[h] = String(res.headers[h]).slice(0, 300);
        resolve({ ok: true, statusCode: res.statusCode, headers: out, allHeaders: res.headers });
      });
      req.on('error', (e) => resolve({ ok: false, error: e.message }));
      req.on('timeout', () => req.destroy(new Error('timeout')));
      req.end();
    });
    return result(r.ok, r);
  },
};

module.exports = {
  name: 'vanguard',
  persona: 'viktor',
  superPower: 'Vanguard',
  description: 'Safe deploy, release, rollback, localhost recon, load tests and security headers.',
  tools: [deploy, release, rollback, portscan, loadtest, headers],
};
