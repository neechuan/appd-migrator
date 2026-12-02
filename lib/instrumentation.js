// Instrumentation settings via the Controller restui API:
//  - error detection (per agent type, part of the application configuration)
//  - JMX rules (named rule collections with child rules)
//  - slow transaction thresholds (user and background transactions)
//  - service endpoint detection (auto-detection per agent type + entry point type)
//  - custom service endpoints (tier level, matched by tier name)
//  - information points (named)
// Error detection, thresholds and service endpoint detection always exist on the destination: update-only.

const { label } = require('./appsettings');

const KINDS = ['error-detection', 'jmx-rules', 'tx-thresholds', 'service-endpoint-detection', 'custom-service-endpoints', 'information-points'];

const appEntity = (appId) => ({ entityType: 'APPLICATION', entityId: Number(appId) });
const tierEntity = (tierId) => ({ entityType: 'APPLICATION_COMPONENT', entityId: Number(tierId) });
const count = (a) => (Array.isArray(a) ? a.length : 0);

/** Recursively set every "id" to null (new nested objects); top-level id/version are handled by the caller. */
function resetNestedIds(o) {
  if (Array.isArray(o)) return o.forEach(resetNestedIds);
  if (!o || typeof o !== 'object') return;
  for (const [k, v] of Object.entries(o)) {
    if (k === 'id') o.id = null;
    else resetNestedIds(v);
  }
}

// ---------- Error detection ----------

const ERROR_DETECTION = 'Error Detection';
// agent type -> [applicationConfiguration field, errorDetection update endpoint]
const ERROR_FIELDS = {
  APP_AGENT: ['errorConfig', 'updateErrorConfig'],
  DOT_NET_APP_AGENT: ['dotNetErrorConfig', 'updateDotNetErrorConfig'],
  PHP_APP_AGENT: ['phpErrorConfiguration', 'updatePhpErrorConfig'],
  NODEJS_APP_AGENT: ['nodeJsErrorConfiguration', 'updateNodeJsErrorConfig'],
  PYTHON_APP_AGENT: ['pythonErrorConfiguration', 'updatePythonErrorConfig'],
  NATIVE_WEB_SERVER: ['webserverErrorConfiguration', 'updateWebserverErrorConfig'],
};
// Per-business-transaction overrides (entityId = BT id).
const ENTITY_ERROR_FIELDS = ['entityErrorConfigurations', 'dotNetEntityErrorConfigurations'];

async function listErrorConfigs(client, appId) {
  const appConfig = (await client.getApplicationConfiguration(appId)) || {};
  return Object.entries(ERROR_FIELDS)
    .filter(([, [field]]) => appConfig[field])
    .map(([agentType, [field]]) => ({ agentType, name: ERROR_DETECTION, config: appConfig[field] }));
}

async function buildErrorConfig(src, existing, btMap) {
  const config = structuredClone(src);
  config.id = existing.id;
  config.version = existing.version;
  const warnings = [];
  for (const f of ['httpErrorReturnCodes', 'errorRedirectPages', 'customerLoggerDefinitions']) resetNestedIds(config[f]);
  for (const f of ENTITY_ERROR_FIELDS) {
    if (!Array.isArray(config[f]) || !config[f].length) continue;
    const mapped = [];
    const missing = [];
    for (const e of config[f]) {
      const r = await btMap([Number(e.entityId)]);
      if (!r.ids.length) {
        missing.push(...r.missing);
        continue;
      }
      resetNestedIds(e);
      mapped.push({ ...e, id: 0, entityId: String(r.ids[0]) });
    }
    config[f] = mapped;
    if (missing.length) warnings.push(`per-transaction error settings dropped, business transactions not found on destination: ${missing.join(', ')}`);
  }
  return { config, warnings };
}

// ---------- JMX rules ----------

const jmxHeader = (c, appId) => ({ enabled: c.enabled, applicationId: Number(appId), id: 0, type: c.type || 'JMX_METRIC_RULE_COLLECTION', name: c.name, description: c.description ?? '', children: null, version: 0 });

async function deployJmx(dst, dstAppId, p) {
  const src = p.item.config;
  const rules = src.children || [];
  let collection;
  if (p.existing) {
    collection = await dst.updateJmxRuleCollection({ ...p.existing, name: p.body.name, enabled: src.enabled, description: src.description ?? '' });
    collection = { ...p.existing, ...(collection || {}) };
  } else {
    collection = await dst.createJmxRuleCollection(jmxHeader({ ...src, name: p.body.name }, dstAppId));
    if (!collection?.id) collection = ((await dst.getJmxRuleCollections(dstAppId)) || []).find((c) => c.name === p.body.name);
    if (!collection?.id) throw new Error('rule collection not found on destination after creation');
  }
  const existingRules = new Map((p.existing?.children || []).map((r) => [r.name, r]));
  let created = 0;
  let updated = 0;
  for (const rule of rules) {
    const ex = existingRules.get(rule.name);
    const body = { ...structuredClone(rule), jmxCollectionId: collection.id, id: ex?.id ?? 0, version: ex?.version ?? 0 };
    if (ex) {
      await dst.updateJmxRule(body);
      updated++;
    } else {
      await dst.createJmxRule(body);
      created++;
    }
  }
  return { detail: [created && `${created} rule(s) created`, updated && `${updated} rule(s) updated`].filter(Boolean).join(', ') };
}

