// Data collectors via the Controller restui API (the services behind the Controller's Data Collectors page):
//  - HTTP request data collectors (HttpdcUiService)
//  - method invocation (POJO) data collectors (MidcUiService)
// Collectors are matched by name. Business transaction assignments (bt.dataGathererConfigIds) are mapped
// to the destination by tier + BT name; assignments are only added, never removed.

const KINDS = ['data-collectors'];
const TYPES = { http: 'HTTP', pojo: 'Method invocation' };

/** Collectors plus the source BT ids each one is applied to: [{...config, btIds}]. */
async function listCollectors(client, appId) {
  const [configs, bts] = await Promise.all([client.getDataCollectors(appId), client.getBusinessTransactionConfigs(appId)]);
  const btIds = new Map();
  for (const bt of bts || []) {
    for (const id of bt.dataGathererConfigIds || []) btIds.set(id, [...(btIds.get(id) || []), bt.id]);
  }
  return (configs || []).map((c) => ({ ...c, btIds: btIds.get(c.id) || [] }));
}

/**
 * Destination payload: Controller ids are dropped (nested objects become new) and nested applicationIds
 * (e.g. analytics field configs) point at the destination. For updates the destination's top-level
 * id/version, method definition id and same-named method data gatherer ids/versions are reused.
 */
function buildCollector(src, { name, appId, existing }) {
  const c = structuredClone(src);
  delete c.btIds;
  const walk = (o) => {
    if (Array.isArray(o)) return o.forEach(walk);
    if (!o || typeof o !== 'object') return;
    if ('id' in o) o.id = null;
    if ('version' in o) o.version = 0;
    if ('applicationId' in o) o.applicationId = Number(appId);
    Object.values(o).forEach(walk);
  };
  walk(c);
  c.name = name;
  if (existing) {
    c.id = existing.id;
    c.version = existing.version;
    if (c.definition && existing.definition) Object.assign(c.definition, { id: existing.definition.id, version: existing.definition.version });
    const exMethods = new Map((existing.methodDataGathererConfigs || []).map((m) => [m.name, m]));
    for (const m of c.methodDataGathererConfigs || []) {
      const ex = exMethods.get(m.name);
      if (ex) Object.assign(m, { id: ex.id, version: ex.version });
    }
  } else {
    delete c.id;
    delete c.version;
  }
  return c;
}

function detail(c) {
  const count = (a) => (Array.isArray(a) ? a.length : 0);
  const parts = [TYPES[c.type] || c.type];
  if (c.type === 'pojo') {
    const d = c.definition;
    if (d) parts.push([d.className, d.methodName].filter(Boolean).join('.'));
    parts.push(`${count(c.methodDataGathererConfigs)} field(s)`);
  } else if (c.type === 'http') {
    const n = count(c.requestParameters) + count(c.cookieNames) + count(c.sessionKeys) + count(c.headers);
    parts.push(`${n} item(s)`);
  }
  parts.push([c.enabledForApm && 'snapshots', c.enabledForAnalytics && 'analytics'].filter(Boolean).join(' + ') || 'disabled');
  parts.push(`${c.btIds.length} BT(s)${c.attachToNewDiscoveredBTs ? ' + new BTs' : ''}`);
  return parts.join(' · ');
}

const HANDLERS = {
  'data-collectors': {
    key: (c) => c.name,
    display: (c) => `${c.name} [${TYPES[c.type] || c.type}]`,
    isFixed: () => false,
    listAll: listCollectors,
    async listInventory(client, appId) {
      return (await listCollectors(client, appId)).map((c) => ({ id: c.name, name: this.display(c), enabled: c.enabledForApm !== false || c.enabledForAnalytics === true, detail: detail(c) }));
    },
    async deploy(dst, dstAppId, p, ctx) {
      const src = p.item.config;
      if (!TYPES[src.type]) throw new Error(`${src.type} data collectors are not supported`);
      if (p.existing && p.existing.type !== src.type) throw new Error(`a ${TYPES[p.existing.type] || p.existing.type} data collector with this name exists on the destination`);
      const { ids, missing } = src.btIds.length ? await ctx.btMap(src.btIds) : { ids: [], missing: [] };
      const config = buildCollector(src, { name: p.body.name, appId: dstAppId, existing: p.existing });
      let applied = ids.length;
      if (p.existing) {
        await dst.updateDataCollector(config);
        const newIds = ids.filter((id) => !(p.existing.btIds || []).includes(id));
        if (newIds.length) await dst.applyDataCollectorToBTs(src.type, p.existing.id, newIds);
        applied = newIds.length;
      } else {
        await dst.createDataCollector(config, ids);
      }
      const parts = [applied && `applied to ${applied} BT(s)`, missing.length && `BTs not found on destination: ${missing.join(', ')}`].filter(Boolean);
      return { detail: parts.join('; '), warn: missing.length > 0 };
    },
  },
};

module.exports = { KINDS, HANDLERS, buildCollector, listCollectors };
