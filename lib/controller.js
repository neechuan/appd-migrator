// Thin AppDynamics Controller client: OAuth client-credentials + JSON requests.
// HTTP(S) goes through ./transport so each Controller can have its own TLS settings.

const { send, createHttpsAgent } = require('./transport');

class ApiError extends Error {
  constructor(status, method, url, body) {
    // Some Controller endpoints return HTML error pages; the <title> carries the message.
    const title = String(body || '').match(/<title>([\s\S]*?)<\/title>/i)?.[1]?.trim();
    const detail = title || (body ? String(body).slice(0, 500) : '');
    super(`${method} ${url} -> HTTP ${status}${detail ? `: ${detail}` : ''}`);
    this.status = status;
    this.method = method;
    this.url = url;
    this.body = body;
  }
}

class ControllerClient {
  /**
   * @param {{url:string, account:string, clientName:string, clientSecret:string,
   *   tls?: {caFile?:string, useSystemCa?:boolean, certFile?:string, keyFile?:string, insecure?:boolean}}} cfg
   * url example: https://acme.saas.appdynamics.com (port optional). Throws if TLS files cannot be read.
   */
  constructor(cfg) {
    this.base = cfg.url.trim().replace(/\/+$/, '').replace(/\/controller$/, '');
    if (!/^https?:\/\/[^/]+/i.test(this.base)) throw new Error(`Controller URL must start with http:// or https:// (got "${cfg.url}")`);
    this.agent = createHttpsAgent(cfg.tls);
    this.tls = cfg.tls || {};
    this.account = cfg.account;
    this.clientName = cfg.clientName;
    this.clientSecret = cfg.clientSecret;
    this.token = null;
    this.tokenExpiry = 0;
  }

  async getToken() {
    if (this.token && Date.now() < this.tokenExpiry - 30_000) return this.token;
    const url = `${this.base}/controller/api/oauth/access_token`;
    const body = new URLSearchParams({
      grant_type: 'client_credentials',
      client_id: `${this.clientName}@${this.account}`,
      client_secret: this.clientSecret,
    });
    const res = await send(this.agent, 'POST', url, { body });
    if (res.status < 200 || res.status >= 300) throw new ApiError(res.status, 'POST', url, res.text);
    let json;
    try {
      json = JSON.parse(res.text);
    } catch {
      throw new Error(`POST ${url}: unexpected response (not JSON) - check the Controller URL`);
    }
    this.token = json.access_token;
    this.tokenExpiry = Date.now() + (Number(json.expires_in) || 300) * 1000;
    return this.token;
  }

  async rawRequest(method, path, { headers = {}, body } = {}) {
    const url = `${this.base}${path}`;
    const token = await this.getToken();
    const res = await send(this.agent, method, url, { headers: { Authorization: `Bearer ${token}`, ...headers }, body });
    if (res.status < 200 || res.status >= 300) throw new ApiError(res.status, method, url, res.text);
    return res.text;
  }

  async request(method, path, payload) {
    const text = await this.rawRequest(method, path, {
      headers: { Accept: 'application/json', ...(payload !== undefined ? { 'Content-Type': 'application/json' } : {}) },
      body: payload !== undefined ? JSON.stringify(payload) : undefined,
    });
    if (!text) return null;
    try { return JSON.parse(text); } catch { return text; }
  }

  // --- Application model (classic REST, needs output=JSON) ---
  listApplications() {
    return this.request('GET', '/controller/rest/applications?output=JSON');
  }

  // --- Alert & Respond (alerting/rest/v1, JSON by default) ---
  // kind: 'schedules' | 'actions' | 'health-rules' | 'policies' | 'action-suppressions'
  list(appId, kind) {
    return this.request('GET', `/controller/alerting/rest/v1/applications/${appId}/${kind}`);
  }
  get(appId, kind, id) {
    return this.request('GET', `/controller/alerting/rest/v1/applications/${appId}/${kind}/${id}`);
  }
  create(appId, kind, body) {
    return this.request('POST', `/controller/alerting/rest/v1/applications/${appId}/${kind}`, body);
  }
  update(appId, kind, id, body) {
    return this.request('PUT', `/controller/alerting/rest/v1/applications/${appId}/${kind}/${id}`, body);
  }

