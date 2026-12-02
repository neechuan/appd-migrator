// Backend detection rules (backend discovery configs) and custom exit points via the
// Controller restui API. Both are configured per agent type on the application; items are
// matched across Controllers by agent type + name, and entity ids are rebuilt for the destination.
// Default backend detection rules (priority 0) exist on every application: they can only be updated.

const KINDS = ['backend-detection', 'custom-exit-points'];

const AGENT_LABELS = {
  APP_AGENT: 'Java',
  DOT_NET_APP_AGENT: '.NET',
  PHP_APP_AGENT: 'PHP',
  NODEJS_APP_AGENT: 'Node.js',
  PYTHON_APP_AGENT: 'Python',
  RUBY_APP_AGENT: 'Ruby',
  GOLANG_SDK: 'Go SDK',
  NATIVE_SDK: 'C/C++ SDK',
  NATIVE_DYNAMIC: 'C/C++ Dynamic',
  NATIVE_WEB_SERVER: 'Web Server',
  WMB_AGENT: 'WebSphere Message Broker',
};
const DEFAULT_AGENT_TYPES = Object.keys(AGENT_LABELS);

const agentLabel = (t) => AGENT_LABELS[t] || t;
const key = (c) => `${c.agentType}|${c.name}`;
const display = (c) => `${c.name} [${agentLabel(c.agentType)}]`;
const isDefaultRule = (c) => !(c.priority > 0);
const appEntity = (appId) => ({ entityType: 'APPLICATION', entityId: Number(appId) });

/** Agent types configured on the application (falls back to all known types). */
async function agentTypes(client, appId) {
  try {
    const list = (await client.getBackendMatchPointConfigs(appId)) || [];
    const types = [...new Set(list.filter((c) => c.attachedEntity?.entityType === 'APPLICATION').map((c) => c.agentType))];
    if (types.length) return types;
  } catch (e) {
    if (e.status === 401) throw e;
  }
  return DEFAULT_AGENT_TYPES;
}

/** All application-level backend detection rules or custom exit points across agent types. */
async function listAll(client, appId, kind) {
  const fetch = kind === 'backend-detection' ? (k) => client.getBackendDiscoveryConfigs(k) : (k) => client.getCustomExitPoints(k);
  const types = await agentTypes(client, appId);
  const lists = await Promise.all(types.map(async (agentType) => ((await fetch({ agentType, attachedEntity: appEntity(appId) })) || []).map((c) => ({ agentType, ...c }))));
  return lists.flat().filter((c) => !c.attachedEntity || c.attachedEntity.entityType === 'APPLICATION');
}

/** Inventory for the UI. Unmodified default backend detection rules (version 0) are omitted. */
async function listInventory(client, appId, kind) {
  const all = await listAll(client, appId, kind);
  if (kind === 'backend-detection') {
    return all
      .filter((c) => !isDefaultRule(c) || c.version !== 0)
      .map((c) => ({
        id: key(c),
        name: display(c),
        enabled: c.discoveryEnabled !== false,
        detail: [c.exitPointSubType || c.exitPointType, isDefaultRule(c) ? 'default (modified)' : `custom, priority ${c.priority}`].join(' · '),
      }));
  }
  return all.map((c) => {
    const m = c.instrumentationPoint?.methodDefinition;
    return {
      id: key(c),
      name: display(c),
      enabled: c.enabled !== false,
      detail: [c.type, m && [m.className, m.methodName].filter(Boolean).join('.')].filter(Boolean).join(' · '),
    };
  });
}

/** Reuse destination ids/versions of nested objects matched by a field, otherwise mark as new (0). */
function matchIds(items, existingItems, field) {
  return (items || []).map((x) => {
    const ex = (existingItems || []).find((e) => e[field] === x[field]);
    return { ...x, id: ex?.id ?? 0, version: ex?.version ?? 0 };
  });
}

function buildDiscoveryConfig(src, { name, appId, existing }) {
  const c = structuredClone(src);
  c.name = name;
  c.attachedEntity = appEntity(appId);
  c.id = existing?.id ?? 0;
  c.version = existing?.version ?? 0;
  c.identityOptions = matchIds(c.identityOptions, existing?.identityOptions, 'name');
  if (!existing) for (const o of c.identityOptions) for (const n of o.namingOptions || []) n.id = n.version = 0;
  c.discoveryConditions = matchIds(c.discoveryConditions, existing?.discoveryConditions, 'identityName');
  return c;
}

