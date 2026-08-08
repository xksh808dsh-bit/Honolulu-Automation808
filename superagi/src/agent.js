'use strict';
const fs = require('fs');
const fsp = require('fs/promises');
const path = require('path');
const { LLMClient } = require('./llm');
const tools = require('./tools');
const workflows = require('./workflows');
const personas = require('./personas');
const { logAudit, nowIso, shortId, truncate, maskSecrets } = require('./util');

const MAX_TOOL_TURNS = 16;
const TOOL_RESULT_MAX = 8000;

/**
 * The agent loop shared by CLI, HTTP server and any app bridge.
 */
class Agent {
  constructor(config, { persona = 'superagi', approver, onEvent } = {}) {
    this.config = config;
    this.persona = persona;
    this.llm = new LLMClient(config);
    this.sessionId = shortId();
    this.history = [];
    this.approver = approver || (async () => true);
    this.onEvent = onEvent || (() => {});
    this.workflows = new workflows.WorkflowEngine(config, this._toolContext());
  }

  _audit(entry) {
    logAudit(this.config, { session: this.sessionId, persona: this.persona, ...entry });
    this.onEvent({ type: 'audit', ...entry });
  }

  _toolContext() {
    return {
      config: this.config,
      cwd: this.config.runtime.cwd,
      persona: this.persona,
      audit: (e) => this._audit(e),
      workflows: this.workflows,
      askApproval: (tool, input) => this.approver(tool, input, { persona: this.persona }),
    };
  }

  reset() {
    this.history = [];
    this.sessionId = shortId();
  }

  /**
   * Send a user turn and run the agentic tool loop until the model returns a
   * final answer or hits the safety turn cap. Emits events via onEvent:
   *   { type: 'token', text }
   *   { type: 'tool', name, input }
   *   { type: 'toolResult', name, ok }
   *   { type: 'final', text }
   */
  async send(userText, { signal } = {}) {
    if (!userText || !String(userText).trim()) return '';
    this.history.push({ role: 'user', content: String(userText) });
    this._trimHistory();
    this._audit({ event: 'user.message', text: truncate(maskSecrets(String(userText)), 500) });

    const toolDefs = tools.definitions(this.persona);
    const cwdLabel = this.config.runtime.cwd;
    const sys = personas.systemPrompt(this.persona)
      + `\n\nCurrent workspace: ${cwdLabel}\nSession: ${this.sessionId}`;

    let lastText = '';
    for (let turn = 0; turn < MAX_TOOL_TURNS; turn++) {
      const response = await this.llm.chat({
        system: sys,
        messages: this.history,
        tools: toolDefs,
        signal,
        onToken: (chunk) => this.onEvent({ type: 'token', text: chunk }),
      });

      lastText = response.text || '';
      if (!response.toolCall) {
        this.history.push({ role: 'assistant', content: lastText });
        this._trimHistory();
        this._audit({ event: 'agent.final', length: lastText.length });
        this.onEvent({ type: 'final', text: lastText });
        return lastText;
      }

      // A tool was requested.
      const { name, input } = response.toolCall;
      this.history.push({
        role: 'assistant',
        content: lastText || null,
        tool_calls: [{ id: 'call_' + shortId(), type: 'function', function: { name, arguments: JSON.stringify(input) } }],
      });
      this.onEvent({ type: 'tool', name, input });
      this._audit({ event: 'agent.tool', tool: name, input: truncate(JSON.stringify(input), 1000) });

      const toolResult = await tools.run(name, input, this._toolContext());
      const formatted = truncate(JSON.stringify(toolResult, null, 2), TOOL_RESULT_MAX);
      this.history.push({ role: 'tool', tool_call_id: this.history[this.history.length - 1].tool_calls[0].id, name, content: formatted });
      this.onEvent({ type: 'toolResult', name, ok: toolResult.ok });
      this._audit({ event: 'agent.toolResult', tool: name, ok: toolResult.ok });

      // Special-case meta:finish — short-circuit and return its summary.
      if (name === 'finish' && toolResult.ok && toolResult.result && toolResult.result.summary) {
        const summary = toolResult.result.summary;
        this.history.push({ role: 'assistant', content: summary });
        this.onEvent({ type: 'final', text: summary });
        return summary;
      }
    }

    const safety = `Reached the safety limit of ${MAX_TOOL_TURNS} tool calls. Here is where I stopped:\n\n${lastText}`;
    this.history.push({ role: 'assistant', content: safety });
    this.onEvent({ type: 'final', text: safety });
    return safety;
  }

  _trimHistory() {
    const max = this.config.memory.maxContextMessages || 20;
    if (this.history.length <= max) return;
    this.history = this.history.slice(-max);
  }
}

module.exports = { Agent };