  // --- Config 2.0 scopes & rules (restui/transactionConfigProto, JSON) ---
  // Writes answer HTTP 200 with {resultType: SUCCESS|FAILURE|CONFLICT, messages, successes}.
  async configProto(path, body) {
    const res = await this.request(body === undefined ? 'GET' : 'POST', `/controller/restui/transactionConfigProto/${path}`, body);
    if (body !== undefined && res?.resultType && res.resultType !== 'SUCCESS') {
      const msg = (res.messages || []).filter(Boolean).join(' ') || res.resultType;
      const err = new Error(`${path.split('?')[0]}: ${res.resultType} - ${msg}`);
      err.resultType = res.resultType;
      throw err;
    }
    return res;
  }
  getMdsAccountId() {
    return this.request('GET', '/controller/restui/transactionConfig/getMdsAccountId');
  }
  async getScopes(appId) {
    return (await this.configProto(`getScopes/${encodeURIComponent(appId)}`))?.scopes || [];
  }
  async getRules(appId) {
    return (await this.configProto(`getRules/${encodeURIComponent(appId)}`))?.ruleScopeSummaryMappings || [];
  }
  createScope(appId, scope) {
    return this.configProto(`createScope?applicationId=${encodeURIComponent(appId)}`, scope);
  }
  updateScope(appId, scope) {
    return this.configProto(`updateScope?applicationId=${encodeURIComponent(appId)}`, scope);
  }
  deleteScopes(scopeIds) {
    return this.configProto('deleteScopes', scopeIds);
  }
  createRule(appId, scopeId, rule) {
    return this.configProto(`createRule?scopeId=${encodeURIComponent(scopeId)}&applicationId=${encodeURIComponent(appId)}`, rule);
  }
  // Also (re)assigns the rule to scopeId.
  updateRule(appId, scopeId, rule) {
    return this.configProto(`updateRule?scopeId=${encodeURIComponent(scopeId)}&applicationId=${encodeURIComponent(appId)}`, rule);
  }

  // --- App agent properties, call graph settings, metric baselines (restui, JSON) ---
  getAgentConfigurationSummaries(appId) {
    return this.request('GET', `/controller/restui/agentManager/getAllSummaryAgentConfigurationsUnderApplication/${encodeURIComponent(appId)}`);
  }
  getAgentConfiguration(configKey) {
    return this.request('POST', '/controller/restui/agentManager/getAgentConfiguration', { checkAncestors: false, key: configKey });
  }
  // Same call the Controller UI uses when saving agent properties.
  updateAgentConfiguration(config) {
    return this.request('POST', '/controller/restui/agentManager/updateAgentConfigurationAndToggleAgentEnableStatusIfNeeded', config);
  }
  getApplicationConfiguration(appId) {
    return this.request('GET', `/controller/restui/applicationManagerUiBean/applicationConfiguration/${encodeURIComponent(appId)}`);
  }
  saveCallGraphConfiguration(appId, agentType, config) {
    return this.request('POST', '/controller/restui/configuration/callGraph/save', { agentType, applicationId: Number(appId), config });
  }
  getBaselines(appId) {
    return this.request('GET', `/controller/restui/baselines/getAllBaselines/${encodeURIComponent(appId)}`);
  }
  createBaseline(baseline) {
    return this.request('POST', '/controller/restui/baselines/createBaseline', baseline);
  }
  updateBaseline(baseline) {
    return this.request('POST', '/controller/restui/baselines/updateBaseline', baseline);
  }
  markDefaultBaseline(baselineId) {
    return this.request('POST', '/controller/restui/baselines/markMetricBaselineAsDefault', baselineId);
  }

