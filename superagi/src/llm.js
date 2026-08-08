'use strict';
const fs = require('fs');
const https = require('https');
const http = require('http');
const { URL } = require('url');
const { maskSecrets, truncate } = require('./util');

/**
 * Minimal OpenAI-compatible chat completions client (no npm deps).
 * Supports:
 *   - bearer token from an env var
 *   - streaming SSE parsing
 *   - function-calling via the "tools" schema
 * If no key/base is configured, it falls back to a local rule-based response
 * that still emits valid tool blocks, so the CLI and daemon are testable offline.
 */

function buildToolSchemas(toolDefs) {
  return toolDefs.map((t) => ({
    type: 'function',
    function: {
      name: t.name,
      description: t.description,
      parameters: t.schema || { type: 'object', properties: {} },
    },
  }));
}

function httpRequest(urlStr, { method = 'GET', headers = {}, body, stream = false, timeoutMs = 60000 }) {
  return new Promise((resolve, reject) => {
    let parsed;
    try { parsed = new URL(urlStr); } catch (e) { return reject(e); }
    const lib = parsed.protocol === 'http:' ? http : https;
    const req = lib.request(
      {
        method,
        hostname: parsed.hostname,
        port: parsed.port || (parsed.protocol === 'http:' ? 80 : 443),
        path: parsed.pathname + parsed.search,
        headers,
      },
      (res) => {
        if (stream) return resolve(res);
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          const buf = Buffer.concat(chunks);
          resolve({ statusCode: res.statusCode, headers: res.headers, body: buf.toString('utf8') });
        });
        res.on('error', reject);
      }
    );
    req.on('error', reject);
    req.setTimeout(timeoutMs, () => req.destroy(new Error(`LLM request timed out after ${timeoutMs}ms`)));
    if (body) req.write(Buffer.isBuffer(body) ? body : Buffer.from(body));
    req.end();
  });
}

function parseToolBlock(text) {
  if (!text) return null;
  const m = text.match(/```tool\s*([\s\S]*?)```/i);
  if (!m) return null;
  const raw = m[1].trim();
  try {
    const obj = JSON.parse(raw);
    if (obj && typeof obj.name === 'string' && obj.input && typeof obj.input === 'object') {
      return { name: obj.name, input: obj.input };
    }
  } catch (_) {}
  return null;
}

/**
 * Heuristic offline fallback used when there's no API key. It pattern-matches
 * the user's request to a sensible first tool call so the agent still acts.
 */
function summarizeToolResult(role, content) {
  try {
    const parsed = JSON.parse(content);
    if (!parsed) return 'Done.';
    if (parsed.ok === false) return `That failed: ${parsed.error && (parsed.error.message || JSON.stringify(parsed.error)).slice ? String(parsed.error.message || parsed.error).slice(0, 500) : 'unknown error'}`;
    const r = parsed.result;
    if (Array.isArray(r)) return `Done — returned ${r.length} item(s).`;
    if (r && typeof r === 'object') {
      if (Array.isArray(r.matches)) return `Found ${r.matches.length} match${r.matches.length === 1 ? '' : 'es'}.`;
      if (Array.isArray(r.workflows)) return `Found ${r.workflows.length} workflow(s): ${r.workflows.map((w) => w.name).join(', ')}.`;
      if (Array.isArray(r.children) || Array.isArray(r)) return 'Listed the directory contents.';
      if (r.stdout != null) return 'Command output:\n```\n' + String(r.stdout).slice(0, 1500) + '\n```';
      if (r.content != null) return 'File contents:\n```\n' + String(r.content).slice(0, 1500) + '\n```';
      if (r.summary) return r.summary;
      return 'Done: `' + JSON.stringify(r).slice(0, 600) + '`';
    }
    return 'Done: ' + String(r).slice(0, 600);
  } catch {
    return 'Done.';
  }
}

