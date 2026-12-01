// Minimal .env read/write for saved Controller connection details (no dependency).
const fs = require('fs');
const path = require('path');

const ENV_PATH = process.env.APPD_ENV_FILE || path.join(__dirname, '..', '.env');
const PREFIX = { source: 'SOURCE', destination: 'DEST' };
const FIELDS = { url: 'URL', account: 'ACCOUNT', clientName: 'CLIENT_NAME', clientSecret: 'CLIENT_SECRET' };

function parse(text) {
  const out = {};
  for (const line of text.split(/\r?\n/)) {
    const m = line.match(/^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*?)\s*$/);
    if (!m) continue;
    let v = m[2];
    if (/^".*"$/.test(v)) {
      v = v.slice(1, -1).replace(/\\(.)/g, (_, c) => ({ n: '\n', r: '\r' }[c] ?? c));
    } else if (/^'.*'$/.test(v)) v = v.slice(1, -1);
    out[m[1]] = v;
  }
  return out;
}

function quote(v) {
  return `"${String(v).replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/\n/g, '\\n').replace(/\r/g, '\\r')}"`;
}

function readEnv() {
  try { return parse(fs.readFileSync(ENV_PATH, 'utf8')); } catch { return {}; }
}

/** Saved details for a role (secret included; caller decides what to expose). */
function getConnection(role) {
  const env = readEnv();
  const out = {};
  for (const [field, suffix] of Object.entries(FIELDS)) out[field] = env[`${PREFIX[role]}_${suffix}`] || '';
  return out;
}

/** Update keys for a role in place, preserving other lines/comments. Empty secret keeps the existing one. */
function saveConnection(role, details) {
  let lines = [];
  try { lines = fs.readFileSync(ENV_PATH, 'utf8').split(/\r?\n/); } catch { /* new file */ }
  if (lines.length && lines[lines.length - 1] === '') lines.pop();

  for (const [field, suffix] of Object.entries(FIELDS)) {
    const value = details[field];
    if (value === undefined || (field === 'clientSecret' && !value)) continue;
    const key = `${PREFIX[role]}_${suffix}`;
    const line = `${key}=${quote(value)}`;
    const idx = lines.findIndex((l) => new RegExp(`^\\s*(?:export\\s+)?${key}\\s*=`).test(l));
    if (idx >= 0) lines[idx] = line;
    else lines.push(line);
  }
  fs.writeFileSync(ENV_PATH, lines.join('\n') + '\n', { mode: 0o600 });
  fs.chmodSync(ENV_PATH, 0o600);
}

module.exports = { ENV_PATH, getConnection, saveConnection };
