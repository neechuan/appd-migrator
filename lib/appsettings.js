// Application-level agent settings via the Controller restui API:
//  - app agent properties (per agent type; properties matched by definition name)
//  - call graph settings (per agent type, part of the application configuration)
//  - metric baselines (named)
// Agent properties and call graph settings always exist on the destination: they are update-only.

const { agentLabel } = require('./backends');

const KINDS = ['agent-properties', 'call-graph', 'baselines'];

const EXTRA_LABELS = { NATIVE_APP_AGENT: 'C/C++', APM_APP_AGENT: 'APM Agent' };
const label = (agentType) => EXTRA_LABELS[agentType] || agentLabel(agentType);
const appEntity = (appId) => ({ entityType: 'APPLICATION', entityId: Number(appId) });
const perAgent = (name) => ({
  key: (c) => c.agentType,
  display: (c) => `${name} [${label(c.agentType)}]`,
  isFixed: () => true,
});

// ---------- App agent properties ----------

const AGENT_PROPERTIES = 'App Agent Properties';

async function listAgentConfigs(client, appId) {
  const summaries = (await client.getAgentConfigurationSummaries(appId)) || [];
  const types = [...new Set(summaries.filter((s) => s.attachedEntity?.entityType === 'APPLICATION').map((s) => s.agentType))];
  const configs = await Promise.all(types.map((agentType) => client.getAgentConfiguration({ agentType, attachedEntity: appEntity(appId) })));
  return configs.filter(Boolean).map((c) => ({ ...c, name: AGENT_PROPERTIES }));
}

const propName = (p) => p.definition?.name;

/**
 * Apply source property values onto the destination configuration. Properties are matched by name;
 * properties missing on the destination are added. Destination-only properties are kept.
 */
function buildAgentConfig(src, existing) {
  const config = structuredClone(existing);
  delete config.name; // display-only field added by listAgentConfigs; the Controller rejects unknown fields
  config.properties ||= [];
  const byName = new Map(config.properties.map((p) => [propName(p), p]));
  const changed = [];
  const added = [];
  for (const sp of src.properties || []) {
    const dp = byName.get(propName(sp));
    if (dp) {
      if (dp.stringValue !== sp.stringValue || dp.fileBinary !== sp.fileBinary) changed.push(propName(sp));
      dp.stringValue = sp.stringValue;
      dp.fileBinary = sp.fileBinary;
    } else {
      config.properties.push({ ...structuredClone(sp), id: 0, version: 0, definition: { ...structuredClone(sp.definition), id: 0, version: 0 } });
      added.push(propName(sp));
    }
  }
  return { config, changed, added };
}

// ---------- Call graph settings ----------

const CALL_GRAPH = 'Call Graph Settings';
// Agent types offered by the Controller's Call Graph Settings page, with their applicationConfiguration field.
const CALL_GRAPH_FIELDS = {
  APP_AGENT: 'callGraphConfiguration',
  DOT_NET_APP_AGENT: 'dotNetCallGraphConfiguration',
  PHP_APP_AGENT: 'phpCallGraphConfiguration',
  NODEJS_APP_AGENT: 'nodeJsCallGraphConfiguration',
  PYTHON_APP_AGENT: 'pythonCallGraphConfiguration',
};

async function listCallGraphConfigs(client, appId) {
  const appConfig = (await client.getApplicationConfiguration(appId)) || {};
  return Object.entries(CALL_GRAPH_FIELDS)
    .filter(([, field]) => appConfig[field])
    .map(([agentType, field]) => ({ agentType, name: CALL_GRAPH, config: appConfig[field] }));
}

function callGraphDetail(c) {
  const parts = [];
  if (c.samplingRateInMilliSeconds != null) parts.push(`sampling ${c.samplingRateInMilliSeconds} ms`);
  if (Array.isArray(c.excludedPackages)) parts.push(`${c.excludedPackages.length} excluded`);
  if (Array.isArray(c.includedPackages)) parts.push(`${c.includedPackages.length} included`);
  return parts.join(' · ');
}

// ---------- Metric baselines ----------

/**
 * Controller rule for baseline names: letter first, then letters, digits, space, _ or -, max 50 chars.
 * The base name is shortened so that the (cleaned) suffix is always kept.
 */
