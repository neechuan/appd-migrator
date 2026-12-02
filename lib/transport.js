// HTTP(S) transport for Controller calls with per-Controller TLS settings (no dependencies).
// Node's global fetch cannot take a CA bundle, client certificate or verification setting per request,
// so requests go through http/https with a dedicated agent per Controller.
//
// TLS options: { caFile, useSystemCa, certFile, keyFile, insecure }
//  - caFile:      PEM file with extra CA certificate(s) to trust (private CA / self-signed Controller)
//  - useSystemCa: also trust the operating system certificate store (e.g. macOS keychain)
//  - certFile/keyFile: client certificate and key (PEM) for mutual TLS
//  - insecure:    skip certificate verification (not recommended)

const fs = require('fs');
const http = require('http');
const https = require('https');
const tls = require('tls');

const TIMEOUT_MS = 120_000;
const MAX_REDIRECTS = 5;
const httpAgent = new http.Agent({ keepAlive: true });

class ConnectionError extends Error {
  constructor(message, code, cause) {
    super(message);
    this.code = code;
    this.cause = cause;
  }
}

function readPem(file, what) {
  try {
    const text = fs.readFileSync(file, 'utf8');
    if (!/-----BEGIN [A-Z0-9 ]+-----/.test(text)) throw new Error('not a PEM file');
    return text;
  } catch (e) {
    throw new ConnectionError(`Cannot use ${what} "${file}": ${e.code === 'ENOENT' ? 'file not found' : e.message}`, 'TLS_CONFIG');
  }
}

/** https.Agent for one Controller. Custom CAs are added to (not instead of) the default trusted roots. */
function createHttpsAgent(t = {}) {
  const opts = { keepAlive: true };
  const extra = [];
  if (t.caFile) extra.push(readPem(t.caFile, 'CA certificate file'));
  if (t.useSystemCa) {
    if (typeof tls.getCACertificates !== 'function') throw new ConnectionError('Trusting the OS certificate store needs Node.js 22.15+ / 23.10+', 'TLS_CONFIG');
    extra.push(...tls.getCACertificates('system'));
  }
  if (extra.length) {
    const defaults = typeof tls.getCACertificates === 'function' ? tls.getCACertificates('default') : tls.rootCertificates;
    opts.ca = [...defaults, ...extra];
  }
  if (Boolean(t.certFile) !== Boolean(t.keyFile)) throw new ConnectionError('Mutual TLS needs both a client certificate file and a client key file', 'TLS_CONFIG');
  if (t.certFile) {
    opts.cert = readPem(t.certFile, 'client certificate file');
    opts.key = readPem(t.keyFile, 'client key file');
  }
  if (t.insecure) opts.rejectUnauthorized = false;
  return new https.Agent(opts);
}

const TLS_HINT = 'trust the Controller CA (TLS settings: CA certificate file, or "Trust OS certificate store"), or as a last resort skip certificate verification';
const ERROR_HINTS = {
  SELF_SIGNED_CERT_IN_CHAIN: `certificate chain contains a self-signed certificate that is not trusted - ${TLS_HINT}`,
  DEPTH_ZERO_SELF_SIGNED_CERT: `Controller uses a self-signed certificate - ${TLS_HINT}`,
  UNABLE_TO_GET_ISSUER_CERT_LOCALLY: `certificate issuer (CA) is not trusted - ${TLS_HINT}`,
  UNABLE_TO_GET_ISSUER_CERT: `certificate issuer (CA) is not trusted - ${TLS_HINT}`,
  UNABLE_TO_VERIFY_LEAF_SIGNATURE: `certificate is issued by a CA that is not trusted (or the chain is incomplete) - ${TLS_HINT}; include intermediate CAs in the CA certificate file`,
  CERT_HAS_EXPIRED: 'Controller certificate has expired',
  CERT_NOT_YET_VALID: 'Controller certificate is not valid yet (check the clock)',
  ERR_TLS_CERT_ALTNAME_INVALID: 'certificate does not match the host name in the Controller URL - use the host name the certificate was issued for',
  ECONNREFUSED: 'connection refused - check host and port',
  ENOTFOUND: 'host name not found - check the Controller URL',
  EAI_AGAIN: 'DNS lookup failed - check the Controller URL and network',
  ECONNRESET: 'connection reset by the server - for mutual TLS check the client certificate and key',
  ETIMEDOUT: 'timed out - check the URL, port, proxy and firewall',
  EPROTO: 'TLS handshake failed - the port may be plain HTTP (use http://), or the server requires a client certificate',
  ERR_SSL_WRONG_VERSION_NUMBER: 'TLS handshake failed - the port is probably plain HTTP: use http:// in the Controller URL',
  ERR_SSL_TLSV13_ALERT_CERTIFICATE_REQUIRED: 'the Controller requires a client certificate (mutual TLS) - set client certificate and key files',
  ERR_SSL_SSLV3_ALERT_HANDSHAKE_FAILURE: 'TLS handshake failed - the Controller may require a client certificate (mutual TLS)',
  HPE_INVALID_CONSTANT: 'response is not HTTP - the port probably expects HTTPS: use https:// in the Controller URL',
};

