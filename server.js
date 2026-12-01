const express = require('express');
const path = require('path');
const crypto = require('crypto');
const { ControllerClient } = require('./lib/controller');
const { ENV_PATH, getConnection, saveConnection } = require('./lib/envstore');
const { KINDS, jobs, newJob, runMigration, errInfo } = require('./lib/migrate');

const app = express();
app.use(express.json({ limit: '5mb' }));
app.use(express.static(path.join(__dirname, 'public')));

// Credentials stay server-side; the browser only gets a session handle.
const sessions = new Map(); // sessionId -> { source?: ControllerClient, destination?: ControllerClient }

function getSession(req) {
  const sid = req.get('X-Session-Id');
  if (!sid || !sessions.has(sid)) return null;
  return sessions.get(sid);
}

function sendErr(res, e) {
  const { status, message } = errInfo(e);
  res.status(status && status >= 400 ? status : 500).json({ error: message, status });
}

app.post('/api/session', (_req, res) => {
  const id = crypto.randomUUID();
  sessions.set(id, {});
  res.json({ sessionId: id });
});

const ROLES = ['source', 'destination'];

// Saved connection details from .env. Secrets are never sent to the browser.
app.get('/api/config', (_req, res) => {
  const out = {};
  for (const role of ROLES) {
    const { clientSecret, ...rest } = getConnection(role);
    out[role] = { ...rest, hasSecret: Boolean(clientSecret) };
  }
  res.json(out);
});

app.post('/api/config/:role', (req, res) => {
  const { role } = req.params;
  if (!ROLES.includes(role)) return res.status(400).json({ error: 'Bad role' });
  const { url = '', account = '', clientName = '', clientSecret = '' } = req.body || {};
  try {
    saveConnection(role, { url, account, clientName, clientSecret });
    res.json({ ok: true, path: ENV_PATH });
  } catch (e) {
    res.status(500).json({ error: `Could not write .env: ${e.message}` });
  }
});

// Connect a controller: role = source | destination
app.post('/api/connect/:role', async (req, res) => {
  const s = getSession(req);
  if (!s) return res.status(400).json({ error: 'No session' });
  const { role } = req.params;
  if (!['source', 'destination'].includes(role)) return res.status(400).json({ error: 'Bad role' });
  const { url, account, clientName } = req.body || {};
  // Blank secret in the form => use the one saved in .env.
  const clientSecret = req.body?.clientSecret || getConnection(role).clientSecret;
  if (!url || !account || !clientName || !clientSecret) {
    return res.status(400).json({ error: 'url, account, clientName and clientSecret are required' });
  }
  const client = new ControllerClient({ url, account, clientName, clientSecret });
  try {
    await client.getToken();
    const apps = await client.listApplications();
    s[role] = client;
    res.json({ ok: true, applications: apps.map((a) => ({ id: a.id, name: a.name })) });
  } catch (e) {
    sendErr(res, e);
  }
});

// Inventory of alerting config for a source app.
app.get('/api/inventory/:role/:appId', async (req, res) => {
  const s = getSession(req);
  const client = s && s[req.params.role];
  if (!client) return res.status(400).json({ error: `Not connected to ${req.params.role}` });
  const out = {};
  const errors = [];
  for (const kind of KINDS) {
    try {
      out[kind] = ((await client.list(req.params.appId, kind)) || []).map((x) => ({ id: x.id, name: x.name, enabled: x.enabled }));
    } catch (e) {
      out[kind] = [];
      errors.push({ kind, ...errInfo(e) });
    }
  }
  res.json({ inventory: out, errors });
});

app.post('/api/migrate', (req, res) => {
  const s = getSession(req);
  if (!s?.source || !s?.destination) return res.status(400).json({ error: 'Connect both controllers first' });
  const { srcAppId, dstAppId, selection, conflict, renameSuffix, dryRun } = req.body || {};
  if (!srcAppId || !dstAppId || !selection) return res.status(400).json({ error: 'srcAppId, dstAppId and selection are required' });
  const job = newJob();
  runMigration(job, s.source, s.destination, { srcAppId, dstAppId, selection, conflict, renameSuffix, dryRun });
  res.json({ jobId: job.id });
});

app.get('/api/jobs/:id', (req, res) => {
  const job = jobs.get(req.params.id);
  if (!job) return res.status(404).json({ error: 'Unknown job' });
  res.json(job);
});

const PORT = Number(process.env.PORT) || 3000;
app.listen(PORT, '127.0.0.1', () => console.log(`AppD migrator on http://localhost:${PORT}`));
