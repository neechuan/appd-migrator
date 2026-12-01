// Migration engine: Extraction -> Transformation -> Deployment.
// Deploy order: Config 2.0 scopes, then Config 2.0 rules (placed into scopes by name), then
// transaction detection rules (XML), then alerting in reference order:
// schedules -> actions -> health rules -> policies.

const crypto = require('crypto');
const { parseTxDoc, buildRuleDoc } = require('./txdetection');
const cfg2 = require('./config2');

const CFG2_KINDS = ['tx-scopes', 'tx-rules'];
const TX_KINDS = { 'tx-auto': 'auto', 'tx-custom': 'custom' };
const ALERT_KINDS = ['schedules', 'actions', 'health-rules', 'policies'];
const KINDS = [...CFG2_KINDS, ...Object.keys(TX_KINDS), ...ALERT_KINDS];
const jobs = new Map();

/** Inventory for the UI: [{id, name, enabled, detail?}]. Scopes and transaction rules are identified by name. */
async function listInventory(client, appId, kind) {
  if (kind === 'tx-scopes') return cfg2.listScopeInventory(client, appId);
  if (kind === 'tx-rules') return cfg2.listRuleInventory(client, appId);
  if (TX_KINDS[kind]) {
    let xml;
    try {
      xml = await client.exportTxRules(appId, TX_KINDS[kind]);
    } catch (e) {
      // Controller answers 400 "There are no rules ..." for an empty configuration.
      if (e.status === 400 && /no rules/i.test(e.message)) return [];
      throw e;
    }
    const { rules } = parseTxDoc(xml);
    return rules.map((r) => ({
      id: r.name,
      name: r.name,
      enabled: r.enabled,
      detail: [r.matchType !== 'AUTO' && r.matchType, r.agentType, r.matchType !== 'AUTO' && r.entryPoints.join(', '), r.scopes.join(', ')].filter(Boolean).join(' · '),
    }));
  }
  return ((await client.list(appId, kind)) || []).map((x) => ({ id: x.id, name: x.name, enabled: x.enabled }));
}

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
  if (kind === 'tx-rules' && renames['tx-scopes'][body.scopeName]) {
    body.scopeName = renames['tx-scopes'][body.scopeName];
  }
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

/** Lazily loaded destination state for Config 2.0 deployments (reset after writes). */
function cfg2Context(dst, dstAppId, plan, job) {
  return {
    accountId: null,
    scopes: null,
    rules: null,
    tierMap: null,
    async account() {
      return (this.accountId ??= await dst.getMdsAccountId());
    },
    async getScopes() {
      return (this.scopes ??= await dst.getScopes(dstAppId));
    },
    async getRules() {
      return (this.rules ??= await dst.getRules(dstAppId));
    },
    async tiers() {
      if (!this.tierMap) {
        const names = plan.filter((p) => p.kind === 'tx-scopes' && p.op !== 'skip').flatMap((p) => cfg2.tierNames(p.item.scope));
        this.tierMap = await cfg2.resolveTiers(dst, dstAppId, names, (level, msg) => log(job, level, msg));
        this.scopes = null;
      }
      return this.tierMap;
    },
  };
}

/** Run a Config 2.0 write; on a version CONFLICT reload destination state and retry once. */
async function withConflictRetry(ctx, write) {
  try {
    await write();
  } catch (e) {
    if (e.resultType !== 'CONFLICT') throw e;
    ctx.scopes = ctx.rules = null;
    await write();
  }
}

