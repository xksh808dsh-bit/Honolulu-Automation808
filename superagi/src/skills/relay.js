'use strict';
/**
 * RELAY — Hermes808's super power.
 * Messaging, integrations, feeds, notifications, scheduling.
 *
 *   relay.notify      send a desktop notification (macOS/linux/windows best-effort)
 *   relay.webhook     POST a JSON payload to an arbitrary URL
 *   relay.feed        fetch and parse an RSS/Atom feed (regex-based, no deps)
 *   relay.broadcast   POST an event to ALL registered bridge endpoints
 *   relay.schedule    schedule a shell command to run after N seconds (in-memory,
 *                     survives only while the daemon is up; persisted to jobs.json)
 */
const fsp = require('fs/promises');
const fs = require('fs');
const path = require('path');
const http = require('http');
const https = require('https');
const { URL } = require('url');
const { exec } = require('child_process');

const ROOT = path.resolve(__dirname, '..', '..');
const JOBS_FILE = path.join(ROOT, 'jobs.json');
const NOTES_FILE = path.join(ROOT, 'memory', 'relay.jsonl');

function result(ok, data, meta = {}) { return { ok, ...(ok ? { result: data } : { error: data }), ...meta }; }

function httpRequest(method, urlStr, body, headers = {}, timeoutMs = 10000) {
  return new Promise((resolve) => {
    let parsed; try { parsed = new URL(urlStr); } catch (e) { return resolve({ ok: false, error: 'invalid URL' }); }
    if (!/^https?:$/.test(parsed.protocol)) return resolve({ ok: false, error: 'only http/https' });
    const lib = parsed.protocol === 'http:' ? http : https;
    const data = body ? Buffer.from(typeof body === 'string' ? body : JSON.stringify(body)) : null;
    const req = lib.request(
      { method, hostname: parsed.hostname, port: parsed.port, path: parsed.pathname + parsed.search,
        headers: { ...(data ? { 'content-length': data.length } : {}), ...headers } },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => resolve({ ok: res.statusCode < 400, statusCode: res.statusCode, body: Buffer.concat(chunks).toString('utf8').slice(0, 4000) }));
      }
    );
    req.on('error', (e) => resolve({ ok: false, error: e.message }));
    req.setTimeout(timeoutMs, () => req.destroy(new Error('timeout')));
    if (data) req.write(data);
    req.end();
  });
}

function shell(cmd) {
  return new Promise((resolve) => exec(cmd, { timeout: 15000 }, (err, stdout, stderr) => resolve({ ok: !err, stdout: String(stdout || ''), stderr: String(stderr || '') })));
}

async function appendNote(entry) {
  await fsp.mkdir(path.dirname(NOTES_FILE), { recursive: true });
  await fsp.appendFile(NOTES_FILE, JSON.stringify({ ts: new Date().toISOString(), ...entry }) + '\n', 'utf8');
}

async function loadJobs() {
  try { return JSON.parse(await fsp.readFile(JOBS_FILE, 'utf8')); } catch { return { jobs: [] }; }
}
async function saveJobs(s) { await fsp.writeFile(JOBS_FILE, JSON.stringify(s, null, 2), 'utf8'); }

// in-memory timers; the server process owns them.
const timers = new Map();

const notify = {
  definition: {
    name: 'relay.notify',
    description: 'Send a desktop notification to the user (best-effort per OS).',
    category: 'relay', dangerous: true,
    schema: { type: 'object', required: ['message'], properties: { title: { type: 'string' }, message: { type: 'string' } } },
  },
  async run({ title = 'Hermes808', message }) {
    let cmd;
    if (process.platform === 'darwin') cmd = `osascript -e 'display notification ${JSON.stringify(message)} with title ${JSON.stringify(title)}'`;
    else if (process.platform === 'win32') cmd = `msg * "${title}: ${message.replace(/"/g, '')}"`;
    else cmd = `notify-send ${JSON.stringify(title)} ${JSON.stringify(message)}`;
    const r = await shell(cmd);
    await appendNote({ kind: 'notify', title, message });
    return result(r.ok, { notified: true, ...r });
  },
};

const webhook = {
  definition: {
    name: 'relay.webhook',
    description: 'POST a JSON payload to any http(s) URL.',
    category: 'relay', dangerous: true,
    schema: {
      type: 'object', required: ['url'],
      properties: { url: { type: 'string' }, payload: { type: 'object' }, bearer: { type: 'string' } },
    },
  },
  async run({ url, payload = {}, bearer }) {
    const headers = { 'content-type': 'application/json' };
    if (bearer) headers.authorization = 'Bearer ' + bearer;
    const r = await httpRequest('POST', url, payload, headers);
    await appendNote({ kind: 'webhook', url, ok: r.ok, statusCode: r.statusCode });
    return result(r.ok, { url, ...r });
  },
};

