// Migration engine: Extraction -> Transformation -> Deployment.
// Deploy order follows the Config Exporter sequence: app agent properties, call graph settings,
// error detection, JMX rules, slow transaction thresholds, metric baselines, then Config 2.0 scopes,
// then Config 2.0 rules (placed into scopes by name), then transaction detection rules (XML), then
// backend detection rules, custom exit points, service endpoint detection, custom service endpoints,
// information points and data collectors, then alerting in reference order: action templates -> schedules -> actions ->
// health rules -> policies -> action suppressions.

const crypto = require('crypto');
const { parseTxDoc, buildRuleDoc } = require('./txdetection');
const cfg2 = require('./config2');
const backends = require('./backends');
const appsettings = require('./appsettings');
const instrumentation = require('./instrumentation');
const eum = require('./eum');
const hrxml = require('./healthrulexml');
const templates = require('./templates');
const datacollectors = require('./datacollectors');

const CFG2_KINDS = ['tx-scopes', 'tx-rules'];
const TX_KINDS = { 'tx-auto': 'auto', 'tx-custom': 'custom' };
// Kinds handled by key-based handlers ({listAll, listInventory, key, display, isFixed, renameName?, missingDetail?, deploy}).
const KEYED = { ...appsettings.HANDLERS, ...instrumentation.HANDLERS, ...backends.HANDLERS, ...eum.HANDLERS, ...templates.HANDLERS, ...datacollectors.HANDLERS };
const ALERT_KINDS = [...templates.KINDS, 'schedules', 'actions', 'health-rules', 'policies', 'action-suppressions'];
const KINDS = [
  'agent-properties', 'call-graph', 'error-detection', 'jmx-rules', 'tx-thresholds', 'baselines',
  ...eum.KINDS,
  ...CFG2_KINDS, ...Object.keys(TX_KINDS),
  'backend-detection', 'custom-exit-points', 'service-endpoint-detection', 'custom-service-endpoints', 'information-points', 'data-collectors',
  ...ALERT_KINDS,
];
// Kinds offered per application type (Config Exporter runbook sections 3.2, 3.3 and 3.5), in deploy order.
const KINDS_BY_TYPE = {
  APM: KINDS.filter((k) => !eum.KINDS.includes(k)),
  BROWSER: ['baselines', 'browser-config', ...ALERT_KINDS],
  MOBILE: ['baselines', 'mobile-config', ...ALERT_KINDS],
};
const kindsFor = (appType = 'APM') => KINDS_BY_TYPE[appType] || KINDS_BY_TYPE.APM;
const jobs = new Map();

/** Kinds whose items are selected by name/key rather than by Controller entity id. */
const isNamedKind = (kind) => Boolean(TX_KINDS[kind]) || CFG2_KINDS.includes(kind) || Boolean(KEYED[kind]);

/**
 * Inventory for the UI: [{id, name, enabled, detail?}]. Scopes and transaction rules are identified by name;
 * backend detection rules and custom exit points by "agentType|name"; per-agent settings by agent type.
 */
