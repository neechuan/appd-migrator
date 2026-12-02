// Email and HTTP request action templates via the Configuration Import/Export API
// (/controller/actiontemplate/{email|httprequest}, JSON). Templates are account-wide and are
// referenced by name from actions (emailTemplateName / httpRequestTemplateName), so they are
// deployed before actions and renamed copies are rewritten into the actions that use them.

const KINDS = ['email-templates', 'http-templates'];
const TEMPLATE_TYPES = { 'email-templates': 'email', 'http-templates': 'httprequest' };
// Controller-assigned fields that must not be copied between Controllers.
const VOLATILE = ['id', 'version'];

function stripVolatile(t) {
  const out = structuredClone(t);
  for (const f of VOLATILE) delete out[f];
  return out;
}

/** Template payload for the destination, with the (possibly renamed) name. */
function buildTemplate(src, name) {
  return { ...stripVolatile(src), name };
}

const sameTemplate = (a, b) => JSON.stringify(stripVolatile(a)) === JSON.stringify(stripVolatile(b));

/** The import answers {success, errors, warnings}; a plain-text answer is treated as success unless it reports an error. */
function checkImportResponse(text) {
  const t = String(text || '').trim();
  let res;
  try {
    res = JSON.parse(t);
  } catch {
    if (/error|fail|exception/i.test(t)) throw new Error(`action template import: ${t.slice(0, 500)}`);
    return { warnings: [] };
  }
  const errors = (res?.errors || []).filter(Boolean);
  if (res?.success === false || errors.length) throw new Error(`action template import: ${errors.join('; ') || 'rejected by the Controller'}`);
  return { warnings: (res?.warnings || []).filter(Boolean) };
}

function templateDetail(kind, t) {
  if (kind === 'http-templates') {
    const port = t.port && t.port > 0 ? `:${t.port}` : '';
    return [t.method, t.host && `${String(t.scheme || 'http').toLowerCase()}://${t.host}${port}${t.path || ''}`].filter(Boolean).join(' ');
  }
  return [t.subject && `subject "${t.subject}"`, Array.isArray(t.toRecipients) && t.toRecipients.length && `${t.toRecipients.length} recipient(s)`].filter(Boolean).join(' · ');
}

function handler(kind) {
  const type = TEMPLATE_TYPES[kind];
  const listAll = async (client) => (await client.exportActionTemplates(type)) || [];
  return {
    key: (t) => t.name,
    display: (t) => t.name,
    isFixed: () => false,
    listAll,
    async listInventory(client) {
      return (await listAll(client)).map((t) => ({ id: t.name, name: t.name, enabled: true, detail: ['account-wide', templateDetail(kind, t)].filter(Boolean).join(' · ') }));
    },
    async deploy(dst, dstAppId, p) {
      const template = buildTemplate(p.item.config, p.body.name);
      if (p.existing && sameTemplate(template, p.existing)) return { detail: 'already identical' };
      const { warnings } = checkImportResponse(await dst.importActionTemplates(type, [template]));
      return { detail: warnings.join('; '), warn: warnings.length > 0 };
    },
  };
}

const HANDLERS = Object.fromEntries(KINDS.map((k) => [k, handler(k)]));

module.exports = { KINDS, TEMPLATE_TYPES, HANDLERS, buildTemplate, checkImportResponse };