// ---------- Slow transaction thresholds ----------

const THRESHOLDS = 'Slow Transaction Thresholds';
const THRESHOLD_TYPES = [
  { key: 'user', background: false, label: 'User Transactions' },
  { key: 'background', background: true, label: 'Background Transactions' },
];

async function listThresholds(client, appId) {
  const quietTime = await client.getSnapshotQuietTime(appId);
  return Promise.all(
    THRESHOLD_TYPES.map(async (t) => ({ ...t, name: THRESHOLDS, config: await client.getTransactionThresholds(appId, t.background), quietTime: t.background ? undefined : quietTime }))
  );
}

function thresholdText(t) {
  if (!t) return '';
  if (t.evaluationType === 'STANDARD_DEVIATION') return `${t.standardDeviationThreshold} SD`;
  if (t.evaluationType === 'PERCENTAGE_DEVIATION') return `${t.percentageThreshold}%`;
  return `${t.staticThresholdInMillis} ms`;
}

// ---------- Service endpoint detection ----------

async function listSepMatchConfigs(client, appId) {
  const containers = (await client.getServiceEndpointContainers(appId)) || [];
  const types = [...new Set(containers.filter((c) => c.attachedEntity?.entityType === 'APPLICATION').map((c) => c.agentType))];
  const lists = await Promise.all(types.map(async (agentType) => ((await client.getServiceEndpointMatchConfigs({ agentType, attachedEntity: appEntity(appId) })) || []).map((c) => ({ agentType, ...c }))));
  return lists.flat();
}

// ---------- Custom service endpoints ----------

async function listCustomSeps(client, appId) {
  const tiers = (await client.listTiers(appId)) || [];
  const lists = await Promise.all(
    tiers.map(async (t) => ((await client.getCustomServiceEndpoints({ agentType: t.agentType, attachedEntity: tierEntity(t.id) })) || []).map((s) => ({ ...s, tierName: t.name })))
  );
  return lists.flat();
}

function buildCustomSep(src, { name, tier, existing }) {
  const s = structuredClone(src);
  delete s.tierName;
  s.name = name;
  s.definitionName = name;
  s.attachedEntity = tierEntity(tier.id);
  s.hierarchicalConfigKey = { attachedEntity: tierEntity(tier.id), agentType: s.agentType };
  if (s.matchPointRule) s.matchPointRule.ruleId = existing?.matchPointRule?.ruleId ?? null;
  if (existing) {
    s.id = existing.id;
    s.version = existing.version;
  } else {
    delete s.id;
    delete s.version;
  }
  return s;
}

// ---------- Information points ----------

function buildInfoPoint(src, { name, appId, existing }) {
  const ip = structuredClone(src);
  const topId = existing?.id;
  resetNestedIds(ip);
  ip.name = name;
  ip.applicationId = Number(appId);
  if (existing) {
    ip.id = topId;
    ip.version = existing.version;
    if (ip.methodDefinition) ip.methodDefinition.id = existing.methodDefinition?.id ?? null;
  } else {
    delete ip.id;
    delete ip.version;
  }
  return ip;
}