async function listInventory(client, appId, kind) {
  if (kind === 'tx-scopes') return cfg2.listScopeInventory(client, appId);
  if (kind === 'tx-rules') return cfg2.listRuleInventory(client, appId);
  if (KEYED[kind]) return KEYED[kind].listInventory(client, appId);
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
  if (kind === 'health-rules' && body.xml) {
    // XML fallback rules: name, schedule and baseline references live inside the XML document.
    body.xml = hrxml.rewriteHealthRuleXml(body.xml, { name: body.name, schedules: renames.schedules, baselines: renames.baselines });
    return body;
  }
  if (kind === 'tx-rules' && renames['tx-scopes'][body.scopeName]) {
    body.scopeName = renames['tx-scopes'][body.scopeName];
  }
  if (kind === 'health-rules' && body.scheduleName && renames.schedules[body.scheduleName]) {
    body.scheduleName = renames.schedules[body.scheduleName];
  }
  if (kind === 'health-rules' && Object.keys(renames.baselines).length) {
    // Baseline conditions are nested inside the criteria (evalDetail.baselineName).
    const walk = (o) => {
      if (!o || typeof o !== 'object') return;
      if (typeof o.baselineName === 'string' && renames.baselines[o.baselineName]) o.baselineName = renames.baselines[o.baselineName];
      Object.values(o).forEach(walk);
    };
    walk(body);
  }
  if (kind === 'actions') {
    if (body.emailTemplateName && renames['email-templates'][body.emailTemplateName]) body.emailTemplateName = renames['email-templates'][body.emailTemplateName];
    if (body.httpRequestTemplateName && renames['http-templates'][body.httpRequestTemplateName]) body.httpRequestTemplateName = renames['http-templates'][body.httpRequestTemplateName];
  }
  if (kind === 'policies') {
    for (const a of body.actions || []) {
      if (a.actionName && renames.actions[a.actionName]) a.actionName = renames.actions[a.actionName];
    }
  }
  const hrScope = kind === 'policies' ? body.events?.healthRuleEvents?.healthRuleScope : kind === 'action-suppressions' ? body.healthRuleScope : null;
  if (hrScope && Array.isArray(hrScope.healthRules)) {
    hrScope.healthRules = hrScope.healthRules.map((n) => renames['health-rules'][n] || n);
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
 * Fetch an alerting item by id. Health rules the Alert & Respond API cannot represent (some EUM
 * rule types) are exported as XML instead: {name, xml}. names caches the source id -> name list.
 */
async function getAlertingItem(src, appId, kind, id, names) {
  try {
    return await src.get(appId, kind, id);
  } catch (e) {
    if (kind !== 'health-rules' || !hrxml.isUnsupportedByAlertingApi(e)) throw e;
    names.map ??= new Map(((await src.list(appId, kind)) || []).map((x) => [String(x.id), x.name]));
    const name = names.map.get(String(id));
    if (!name) throw e;
    const xml = await src.exportHealthRuleXml(appId, name);
    if (!/<health-rule>/.test(xml)) throw new Error(`XML export of health rule "${name}" returned no rule`);
    return { name, xml };
  }
}

/**
 * @param src ControllerClient
 * @param dst ControllerClient
 * @param opts {srcAppId, dstAppId, selection: {kind: [ids]}, conflict: skip|overwrite|rename, renameSuffix, dryRun,
 *   appType: APM|BROWSER|MOBILE (only kinds for that type are migrated)}
 */
async function runMigration(job, src, dst, opts) {
  const { srcAppId, dstAppId, selection, conflict = 'skip', renameSuffix = ' (migrated)', dryRun = false, appType = 'APM' } = opts;
  const kinds = kindsFor(appType).filter((k) => (selection[k] || []).length);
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
    const keyedSrc = {};
    const srcHealthRuleNames = {};
    for (const kind of kinds) {
      extracted[kind] = [];
      if (isNamedKind(kind)) {
        try {
          if (TX_KINDS[kind]) txDocs[kind] = parseTxDoc(await src.exportTxRules(srcAppId, TX_KINDS[kind]));
          else if (KEYED[kind]) keyedSrc[kind] = await KEYED[kind].listAll(src, srcAppId);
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
          } else if (KEYED[kind]) {
            const config = keyedSrc[kind].find((c) => KEYED[kind].key(c) === id);
            if (!config) throw new Error(`"${id}" not found on source`);
            extracted[kind].push({ name: config.name, config });
          } else {
            extracted[kind].push(await getAlertingItem(src, srcAppId, kind, id, srcHealthRuleNames));
          }
        } catch (e) {
          const { status, message } = errInfo(e);
          log(job, 'error', `Extract ${kind}/${id} failed: ${message}`, status);
          job.results.push({ kind, name: isNamedKind(kind) ? id : `id ${id}`, action: 'failed', detail: message });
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
      if (KEYED[kind]) {
        // Full list (inventories hide some items that always exist, e.g. unmodified default rules).
        existing[kind] = new Map((await KEYED[kind].listAll(dst, dstAppId)).map((c) => [KEYED[kind].key(c), c]));
      } else {
        const list = await listInventory(dst, dstAppId, kind);
        existing[kind] = new Map(list.map((x) => [x.name, x.id]));
      }
    }
    const renames = Object.fromEntries(KINDS.map((k) => [k, {}]));
    const plan = [];
    done = 0;
    const extractedTotal = kinds.reduce((n, k) => n + extracted[k].length, 0) || 1;
    for (const kind of kinds) {
      const handler = KEYED[kind];
      for (const item of extracted[kind]) {
        const body = isNamedKind(kind) ? { name: item.name } : structuredClone(item);
        delete body.id;
        if (kind === 'tx-rules') body.scopeName = item.scopeName;
        const originalName = body.name;
        // Keyed kinds may be unique per agent type rather than by name alone.
        const conflictKey = (n) => (handler ? handler.key({ ...item.config, name: n }) : n);
        const display = handler ? handler.display(item.config) : originalName;
        const existingId = existing[kind].get(conflictKey(originalName));
        // Fixed items (default rules, per-agent settings) always exist on the destination: update-only.
        const isFixed = Boolean(handler?.isFixed(item.config));
        if (isFixed && existingId === undefined) {
          const msg =
            handler.missingDetail?.(item.config) ||
            (item.config.agentType ? `not found on destination for agent type ${backends.agentLabel(item.config.agentType)}` : 'not found on destination');
          job.results.push({ kind, name: display, action: 'failed', detail: msg });
          log(job, 'error', `Transform ${kind}: "${display}" failed: ${msg}`);
          job.progress.transformation = Math.round((++done / extractedTotal) * 100);
          continue;
        }
        let op = 'create';
        let detail = '';
        if (existingId !== undefined) {
          if (conflict === 'skip') op = 'skip';
          else if (conflict === 'overwrite') op = 'update';
          else if (kind === 'tx-auto' || (kind === 'tx-rules' && cfg2.isAutoDiscovery(item.rule)) || isFixed) {
            // One auto discovery / default rule / setting per agent type (per scope): a renamed copy would clash.
            op = 'skip';
            detail = `exists on destination; ${isFixed ? handler.fixedLabel || 'these settings' : 'auto discovery rules'} cannot be renamed - use Overwrite`;
          } else {
            const mk = (sfx) => (handler?.renameName ? handler.renameName(originalName, sfx) : originalName + sfx);
            let n = mk(renameSuffix);
            let i = 2;
            while (existing[kind].has(conflictKey(n))) n = mk(`${renameSuffix} ${i++}`);
            body.name = n;
            renames[kind][originalName] = n;
            op = 'rename';
          }
        }
        if (TX_KINDS[kind]) body.xml = buildRuleDoc(txDocs[kind], item.rule, body.name);
        // Keyed handlers update p.existing when set, otherwise create (also for renamed copies).
        plan.push({ kind, originalName, display, existingId, existing: handler && op === 'update' ? existingId : undefined, op, body, detail, item });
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
    const keyedCtx = { btMap: backends.btMapper(src, srcAppId, dst, dstAppId) };
    for (const p of plan) {
      const label = `${p.kind}: "${p.display}"`;
      try {
        if (p.op === 'skip') {
          job.results.push({ kind: p.kind, name: p.display, action: 'skipped', detail: p.detail || 'exists on destination' });
          log(job, 'warn', `Skipped ${label} (${p.detail || 'already exists'})`);
        } else if (dryRun) {
          const into = p.kind === 'tx-rules' ? `in scope "${p.body.scopeName}"` : '';
          job.results.push({ kind: p.kind, name: p.display, action: `would-${p.op}`, detail: [p.op === 'rename' && `as "${p.body.name}"`, into].filter(Boolean).join(' ') });
        } else if (CFG2_KINDS.includes(p.kind)) {
          cfg2Ctx ||= cfg2Context(dst, dstAppId, plan, job);
          const info = await deployCfg2(cfg2Ctx, dst, dstAppId, p);
          const action = { create: 'created', update: 'updated', rename: 'renamed' }[p.op];
          const detail = [p.op === 'rename' && `as "${p.body.name}"`, info.detail].filter(Boolean).join(' ');
          job.results.push({ kind: p.kind, name: p.display, action, detail });
          log(job, info.warn ? 'warn' : 'info', `${action[0].toUpperCase()}${action.slice(1)} ${label}${detail ? ` (${detail})` : ''}`);
        } else if (KEYED[p.kind]) {
          const info = await KEYED[p.kind].deploy(dst, dstAppId, p, keyedCtx);
          const action = { create: 'created', update: 'updated', rename: 'renamed' }[p.op];
          const detail = [p.op === 'rename' && `as "${p.body.name}"`, info.detail].filter(Boolean).join('; ');
          job.results.push({ kind: p.kind, name: p.display, action, detail });
          log(job, info.warn ? 'warn' : 'info', `${action[0].toUpperCase()}${action.slice(1)} ${label}${detail ? ` (${detail})` : ''}`);
        } else if (TX_KINDS[p.kind]) {
          // Import adds new rules and overwrites same-named ones.
          const resp = (await dst.importTxRules(dstAppId, TX_KINDS[p.kind], p.body.xml)).trim();
          const action = { create: 'created', update: 'updated', rename: 'renamed' }[p.op];
          job.results.push({ kind: p.kind, name: p.display, action, detail: p.op === 'rename' ? `as "${p.body.name}"` : '' });
          log(job, 'info', `${action === 'renamed' ? `Imported as "${p.body.name}"` : `Imported (${action})`} ${label}${resp ? ` - ${resp.slice(0, 300)}` : ''}`);
        } else if (p.kind === 'health-rules' && p.body.xml) {
          const resp = hrxml.checkImportResponse(await dst.importHealthRuleXml(dstAppId, p.body.xml, p.op === 'update'));
          const action = { create: 'created', update: 'updated', rename: 'renamed' }[p.op];
          const detail = [p.op === 'rename' && `as "${p.body.name}"`, 'via XML import'].filter(Boolean).join('; ');
          job.results.push({ kind: p.kind, name: p.display, action, detail });
          log(job, 'info', `${action[0].toUpperCase()}${action.slice(1)} ${label} via XML import${resp ? ` - ${resp.slice(0, 300)}` : ''}`);
        } else if (p.op === 'update') {
          await dst.update(dstAppId, p.kind, p.existingId, { ...p.body, id: p.existingId });
          job.results.push({ kind: p.kind, name: p.display, action: 'updated', detail: '' });
          log(job, 'info', `Updated ${label}`);
        } else {
          await dst.create(dstAppId, p.kind, p.body);
          const action = p.op === 'rename' ? 'renamed' : 'created';
          job.results.push({ kind: p.kind, name: p.display, action, detail: p.op === 'rename' ? `as "${p.body.name}"` : '' });
          log(job, 'info', `${action === 'renamed' ? `Created as "${p.body.name}"` : 'Created'} ${label}`);
        }
      } catch (e) {
        const { status, message } = errInfo(e);
        job.results.push({ kind: p.kind, name: p.display, action: 'failed', detail: message });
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

module.exports = { KINDS, KINDS_BY_TYPE, kindsFor, jobs, newJob, runMigration, listInventory, errInfo, rewriteRefs };
