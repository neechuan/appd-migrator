const express = require('express');
const path = require('path');
const crypto = require('crypto');
const { ControllerClient } = require('./lib/controller');
const { ENV_PATH, getConnection, saveConnection, tlsOptions } = require('./lib/envstore');
const { kindsFor, jobs, newJob, runMigration, listInventory, errInfo } = require('./lib/migrate');

const app = express();
app.use(express.json({ limit: '5mb' }));
app.use(express.static(path.join(__dirname, 'public')));

// Credentials stay server-side; the browser only gets a session handle.
// sessionId -> { source?, destination?: ControllerClient, appTypes: { source?, destination?: Map(appId -> APM|BROWSER|MOBILE) } }
const sessions = new Map();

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
  sessions.set(id, { appTypes: {} });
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
    saveConnection(role, { url, account, clientName, clientSecret, ...tlsOptions(req.body) });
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
  const tls = tlsOptions(req.body);
  let client;
  try {
    client = new ControllerClient({ url, account, clientName, clientSecret, tls });
  } catch (e) {
    return res.status(400).json({ error: e.message });
  }
  try {
    await client.getToken();
    const apps = await client.listAllApplications();
    s[role] = client;
    s.appTypes[role] = new Map(apps.map((a) => [String(a.id), a.type]));
    res.json({ ok: true, applications: apps, tlsInsecure: tls.insecure && /^https:/i.test(url) });
  } catch (e) {
    sendErr(res, e);
  }
});

// Inventory of migratable configuration for an application (kinds depend on its type).
app.get('/api/inventory/:role/:appId', async (req, res) => {
  const s = getSession(req);
  const client = s && s[req.params.role];
  if (!client) return res.status(400).json({ error: `Not connected to ${req.params.role}` });
  const appType = s.appTypes[req.params.role]?.get(String(req.params.appId)) || 'APM';
  const out = {};
  const errors = [];
  for (const kind of kindsFor(appType)) {
    try {
      out[kind] = await listInventory(client, req.params.appId, kind);
    } catch (e) {
      out[kind] = [];
      errors.push({ kind, ...errInfo(e) });
    }
  }
  res.json({ appType, inventory: out, errors });
});

app.post('/api/migrate', (req, res) => {
  const s = getSession(req);
  if (!s?.source || !s?.destination) return res.status(400).json({ error: 'Connect both controllers first' });
  const { srcAppId, dstAppId, selection, conflict, renameSuffix, dryRun } = req.body || {};
  if (!srcAppId || !dstAppId || !selection) return res.status(400).json({ error: 'srcAppId, dstAppId and selection are required' });
  const srcType = s.appTypes.source?.get(String(srcAppId)) || 'APM';
  const dstType = s.appTypes.destination?.get(String(dstAppId)) || 'APM';
  if (srcType !== dstType) return res.status(400).json({ error: `Source is a ${srcType} application but destination is ${dstType}: both must be the same type` });
  const job = newJob();
  runMigration(job, s.source, s.destination, { srcAppId, dstAppId, selection, conflict, renameSuffix, dryRun, appType: srcType });
  res.json({ jobId: job.id });
});

app.get('/api/jobs/:id', (req, res) => {
  const job = jobs.get(req.params.id);
  if (!job) return res.status(404).json({ error: 'Unknown job' });
  res.json(job);
});

const PORT = Number(process.env.PORT) || 3000;
app.listen(PORT, '127.0.0.1', () => console.log(`AppD migrator on http://localhost:${PORT}`));