function describeError(e, method, url) {
  if (e instanceof ConnectionError) return e;
  const code = e.code || e.cause?.code;
  const plainHttp = /^http:/i.test(url);
  const hint = (plainHttp && code === 'ECONNRESET' && 'connection reset by the server - if this port uses HTTPS, use https:// in the Controller URL') ||
    ERROR_HINTS[code] || (/certificate|ssl|tls/i.test(e.message) ? `TLS error - ${TLS_HINT}` : '');
  return new ConnectionError(`${method} ${url} failed: ${hint || e.message}${code ? ` [${code}]` : ''}`, code, e);
}

/** Serialize a request body into bytes + content-type (handles FormData, URLSearchParams, strings). */
async function encodeBody(body) {
  if (body === undefined || body === null) return { buf: null };
  if (typeof body === 'string') return { buf: Buffer.from(body) };
  if (body instanceof URLSearchParams) return { buf: Buffer.from(body.toString()), type: 'application/x-www-form-urlencoded' };
  if (body instanceof FormData) {
    const r = new Request('http://local/', { method: 'POST', body });
    return { buf: Buffer.from(await r.arrayBuffer()), type: r.headers.get('content-type') };
  }
  if (Buffer.isBuffer(body)) return { buf: body };
  throw new TypeError('Unsupported request body type');
}

function once(url, { method, headers, buf, agent }) {
  return new Promise((resolve, reject) => {
    const u = new URL(url);
    const isHttps = u.protocol === 'https:';
    const req = (isHttps ? https : http).request(u, { method, headers, agent: isHttps ? agent : httpAgent, timeout: TIMEOUT_MS }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, text: Buffer.concat(chunks).toString('utf8') }));
      res.on('error', reject);
    });
    req.on('timeout', () => req.destroy(Object.assign(new Error('request timed out'), { code: 'ETIMEDOUT' })));
    req.on('error', reject);
    if (buf) req.write(buf);
    req.end();
  });
}

/**
 * Send a request and return {status, headers, text}. Follows redirects like fetch
 * (303, and 301/302 for non-GET, switch to GET without a body). Throws ConnectionError for network/TLS failures.
 */
async function send(agent, method, url, { headers = {}, body } = {}) {
  const { buf, type } = await encodeBody(body);
  const h = { ...headers };
  if (type && !Object.keys(h).some((k) => k.toLowerCase() === 'content-type')) h['Content-Type'] = type;
  let m = method;
  let b = buf;
  let current = url;
  for (let i = 0; ; i++) {
    if (b) h['Content-Length'] = b.length;
    else delete h['Content-Length'];
    let res;
    try {
      res = await once(current, { method: m, headers: h, buf: b, agent });
    } catch (e) {
      throw describeError(e, m, current);
    }
    const loc = res.headers.location;
    if (![301, 302, 303, 307, 308].includes(res.status) || !loc || i >= MAX_REDIRECTS) return res;
    const next = new URL(loc, current);
    // Like fetch: never forward credentials to another origin.
    if (next.origin !== new URL(current).origin) for (const k of Object.keys(h)) if (k.toLowerCase() === 'authorization') delete h[k];
    current = next.toString();
    if (res.status === 303 || ((res.status === 301 || res.status === 302) && m !== 'GET' && m !== 'HEAD')) {
      m = 'GET';
      b = null;
      for (const k of Object.keys(h)) if (k.toLowerCase() === 'content-type') delete h[k];
    }
  }
}

module.exports = { ConnectionError, createHttpsAgent, send, describeError };