  // --- Error detection, slow transaction thresholds, JMX rules, service endpoints, information points (restui) ---
  // endpoint: updateErrorConfig | updateDotNetErrorConfig | updatePhpErrorConfig | updateNodeJsErrorConfig | ...
  updateErrorConfig(appId, endpoint, config) {
    return this.request('POST', `/controller/restui/errorDetection/${endpoint}?applicationId=${encodeURIComponent(appId)}`, config);
  }
  getTransactionThresholds(appId, background) {
    return this.request('GET', `/controller/restui/thresholds/transactionThresholdConfiguration/${encodeURIComponent(appId)}/${Boolean(background)}`);
  }
  setRequestThresholds(appId, requestThresholds, applyToAll, background) {
    return this.request('POST', `/controller/restui/thresholds/setRequestThresholdConfiguration?applicationId=${encodeURIComponent(appId)}&applyToAllTransactions=${Boolean(applyToAll)}&background=${Boolean(background)}`, requestThresholds);
  }
  setSnapshotPolicy(appId, policy, applyToAll, background) {
    return this.request('POST', `/controller/restui/thresholds/setSnapshotPolicyConfiguration?applicationId=${encodeURIComponent(appId)}&applyToAllTransactions=${Boolean(applyToAll)}&background=${Boolean(background)}`, policy);
  }
  getSnapshotQuietTime(appId) {
    return this.request('GET', `/controller/restui/thresholds/getSnapshotQuietTimePostSLAFailure/${encodeURIComponent(appId)}`);
  }
  setSnapshotQuietTime(appId, minutes) {
    return this.request('POST', `/controller/restui/thresholds/setSnapshotQuietTimePostSLAFailure?applicationId=${encodeURIComponent(appId)}&timeInMinutes=${Number(minutes)}`);
  }
  getJmxRuleCollections(appId) {
    return this.request('GET', `/controller/restui/jmxConfiguration/getRuleCollectionsForApplication/${encodeURIComponent(appId)}`);
  }
  createJmxRuleCollection(collection) {
    return this.request('POST', '/controller/restui/jmxConfiguration/ruleCollection/create', collection);
  }
  updateJmxRuleCollection(collection) {
    return this.request('POST', '/controller/restui/jmxConfiguration/ruleCollection/update', collection);
  }
  createJmxRule(rule) {
    return this.request('POST', '/controller/restui/jmxConfiguration/rule/create', rule);
  }
  updateJmxRule(rule) {
    return this.request('POST', '/controller/restui/jmxConfiguration/rule/update', rule);
  }
  getServiceEndpointContainers(appId) {
    return this.request('GET', `/controller/restui/serviceEndpoint/getAllConfigContainerUnderApplication/${encodeURIComponent(appId)}`);
  }
  getServiceEndpointMatchConfigs(configKey) {
    return this.request('POST', '/controller/restui/serviceEndpoint/getServiceEndpointMatchConfigs', configKey);
  }
  updateServiceEndpointMatchConfig(config) {
    return this.request('POST', '/controller/restui/serviceEndpoint/updateServiceEndpointMatchConfig', config);
  }
  getCustomServiceEndpoints(configKey) {
    return this.request('POST', '/controller/restui/serviceEndpoint/getAll', configKey);
  }
  createCustomServiceEndpoint(sep) {
    return this.request('POST', '/controller/restui/serviceEndpoint/create', sep);
  }
  updateCustomServiceEndpoint(sep) {
    return this.request('POST', '/controller/restui/serviceEndpoint/update', sep);
  }
  getInformationPoints(appId) {
    return this.request('GET', `/controller/restui/informationPointUiService/getAllInfoPointGathererConfigsForApplication/${encodeURIComponent(appId)}`);
  }
  createInformationPoint(infoPoint) {
    return this.request('POST', '/controller/restui/informationPointUiService/createInfoPointGathererConfig', infoPoint);
  }
  updateInformationPoint(infoPoint) {
    return this.request('POST', '/controller/restui/informationPointUiService/updateInfoPointGathererConfig', infoPoint);
  }
  listTiers(appId) {
    return this.request('GET', `/controller/rest/applications/${encodeURIComponent(appId)}/tiers?output=JSON`);
  }

