#!/usr/bin/env node
'use strict';
/**
 * tap.js — zero-friction "tap and app" launcher for SuperAGI & the 808 agents.
 *
 *   node tap.js
 *
 * What it does:
 *   1. Starts the SuperAGI HTTP daemon on 127.0.0.1:7777 (no external deps).
 *   2. Starts a static file server for /console (the in-browser agent cockpit).
 *   3. Opens the browser to the console.
 *
 * Offline-first: nothing is installed, nothing is downloaded. An LLM key is
 * optional (set SUPERAGI_LLM_KEY for full intelligence; local fallback otherwise).
 */
const { spawn } = require('child_process');
const path = require('path');
const http = require('http');
const fs = require('fs');

const ROOT = __dirname;
const DAEMON_PORT = process.env.SUPERAGI_PORT ? parseInt(process.env.SUPERAGI_PORT, 10) : 7777;
const CONSOLE_PORT = process.env.CONSOLE_PORT ? parseInt(process.env.CONSOLE_PORT, 10) : 7778;

function openBrowser(url) {
  const cmd = process.platform === 'darwin' ? 'open'
    : process.platform === 'win32' ? 'start ""'
    : 'xdg-open';
  try { spawn(cmd + (process.platform === 'win32' ? '' : ''), [url], { shell: true, stdio: 'ignore', detached: true }).unref(); } catch (_) {}
}

function waitForPort(port, host, timeoutMs) {
  const start = Date.now();
  return new Promise((resolve, reject) => {
    const tick = () => {
      const req = http.request({ host, port, path: '/healthz', method: 'GET' }, (res) => { resolve(); res.resume(); });
      req.on('error', () => {
        if (Date.now() - start > timeoutMs) return reject(new Error('daemon did not start on ' + host + ':' + port));
        setTimeout(tick, 200);
      });
      req.end();
    };
    tick();
  });
}

function startDaemon() {
  const child = spawn(process.execPath, [path.join(ROOT, 'superagi', 'bin', 'superagi.js'), 'serve', '--port', String(DAEMON_PORT), '--host', '127.0.0.1'], {
    cwd: ROOT,
    stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, SUPERAGI_PORT: String(DAEMON_PORT) },
  });
  child.stdout.on('data', (d) => process.stdout.write('[daemon] ' + d));
  child.stderr.on('data', (d) => process.stderr.write('[daemon] ' + d));
  child.on('exit', (code) => { if (code !== 0 && code !== null) console.error('[daemon] exited with code', code); });
  return child;
}

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.ico': 'image/x-icon',
  '.map': 'application/json',
};

function startConsole() {
  const consoleDir = path.join(ROOT, 'console');
  const server = http.createServer((req, res) => {
    // Proxy /api/* to the daemon so the browser never needs CORS.
    if (req.url.startsWith('/api/')) {
      const opts = {
        host: '127.0.0.1', port: DAEMON_PORT,
        method: req.method, path: req.url.replace(/^\/api/, ''),
        headers: { ...req.headers, host: '127.0.0.1:' + DAEMON_PORT },
      };
      const proxy = http.request(opts, (upstream) => {
        res.writeHead(upstream.statusCode, upstream.headers);
        upstream.pipe(res);
      });
      proxy.on('error', (e) => { res.writeHead(502, { 'content-type': 'application/json' }); res.end(JSON.stringify({ error: 'daemon unavailable: ' + e.message })); });
      req.pipe(proxy);
      return;
    }

    let urlPath = decodeURIComponent(req.url.split('?')[0]);
    if (urlPath === '/' || urlPath === '') urlPath = '/index.html';
    let filePath = path.join(consoleDir, urlPath);
    if (!filePath.startsWith(consoleDir)) { res.writeHead(403); res.end('forbidden'); return; }
    fs.readFile(filePath, (err, data) => {
      if (err) { res.writeHead(404, { 'content-type': 'text/plain' }); res.end('404 not found'); return; }
      res.writeHead(200, { 'content-type': MIME[path.extname(filePath).toLowerCase()] || 'application/octet-stream' });
      res.end(data);
    });
  });
  return new Promise((resolve) => server.listen(CONSOLE_PORT, '127.0.0.1', () => resolve(server)));
}

async function main() {
  console.log('\n  ╔══════════════════════════════════════════════╗');
  console.log('  ║   SuperAGI + Genspark CoGPT + the 808s      ║');
  console.log('  ║   tap-and-app · offline-first · zero deps   ║');
  console.log('  ╚══════════════════════════════════════════════╝\n');

  const daemon = startDaemon();
  process.on('SIGINT', () => { try { daemon.kill('SIGTERM'); } catch {} process.exit(0); });
  process.on('SIGTERM', () => { try { daemon.kill('SIGTERM'); } catch {} process.exit(0); });

  try {
    await waitForPort(DAEMON_PORT, '127.0.0.1', 10000);
    console.log('[tap] daemon ready on http://127.0.0.1:' + DAEMON_PORT);
  } catch (e) {
    console.error('[tap] daemon failed to start:', e.message);
    process.exit(1);
  }

  const consoleServer = await startConsole();
  const consoleUrl = 'http://127.0.0.1:' + CONSOLE_PORT + '/';
  console.log('[tap] console ready at ' + consoleUrl);
  console.log('[tap] press Ctrl+C to stop.\n');
  openBrowser(consoleUrl);
}

main().catch((e) => { console.error(e); process.exit(1); });
