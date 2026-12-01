// Transaction detection rules (auto discovery + custom match) via the Configuration
// Import/Export API. The Controller exchanges these as <mds-data> XML documents:
//   scope-list, rule-list (rule JSON inside <tx-match-rule>), scope-rule-mapping-list.
// Rules are passed through verbatim; only names and the scope mapping are rewritten.

const ENTITIES = { lt: '<', gt: '>', quot: '"', apos: "'", amp: '&' };

function decode(s) {
  return s.replace(/&(#x[0-9a-f]+|#\d+|lt|gt|quot|apos|amp);/gi, (m, e) => {
    if (e[0] === '#') return String.fromCodePoint(e[1].toLowerCase() === 'x' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10));
    return ENTITIES[e.toLowerCase()] ?? m;
  });
}

function encode(s) {
  return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

// Opening tag (attribute values may contain '>' only inside quotes).
const OPEN = (tag) => `<${tag}(?=[\\s/>])(?:[^>"/]|"[^"]*"|/(?!>))*`;

function parseAttrs(openTag) {
  const out = {};
  for (const m of openTag.matchAll(/([\w:.-]+)\s*=\s*"([^"]*)"/g)) out[m[1]] = decode(m[2]);
  return out;
}

function setAttrs(raw, tag, changes) {
  return raw.replace(new RegExp(OPEN(tag)), (open) => {
    const attrs = { ...parseAttrs(open), ...changes };
    return `<${tag} ${Object.entries(attrs).map(([k, v]) => `${k}="${encode(v)}"`).join(' ')}`;
  });
}

function section(xml, name) {
  const m = xml.match(new RegExp(`<${name}\\s*>([\\s\\S]*?)</${name}\\s*>`));
  return m ? m[1] : '';
}

function replaceSection(xml, name, inner) {
  const full = new RegExp(`<${name}\\s*>[\\s\\S]*?</${name}\\s*>|<${name}\\s*/>`);
  return xml.replace(full, () => `<${name}>${inner}</${name}>`);
}

function elements(xml, tag) {
  return [...xml.matchAll(new RegExp(`${OPEN(tag)}(?:/>|>([\\s\\S]*?)</${tag}\\s*>)`, 'g'))].map((m) => ({
    raw: m[0],
    attrs: parseAttrs(m[0].match(new RegExp(OPEN(tag)))[0]),
    inner: m[1] ?? '',
  }));
}

function ruleSummary(inner) {
  const m = inner.match(/<tx-match-rule\s*>([\s\S]*?)<\/tx-match-rule\s*>/);
  if (!m) return {};
  try {
    const j = JSON.parse(decode(m[1]));
    if (j.type === 'AUTOMATIC_DISCOVERY') {
      const cfgs = j.txautodiscoveryrule?.autodiscoveryconfigs || [];
      return { matchType: 'AUTO', entryPoints: cfgs.map((c) => c.txentrypointtype) };
    }
    return { matchType: j.txcustomrule?.type, entryPoints: [j.txcustomrule?.txentrypointtype].filter(Boolean) };
  } catch {
    return {};
  }
}

/** Parse an exported <mds-data> document. */
function parseTxDoc(xml) {
  if (!/<mds-data[\s>]/.test(xml)) throw new Error('Unexpected transaction detection response (no <mds-data>)');
  const scopes = elements(section(xml, 'scope-list'), 'scope').map((s) => ({ name: s.attrs['scope-name'], type: s.attrs['scope-type'], raw: s.raw }));
  const mappings = elements(section(xml, 'scope-rule-mapping-list'), 'scope-rule-mapping').map((m) => ({
    scope: m.attrs['scope-name'],
    rules: elements(m.inner, 'rule').map((r) => r.attrs['rule-name']),
  }));
  const rules = elements(section(xml, 'rule-list'), 'rule').map((r) => {
    const name = r.attrs['rule-name'];
    return {
      name,
      description: r.attrs['rule-description'] ?? '',
      agentType: r.attrs['agent-type'],
      enabled: r.attrs.enabled !== 'false',
      priority: r.attrs.priority,
      scopes: mappings.filter((m) => m.rules.includes(name)).map((m) => m.scope),
      raw: r.raw,
      ...ruleSummary(r.inner),
    };
  });
  return { xml, scopes, rules };
}

/** Build an import document for a single rule (optionally renamed), keeping only the scopes it maps to. */
function buildRuleDoc(doc, rule, newName = rule.name) {
  const raw = newName === rule.name ? rule.raw : setAttrs(rule.raw, 'rule', { 'rule-name': newName });
  const ref = `<rule rule-description="${encode(rule.description)}" rule-name="${encode(newName)}"/>`;
  const scopeXml = doc.scopes.filter((s) => rule.scopes.includes(s.name)).map((s) => `\n        ${s.raw}`).join('') + '\n    ';
  const mapXml = rule.scopes.map((s) => `\n        <scope-rule-mapping scope-name="${encode(s)}">\n            ${ref}\n        </scope-rule-mapping>`).join('') + '\n    ';
  let xml = replaceSection(doc.xml, 'scope-list', scopeXml);
  xml = replaceSection(xml, 'rule-list', `\n        ${raw}\n    `);
  xml = replaceSection(xml, 'scope-rule-mapping-list', mapXml);
  return xml;
}

module.exports = { parseTxDoc, buildRuleDoc };