  // --- Data collectors (restui MidcUiService / HttpdcUiService, JSON) ---
  // getAllDataGathererConfigs returns HTTP ('http') and method invocation ('pojo') collectors.
  getDataCollectors(appId) {
    return this.request('GET', `/controller/restui/MidcUiService/getAllDataGathererConfigs/${encodeURIComponent(appId)}`);
  }
  // Business transactions with their applied data collectors (dataGathererConfigIds).
  getBusinessTransactionConfigs(appId) {
    return this.request('GET', `/controller/restui/v1/bt/allBusinessTransactions/${encodeURIComponent(appId)}`);
  }
  createDataCollector(config, businessTransactionIds = []) {
    return config.type === 'pojo'
      ? this.request('POST', '/controller/restui/MidcUiService/createPojoDataGathererConfig', { pojoDataGathererConfig: config, businessTransactionIds })
      : this.request('POST', '/controller/restui/HttpdcUiService/createHttpRequestDataGathererConfig', { httpRequestDataGathererConfig: config, businessTransactionIds });
  }
  updateDataCollector(config) {
    return config.type === 'pojo'
      ? this.request('POST', '/controller/restui/MidcUiService/updatePojoDataGathererConfig', config)
      : this.request('POST', '/controller/restui/HttpdcUiService/updateHttpRequestDataGathererConfig', config);
  }
  applyDataCollectorToBTs(type, configId, businessTransactionIds) {
    return type === 'pojo'
      ? this.request('POST', '/controller/restui/MidcUiService/applyDataGathererConfigToBusinessTransactions', { configId, businessTransactionIds })
      : this.request('GET', `/controller/restui/HttpdcUiService/applyDataGathererConfigToBusinessTransactions/${encodeURIComponent(configId)}/${businessTransactionIds.map(Number).join(',')}`);
  }

  // --- Browser (BRUM) and mobile (MRUM) applications and EUM configuration (restui) ---
  listBrowserApplications() {
    return this.request('GET', '/controller/restui/eumApplications/getEumWebApplications');
  }
  // Mobile application containers (including ones without reporting mobile apps yet).
  listMobileApplicationContainers() {
    return this.request('GET', '/controller/restui/eumApplications/getAllMobileApplicationsData?time-range=last_1_hour.BEFORE_NOW.-1.-1.60');
  }
  // Individual mobile apps (platform + bundle id) across all containers.
  listMobileApps() {
    return this.request('GET', '/controller/restui/eumApplications/getAllMobileApplications');
  }
  // section: Instrumentation | Settings | AJAX | ErrorDetection | PagesAndFrames | VirtualPages | SessionReplay
  getBrowserConfig(appId, section) {
    return this.request('GET', `/controller/restui/browserRUMConfig/get${section}Config/${encodeURIComponent(appId)}`);
  }
  setBrowserConfig(appId, section, config) {
    return this.request('POST', `/controller/restui/browserRUMConfig/set${section}Config/${encodeURIComponent(appId)}`, config);
  }
  // section: settingsConfig | networkRequestsConfig | agentConfig
  getMobileConfig(appId, section) {
    return this.request('GET', `/controller/restui/mobileRUMConfig/${section}/${encodeURIComponent(appId)}`);
  }
  setMobileConfig(appId, section, config) {
    return this.request('PUT', `/controller/restui/mobileRUMConfig/${section}/${encodeURIComponent(appId)}`, config);
  }
  getMobileSampling(appId, mobileAppId) {
    return this.request('GET', `/controller/restui/mobileRUMConfig/mrumSamplingConfig/${encodeURIComponent(appId)}/${encodeURIComponent(mobileAppId)}`);
  }
  setMobileSampling(appId, mobileAppId, config) {
    return this.request('PUT', `/controller/restui/mobileRUMConfig/mrumSamplingConfig/${encodeURIComponent(appId)}/${encodeURIComponent(mobileAppId)}`, config);
  }

