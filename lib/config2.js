// Config 2.0 (MDS) business transaction scopes and rules via restui/transactionConfigProto.
// Scopes and rules are matched across Controllers by name. Entity ids are account-specific,
// so payloads are rebuilt with destination ids; tiers are referenced by MDS tier UUIDs.

const crypto = require('crypto');

const SCOPE_ENTITY = 'com.appdynamics.platform.services.configuration.impl.persistenceapi.model.ConfigScopeEntity';
const RULE_ENTITY = 'com.appdynamics.platform.services.configuration.impl.persistenceapi.model.ConfigRuleEntity';
const RESOLVER = '__appd-migrator tier resolver__';

const SCOPE_TYPES = {
  ALL_TIERS_IN_APP: 'All tiers',
  SELECTED_TIERS: 'Selected tiers',
  ALL_TIERS_IN_APP_EXCEPT: 'All tiers except',
};

const tierNames = (scope) => (scope.includedTiers || []).map((t) => t.name);

function ruleKind(rule) {
  const m = rule.txMatchRule || {};
  if (m.type === 'AUTOMATIC_DISCOVERY') return 'Auto discovery';
  const t = m.txCustomRule?.type;
  return t === 'EXCLUDE' ? 'Exclude' : t === 'INCLUDE' ? 'Include' : t || rule.type;
}

function entryPoints(rule) {
  const m = rule.txMatchRule || {};
  if (m.type === 'AUTOMATIC_DISCOVERY') return (m.txAutoDiscoveryRule?.autoDiscoveryConfigs || []).map((c) => c.txEntryPointType).filter(Boolean);
  return [m.txCustomRule?.txEntryPointType].filter(Boolean);
}

const isAutoDiscovery = (rule) => rule.txMatchRule?.type === 'AUTOMATIC_DISCOVERY';

// Rules that are not mapped to any scope are inert (and include the tier resolver helper).
const scopedRules = (mappings) => mappings.filter((m) => m.scopeSummaries?.length && m.rule?.summary?.name !== RESOLVER);

async function listScopeInventory(client, appId) {
  return (await client.getScopes(appId))
    .filter((s) => s.summary.name !== RESOLVER)
    .map((s) => {
      const tiers = tierNames(s);
      return {
        id: s.summary.name,
        name: s.summary.name,
        detail: [SCOPE_TYPES[s.type] || s.type, tiers.join(', ')].filter(Boolean).join(': '),
      };
    });
}

async function listRuleInventory(client, appId) {
  return scopedRules(await client.getRules(appId)).map(({ rule, scopeSummaries }) => ({
    id: rule.summary.name,
    name: rule.summary.name,
    enabled: rule.enabled,
    detail: [ruleKind(rule), rule.agentType, entryPoints(rule).join(', '), `scope: ${scopeSummaries.map((s) => s.name).join(', ')}`]
      .filter(Boolean)
      .join(' · '),
  }));
}

const xmlEsc = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

/** Import document creating the resolver scope over the given tiers, with an inert (disabled) helper rule. */
function resolverDoc(names) {
  const match = JSON.stringify({
    type: 'CUSTOM',
    txcustomrule: {
      type: 'EXCLUDE',
      txentrypointtype: 'SERVLET',
      matchconditions: [{ type: 'HTTP', httpmatch: { uri: { type: 'EQUALS', matchstrings: ['/__appd-migrator-tier-resolver__'] }, parameters: [], headers: [], cookies: [] } }],
      actions: [],
      properties: [],
    },
    agenttype: 'APPLICATION_SERVER',
  });
  const name = xmlEsc(RESOLVER);
  return `<mds-data>
    <scope-list>
        <scope scope-description="" scope-name="${name}" scope-type="SELECTED_TIERS" scope-version="0">
            <included-tiers>${names.map((n) => `<tier-name>${xmlEsc(n)}</tier-name>`).join('')}</included-tiers>
        </scope>
    </scope-list>
    <rule-list>
        <rule agent-type="APPLICATION_SERVER" enabled="false" priority="0" rule-description="" rule-name="${name}" rule-type="TX_MATCH_RULE" version="0">
            <tx-match-rule>${xmlEsc(match)}</tx-match-rule>
        </rule>
    </rule-list>
    <scope-rule-mapping-list>
        <scope-rule-mapping scope-name="${name}"><rule rule-description="" rule-name="${name}"/></scope-rule-mapping>
    </scope-rule-mapping-list>
</mds-data>`;
}

/**
 * Map tier names to destination tier references ({id, type, accountId, name}).
 * Known tiers come from existing destination scopes. Unknown ones are resolved by importing a
 * temporary scope (the XML import API references tiers by name), reading it back and deleting it.
 * The disabled helper rule is left unmapped (no scope => no effect) and reused on later runs.
 */
async function resolveTiers(client, appId, names, log = () => {}) {
  const map = new Map();
  const collect = (scopes) => {
    for (const s of scopes) for (const t of s.includedTiers || []) if (!map.has(t.name)) map.set(t.name, t);
  };
  collect(await client.getScopes(appId));
  const missing = [...new Set(names)].filter((n) => !map.has(n));
  if (!missing.length) return map;

  log('info', `Resolving destination tier ids for: ${missing.join(', ')}`);
  try {
    await client.importTxRules(appId, 'custom', resolverDoc(missing));
  } catch (e) {
    log('warn', `Tier resolution import failed: ${e.message}`);
  }
  const temp = (await client.getScopes(appId)).filter((s) => s.summary.name === RESOLVER);
  collect(temp);
  if (temp.length) await client.deleteScopes(temp.map((s) => s.summary.id));
  return map;
}

/** Scope payload for the destination. existing = destination scope being overwritten. */
function buildScope(src, { name, accountId, tierMap, existing }) {
  const scope = {
    type: src.type,
    summary: {
      id: existing?.summary.id || crypto.randomUUID(),
      type: SCOPE_ENTITY,
      accountId,
      name,
      description: src.summary.description || '',
    },
    version: existing ? existing.version || 0 : 0,
  };
  const tiers = tierNames(src).filter((n) => tierMap.has(n)).map((n) => tierMap.get(n));
  if (tiers.length) scope.includedTiers = tiers;
  return scope;
}

/** Rule payload for the destination. existing = destination rule being overwritten. */
function buildRule(src, { name, accountId, existing }) {
  const rule = structuredClone(src);
  rule.summary = {
    id: existing?.summary.id || crypto.randomUUID(),
    type: RULE_ENTITY,
    accountId,
    name,
    description: src.summary.description || '',
  };
  rule.version = existing ? existing.version || 0 : 0;
  return rule;
}

module.exports = {
  RESOLVER,
  tierNames,
  isAutoDiscovery,
  scopedRules,
  listScopeInventory,
  listRuleInventory,
  resolveTiers,
  buildScope,
  buildRule,
};
