'use strict';
const fs = require('fs');
const fsp = require('fs/promises');
const path = require('path');
const tools = require('./tools');

/**
 * Declarative automation engine.
 *
 * A workflow is a JSON file:
 * {
 *   "name": "health-check",
 *   "description": "...",
 *   "steps": [
 *     { "id": "s1", "uses": "shell.exec", "with": { "command": "pwd" } }
 *   ]
 * }
 *
 * Steps run in order. A step can reference earlier output with ${steps.s1.result.stdout}.
 */

class WorkflowEngine {
  constructor(config, ctx) {
    this.config = config;
    this.ctx = ctx;
  }

  list() {
    const dir = this.config.automation.workflowsDir;
    if (!fs.existsSync(dir)) return [];
    return fs.readdirSync(dir)
      .filter((f) => f.endsWith('.json'))
      .map((f) => {
        try {
          const j = JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8'));
          return { name: j.name || f.replace(/\.json$/, ''), description: j.description || '', file: f };
        } catch { return null; }
      })
      .filter(Boolean);
  }

  async load(nameOrFile) {
    const dir = this.config.automation.workflowsDir;
    const candidates = [
      path.join(dir, nameOrFile.endsWith('.json') ? nameOrFile : nameOrFile + '.json'),
      path.resolve(this.config.runtime.cwd, nameOrFile),
    ];
    for (const c of candidates) {
      try {
        const raw = await fsp.readFile(c, 'utf8');
        return JSON.parse(raw);
      } catch {}
    }
    return null;
  }

  _interpolate(value, scope) {
    if (typeof value === 'string') {
      return value.replace(/\$\{([^}]+)\}/g, (_, expr) => {
        const parts = expr.trim().split('.');
        let cur = scope;
        for (const p of parts) {
          if (cur == null) return '';
          cur = cur[p];
        }
        return cur == null ? '' : String(cur);
      });
    }
    if (Array.isArray(value)) return value.map((v) => this._interpolate(v, scope));
    if (value && typeof value === 'object') {
      const out = {};
      for (const [k, v] of Object.entries(value)) out[k] = this._interpolate(v, scope);
      return out;
    }
    return value;
  }

  async execute(workflow, input = {}) {
    const scope = { input, steps: {} };
    const results = [];
    for (const step of workflow.steps || []) {
      const uses = step.uses;
      const args = this._interpolate(step.with || {}, scope);
      const res = await tools.run(uses, args, this.ctx);
      const entry = { id: step.id || uses, uses, ok: res.ok, ...(res.ok ? { result: res.result } : { error: res.error }) };
      results.push(entry);
      scope.steps[step.id || uses] = entry;
      if (step.assert === 'ok' && !res.ok) {
        return { ok: false, failedAt: step.id, results };
      }
    }
    return { ok: true, results };
  }
}

module.exports = { WorkflowEngine };
