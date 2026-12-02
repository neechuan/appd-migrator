// Health rules in the Configuration Import/Export XML format (<health-rules><health-rule>...).
// Fallback for health rule types the Alert & Respond API (alerting/rest/v1) does not support,
// e.g. "Affects type APPLICATION_DIAGNOSTIC_DATA not supported" for EUM mobile network request rules.

const ENTITIES = { lt: '<', gt: '>', quot: '"', apos: "'", amp: '&' };
const decode = (s) => s.replace(/&(lt|gt|quot|apos|amp);/g, (_, e) => ENTITIES[e]);
const encode = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

/** True when the Alert & Respond API cannot represent this health rule. */
const isUnsupportedByAlertingApi = (e) => e?.status === 400 && /not supported/i.test(e.message);

/**
 * Set the health rule name and rewrite references to renamed schedules (<schedule>) and
 * metric baselines (<metric-baseline><name>).
 */
function rewriteHealthRuleXml(xml, { name, schedules = {}, baselines = {} }) {
  let out = xml.replace(/(<health-rule>\s*<name>)([\s\S]*?)(<\/name>)/, (_, a, _old, c) => `${a}${encode(name)}${c}`);
  out = out.replace(/<schedule>([\s\S]*?)<\/schedule>/g, (m, v) => (schedules[decode(v)] ? `<schedule>${encode(schedules[decode(v)])}</schedule>` : m));
  out = out.replace(/(<metric-baseline>\s*<name>)([\s\S]*?)(<\/name>)/g, (m, a, v, c) => (baselines[decode(v)] ? `${a}${encode(baselines[decode(v)])}${c}` : m));
  return out;
}

/**
 * The Controller answers with HTTP 200 for both outcomes, e.g. "Imported 1 health rules successfully." vs
 * "Not importing the health rule: X since it already exists." / "Could not import the health rule: X. Reason: ...".
 */
function checkImportResponse(text) {
  const t = String(text || '').trim();
  const m = t.match(/Imported (\d+) health rules? successfully/i);
  if (!m || Number(m[1]) < 1) throw new Error(`health rule XML import: ${t.slice(0, 500) || 'empty response'}`);
  return t;
}

module.exports = { isUnsupportedByAlertingApi, rewriteHealthRuleXml, checkImportResponse };
