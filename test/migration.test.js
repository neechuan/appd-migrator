const test = require('node:test');
const assert = require('node:assert/strict');
const { rewriteRefs, KINDS, kindsFor } = require('../lib/migrate');
const templates = require('../lib/templates');

const renames = () => Object.fromEntries(KINDS.map((k) => [k, {}]));

test('action templates deploy before actions and are offered for every app type', () => {
  for (const type of ['APM', 'BROWSER', 'MOBILE']) {
    const kinds = kindsFor(type);
    assert.ok(kinds.indexOf('email-templates') < kinds.indexOf('actions'));
    assert.ok(kinds.indexOf('http-templates') < kinds.indexOf('actions'));
    assert.ok(kinds.indexOf('action-suppressions') > kinds.indexOf('health-rules'));
  }
});

test('actions follow renamed email and HTTP request templates', () => {
  const r = renames();
  r['email-templates'].Ops = 'Ops (migrated)';
  r['http-templates'].Hook = 'Hook (migrated)';
  const email = rewriteRefs('actions', { name: 'a', actionType: 'CUSTOM_EMAIL', emailTemplateName: 'Ops' }, r);
  const http = rewriteRefs('actions', { name: 'b', actionType: 'HTTP_REQUEST', httpRequestTemplateName: 'Hook' }, r);
  const other = rewriteRefs('actions', { name: 'c', actionType: 'HTTP_REQUEST', httpRequestTemplateName: 'Other' }, r);
  assert.equal(email.emailTemplateName, 'Ops (migrated)');
  assert.equal(http.httpRequestTemplateName, 'Hook (migrated)');
  assert.equal(other.httpRequestTemplateName, 'Other');
});

test('action suppressions and policies follow renamed health rules', () => {
  const r = renames();
  r['health-rules'].CPU = 'CPU (migrated)';
  const sup = rewriteRefs('action-suppressions', { name: 's', healthRuleScope: { healthRuleScopeType: 'SPECIFIC_HEALTH_RULES', healthRules: ['CPU', 'Memory'] } }, r);
  const pol = rewriteRefs('policies', { name: 'p', events: { healthRuleEvents: { healthRuleScope: { healthRules: ['CPU'] } } } }, r);
  assert.deepEqual(sup.healthRuleScope.healthRules, ['CPU (migrated)', 'Memory']);
  assert.deepEqual(pol.events.healthRuleEvents.healthRuleScope.healthRules, ['CPU (migrated)']);
  assert.equal(rewriteRefs('action-suppressions', { name: 'x', healthRuleScope: null }, r).healthRuleScope, null);
});

test('template import response: errors and success=false fail, warnings are reported', () => {
  assert.deepEqual(templates.checkImportResponse('{"success":true,"errors":[],"warnings":["w1"]}'), { warnings: ['w1'] });
  assert.throws(() => templates.checkImportResponse('{"success":false,"errors":["Template X already exists"],"warnings":[]}'), /already exists/);
  assert.throws(() => templates.checkImportResponse('{"success":false,"errors":[]}'), /rejected/);
  assert.throws(() => templates.checkImportResponse('Internal error occurred'), /Internal error/);
});

test('template deploy imports a single renamed template without Controller ids', async () => {
  const calls = [];
  const dst = { importActionTemplates: async (type, list) => (calls.push({ type, list }), '{"success":true,"errors":[],"warnings":[]}') };
  const src = { id: 7, version: 3, actionPlanType: 'httprequest', name: 'Hook', method: 'POST', host: 'x' };
  const res = await templates.HANDLERS['http-templates'].deploy(dst, 1, { item: { config: src }, body: { name: 'Hook (migrated)' } });
  assert.equal(res.detail, '');
  assert.deepEqual(calls, [{ type: 'httprequest', list: [{ actionPlanType: 'httprequest', name: 'Hook (migrated)', method: 'POST', host: 'x' }] }]);
});

test('template deploy skips the import when the destination template is identical', async () => {
  const dst = { importActionTemplates: async () => assert.fail('should not import') };
  const src = { id: 1, actionPlanType: 'email', name: 'Ops', subject: 's' };
  const res = await templates.HANDLERS['email-templates'].deploy(dst, 1, { item: { config: src }, body: { name: 'Ops' }, existing: { ...src, id: 99 } });
  assert.equal(res.detail, 'already identical');
});

test('runMigration renames a conflicting template and rewrites it into actions; suppressions are created', async () => {
  const { newJob, runMigration } = require('../lib/migrate');
  const srcTpl = { actionPlanType: 'httprequest', name: 'Hook', method: 'POST' };
  const alerting = {
    actions: [{ id: 1, name: 'Notify', actionType: 'HTTP_REQUEST', httpRequestTemplateName: 'Hook' }],
    'action-suppressions': [{ id: 5, name: 'Maint', suppressionScheduleType: 'ONE_TIME', affects: { affectedInfoType: 'APPLICATION' }, healthRuleScope: null }],
  };
  const src = {
    exportActionTemplates: async () => [srcTpl],
    list: async (_app, kind) => alerting[kind],
    get: async (_app, kind, id) => alerting[kind].find((x) => x.id === id),
  };
  const created = [];
  const imported = [];
  const dst = {
    exportActionTemplates: async () => [{ ...srcTpl, method: 'GET' }],
    importActionTemplates: async (_t, list) => (imported.push(...list), '{"success":true,"errors":[],"warnings":[]}'),
    list: async () => [],
    create: async (_app, kind, body) => created.push({ kind, body }),
    listBusinessTransactions: async () => [],
  };
  const job = newJob();
  await runMigration(job, src, dst, {
    srcAppId: 1, dstAppId: 2, conflict: 'rename',
    selection: { 'http-templates': ['Hook'], actions: [1], 'action-suppressions': [5] },
  });
  assert.equal(job.status, 'done', JSON.stringify(job.log));
  assert.deepEqual(imported.map((t) => t.name), ['Hook (migrated)']);
  assert.equal(created.find((c) => c.kind === 'actions').body.httpRequestTemplateName, 'Hook (migrated)');
  assert.equal(created.find((c) => c.kind === 'action-suppressions').body.name, 'Maint');
  assert.deepEqual(job.results.map((r) => r.action), ['renamed', 'created', 'created']);
});
