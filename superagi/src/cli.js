'use strict';
const readline = require('readline');
const path = require('path');
const { Agent } = require('./agent');
const { loadConfig, nowIso } = require('./util');
const { startServer } = require('./server');

const HELP = `
SuperAGI — personal terminal assistant

Usage:
  superagi <command> [options]

Commands:
  chat                 Start an interactive REPL agent session (default).
  serve [--port N]     Start the local HTTP bridge so apps + the browser CoGPT
                       chat can talk to the agent (default port from config).
  run "<prompt>"       One-shot prompt, print the final answer, then exit.
  cogpt [serve]        Same as chat/serve but in Genspark CoGPT persona.
  workflows            List available automation workflows.
  help                 Show this message.

Environment:
  SUPERAGI_LLM_KEY     API key for the configured OpenAI-compatible LLM.
  SUPERAGI_TOKEN       Bearer token required by the HTTP bridge (optional).

Without an API key, SuperAGI runs in local fallback mode (pattern-based tool
calls) so you can explore the tool surface offline.
`;

async function promptYesNo(question) {
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  return new Promise((resolve) => {
    rl.question(question + ' [y/N] ', (ans) => {
      rl.close();
      resolve(/^y(es)?$/i.test(ans.trim()));
    });
  });
}

function makeInteractiveApprover(label) {
  return async (tool, input) => {
    const preview = JSON.stringify(input).slice(0, 400);
    process.stdout.write(`\n\x1b[33m[${label}] approve tool: ${tool} ${preview}\x1b[0m\n`);
    return promptYesNo('  Allow?');
  };
}

function makeAutoApprover() { return async () => true; }

function wireOutput(agent, { stream }) {
  agent.onEvent = (evt) => {
    if (evt.type === 'token' && stream) process.stdout.write(evt.text);
    else if (evt.type === 'tool') process.stdout.write(`\x1b[36m\n→ ${evt.name} ${JSON.stringify(evt.input).slice(0, 300)}\x1b[0m\n`);
    else if (evt.type === 'toolResult') process.stdout.write(`  \x1b[2m${evt.ok ? 'ok' : 'failed'}\x1b[0m\n`);
    else if (evt.type === 'final' && !stream) process.stdout.write(evt.text + '\n');
  };
}

async function runChat(persona) {
  const config = loadConfig();
  const agent = new Agent(config, { persona, approver: makeInteractiveApprover(persona) });
  wireOutput(agent, { stream: !!agent.llm.stream });
  process.stdout.write(banner(persona, config));
  if (!agent.llm.isConfigured) {
    process.stdout.write('\x1b[33mNo LLM key configured — running local fallback. Set SUPERAGI_LLM_KEY for full intelligence.\x1b[0m\n');
  }
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout, prompt: personaPrompt(persona) });
  rl.prompt();
  rl.on('line', async (line) => {
    const text = line.trim();
    if (!text) return rl.prompt();
    if (/^(exit|quit|q)$/i.test(text)) { rl.close(); return; }
    if (/^\/reset$/i.test(text)) { agent.reset(); process.stdout.write('(session reset)\n'); rl.prompt(); return; }
    if (/^\/approve\s+all$/i.test(text)) { agent.approver = makeAutoApprover(); process.stdout.write('(auto-approval ON)\n'); rl.prompt(); return; }
    if (/^\/approve\s+ask$/i.test(text)) { agent.approver = makeInteractiveApprover(persona); process.stdout.write('(ask for approval)\n'); rl.prompt(); return; }
    rl.pause();
    try {
      const out = await agent.send(text);
      if (!agent.llm.stream) process.stdout.write(out + '\n');
      process.stdout.write('\n');
    } catch (e) {
      process.stdout.write('\x1b[31m[error] ' + (e.message || e) + '\x1b[0m\n');
    } finally {
      rl.prompt();
    }
  });
  rl.on('close', () => process.stdout.write('\nbye.\n'));
}

async function runOnce(persona, promptText) {
  const config = loadConfig();
  const agent = new Agent(config, { persona, approver: async () => true });
  // The final event already prints the answer via onEvent, so don't also print
  // the returned string here (otherwise it appears twice).
  wireOutput(agent, { stream: false });
  await agent.send(promptText);
}