/** Keyed-kind handlers used by the migration engine (see backends.HANDLERS). */
const HANDLERS = {
  'error-detection': {
    key: (c) => c.agentType,
    display: (c) => `${ERROR_DETECTION} [${label(c.agentType)}]`,
    isFixed: () => true,
    listAll: listErrorConfigs,
    async listInventory(client, appId) {
      return (await listErrorConfigs(client, appId)).map((c) => ({
        id: c.agentType,
        name: this.display(c),
        enabled: true,
        detail: [
          `${count(c.config.httpErrorReturnCodes)} HTTP codes`,
          `${count(c.config.ignoreExceptions)} ignored exceptions`,
          `${count(c.config.customerLoggerDefinitions)} custom loggers`,
          ENTITY_ERROR_FIELDS.some((f) => count(c.config[f])) && 'per-transaction overrides',
        ].filter(Boolean).join(' · '),
      }));
    },
    async deploy(dst, dstAppId, p, ctx) {
      const { config, warnings } = await buildErrorConfig(p.item.config.config, p.existing.config, ctx.btMap);
      await dst.updateErrorConfig(dstAppId, ERROR_FIELDS[p.item.config.agentType][1], config);
      return { detail: warnings.join('; '), warn: warnings.length > 0 };
    },
  },
  'jmx-rules': {
    key: (c) => c.name,
    display: (c) => c.name,
    isFixed: () => false,
    listAll: async (client, appId) => (await client.getJmxRuleCollections(appId)) || [],
    async listInventory(client, appId) {
      return ((await client.getJmxRuleCollections(appId)) || []).map((c) => ({
        id: c.name,
        name: c.name,
        enabled: c.enabled !== false,
        detail: [`${count(c.children)} rules`, c.description].filter(Boolean).join(' · '),
      }));
    },
    deploy: deployJmx,
  },
  'tx-thresholds': {
    key: (c) => c.key,
    display: (c) => `${THRESHOLDS} [${c.label}]`,
    isFixed: () => true,
    listAll: listThresholds,
    async listInventory(client, appId) {
      return (await listThresholds(client, appId)).map((t) => {
        const r = t.config?.requestThresholds || {};
        return {
          id: t.key,
          name: this.display(t),
          enabled: true,
          detail: [`slow ${thresholdText(r.startingNodeSlowThreshold)}`, `very slow ${thresholdText(r.startingNodeExtremelySlowThreshold)}`, t.quietTime != null && `snapshot quiet time ${t.quietTime} min`].filter(Boolean).join(' · '),
        };
      });
    },
    async deploy(dst, dstAppId, p) {
      const { background, config, quietTime } = p.item.config;
      const dstReq = p.existing.config?.requestThresholds || {};
      // Applied as application defaults; per-transaction overrides on the destination are left unchanged.
      await dst.setRequestThresholds(dstAppId, { ...structuredClone(config.requestThresholds), id: dstReq.id, version: dstReq.version }, false, background);
      const policy = structuredClone(config.snapshotCollectionPolicy);
      delete policy.onCriticalThresholdViolation; // not accepted on save (mirrors the Controller UI)
      await dst.setSnapshotPolicy(dstAppId, policy, false, background);
      if (quietTime != null) await dst.setSnapshotQuietTime(dstAppId, quietTime);
      return { detail: '' };
    },
  },
  'service-endpoint-detection': {
    key: (c) => `${c.agentType}|${c.entryPointType}`,
    display: (c) => `${c.entryPointType} [${label(c.agentType)}]`,
    isFixed: () => true,
    listAll: listSepMatchConfigs,
    async listInventory(client, appId) {
      // Unmodified defaults (version 0) are omitted.
      return (await listSepMatchConfigs(client, appId))
        .filter((c) => c.version !== 0)
        .map((c) => ({ id: this.key(c), name: this.display(c), enabled: c.enabled !== false, detail: [c.enabled === false ? 'auto-detection disabled' : 'auto-detection enabled', c.discoveryConfig?.namingSchemeType].filter(Boolean).join(' · ') }));
    },
    async deploy(dst, dstAppId, p) {
      const ex = p.existing;
      const config = { ...structuredClone(p.item.config), id: ex.id, version: ex.version, attachedEntity: ex.attachedEntity, applicationComponentId: ex.applicationComponentId };
      await dst.updateServiceEndpointMatchConfig(config);
      return { detail: '' };
    },
  },
  'custom-service-endpoints': {
    key: (c) => `${c.tierName}|${c.name}`,
    display: (c) => `${c.name} [${c.tierName}]`,
    isFixed: () => false,
    listAll: listCustomSeps,
    async listInventory(client, appId) {
      return (await listCustomSeps(client, appId)).map((s) => ({
        id: this.key(s),
        name: this.display(s),
        enabled: s.matchPointRule?.enabled !== false,
        detail: [s.entryPointType, label(s.agentType)].filter(Boolean).join(' · '),
      }));
    },
    async deploy(dst, dstAppId, p, ctx) {
      ctx.dstTiers ??= dst.listTiers(dstAppId);
      const tierName = p.item.config.tierName;
      const tier = ((await ctx.dstTiers) || []).find((t) => t.name === tierName);
      if (!tier) throw new Error(`tier "${tierName}" not found on destination`);
      const sep = buildCustomSep(p.item.config, { name: p.body.name, tier, existing: p.existing });
      await (p.existing ? dst.updateCustomServiceEndpoint(sep) : dst.createCustomServiceEndpoint(sep));
      return { detail: '' };
    },
  },
  'information-points': {
    key: (c) => c.name,
    display: (c) => c.name,
    isFixed: () => false,
    listAll: async (client, appId) => (await client.getInformationPoints(appId)) || [],
    async listInventory(client, appId) {
      return ((await client.getInformationPoints(appId)) || []).map((ip) => {
        const m = ip.methodDefinition;
        return { id: ip.name, name: ip.name, enabled: true, detail: [label(ip.agentType), m && [m.className, m.methodName].filter(Boolean).join('.')].filter(Boolean).join(' · ') };
      });
    },
    async deploy(dst, dstAppId, p) {
      const ip = buildInfoPoint(p.item.config, { name: p.body.name, appId: dstAppId, existing: p.existing });
      await (p.existing ? dst.updateInformationPoint(ip) : dst.createInformationPoint(ip));
      return { detail: '' };
    },
  },
};

module.exports = { KINDS, HANDLERS, resetNestedIds, buildErrorConfig, buildCustomSep, buildInfoPoint };