function localFallbackResponse(messages, tools) {
  // If the last message is a tool result, summarize it instead of calling
  // another tool — this prevents loops in offline mode.
  const last = messages[messages.length - 1];
  if (last && last.role === 'tool') {
    return { role: 'assistant', content: summarizeToolResult(last.role, last.content) };
  }
  const lastUser = [...messages].reverse().find((m) => m.role === 'user');
  const text = (lastUser && lastUser.content || '').toString();
  const toolByName = Object.fromEntries(tools.map((t) => [t.function.name, t]));
  const has = (n) => !!toolByName[n];
  const pick = (name, input) => ({ role: 'assistant', content: '```tool\n' + JSON.stringify({ name, input }, null, 2) + '\n```', tool_calls: [{ function: { name, arguments: JSON.stringify(input) } }] });
  const lower = text.toLowerCase();
  const match = (re) => { const m = text.match(re); return m ? m[1] : null; };

  if (/^(hi|hello|hey|help|what can you do)/i.test(text.trim())) {
    const have = tools.map((t) => '`' + t.function.name + '`').join(', ');
    return { role: 'assistant', content: "Hi. I can operate the local machine through these tools: " + have + ". Try 'list files', 'git status', or ask me to run a workflow." };
  }

  // ---------- persona super-power patterns FIRST so they win over generic verbs
  const personaPick =
    matchPersonaSuperPower(text, lower, has, pick, match);
  if (personaPick) return personaPick;

  // ---------- generic core patterns ----------
  if (/\b(list|show|ls|tree)\b/.test(lower) && has('fs.list')) {
    const depthMatch = text.match(/depth\s+(\d)/i);
    const p = match(/(?:in|under|at)\s+["'`]?([^\s"'`]+)["'`]?/) || '.';
    return pick('fs.list', { path: p, depth: depthMatch ? parseInt(depthMatch[1], 10) : 1 });
  }
  if (/\b(read|cat|show me|open)\b/.test(lower) && has('fs.read')) {
    const p = match(/(?:read|cat|show(?: me)?|open)\s+["'`]?([^\s"'`]+)["'`]?/);
    if (p) return pick('fs.read', { path: p });
  }
  if (/\b(write|create|save)\b.*\bfile\b/.test(lower) && has('fs.write')) {
    const p = match(/(?:to|in(?:to)?)\s+["'`]?([^\s"'`]+\.\w+)["'`]?/);
    if (p) return pick('fs.write', { path: p, content: '// TODO: content from user\n' });
  }
  // "web search for X" must NOT be treated as file search
  if (/\b(grep|find|search for|where is)\b/.test(lower) && has('fs.search')) {
    const q = match(/(?:grep|find|search(?:ing)? for|where is)\s+["'`]?([^\s"'`]+)["'`]?/) || text;
    return pick('fs.search', { query: q, path: '.' });
  }
  if (/\bgit\s+status\b/.test(lower) && has('git.status')) return pick('git.status', {});
  if (/\bgit\s+diff\b/.test(lower) && has('git.diff')) return pick('git.diff', { staged: /staged|cached/.test(lower) });
  if (/\b(run|execute|shell|terminal|command)\b/.test(lower) && has('shell.exec')) {
    const c = match(/(?:run|execute|shell|terminal|command)[:\s]+(.+)/i);
    return pick('shell.exec', { command: (c || 'pwd').trim() });
  }
  if (/\b(remember|note|save that)\b/.test(lower) && has('memory.remember')) return pick('memory.remember', { fact: text });
  if (/\b(recall|what do you remember|notes)\b/.test(lower) && has('memory.recall')) return pick('memory.recall', { query: match(/about\s+(.+)/i) || '' });
  if (/\b(list\s+)?workflows\b/.test(lower) && has('workflow.list')) return pick('workflow.list', {});
  if (/\b(workflow|automate|run flow)\b/.test(lower) && has('workflow.run')) {
    const wf = match(/workflow\s+["'`]?([\w-]+)/i) || 'health-check';
    return pick('workflow.run', { name: wf });
  }
  if (/\b(fetch|open|curl)\s+https?:\/\//i.test(text) && has('network.fetch')) {
    const u = match(/(https?:\/\/\S+)/);
    return pick('network.fetch', { url: u });
  }

  return { role: 'assistant', content: "I can help with files, shell, git, search, workflows, and each agent's super power. Try 'list files', 'git status', 'lint the workspace', 'scan ports', 'web search for ...', or 'run the health-check workflow'." };
}

function matchPersonaSuperPower(text, lower, has, pick, match) {
  // SuperAGI Bridge
  if (has('bridge.endpoints') && /\b(bridge|endpoint|apps?\s+registered)\b/.test(lower) && /\b(list|show|what|registered|endpoints?)\b/.test(lower)) return pick('bridge.endpoints', {});
  if (has('bridge.register') && /\b(register|connect)\b/.test(lower) && /\b(app|endpoint|webhook)\b/.test(lower)) {
    const url = match(/(https?:\/\/\S+)/);
    const name = match(/(?:as|named?)\s+["'`]?([\w-]+)/i) || 'app';
    return pick('bridge.register', { name, url: url || 'http://localhost:3000', type: 'app' });
  }
  if (has('bridge.daemon') && /\b(daemon|bridge\s+(status|up|online|running))\b/.test(lower)) return pick('bridge.daemon', {});

  // CoGPT Forge
  if (has('forge.plan') && /\b(plan|design|architect|propose)\b/.test(lower)) return pick('forge.plan', { title: text.slice(0, 60), steps: ['Orient', 'Build', 'Verify', 'Secure'] });
  if (has('forge.lint') && /\b(lint|syntax\s+check)\b/.test(lower)) return pick('forge.lint', { path: '.' });
  if (has('forge.test') && /\b(run\s+tests?|tests?\s+now|npm\s+test)\b/.test(lower)) return pick('forge.test', {});
  if (has('forge.audit') && /\b(security\s+audit|audit\s+secrets?|secret\s+scan)\b/.test(lower)) return pick('forge.audit', { path: '.' });

  // Hermes Relay
  if (has('relay.notify') && /\b(notify|send\s+notification|alert|ping\s+me|tell\s+me)\b/.test(lower)) return pick('relay.notify', { message: text });
  if (has('relay.feed') && /\b(rss|atom)\s+feed\b/.test(lower)) { const u = match(/(https?:\/\/\S+)/); return pick('relay.feed', { url: u || '' }); }
  if (has('relay.webhook') && /\b(webhook|post\s+json\s+to)\b/.test(lower)) { const u = match(/(https?:\/\/\S+)/); return pick('relay.webhook', { url: u || '', payload: { text } }); }
  if (has('relay.broadcast') && /\b(broadcast|announce|notify\s+all|all\s+apps)\b/.test(lower)) return pick('relay.broadcast', { event: { text } });
  if (has('relay.schedule') && /\b(schedule|remind\s+me|run\s+.*later)\b/.test(lower)) {
    const sec = parseInt((text.match(/in\s+(\d+)/) || [])[1], 10) || 60;
    return pick('relay.schedule', { command: 'echo scheduled', seconds: sec, label: text.slice(0, 60) });
  }

  // Viktor Vanguard
  if (has('vanguard.portscan') && /\b(port\s*scan|nmap|open\s+ports?|scan\s+ports?)\b/.test(lower)) {
    const range = text.match(/(\d+)\s*(?:-|to)\s*(\d+)/);
    return pick('vanguard.portscan', range ? { start: parseInt(range[1], 10), end: parseInt(range[2], 10) } : { start: 1, end: 1024 });
  }
  if (has('vanguard.loadtest') && /\b(load\s*test|stress\s*test|benchmark|hammer)\b/.test(lower)) {
    const u = match(/(https?:\/\/\S+|localhost:\d+\/?\S*)/);
    return pick('vanguard.loadtest', { url: u || 'http://127.0.0.1:7777/healthz', requests: 20 });
  }
  if (has('vanguard.headers') && /\b(security\s+)?headers?\b/.test(lower) && /\b(check|report|inspect|show|fetch)\b/.test(lower)) {
    const u = match(/(https?:\/\/\S+|localhost:\d+\/?\S*)/);
    return pick('vanguard.headers', { url: u || 'http://127.0.0.1:7777/healthz' });
  }
  if (has('vanguard.deploy') && /\b(deploy|ship\s+it)\b/.test(lower)) return pick('vanguard.deploy', { command: 'npm run build', confirm: /confirm|actually\s+(deploy|ship)/.test(lower) });
  if (has('vanguard.release') && /\b(cut\s+a\s+release|release|bump\s+version|tag\s+release)\b/.test(lower)) return pick('vanguard.release', { level: /major/.test(lower) ? 'major' : /minor/.test(lower) ? 'minor' : 'patch', confirm: /confirm/.test(lower) });
  if (has('vanguard.rollback') && /\b(roll\s*back|revert\s+last|undo\s+release)\b/.test(lower)) return pick('vanguard.rollback', { confirm: /confirm/.test(lower) });

  // OpenClaw Harvest
  if (has('harvest.crawl') && /\b(crawl|spider)\b/.test(lower)) { const u = match(/(https?:\/\/\S+)/); return pick('harvest.crawl', { url: u || '', maxPages: 5, maxDepth: 1 }); }
  if (has('harvest.search') && /\b(web\s*search|search\s+(the\s+)?web|google|duckduckgo|look\s+up\s+online)\b/.test(lower)) {
    const q = match(/(?:for|about)\s+(.+)/i) || text;
    return pick('harvest.search', { query: q, maxResults: 6 });
  }
  if (has('harvest.brief') && /\b(research\s+brief|compile\s+brief|write\s+brief|digest)\b/.test(lower)) return pick('harvest.brief', { topic: text, queries: [text] });
  if (has('harvest.fetch') && /\b(fetch|read\s+page|open\s+page)\s+https?:\/\//i.test(text)) {
    const u = match(/(https?:\/\/\S+)/);
    return pick('harvest.fetch', { url: u });
  }
  return null;
}

class LLMClient {
  constructor(config) {
    this.config = config;
    const llm = config.llm || {};
    this.baseUrl = (llm.baseUrl || '').replace(/\/+$/, '');
    this.model = llm.model || 'gpt-4o-mini';
    this.apiKey = llm.apiKeyEnv ? process.env[llm.apiKeyEnv] : null;
    this.temperature = typeof llm.temperature === 'number' ? llm.temperature : 0.2;
    this.maxTokens = llm.maxTokens || 2048;
    this.stream = !!llm.stream;
    this.fallback = config.localFallback !== false;
  }

  get isConfigured() {
    return !!this.baseUrl && !!this.apiKey;
  }

  /**
   * Complete a chat turn. Returns { message, text, toolCall }.
   * onToken is optional; when called and streaming is enabled, partial text
   * is emitted as it arrives.
   */
  async chat({ system, messages, tools, onToken, signal }) {
    const fullMessages = [{ role: 'system', content: system }, ...messages];
    const toolSchemas = buildToolSchemas(tools || []);

    if (!this.isConfigured) {
      if (!this.fallback) {
        throw new Error('No LLM is configured. Set the API key env var (' + (this.config.llm.apiKeyEnv || 'API_KEY') + ') or set localFallback=true.');
      }
      const msg = localFallbackResponse(fullMessages, toolSchemas);
      if (onToken) onToken(msg.content || '');
      return this._normalize(msg);
    }

    const body = {
      model: this.model,
      temperature: this.temperature,
      max_tokens: this.maxTokens,
      messages: fullMessages,
    };
    if (toolSchemas.length) {
      body.tools = toolSchemas;
      body.tool_choice = 'auto';
    }

    if (this.stream) {
      return this._streamChat(body, onToken, signal);
    }
    return this._blockingChat(body);
  }

  async _blockingChat(body) {
    const url = this.baseUrl + '/chat/completions';
    const res = await httpRequest(url, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: 'Bearer ' + this.apiKey,
      },
      body: JSON.stringify(body),
      timeoutMs: 120000,
    });
    if (res.statusCode >= 400) {
      throw new Error(`LLM HTTP ${res.statusCode}: ${truncate(maskSecrets(res.body), 500)}`);
    }
    let data;
    try { data = JSON.parse(res.body); } catch (e) { throw new Error('Invalid JSON from LLM: ' + truncate(res.body, 300)); }
    const choice = (data.choices && data.choices[0]) || {};
    return this._normalize({ role: 'assistant', content: choice.message && choice.message.content, tool_calls: choice.message && choice.message.tool_calls });
  }

  async _streamChat(body, onToken, _signal) {
    const url = this.baseUrl + '/chat/completions';
    body.stream = true;
    body.stream_options = { include_usage: false };
    const res = await httpRequest(url, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: 'Bearer ' + this.apiKey,
        accept: 'text/event-stream',
      },
      body: JSON.stringify(body),
      stream: true,
      timeoutMs: 120000,
    });
    if (res.statusCode >= 400) {
      const chunks = [];
      for await (const c of res) chunks.push(c);
      const txt = Buffer.concat(chunks).toString('utf8');
      throw new Error(`LLM HTTP ${res.statusCode}: ${truncate(maskSecrets(txt), 500)}`);
    }
    let buffer = '';
    let content = '';
    let toolCalls = [];
    const toolCallAcc = {};
    for await (const chunk of res) {
      buffer += chunk.toString('utf8');
      let idx;
      while ((idx = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, idx).trim();
        buffer = buffer.slice(idx + 1);
        if (!line.startsWith('data:')) continue;
        const payload = line.slice(5).trim();
        if (payload === '[DONE]') continue;
        let evt;
        try { evt = JSON.parse(payload); } catch (_) { continue; }
        const delta = evt.choices && evt.choices[0] && evt.choices[0].delta;
        if (!delta) continue;
        if (typeof delta.content === 'string') {
          content += delta.content;
          if (onToken) onToken(delta.content);
        }
        if (Array.isArray(delta.tool_calls)) {
          for (const tc of delta.tool_calls) {
            const idx = tc.index || 0;
            if (!toolCallAcc[idx]) toolCallAcc[idx] = { id: tc.id || '', name: '', arguments: '' };
            if (tc.id) toolCallAcc[idx].id = tc.id;
            if (tc.function && tc.function.name) toolCallAcc[idx].name += tc.function.name;
            if (tc.function && typeof tc.function.arguments === 'string') toolCallAcc[idx].arguments += tc.function.arguments;
          }
        }
      }
    }
    toolCalls = Object.values(toolCallAcc)
      .filter((t) => t.name)
      .map((t) => ({ id: t.id || 'call_' + Math.random().toString(36).slice(2, 8), function: { name: t.name, arguments: t.arguments || '{}' } }));
    return this._normalize({ role: 'assistant', content, tool_calls: toolCalls });
  }

  _normalize(msg) {
    let toolCall = null;
    if (Array.isArray(msg.tool_calls) && msg.tool_calls.length) {
      const first = msg.tool_calls[0];
      let input = {};
      try { input = JSON.parse(first.function.arguments || '{}'); } catch (_) { input = {}; }
      toolCall = { name: first.function.name, input, id: first.id };
    }
    if (!toolCall && msg.content) {
      const block = parseToolBlock(msg.content);
      if (block) toolCall = block;
    }
    return { message: msg, text: (msg.content || '').trim(), toolCall };
  }
}

module.exports = { LLMClient, parseToolBlock };