async function listWorkflows() {
  const config = loadConfig();
  const { WorkflowEngine } = require('./workflows');
  const wf = new WorkflowEngine(config, { config, audit: () => {}, askApproval: async () => true });
  const list = wf.list();
  if (!list.length) { process.stdout.write('(no workflows found)\n'); return; }
  for (const w of list) process.stdout.write(`- ${w.name}: ${w.description}\n`);
}

function banner(persona, config) {
  const name = persona === 'cogpt' ? 'GENSPARK COGPT' : 'SUPERAGI';
  return `
\x1b[35m╔══════════════════════════════════════════╗
║  ${name.padEnd(40)}║
║  personal terminal assistant            ║
╚══════════════════════════════════════════╝\x1b[0m
workspace: ${config.runtime.cwd}
model:     ${config.llm.model} (${agentConfigured() ? 'remote' : 'local fallback'})
commands:  exit | /reset | /approve all | /approve ask

`;
}

function agentConfigured() {
  const c = loadConfig();
  return !!((c.llm || {}).baseUrl) && !!process.env[(c.llm || {}).apiKeyEnv];
}

function personaPrompt(persona) {
  return persona === 'cogpt' ? 'cogpt › ' : 'superagi › ';
}

const PERSONA_ALIASES = { superagi: 'superagi', sagi: 'superagi', cogpt: 'cogpt', genspark: 'cogpt', hermes: 'hermes', hermes808: 'hermes', viktor: 'viktor', viktor808: 'viktor', openclaw: 'openclaw', openclaw808: 'openclaw' };

function parsePersonaArgs(args) {
  // supports: run --persona cogpt "text"   OR   cogpt run "text"
  let persona = 'superagi';
  const out = [];
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--persona' || args[i] === '-p') { persona = (args[++i] || persona).toLowerCase(); }
    else out.push(args[i]);
  }
  return { persona: PERSONA_ALIASES[persona] || persona, rest: out };
}

async function main(argv) {
  const [cmd, ...rest] = argv;
  const lower = (cmd || 'chat').toLowerCase();

  // persona shortcut: superagi cogpt hermes viktor openclaw  [run|chat|serve] [args]
  if (PERSONA_ALIASES[lower]) {
    const persona = PERSONA_ALIASES[lower];
    const sub = (rest[0] || 'chat').toLowerCase();
    const subArgs = rest.slice(1);
    if (sub === 'run' || sub === 'exec' || sub === 'ask') return runOnce(persona, subArgs.join(' ').trim());
    if (sub === 'serve') return serve(persona, subArgs);
    if (sub === 'chat' || sub === 'repl' || sub === 'shell' || sub === '') return runChat(persona);
    // treat remaining words as a one-shot prompt
    return runOnce(persona, rest.join(' ').trim());
  }

  switch (lower) {
    case 'chat':
    case 'shell':
    case 'repl':
      return runChat('superagi');
    case 'serve':
    case 'daemon':
    case 'server':
      return serve('superagi', rest);
    case 'run':
    case 'exec':
    case 'ask': {
      const { persona, rest: args } = parsePersonaArgs(rest);
      const text = args.join(' ').trim();
      if (!text) { console.error('usage: superagi run [--persona <name>] "<prompt>"'); process.exit(2); }
      return runOnce(persona, text);
    }
    case 'workflows':
    case 'flows':
      return listWorkflows();
    case 'help':
    case '--help':
    case '-h':
      process.stdout.write(HELP);
      return;
    case 'version':
    case '--version':
    case '-v':
      process.stdout.write('superagi 1.0.0\n');
      return;
    default:
      // Treat unknown command as a one-shot prompt.
      return runOnce('superagi', [cmd, ...rest].join(' '));
  }
}

async function serve(persona, args) {
  const config = loadConfig();
  let port = config.runtime.server.port;
  let host = config.runtime.server.host;
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--port' && args[i + 1]) port = parseInt(args[++i], 10);
    if (args[i] === '--host' && args[i + 1]) host = args[++i];
  }
  await startServer(config, { persona, host, port });
}

module.exports = { main };