  /**
   * APM, browser and mobile applications: [{id, name, type: 'APM'|'BROWSER'|'MOBILE'}].
   * EUM lists are optional (e.g. no EUM licence): failures other than 401 just leave them out.
   */
  async listAllApplications() {
    const apm = ((await this.listApplications()) || []).map((a) => ({ id: a.id, name: a.name, type: 'APM' }));
    const optional = async (fn) => {
      try {
        return (await fn()) || [];
      } catch (e) {
        if (e.status === 401) throw e;
        return [];
      }
    };
    const web = (await optional(() => this.listBrowserApplications())).map((a) => ({ id: a.id, name: a.name, type: 'BROWSER' }));
    const mobile = (await optional(() => this.listMobileApplicationContainers())).map((a) => ({ id: a.applicationId, name: a.name, type: 'MOBILE' }));
    return [...apm, ...web, ...mobile];
  }

  // --- Business transactions (classic REST) ---
  listBusinessTransactions(appId) {
    return this.request('GET', `/controller/rest/applications/${encodeURIComponent(appId)}/business-transactions?output=JSON`);
  }

  // --- Backend detection rules & custom exit points (restui, JSON) ---
  // A "config key" is {agentType, attachedEntity: {entityType: 'APPLICATION'|'APPLICATION_COMPONENT', entityId}}.
  getBackendMatchPointConfigs(appId) {
    return this.request('GET', `/controller/restui/backendConfig/getAllSummaryBackendMatchPointConfigsUnderApplication/${encodeURIComponent(appId)}`);
  }
  getBackendDiscoveryConfigs(configKey) {
    return this.request('POST', '/controller/restui/backendConfig/getBackendDiscoveryConfigs', configKey);
  }
  createBackendDiscoveryConfig(config) {
    return this.request('POST', '/controller/restui/backendConfig/createBackendDiscoveryConfig', config);
  }
  updateBackendDiscoveryConfig(config) {
    return this.request('POST', '/controller/restui/backendConfig/updateBackendDiscoveryConfig', config);
  }
  getCustomExitPoints(configKey) {
    return this.request('POST', '/controller/restui/customExitPoint/getAllCustomExitPoints', configKey);
  }
  createCustomExitPoint(exitPoint) {
    return this.request('POST', '/controller/restui/customExitPoint/create', exitPoint);
  }
  updateCustomExitPoint(exitPoint) {
    return this.request('POST', '/controller/restui/customExitPoint/update', exitPoint);
  }

  // --- Health rules via the Configuration Import/Export API (XML) ---
  // Used for health rule types the Alert & Respond API rejects (e.g. EUM mobile network request rules).
  exportHealthRuleXml(appId, name) {
    return this.rawRequest('GET', `/controller/healthrules/${encodeURIComponent(appId)}?name=${encodeURIComponent(name)}`);
  }
  importHealthRuleXml(appId, xml, overwrite) {
    const form = new FormData();
    form.append('file', new Blob([xml], { type: 'text/xml' }), 'healthrules.xml');
    return this.rawRequest('POST', `/controller/healthrules/${encodeURIComponent(appId)}${overwrite ? '?overwrite=true' : ''}`, { body: form });
  }

  // --- Action templates (Configuration Import/Export API, JSON; account-wide) ---
  // templateType: 'email' | 'httprequest'
  exportActionTemplates(templateType) {
    return this.request('GET', `/controller/actiontemplate/${templateType}`);
  }
  importActionTemplates(templateType, templates) {
    const form = new FormData();
    form.append('file', new Blob([JSON.stringify(templates)], { type: 'application/json' }), 'templates.json');
    return this.rawRequest('POST', `/controller/actiontemplate/${templateType}`, { body: form });
  }

  // --- Transaction detection rules (Configuration Import/Export API, XML) ---
  // ruleType: 'auto' | 'custom'
  exportTxRules(appId, ruleType) {
    return this.rawRequest('GET', `/controller/transactiondetection/${encodeURIComponent(appId)}/${ruleType}`);
  }
  // Import overwrites rules with the same name and adds new ones; it does not delete.
  importTxRules(appId, ruleType, xml) {
    const form = new FormData();
    form.append('file', new Blob([xml], { type: 'text/xml' }), 'rules.xml');
    return this.rawRequest('POST', `/controller/transactiondetection/${encodeURIComponent(appId)}/${ruleType}`, { body: form });
  }
}

module.exports = { ControllerClient, ApiError };
