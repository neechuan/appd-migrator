// Thin AppDynamics Controller client: OAuth client-credentials + JSON requests.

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
   * @param {{url:string, account:string, clientName:string, clientSecret:string}} cfg
   * url example: https://acme.saas.appdynamics.com (port optional)
   */
  constructor(cfg) {
    this.base = cfg.url.replace(/\/+$/, '').replace(/\/controller$/, '');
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
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body,
    });
    const text = await res.text();
    if (!res.ok) throw new ApiError(res.status, 'POST', url, text);
    const json = JSON.parse(text);
    this.token = json.access_token;
    this.tokenExpiry = Date.now() + (Number(json.expires_in) || 300) * 1000;
    return this.token;
  }

  async rawRequest(method, path, { headers = {}, body } = {}) {
    const url = `${this.base}${path}`;
    const token = await this.getToken();
    const res = await fetch(url, { method, headers: { Authorization: `Bearer ${token}`, ...headers }, body });
    const text = await res.text();
    if (!res.ok) throw new ApiError(res.status, method, url, text);
    return text;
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
  // kind: 'schedules' | 'actions' | 'health-rules' | 'policies'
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