const feed = {
  definition: {
    name: 'relay.feed',
    description: 'Fetch and parse an RSS or Atom feed, returning latest items.',
    category: 'relay',
    schema: { type: 'object', required: ['url'], properties: { url: { type: 'string' }, limit: { type: 'integer', default: 10, minimum: 1, maximum: 50 } } },
  },
  async run({ url, limit = 10 }) {
    const r = await httpRequest('GET', url, null, { 'user-agent': 'hermes808/1.0' }, 20000);
    if (!r.ok) return result(false, r);
    const xml = r.body;
    const items = [];
    // RSS <item>
    const itemRe = /<item[\s>][\s\S]*?<\/item>/gi;
    let m; while ((m = itemRe.exec(xml)) && items.length < limit) {
      const block = m[0];
      const get = (tag) => { const mm = block.match(new RegExp(`<${tag}[^>]*>([\\s\\S]*?)</${tag}>`, 'i')); return mm ? mm[1].replace(/<!\[CDATA\[|\]\]>/g, '').trim() : ''; };
      items.push({ title: get('title'), link: get('link'), date: get('pubDate'), description: get('description').slice(0, 300) });
    }
    if (!items.length) {
      // Atom <entry>
      const entryRe = /<entry[\s>][\s\S]*?<\/entry>/gi;
      while ((m = entryRe.exec(xml)) && items.length < limit) {
        const block = m[0];
        const get = (tag) => { const mm = block.match(new RegExp(`<${tag}[^>]*>([\\s\\S]*?)</${tag}>`, 'i')); return mm ? mm[1].replace(/<!\[CDATA\[|\]\]>/g, '').trim() : ''; };
        const linkMm = block.match(/<link[^>]*href=["']([^"']+)["']/i);
        items.push({ title: get('title'), link: linkMm ? linkMm[1] : '', date: get('updated') || get('published'), summary: get('summary').slice(0, 300) });
      }
    }
    return result(true, { url, items });
  },
};

const broadcast = {
  definition: {
    name: 'relay.broadcast',
    description: 'Broadcast a JSON event to every endpoint registered in the bridge (local daemon state).',
    category: 'relay', dangerous: true,
    schema: { type: 'object', required: ['event'], properties: { event: { type: 'object' }, includeTypes: { type: 'array', items: { type: 'string' } } } },
  },
  async run({ event, includeTypes }) {
    // Reuse bridge state directly.
    const bridge = require('./bridge');
    const s = await bridge._state.load();
    const results = [];
    for (const ep of s.endpoints) {
      if (includeTypes && includeTypes.length && !includeTypes.includes(ep.type)) continue;
      const r = await httpRequest('POST', ep.url, { source: 'hermes808', ts: new Date().toISOString(), ...event }, ep.secret ? { authorization: 'Bearer ' + ep.secret } : {});
      results.push({ to: ep.name, ok: r.ok, statusCode: r.statusCode });
    }
    return result(true, { delivered: results.filter((r) => r.ok).length, results });
  },
};

const schedule = {
  definition: {
    name: 'relay.schedule',
    description: 'Schedule a shell command to run after N seconds while the daemon is alive.',
    category: 'relay', dangerous: true,
    schema: {
      type: 'object', required: ['command', 'seconds'],
      properties: { command: { type: 'string' }, seconds: { type: 'number', minimum: 1, maximum: 86400 }, label: { type: 'string' } },
    },
  },
  async run({ command, seconds, label = command }, _ctx) {
    const id = 'job_' + Math.random().toString(36).slice(2, 8);
    const runAt = Date.now() + seconds * 1000;
    const state = await loadJobs();
    state.jobs.push({ id, label, command, runAt, status: 'scheduled' });
    await saveJobs(state);
    const t = setTimeout(async () => {
      const r = await shell(command);
      const cur = await loadJobs();
      const j = cur.jobs.find((x) => x.id === id);
      if (j) { j.status = r.ok ? 'done' : 'failed'; j.result = { stdout: r.stdout.slice(0, 1000), stderr: r.stderr.slice(0, 1000) }; await saveJobs(cur); }
      timers.delete(id);
    }, seconds * 1000);
    if (t.unref) t.unref();
    timers.set(id, t);
    return result(true, { scheduled: id, runAt: new Date(runAt).toISOString(), label });
  },
};

module.exports = {
  name: 'relay',
  persona: 'hermes',
  superPower: 'Relay',
  description: 'Notifications, webhooks, RSS feeds, broadcast, and scheduled commands.',
  tools: [notify, webhook, feed, broadcast, schedule],
  _timers: timers,
};
