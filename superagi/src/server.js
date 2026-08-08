'use strict';
const http = require('http');
const { Agent } = require('./agent');
const { nowIso } = require('./util');

/**
 * Local HTTP bridge. Lets apps, browser extensions, and the CoGPT web chat
 * talk to the agent. Bound to 127.0.0.1 by default and optionally protected by
 * a bearer token from SUPERAGI_TOKEN.
 *
 * Routes:
 *   GET  /healthz                 -> { ok, persona, model }
 *   POST /v1/chat                 -> { message, persona?, stream? } runs agent loop
 *   GET  /v1/workflows            -> list workflows
 *   POST /v1/workflows/:name/run  -> run a workflow
 *   GET  /v1/session              -> current session info
 *   POST /v1/reset                -> reset conversation
 */

function readJson(req, limit = 1024 * 1024) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (c) => {
      size += c.length;
      if (size > limit) { reject(new Error('payload too large')); req.destroy(); return; }
      chunks.push(c);
    });
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      if (!raw) return resolve({});
      try { resolve(JSON.parse(raw)); } catch (e) { reject(new Error('invalid JSON: ' + e.message)); }
    });
    req.on('error', reject);
  });
}

function send(res, code, obj, headers = {}) {
  const body = JSON.stringify(obj);
  res.writeHead(code, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body), ...headers });
  res.end(body);
}

function setCors(res, config) {
  if (config.runtime.server.cors) {
    res.setHeader('access-control-allow-origin', '*');
    res.setHeader('access-control-allow-methods', 'GET,POST,OPTIONS');
    res.setHeader('access-control-allow-headers', 'content-type, authorization');
  }
}

function checkAuth(req, config) {
  const expected = process.env[config.runtime.server.authTokenEnv] || '';
  if (!expected) return true;
  const hdr = req.headers['authorization'] || '';
  return hdr === 'Bearer ' + expected;
}

async function startServer(config, { persona = 'superagi', host, port } = {}) {
  // By default the server auto-approves tool calls. Override by setting
  // SUPERAGI_APPROVE=1 to require approval via a follow-up /v1/approve call
  // (left as a hook for a UI approval flow).
  const requireApproval = process.env.SUPERAGI_APPROVE === '1';
  let pendingApproval = null;
  const approvals = new Map();

  const agents = {};
  const getAgent = (p) => {
    if (!agents[p]) {
      agents[p] = new Agent(config, {
        persona: p,
        approver: requireApproval
          ? (tool, input) => new Promise((resolve) => {
              const id = Math.random().toString(36).slice(2, 10);
              pendingApproval = { id, tool, input, resolve };
              approvals.set(id, pendingApproval);
              setTimeout(() => { if (approvals.has(id)) { approvals.delete(id); resolve(false); } }, 5 * 60 * 1000);
            })
          : async () => true,
      });
    }
    return agents[p];
  };

  const server = http.createServer(async (req, res) => {
    setCors(res, config);
    if (req.method === 'OPTIONS') { res.writeHead(204); res.end(); return; }
    if (!checkAuth(req, config)) return send(res, 401, { error: 'unauthorized' });

    const url = new URL(req.url, 'http://localhost');
    const route = `${req.method} ${url.pathname}`;

    try {
      if (route === 'GET /healthz') {
        return send(res, 200, { ok: true, persona, model: config.llm.model, time: nowIso() });
      }

      if (route === 'GET /v1/session') {
        const a = getAgent(persona);
        return send(res, 200, { sessionId: a.sessionId, messages: a.history.length, persona });
      }

      if (route === 'POST /v1/reset') {
        const a = getAgent(persona);
        a.reset();
        return send(res, 200, { ok: true, sessionId: a.sessionId });
      }

      if (route === 'GET /v1/workflows') {
        const a = getAgent(persona);
        return send(res, 200, { workflows: a.workflows.list() });
      }

      let wfMatch = url.pathname.match(/^\/v1\/workflows\/([^/]+)\/run$/);
      if (wfMatch && req.method === 'POST') {
        const a = getAgent(persona);
        const body = await readJson(req);
        const wf = await a.workflows.load(decodeURIComponent(wfMatch[1]));
        if (!wf) return send(res, 404, { error: 'workflow not found' });
        const results = await a.workflows.execute(wf, body.input || {});
        return send(res, 200, results);
      }

      if (route === 'GET /v1/approvals') {
        return send(res, 200, { pending: pendingApproval ? { id: pendingApproval.id, tool: pendingApproval.tool, input: pendingApproval.input } : null });
      }
      if (route === 'POST /v1/approvals') {
        const body = await readJson(req);
        const p = approvals.get(body.id);
        if (!p) return send(res, 404, { error: 'no such approval' });
        approvals.delete(body.id);
        p.resolve(!!body.approve);
        pendingApproval = null;
        return send(res, 200, { ok: true });
      }

      if (route === 'POST /v1/chat') {
        const body = await readJson(req);
        if (!body.message || typeof body.message !== 'string') return send(res, 400, { error: 'message required' });
        const usePersona = body.persona === 'cogpt' ? 'cogpt' : persona;
        const agent = getAgent(usePersona);

        if (body.stream) {
          res.writeHead(200, {
            'content-type': 'text/event-stream',
            'cache-control': 'no-cache',
            connection: 'keep-alive',
          });
          const write = (evt) => res.write(`data: ${JSON.stringify(evt)}\n\n`);
          agent.onEvent = (evt) => write(evt);
          try {
            const finalText = await agent.send(body.message);
            write({ type: 'done', text: finalText });
          } catch (e) {
            write({ type: 'error', message: e.message || String(e) });
          }
          res.end();
          return;
        }

        const events = [];
        agent.onEvent = (evt) => events.push(evt);
        const text = await agent.send(body.message);
        return send(res, 200, { ok: true, persona: usePersona, text, events });
      }

      return send(res, 404, { error: 'not found', route });
    } catch (e) {
      return send(res, 500, { error: e.message || String(e) });
    }
  });

  return new Promise((resolve) => {
    server.listen(port, host, () => {
      const actual = server.address();
      console.log(`\n[superagi] bridge online at http://${actual.address}:${actual.port}  (persona=${persona})`);
      console.log(`[superagi] POST /v1/chat  —  GET /healthz  —  GET /v1/workflows`);
      if (process.env[config.runtime.server.authTokenEnv]) {
        console.log('[superagi] bearer auth is ENABLED (SUPERAGI_TOKEN).');
      } else {
        console.log('[superagi] no auth token set — bind to 127.0.0.1 only, or set SUPERAGI_TOKEN.');
      }
      resolve(server);
    });
  });
}

module.exports = { startServer };