function baselineName(name, suffix = '') {
  const clean = (s) => String(s).replace(/[^a-zA-Z0-9 _-]/g, '').replace(/\s+/g, ' ');
  const sfx = clean(suffix).trimEnd().slice(0, 40);
  const base = clean(name).trim().replace(/^[^a-zA-Z]+/, '') || 'Baseline';
  return `${base.slice(0, 50 - sfx.length).trimEnd()}${sfx}`;
}

function baselineDetail(b) {
  const window = b.allData ? 'all data' : b.fixed ? `fixed ${new Date(b.fixedStartTime).toISOString().slice(0, 10)} - ${new Date(b.fixedEndTime).toISOString().slice(0, 10)}` : `last ${b.numberOfDays} days`;
  return [b.seasonality === 'NONE' ? 'no trend' : `${String(b.seasonality).toLowerCase()} trend`, window, b.defaultBaseline && 'default'].filter(Boolean).join(' · ');
}

/** Keyed-kind handlers used by the migration engine (see backends.HANDLERS). */
const HANDLERS = {
  'agent-properties': {
    ...perAgent(AGENT_PROPERTIES),
    listAll: listAgentConfigs,
    async listInventory(client, appId) {
      return (await listAgentConfigs(client, appId))
        .filter((c) => c.properties?.length)
        .map((c) => {
          const nonDefault = c.properties.filter((p) => p.stringValue !== p.definition?.defaultStringValue).length;
          return { id: c.agentType, name: this.display(c), enabled: true, detail: `${c.properties.length} properties · ${nonDefault} non-default` };
        });
    },
    async deploy(dst, dstAppId, p) {
      const { config, changed, added } = buildAgentConfig(p.item.config, p.existing);
      if (changed.length || added.length) await dst.updateAgentConfiguration(config);
      const detail = [`${changed.length} value(s) changed`, added.length && `added: ${added.join(', ')}`].filter(Boolean).join('; ');
      return { detail: changed.length || added.length ? detail : 'already identical' };
    },
  },
  'call-graph': {
    ...perAgent(CALL_GRAPH),
    listAll: listCallGraphConfigs,
    async listInventory(client, appId) {
      return (await listCallGraphConfigs(client, appId)).map((c) => ({ id: c.agentType, name: this.display(c), enabled: true, detail: callGraphDetail(c.config) }));
    },
    async deploy(dst, dstAppId, p) {
      const config = { ...structuredClone(p.item.config.config), id: p.existing.config.id, version: p.existing.config.version };
      await dst.saveCallGraphConfiguration(dstAppId, p.item.config.agentType, config);
      return { detail: '' };
    },
  },
  baselines: {
    key: (b) => b.name,
    display: (b) => b.name,
    isFixed: () => false,
    renameName: baselineName,
    listAll: async (client, appId) => (await client.getBaselines(appId)) || [],
    async listInventory(client, appId) {
      return ((await client.getBaselines(appId)) || []).map((b) => ({ id: b.name, name: b.name, enabled: true, detail: baselineDetail(b) }));
    },
    async deploy(dst, dstAppId, p) {
      const src = p.item.config;
      const b = structuredClone(src);
      b.name = p.body.name;
      b.applicationId = Number(dstAppId);
      let current;
      if (p.existing) {
        // Refetch: marking another baseline as default bumps versions of the others.
        current = ((await dst.getBaselines(dstAppId)) || []).find((x) => x.id === p.existing.id);
        if (!current) throw new Error('baseline no longer exists on destination');
        Object.assign(b, { id: current.id, version: current.version, defaultBaseline: current.defaultBaseline });
        await dst.updateBaseline(b);
      } else {
        delete b.id;
        delete b.version;
        b.defaultBaseline = false;
        await dst.createBaseline(b);
      }
      if (src.defaultBaseline && !current?.defaultBaseline) {
        const deployed = ((await dst.getBaselines(dstAppId)) || []).find((x) => x.name === b.name);
        if (!deployed) throw new Error('baseline not found on destination after deployment');
        await dst.markDefaultBaseline(deployed.id);
        return { detail: 'set as default baseline' };
      }
      return { detail: '' };
    },
  },
};

module.exports = { KINDS, HANDLERS, label, buildAgentConfig, baselineName };
