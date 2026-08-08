'use strict';
/**
 * BRIDGE — SuperAGI's super power.
 * The agent lives between apps and terminal: register app endpoints, emit
 * events to them, inspect/control the local daemon, and see what's live.
 *
 * State is stored in superagi/state/bridge.json so it survives restarts.
 */
const fs = require('fs');
const fsp = require('fs/promises');
const path = require('path');
const http = require('http');
const https = require('https');
const { URL } = require('url');

const STATE_DIR = path.resolve(__dirname, '..', '..', 'state');
const STATE_FILE = path.join(STATE_DIR, 'bridge.json');

function emptyState() {
  return { endpoints: [], events: [], daemon: { startedAt: null, port: null, persona: null } };
}
async function loadState() {
  await fsp.mkdir(STATE_DIR, { recursive: true });
  try {
    const raw = await fsp.readFile(STATE_FILE, 'utf8');
    return { ...emptyState(), ...JSON.parse(raw) };
  } catch { return emptyState(); }
}
async function saveState(s) {
  await fsp.mkdir(STATE_DIR, { recursive: true });
  await fsp.writeFile(STATE_FILE, JSON.stringify(s, null, 2), 'utf8');
}

function result(ok, data, meta = {}) {
  return { ok, ...(ok ? { result: data } : { error: data }), ...meta };
}

function postJson(urlStr, body, timeoutMs = 8000) {
  return new Promise((resolve) => {
    let parsed;
    try { parsed = new URL(urlStr); } catch (e) { return resolve({ ok: false, error: 'invalid URL' }); }
    if (!/^https?:$/.test(parsed.protocol)) return resolve({ ok: false, error: 'only http/https' });
    const lib = parsed.protocol === 'http:' ? http : https;
    const data = Buffer.from(JSON.stringify(body || {}));
    const req = lib.request(
      { method: 'POST', hostname: parsed.hostname, port: parsed.port, path: parsed.pathname + parsed.search,
        headers: { 'content-type': 'application/json', 'content-length': data.length } },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => resolve({ ok: res.statusCode < 400, statusCode: res.statusCode, body: Buffer.concat(chunks).toString('utf8').slice(0, 2000) }));
      }
    );
    req.on('error', (e) => resolve({ ok: false, error: e.message }));
    req.setTimeout(timeoutMs, () => req.destroy(new Error('timeout')));
    req.write(data); req.end();
  });
}

const endpoints = {
  definition: {
    name: 'bridge.endpoints',
    description: 'List app endpoints registered with the SuperAGI bridge.',
    category: 'bridge',
    schema: { type: 'object', properties: {} },
  },
  async run(_i, _ctx) {
    const s = await loadState();
    return result(true, { endpoints: s.endpoints });
  },
};

const register = {
  definition: {
    name: 'bridge.register',
    description: 'Register an app/service endpoint so other agents can reach it. type can be webhook, app, daemon, or feed.',
    category: 'bridge',
    dangerous: true,
    schema: {
      type: 'object', required: ['name', 'url'],
      properties: {
        name: { type: 'string' }, url: { type: 'string' },
        type: { type: 'string', enum: ['webhook', 'app', 'daemon', 'feed'], default: 'app' },
        secret: { type: 'string', description: 'optional bearer token or secret' },
      },
    },
  },
  async run({ name, url, type = 'app', secret }, _ctx) {
    const s = await loadState();
    const idx = s.endpoints.findIndex((e) => e.name === name);
    const entry = { name, url, type, secret: secret ? '***set***' : undefined, registeredAt: new Date().toISOString() };
    if (idx >= 0) s.endpoints[idx] = { ...s.endpoints[idx], ...entry }; else s.endpoints.push(entry);
    await saveState(s);
    return result(true, { registered: name, url, type });
  },
};

const emit = {
  definition: {
    name: 'bridge.emit',
    description: 'Emit a JSON event to a registered app endpoint by name.',
    category: 'bridge',
    schema: {
      type: 'object', required: ['name', 'event'],
      properties: { name: { type: 'string' }, event: { type: 'object' } },
    },
  },
  async run({ name, event }, _ctx) {
    const s = await loadState();
    const ep = s.endpoints.find((e) => e.name === name);
    if (!ep) return result(false, `no endpoint named "${name}". Register it with bridge.register.`);
    const headers = {};
    if (ep.secret) headers.authorization = 'Bearer ' + ep.secret;
    const res = await postJson(ep.url, { source: 'superagi', ts: new Date().toISOString(), ...event });
    s.events.unshift({ to: name, ok: res.ok, ts: new Date().toISOString(), statusCode: res.statusCode });
    s.events = s.events.slice(0, 50);
    await saveState(s);
    return result(res.ok, { to: name, ...res });
  },
};

const daemon = {
  definition: {
    name: 'bridge.daemon',
    description: 'Check whether the SuperAGI bridge daemon is reachable at a URL, or report the local daemon state.',
    category: 'bridge',
    schema: {
      type: 'object',
      properties: { url: { type: 'string', description: 'optional daemon base url to ping; defaults to local state' } },
    },
  },
  async run({ url } = {}, _ctx) {
    const s = await loadState();
    if (!url && s.daemon && s.daemon.port) {
      url = `http://127.0.0.1:${s.daemon.port}/healthz`;
    }
    if (!url) return result(true, { reachable: false, note: 'no daemon url known; run `superagi serve` to start one.', local: s.daemon });
    const r = await postJson(url, { ping: true });
    return result(true, { reachable: r.ok, url, statusCode: r.statusCode, body: r.body });
  },
};

module.exports = {
  name: 'bridge',
  persona: 'superagi',
  superPower: 'Bridge',
  description: 'Live between apps and terminal: register endpoints, emit events, inspect the daemon.',
  tools: [endpoints, register, emit, daemon],
  // exposed for the server to record its own start
  _state: { load: loadState, save: saveState, STATE_FILE },
};