/** Deploy one Config 2.0 scope or rule. Returns {detail, warn}. */
async function deployCfg2(ctx, dst, dstAppId, p) {
  const accountId = await ctx.account();
  const name = p.body.name;
  if (p.kind === 'tx-scopes') {
    const src = p.item.scope;
    const tierMap = await ctx.tiers();
    await withConflictRetry(ctx, async () => {
      const existing = p.op === 'update' ? (await ctx.getScopes()).find((s) => s.summary.name === p.originalName) : undefined;
      if (p.op === 'update' && !existing) throw new Error('scope no longer exists on destination');
      const scope = cfg2.buildScope(src, { name, accountId, tierMap, existing });
      await (existing ? dst.updateScope(dstAppId, scope) : dst.createScope(dstAppId, scope));
    });
    ctx.scopes = null;
    const missing = cfg2.tierNames(src).filter((n) => !tierMap.has(n));
    return missing.length ? { detail: `tiers not found on destination: ${missing.join(', ')}`, warn: true } : { detail: '' };
  }

  const scope = (await ctx.getScopes()).find((s) => s.summary.name === p.body.scopeName);
  if (!scope) throw new Error(`scope "${p.body.scopeName}" does not exist on destination - migrate it with Config 2.0 Scopes first`);
  await withConflictRetry(ctx, async () => {
    const existing = p.op === 'update' ? (await ctx.getRules()).find((m) => m.rule.summary.name === p.originalName)?.rule : undefined;
    if (p.op === 'update' && !existing) throw new Error('rule no longer exists on destination');
    const rule = cfg2.buildRule(p.item.rule, { name, accountId, existing });
    await (existing ? dst.updateRule(dstAppId, scope.summary.id, rule) : dst.createRule(dstAppId, scope.summary.id, rule));
  });
  ctx.rules = null;
  return { detail: `in scope "${scope.summary.name}"` };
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
    const txDocs = {};
    const cfg2Src = {};
    for (const kind of kinds) {
      extracted[kind] = [];
      if (TX_KINDS[kind] || CFG2_KINDS.includes(kind)) {
        try {
          if (TX_KINDS[kind]) txDocs[kind] = parseTxDoc(await src.exportTxRules(srcAppId, TX_KINDS[kind]));
          else if (kind === 'tx-scopes') cfg2Src[kind] = await src.getScopes(srcAppId);
          else cfg2Src[kind] = cfg2.scopedRules(await src.getRules(srcAppId));
        } catch (e) {
          const { status, message } = errInfo(e);
          log(job, 'error', `Export ${kind} failed: ${message}`, status);
          for (const id of selection[kind]) job.results.push({ kind, name: id, action: 'failed', detail: message });
          if (status === 401) throw e;
          done += selection[kind].length;
          continue;
        }
      }
      for (const id of selection[kind]) {
        try {
          if (TX_KINDS[kind]) {
            const rule = txDocs[kind].rules.find((r) => r.name === id);
            if (!rule) throw new Error(`Rule "${id}" not found on source`);
            extracted[kind].push({ name: rule.name, rule });
          } else if (kind === 'tx-scopes') {
            const scope = cfg2Src[kind].find((s) => s.summary.name === id);
            if (!scope) throw new Error(`Scope "${id}" not found on source`);
            extracted[kind].push({ name: id, scope });
          } else if (kind === 'tx-rules') {
            const m = cfg2Src[kind].find((x) => x.rule.summary.name === id);
            if (!m) throw new Error(`Rule "${id}" not found on source`);
            extracted[kind].push({ name: id, rule: m.rule, scopeName: m.scopeSummaries[0].name });
          } else {
            extracted[kind].push(await src.get(srcAppId, kind, id));
          }
        } catch (e) {
          const { status, message } = errInfo(e);
          log(job, 'error', `Extract ${kind}/${id} failed: ${message}`, status);
          job.results.push({ kind, name: TX_KINDS[kind] || CFG2_KINDS.includes(kind) ? id : `id ${id}`, action: 'failed', detail: message });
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
      if (!extracted[kind].length) continue;
      const list = await listInventory(dst, dstAppId, kind);
      existing[kind] = new Map(list.map((x) => [x.name, x.id]));
    }
    const renames = Object.fromEntries(KINDS.map((k) => [k, {}]));
    const plan = [];
    done = 0;
    const extractedTotal = kinds.reduce((n, k) => n + extracted[k].length, 0) || 1;
    for (const kind of kinds) {
      for (const item of extracted[kind]) {
        const isNamed = TX_KINDS[kind] || CFG2_KINDS.includes(kind);
        const body = isNamed ? { name: item.name } : structuredClone(item);
        delete body.id;
        if (kind === 'tx-rules') body.scopeName = item.scopeName;
        const originalName = body.name;
        const existingId = existing[kind].get(originalName);
        let op = 'create';
        let detail = '';
        if (existingId !== undefined) {
          if (conflict === 'skip') op = 'skip';
          else if (conflict === 'overwrite') op = 'update';
          else if (kind === 'tx-auto' || (kind === 'tx-rules' && cfg2.isAutoDiscovery(item.rule))) {
            // One auto discovery rule per agent type per scope: a renamed copy would clash.
            op = 'skip';
            detail = 'exists on destination; auto discovery rules cannot be renamed - use Overwrite';
          } else {
            let n = originalName + renameSuffix;
            let i = 2;
            while (existing[kind].has(n)) n = `${originalName}${renameSuffix} ${i++}`;
            body.name = n;
            renames[kind][originalName] = n;
            op = 'rename';
          }
        }
        if (TX_KINDS[kind]) body.xml = buildRuleDoc(txDocs[kind], item.rule, body.name);
        plan.push({ kind, originalName, existingId, op, body, detail, item });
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
    let cfg2Ctx = null;
    for (const p of plan) {
      const label = `${p.kind}: "${p.originalName}"`;
      try {
        if (p.op === 'skip') {
          job.results.push({ kind: p.kind, name: p.originalName, action: 'skipped', detail: p.detail || 'exists on destination' });
          log(job, 'warn', `Skipped ${label} (${p.detail || 'already exists'})`);
        } else if (dryRun) {
          const into = p.kind === 'tx-rules' ? `in scope "${p.body.scopeName}"` : '';
          job.results.push({ kind: p.kind, name: p.originalName, action: `would-${p.op}`, detail: [p.op === 'rename' && `as "${p.body.name}"`, into].filter(Boolean).join(' ') });
        } else if (CFG2_KINDS.includes(p.kind)) {
          cfg2Ctx ||= cfg2Context(dst, dstAppId, plan, job);
          const info = await deployCfg2(cfg2Ctx, dst, dstAppId, p);
          const action = { create: 'created', update: 'updated', rename: 'renamed' }[p.op];
          const detail = [p.op === 'rename' && `as "${p.body.name}"`, info.detail].filter(Boolean).join(' ');
          job.results.push({ kind: p.kind, name: p.originalName, action, detail });
          log(job, info.warn ? 'warn' : 'info', `${action[0].toUpperCase()}${action.slice(1)} ${label}${detail ? ` (${detail})` : ''}`);
        } else if (TX_KINDS[p.kind]) {
          // Import adds new rules and overwrites same-named ones.
          const resp = (await dst.importTxRules(dstAppId, TX_KINDS[p.kind], p.body.xml)).trim();
          const action = { create: 'created', update: 'updated', rename: 'renamed' }[p.op];
          job.results.push({ kind: p.kind, name: p.originalName, action, detail: p.op === 'rename' ? `as "${p.body.name}"` : '' });
          log(job, 'info', `${action === 'renamed' ? `Imported as "${p.body.name}"` : `Imported (${action})`} ${label}${resp ? ` - ${resp.slice(0, 300)}` : ''}`);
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

module.exports = { KINDS, jobs, newJob, runMigration, listInventory, errInfo };
