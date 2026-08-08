/* 808 Agents cockpit — zero-dependency, offline-first.
 * Talks to the local SuperAGI daemon through /api (proxied by tap.js).
 */
(function () {
  'use strict';

  const AGENTS = [
    { id: 'superagi', name: 'SuperAGI',       power: 'Bridge — apps ↔ terminal',     accent: '#6366f1', tagline: 'personal terminal assistant' },
    { id: 'cogpt',    name: 'Genspark CoGPT', power: 'Forge — plan/build/secure',    accent: '#f59e0b', tagline: 'file & automation engineer/architect' },
    { id: 'hermes',   name: 'Hermes808',      power: 'Relay — notify/webhook/feed',  accent: '#10b981', tagline: 'messaging & integration agent' },
    { id: 'viktor',   name: 'Viktor808',      power: 'Vanguard — deploy/scan/test',  accent: '#ef4444', tagline: 'deploy & hardening vanguard' },
    { id: 'openclaw', name: 'OpenClaw808',    power: 'Harvest — fetch/crawl/brief',  accent: '#06b6d4', tagline: 'open-source research claw' },
  ];

  const state = {
    current: 'superagi',
    busy: false,
    abort: null,
    streaming: true,
    autoApprove: true,
    toolCalls: new Map(), // id -> element
  };

  const $ = (sel) => document.querySelector(sel);
  const messages = $('#messages');
  const input = $('#input');
  const sendBtn = $('#sendBtn');
  const statusBar = $('#statusBar');
  const toolStrip = $('#toolStrip');

  // ---------------- agent sidebar ----------------
  function renderAgents() {
    const list = $('#agentList');
    list.innerHTML = '';
    for (const a of AGENTS) {
      const el = document.createElement('div');
      el.className = 'agent-item' + (a.id === state.current ? ' active' : '');
      el.innerHTML = `
        <span class="dot" style="color:${a.accent};background:${a.accent}"></span>
        <div style="min-width:0">
          <div class="name">${a.name}</div>
          <div class="power">${a.power}</div>
        </div>
        <span class="meta">808</span>`;
      el.addEventListener('click', () => switchAgent(a.id));
      list.appendChild(el);
    }
  }

  function switchAgent(id) {
    state.current = id;
    const a = AGENTS.find((x) => x.id === id);
    $('#agentName').textContent = a.name;
    $('#agentPower').textContent = a.power;
    const dot = $('#agentDot');
    dot.style.color = a.accent; dot.style.background = a.accent;
    document.documentElement.style.setProperty('--accent', a.accent);
    renderAgents();
    loadToolStrip();
    refreshSession();
    input.focus();
  }

  // ---------------- messages ----------------
  function addBubble(role, text, opts = {}) {
    const el = document.createElement('div');
    el.className = 'bubble ' + role + (opts.error ? ' error' : '');
    if (text) el.innerHTML = renderMarkdown(text);
    messages.appendChild(el);
    messages.scrollTop = messages.scrollHeight;
    return el;
  }

  function addSystem(text) {
    const el = document.createElement('div');
    el.className = 'bubble system';
    el.textContent = text;
    messages.appendChild(el);
    messages.scrollTop = messages.scrollHeight;
  }

  function addToolCall(name, input) {
    const id = Math.random().toString(36).slice(2, 10);
    const el = document.createElement('div');
    el.className = 'tool-call';
    el.innerHTML = `
      <div class="head">
        <span class="pill" data-state="running">running</span>
        <strong>${escapeHtml(name)}</strong>
      </div>
      <pre>${escapeHtml(JSON.stringify(input, null, 2))}</pre>`;
    messages.appendChild(el);
    messages.scrollTop = messages.scrollHeight;
    state.toolCalls.set(id, el);
    return id;
  }

  function finishToolCall(id, ok) {
    const el = state.toolCalls.get(id);
    if (!el) return;
    const pill = el.querySelector('[data-state]');
    pill.textContent = ok ? 'ok' : 'failed';
    pill.dataset.state = ok ? 'ok' : 'fail';
    pill.classList.add(ok ? 'ok' : 'fail');
  }

  // tiny markdown renderer: code fences, inline code, bold, links, bullets
  function renderMarkdown(src) {
    let s = escapeHtml(src || '');
    s = s.replace(/```([\s\S]*?)```/g, (_, code) => `<pre>${code.replace(/^\n/, '')}</pre>`);
    s = s.replace(/`([^`]+)`/g, '<code>$1</code>');
    s = s.replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>');
    s = s.replace(/(^|\n)([-*] )/g, '$1&bull; ');
    s = s.replace(/(https?:\/\/[^\s<)]+)/g, '<a href="$1" target="_blank" rel="noopener noreferrer">$1</a>');
    return s;
  }
  function escapeHtml(s) {
    return String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  }

  // ---------------- API ----------------
  async function api(path, opts = {}) {
    const r = await fetch('/api' + path, {
      method: opts.method || 'GET',
      headers: { 'content-type': 'application/json' },
      body: opts.body ? JSON.stringify(opts.body) : undefined,
    });
    if (!r.ok) {
      const t = await r.text().catch(() => '');
      throw new Error('HTTP ' + r.status + ' ' + t.slice(0, 200));
    }
    return r.json();
  }

  async function refreshSession() {
    try {
      const s = await api('/v1/session');
      $('#sessionInfo').textContent = `${s.persona} · session ${s.sessionId} · ${s.messages} msgs`;
    } catch {
      $('#sessionInfo').textContent = 'daemon offline — is it running?';
    }
  }

  async function loadToolStrip() {
    try {
      const w = await api('/v1/workflows');
      toolStrip.innerHTML = '';
      if (!w.workflows || !w.workflows.length) { toolStrip.classList.add('hidden'); return; }
      toolStrip.classList.remove('hidden');
      for (const wf of w.workflows) {
        const c = document.createElement('span');
        c.className = 'chip';
        c.textContent = '⚙ ' + wf.name;
        c.title = wf.description || '';
        c.style.cursor = 'pointer';
        c.addEventListener('click', () => runWorkflow(wf.name));
        toolStrip.appendChild(c);
      }
    } catch { toolStrip.classList.add('hidden'); }
  }

  async function runWorkflow(name) {
    if (state.busy) return;
    addSystem('Running workflow: ' + name);
    setBusy(true, 'running workflow');
    try {
      const r = await api('/v1/workflows/' + encodeURIComponent(name) + '/run', { method: 'POST', body: {} });
      addBubble('assistant', '**Workflow ' + name + '** ' + (r.ok ? 'succeeded.' : 'failed.') + '\n\n```json\n' + JSON.stringify(r.results, null, 2).slice(0, 4000) + '\n```');
    } catch (e) { addBubble('assistant', 'Workflow error: ' + e.message, { error: true }); }
    finally { setBusy(false, 'ready'); refreshSession(); }
  }

  function setBusy(b, msg) {
    state.busy = b;
    sendBtn.disabled = b;
    statusBar.textContent = b ? (msg || 'working…') : 'ready';
    statusBar.classList.toggle('busy', b);
    statusBar.classList.toggle('err', false);
  }

  // ---------------- send ----------------
  async function send() {
    const text = input.value.trim();
    if (!text || state.busy) return;
    input.value = ''; autoResize();
    addBubble('user', text);
    setBusy(true, 'thinking');

    const assistantBubble = addBubble('assistant', '');
    assistantBubble.classList.add('cursor');
    let acc = '';

    try {
      if (state.streaming) {
        const res = await fetch('/api/v1/chat', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ message: text, persona: state.current, stream: true }),
        });
        if (!res.ok || !res.body) throw new Error('stream error ' + res.status);
        const reader = res.body.getReader();
        const decoder = new TextDecoder();
        let buffer = '';
        while (true) {
          const { value, done } = await reader.read();
          if (done) break;
          buffer += decoder.decode(value, { stream: true });
          const parts = buffer.split('\n\n');
          buffer = parts.pop() || '';
          for (const part of parts) {
            const line = part.split('\n').find((l) => l.startsWith('data:'));
            if (!line) continue;
            let evt; try { evt = JSON.parse(line.slice(5).trim()); } catch { continue; }
            if (evt.type === 'token') { acc += evt.text; assistantBubble.innerHTML = renderMarkdown(acc) + '<span class="cursor"></span>'; messages.scrollTop = messages.scrollHeight; }
            else if (evt.type === 'tool') { const id = addToolCall(evt.name, evt.input); evt._id = id; assistantBubble.dataset.lastTool = id; }
            else if (evt.type === 'toolResult') {
              // the most recent tool call id is tracked via DOM order
              const last = [...state.toolCalls.keys()].pop();
              if (last) finishToolCall(last, evt.ok);
            }
            else if (evt.type === 'error') { throw new Error(evt.message); }
            else if (evt.type === 'done') {
              acc = evt.text || acc;
              assistantBubble.innerHTML = renderMarkdown(acc);
            }
          }
        }
      } else {
        const r = await api('/v1/chat', { method: 'POST', body: { message: text, persona: state.current } });
        acc = r.text || '';
        assistantBubble.innerHTML = renderMarkdown(acc);
        if (Array.isArray(r.events)) {
          for (const e of r.events) if (e.type === 'tool') addToolCall(e.name, e.input);
        }
      }
      if (!acc) assistantBubble.textContent = '(no response)';
    } catch (e) {
      assistantBubble.classList.add('error');
      assistantBubble.innerHTML = renderMarkdown('**Error:** ' + e.message + '\n\nMake sure the daemon is running on port 7777 (run `node tap.js`).');
      statusBar.classList.add('err');
      statusBar.textContent = 'error';
    } finally {
      assistantBubble.classList.remove('cursor');
      setBusy(false, 'ready');
      refreshSession();
      input.focus();
    }
  }

  // ---------------- composer ----------------
  function autoResize() {
    input.style.height = 'auto';
    input.style.height = Math.min(220, input.scrollHeight) + 'px';
  }
  input.addEventListener('input', autoResize);
  input.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) { e.preventDefault(); send(); }
  });
  sendBtn.addEventListener('click', send);

  $('#resetBtn').addEventListener('click', async () => {
    try { await api('/v1/reset', { method: 'POST' }); messages.innerHTML = ''; addSystem('New chat started.'); refreshSession(); }
    catch (e) { addSystem('Could not reset: ' + e.message); }
  });

  $('#streamMode').addEventListener('change', (e) => { state.streaming = e.target.checked; });
  $('#autoApprove').addEventListener('change', (e) => { state.autoApprove = e.target.checked; });

  // workflows dialog
  const dlg = $('#workflowsDialog');
  $('#workflowsBtn').addEventListener('click', async () => {
    const list = $('#workflowsList');
    list.innerHTML = '<div class="muted small">loading…</div>';
    try {
      const w = await api('/v1/workflows');
      list.innerHTML = '';
      if (!w.workflows.length) { list.innerHTML = '<div class="muted small">No workflows found.</div>'; }
      for (const wf of w.workflows) {
        const card = document.createElement('div');
        card.className = 'workflow-card';
        card.innerHTML = `<div class="w-name">${escapeHtml(wf.name)}</div><div class="w-desc">${escapeHtml(wf.description || '')}</div><div class="w-actions"><button class="btn primary">Run</button></div>`;
        card.querySelector('button').addEventListener('click', () => { dlg.close(); runWorkflow(wf.name); });
        list.appendChild(card);
      }
    } catch (e) { list.innerHTML = '<div class="muted small">Error: ' + escapeHtml(e.message) + '</div>'; }
    if (typeof dlg.showModal === 'function') dlg.showModal(); else dlg.setAttribute('open', '');
  });
  $('#closeWorkflows').addEventListener('click', () => dlg.close());

  // ---------------- boot ----------------
  renderAgents();
  switchAgent('superagi');
  addSystem('Welcome. Choose an agent on the left and start typing. Local daemon — your files never leave the machine.');
  refreshSession();
  loadToolStrip();
})();
