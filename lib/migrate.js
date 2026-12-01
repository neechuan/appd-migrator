// Migration engine: Extraction -> Transformation -> Deployment.
// Deploy order respects references: schedules -> actions -> health rules -> policies.

const crypto = require('crypto');

const KINDS = ['schedules', 'actions', 'health-rules', 'policies'];
const jobs = new Map();

function newJob() {
  const job = {
    id: crypto.randomUUID(),
    status: 'running', // running | done | failed
    phase: 'extraction',
    progress: { extraction: 0, transformation: 0, deployment: 0 },
    results: [], // {kind, name, action: created|updated|renamed|skipped|failed, detail}
    log: [], // {time, level, message, status?}
  };
  jobs.set(job.id, job);
  return job;
}

function log(job, level, message, status) {
  job.log.push({ time: new Date().toISOString(), level, message, status });
}

function errInfo(e) {
  const status = e.status;
  let hint = '';
  if (status === 401) hint = ' (401 Unauthorized: check client name/secret/account, or the token expired)';
  else if (status === 403) hint = ' (403 Forbidden: API client role lacks permission)';
  else if (status === 409) hint = ' (409 Conflict: name already exists)';
  else if (status >= 500) hint = ' (server error on Controller)';
  return { status, message: e.message + hint };
}

/** Rewrite cross-references after renames. */
function rewriteRefs(kind, body, renames) {
  if (kind === 'health-rules' && body.scheduleName && renames.schedules[body.scheduleName]) {
    body.scheduleName = renames.schedules[body.scheduleName];
  }
  if (kind === 'policies') {
    for (const a of body.actions || []) {
      if (a.actionName && renames.actions[a.actionName]) a.actionName = renames.actions[a.actionName];
    }
    const scope = body.events?.healthRuleEvents?.healthRuleScope;
    if (scope && Array.isArray(scope.healthRules)) {
      scope.healthRules = scope.healthRules.map((n) => renames['health-rules'][n] || n);
    }
  }
  return body;
}

/**
 * @param src ControllerClient
 * @param dst ControllerClient
 * @param opts {srcAppId, dstAppId, selection: {kind: [ids]}, conflict: skip|overwrite|rename, renameSuffix, dryRun}
 */
async function runMigration(job, src, dst, opts) {
  const { srcAppId, dstAppId, selection, conflict = 'skip', renameSuffix = ' (migrated)', dryRun = false } = opts;
  const kinds = KINDS.filter((k) => (selection[k] || []).length);
  const total = kinds.reduce((n, k) => n + selection[k].length, 0);
  if (!total) throw new Error('Nothing selected');

  try {
    // ---------- Extraction ----------
    job.phase = 'extraction';
    log(job, 'info', `Extracting ${total} item(s) from source app ${srcAppId}`);
    const extracted = {};
    let done = 0;
    for (const kind of kinds) {
      extracted[kind] = [];
      for (const id of selection[kind]) {
        try {
          extracted[kind].push(await src.get(srcAppId, kind, id));
        } catch (e) {
          const { status, message } = errInfo(e);
          log(job, 'error', `Extract ${kind}/${id} failed: ${message}`, status);
          job.results.push({ kind, name: `id ${id}`, action: 'failed', detail: message });
          if (status === 401) throw e;
        }
        job.progress.extraction = Math.round((++done / total) * 100);
      }
    }

    // ---------- Transformation ----------
    job.phase = 'transformation';
    log(job, 'info', 'Reading destination inventory and transforming payloads');
    const existing = {};
    for (const kind of kinds) {
      const list = (await dst.list(dstAppId, kind)) || [];
      existing[kind] = new Map(list.map((x) => [x.name, x.id]));
    }
    const renames = { schedules: {}, actions: {}, 'health-rules': {}, policies: {} };
    const plan = [];
    done = 0;
    const extractedTotal = kinds.reduce((n, k) => n + extracted[k].length, 0) || 1;
    for (const kind of kinds) {
      for (const item of extracted[kind]) {
        const body = structuredClone(item);
        delete body.id;
        const originalName = body.name;
        const existingId = existing[kind].get(originalName);
        let op = 'create';
        if (existingId !== undefined) {
          if (conflict === 'skip') op = 'skip';
          else if (conflict === 'overwrite') op = 'update';
          else {
            let n = originalName + renameSuffix;
            let i = 2;
            while (existing[kind].has(n)) n = `${originalName}${renameSuffix} ${i++}`;
            body.name = n;
            renames[kind][originalName] = n;
            op = 'rename';
          }
        }
        plan.push({ kind, originalName, existingId, op, body });
        job.progress.transformation = Math.round((++done / extractedTotal) * 100);
      }
    }
    // Rewrite references once all renames are known.
    for (const p of plan) rewriteRefs(p.kind, p.body, renames);
    job.progress.transformation = 100;

    // ---------- Deployment ----------
    job.phase = 'deployment';
    log(job, 'info', `${dryRun ? '[DRY RUN] ' : ''}Deploying ${plan.length} item(s) to destination app ${dstAppId}`);
    done = 0;
    for (const p of plan) {
      const label = `${p.kind}: "${p.originalName}"`;
      try {
        if (p.op === 'skip') {
          job.results.push({ kind: p.kind, name: p.originalName, action: 'skipped', detail: 'exists on destination' });
          log(job, 'warn', `Skipped ${label} (already exists)`);
        } else if (dryRun) {
          job.results.push({ kind: p.kind, name: p.originalName, action: `would-${p.op}`, detail: p.op === 'rename' ? `as "${p.body.name}"` : '' });
        } else if (p.op === 'update') {
          await dst.update(dstAppId, p.kind, p.existingId, { ...p.body, id: p.existingId });
          job.results.push({ kind: p.kind, name: p.originalName, action: 'updated', detail: '' });
          log(job, 'info', `Updated ${label}`);
        } else {
          await dst.create(dstAppId, p.kind, p.body);
          const action = p.op === 'rename' ? 'renamed' : 'created';
          job.results.push({ kind: p.kind, name: p.originalName, action, detail: p.op === 'rename' ? `as "${p.body.name}"` : '' });
          log(job, 'info', `${action === 'renamed' ? `Created as "${p.body.name}"` : 'Created'} ${label}`);
        }
      } catch (e) {
        const { status, message } = errInfo(e);
        job.results.push({ kind: p.kind, name: p.originalName, action: 'failed', detail: message });
        log(job, 'error', `Deploy ${label} failed: ${message}`, status);
        if (status === 401) throw e;
      }
      job.progress.deployment = Math.round((++done / (plan.length || 1)) * 100);
    }
    job.progress.deployment = 100;
    job.status = 'done';
    log(job, 'info', 'Migration finished');
  } catch (e) {
    const { status, message } = errInfo(e);
    job.status = 'failed';
    log(job, 'error', `Migration aborted: ${message}`, status);
  }
}

module.exports = { KINDS, jobs, newJob, runMigration, errInfo };
