'use strict';
const fs = require('fs');
const path = require('path');
const os = require('os');

const REQUIRED_DIRS = ['logs', 'memory'];

function projectRoot() {
  return path.resolve(__dirname, '..');
}

function loadConfig() {
  const root = projectRoot();
  const file = path.join(root, 'config.json');
  const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
  // Expand workspace root relative to project root.
  raw.runtime.workspaceRoot = path.resolve(root, raw.runtime.workspaceRoot || '.');
  raw.runtime.cwd = path.resolve(root, raw.runtime.cwd || raw.runtime.workspaceRoot);
  raw.security.auditLog = path.resolve(root, raw.security.auditLog);
  raw.memory.path = path.resolve(root, raw.memory.path);
  raw.automation.workflowsDir = path.resolve(root, raw.automation.workflowsDir);
  raw.automation.jobsFile = path.resolve(root, raw.automation.jobsFile);
  for (const d of REQUIRED_DIRS) {
    const p = path.join(root, d);
    if (!fs.existsSync(p)) fs.mkdirSync(p, { recursive: true });
  }
  if (!fs.existsSync(path.dirname(raw.security.auditLog))) {
    fs.mkdirSync(path.dirname(raw.security.auditLog), { recursive: true });
  }
  return raw;
}

function nowIso() {
  return new Date().toISOString();
}

function shortId() {
  return Math.random().toString(36).slice(2, 10) + Date.now().toString(36).slice(-4);
}

function resolveInWorkspace(cwd, requested) {
  const resolved = path.resolve(cwd, requested || '.');
  return resolved;
}

function isInside(dir, target) {
  const rel = path.relative(dir, target);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

function maskSecrets(str) {
  if (typeof str !== 'string') return str;
  return str
    .replace(/(sk-[A-Za-z0-9_-]{8,})/g, 'sk-***REDACTED***')
    .replace(/(ghp_[A-Za-z0-9]{8,})/g, 'ghp_***REDACTED***')
    .replace(/(api[_-]?key["'\s:=]+)[A-Za-z0-9._-]{12,}/gi, '$1***REDACTED***')
    .replace(/(password["'\s:=]+)[^\s"',}]{4,}/gi, '$1***REDACTED***');
}

function truncate(buf, max) {
  if (Buffer.isBuffer(buf)) {
    if (buf.length <= max) return buf.toString('utf8');
    return buf.slice(0, max).toString('utf8') + `\n…[truncated ${buf.length - max} bytes]`;
  }
  const s = String(buf);
  if (s.length <= max) return s;
  return s.slice(0, max) + `\n…[truncated ${s.length - max} chars]`;
}

function logAudit(config, entry) {
  try {
    fs.appendFileSync(
      config.security.auditLog,
      JSON.stringify({ ts: nowIso(), host: os.hostname(), ...entry }) + '\n',
      'utf8'
    );
  } catch (_) { /* audit must never crash the agent */ }
}

function globToRegExp(pattern) {
  const escaped = pattern
    .replace(/[.+^${}()|[\]\\]/g, '\\$&')
    .replace(/\*\*/g, '<<GLOBSTAR>>')
    .replace(/\*/g, '[^/]*')
    .replace(/<<GLOBSTAR>>/g, '.*')
    .replace(/\?/g, '.');
  return new RegExp('^' + escaped + '$', 'i');
}

function isPathBlocked(config, absPath) {
  const norm = absPath.replace(/\\/g, '/');
  return (config.security.blockedPaths || []).some((pat) => globToRegExp(pat).test(norm));
}

module.exports = {
  projectRoot,
  loadConfig,
  nowIso,
  shortId,
  resolveInWorkspace,
  isInside,
  maskSecrets,
  truncate,
  logAudit,
  isPathBlocked,
};