/**
 * Returns {exitPoint, warnings}. Business transactions referenced by the instrumentation point
 * are mapped by tier + name using btMap (async (ids) => {ids, missing}).
 */
async function buildExitPoint(src, { name, appId, existing, btMap }) {
  const e = structuredClone(src);
  const warnings = [];
  delete e.exitPointIdInString;
  delete e.typeForDisplay;
  e.name = name;
  e.attachedEntity = appEntity(appId);
  e.applicationComponentId = null;
  e.id = existing?.id ?? null;
  e.version = existing?.version ?? 0;
  for (const x of e.exitPointIdentifiers || []) x.id = null;
  const ip = e.instrumentationPoint;
  if (ip) {
    const exIp = existing?.instrumentationPoint;
    ip.id = exIp?.id ?? null;
    if (exIp && 'version' in exIp) ip.version = exIp.version;
    for (const d of ip.dataGathererConfigurations || []) d.id = null;
    for (const m of ip.customMetricDefinitions || []) {
      m.id = null;
      if (m.methodDataGathererConfig) m.methodDataGathererConfig.id = null;
    }
    if (ip.methodDefinition) {
      ip.methodDefinition.id = exIp?.methodDefinition?.id ?? null;
      for (const mc of ip.methodDefinition.matchConditions || []) {
        mc.id = null;
        if (mc.methodDataGathererConfig) mc.methodDataGathererConfig.id = null;
      }
    }
    if (!ip.applyForAllTransactions && ip.businessTransactionIds?.length) {
      const { ids, missing } = await btMap(ip.businessTransactionIds);
      ip.businessTransactionIds = ids;
      if (missing.length) warnings.push(`business transactions not found on destination: ${missing.join(', ')}`);
    }
  }
  return { exitPoint: e, warnings };
}

/** Lazily maps source business transaction ids to destination ids by tier + name. */
function btMapper(src, srcAppId, dst, dstAppId) {
  let maps;
  const btKey = (bt) => `${bt.tierName}: ${bt.name}`;
  return async (ids) => {
    maps ??= Promise.all([src.listBusinessTransactions(srcAppId), dst.listBusinessTransactions(dstAppId)]).then(([s, d]) => ({
      src: new Map((s || []).map((bt) => [bt.id, bt])),
      dst: new Map((d || []).map((bt) => [btKey(bt), bt.id])),
    }));
    const m = await maps;
    const out = { ids: [], missing: [] };
    for (const id of ids) {
      const bt = m.src.get(id);
      const dstId = bt && m.dst.get(btKey(bt));
      if (dstId !== undefined) out.ids.push(dstId);
      else out.missing.push(bt ? btKey(bt) : `id ${id}`);
    }
    return out;
  };
}

/**
 * Keyed-kind handlers used by the migration engine. deploy(dst, dstAppId, p, ctx) receives the plan entry
 * (p.item.config = source object, p.existing = destination object for updates) and ctx.btMap.
 */
const HANDLERS = {
  'backend-detection': {
    listAll: (client, appId) => listAll(client, appId, 'backend-detection'),
    listInventory: (client, appId) => listInventory(client, appId, 'backend-detection'),
    key,
    display,
    // Default rules exist on every application: update-only, never renamed.
    isFixed: isDefaultRule,
    fixedLabel: 'default backend detection',
    async deploy(dst, dstAppId, p) {
      const config = buildDiscoveryConfig(p.item.config, { name: p.body.name, appId: dstAppId, existing: p.existing });
      await (p.existing ? dst.updateBackendDiscoveryConfig(config) : dst.createBackendDiscoveryConfig(config));
      return { detail: '' };
    },
  },
  'custom-exit-points': {
    listAll: (client, appId) => listAll(client, appId, 'custom-exit-points'),
    listInventory: (client, appId) => listInventory(client, appId, 'custom-exit-points'),
    key,
    display,
    isFixed: () => false,
    async deploy(dst, dstAppId, p, ctx) {
      const { exitPoint, warnings } = await buildExitPoint(p.item.config, { name: p.body.name, appId: dstAppId, existing: p.existing, btMap: ctx.btMap });
      await (p.existing ? dst.updateCustomExitPoint(exitPoint) : dst.createCustomExitPoint(exitPoint));
      return { detail: warnings.join('; '), warn: warnings.length > 0 };
    },
  },
};

module.exports = { KINDS, HANDLERS, AGENT_LABELS, agentLabel, key, display, isDefaultRule, listAll, listInventory, buildDiscoveryConfig, buildExitPoint, btMapper };
