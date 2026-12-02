const KINDS = [
  ['agent-properties', 'App Agent Properties'],
  ['call-graph', 'Call Graph Settings'],
  ['error-detection', 'Error Detection'],
  ['jmx-rules', 'JMX Rules'],
  ['tx-thresholds', 'Slow Transaction Thresholds'],
  ['baselines', 'Metric Baselines'],
  ['browser-config', 'Browser EUM Configs'],
  ['mobile-config', 'Mobile EUM Configs'],
  ['tx-scopes', 'Config 2.0 Scopes'],
  ['tx-rules', 'Config 2.0 Rules'],
  ['tx-auto', 'Auto Discovery Rules'],
  ['tx-custom', 'Custom Match Rules'],
  ['backend-detection', 'Backend Detection Rules'],
  ['custom-exit-points', 'Custom Exit Points'],
  ['service-endpoint-detection', 'Service Endpoint Detection'],
  ['custom-service-endpoints', 'Custom Service Endpoints'],
  ['information-points', 'Information Points'],
  ['data-collectors', 'Data Collectors'],
  ['email-templates', 'Email Templates (account-wide)'],
  ['http-templates', 'HTTP Request Templates (account-wide)'],
  ['schedules', 'Schedules'],
  ['actions', 'Actions'],
  ['health-rules', 'Health Rules'],
  ['policies', 'Policies'],
  ['action-suppressions', 'Action Suppressions'],
];
const state = { sessionId: null, connected: { source: false, destination: false }, apps: { source: [], destination: [] } };
const APP_TYPES = [['APM', 'APM applications'], ['BROWSER', 'Browser applications'], ['MOBILE', 'Mobile applications']];
const $ = (s, el = document) => el.querySelector(s);
const esc = (s) => String(s ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));

async function api(method, url, body) {
  const res = await fetch(url, {
    method,
    headers: { 'Content-Type': 'application/json', 'X-Session-Id': state.sessionId || '' },
    body: body ? JSON.stringify(body) : undefined,
  });
  const json = await res.json().catch(() => ({}));
  if (!res.ok) {
    const err = new Error(json.error || `HTTP ${res.status}`);
    err.status = res.status;
    throw err;
  }
  return json;
}

function clientLog(level, msg) {
  const log = $('#log');
  if (log.classList.contains('muted')) { log.textContent = ''; log.classList.remove('muted'); }
  const line = document.createElement('div');
  line.className = level === 'error' ? 'err' : level === 'warn' ? 'warn' : '';
  line.textContent = `${new Date().toLocaleTimeString()} [${level}] ${msg}`;
  log.appendChild(line);
  log.scrollTop = log.scrollHeight;
}

function fillApps(select, apps) {
  const keep = select.value;
  select.innerHTML = APP_TYPES.map(([type, label]) => {
    const list = apps.filter((a) => a.type === type).sort((a, b) => a.name.localeCompare(b.name));
    return list.length ? `<optgroup label="${label}">${list.map((a) => `<option value="${a.id}">${esc(a.name)} (${a.id})</option>`).join('')}</optgroup>` : '';
  }).join('');
  if ([...select.options].some((o) => o.value === keep)) select.value = keep;
  select.disabled = !apps.length;
}

const appType = (role, id) => state.apps[role].find((a) => String(a.id) === String(id))?.type || 'APM';

/** Destination choices are limited to applications of the same type as the selected source. */
function fillDestination() {
  const type = state.connected.source ? appType('source', $('#srcApp').value) : null;
  fillApps($('#dstApp'), state.apps.destination.filter((a) => !type || a.type === type));
}

function updateButtons() {
  const both = state.connected.source && state.connected.destination;
  $('#loadInv').disabled = !both;
  $('#migrate').disabled = !both || !document.querySelector('#kinds input[type=checkbox]:checked');
}

/** Connection form values; checkboxes become booleans. */
function cardValues(card) {
  const out = {};
  card.querySelectorAll('input[name]').forEach((i) => (out[i.name] = i.type === 'checkbox' ? i.checked : i.value.trim()));
  return out;
}

document.querySelectorAll('[data-role]').forEach((card) => {
  $('.save', card).addEventListener('click', async () => {
    const role = card.dataset.role;
    const body = {};
    Object.assign(body, cardValues(card));
    const status = $('.status', card);
    try {
      const { path } = await api('POST', `/api/config/${role}`, body);
      status.className = 'status ok';
      status.textContent = `Saved to ${path}`;
      if (body.clientSecret) {
        const s = $('input[name=clientSecret]', card);
        s.value = '';
        s.placeholder = '(saved in .env - leave blank to use)';
      }
      clientLog('info', `Saved ${role} connection details to .env`);
    } catch (e) {
      status.className = 'status err';
      status.textContent = e.message;
      clientLog('error', `Save ${role} failed: ${e.message}`);
    }
  });

  $('.connect', card).addEventListener('click', async () => {
    const role = card.dataset.role;
    const body = {};
    Object.assign(body, cardValues(card));
    const status = $('.status', card);
    status.className = 'status muted';
    status.textContent = 'Connecting…';
    try {
      const { applications, tlsInsecure } = await api('POST', `/api/connect/${role}`, body);
      if (tlsInsecure) clientLog('warn', `${role}: certificate verification is OFF for ${body.url} - connection is not protected against impersonation`);
      state.connected[role] = true;
      status.className = 'status ok';
      status.textContent = `Connected - ${applications.length} application(s)`;
      state.apps[role] = applications;
      if (role === 'source') fillApps($('#srcApp'), applications);
      fillDestination();
      clientLog('info', `Connected to ${role} controller ${body.url}`);
    } catch (e) {
      state.connected[role] = false;
      status.className = 'status err';
      status.textContent = e.message;
      clientLog('error', `${role} connect failed: ${e.message}`);
    }
    updateButtons();
  });
});

// Changing the source application changes which sections apply and which destinations are compatible.
$('#srcApp').addEventListener('change', () => {
  fillDestination();
  $('#kinds').innerHTML = '';
  updateButtons();
});

$('#loadInv').addEventListener('click', async () => {
  const appId = $('#srcApp').value;
  const box = $('#kinds');
  box.innerHTML = '<span class="muted">Loading…</span>';
  try {
    const { inventory, errors } = await api('GET', `/api/inventory/source/${appId}`);
    errors.forEach((e) => clientLog('error', `List ${e.kind}: ${e.message}`));
    box.innerHTML = KINDS.filter(([k]) => k in inventory).map(([k, label]) => {
      const items = inventory[k] || [];
      return `<div class="kind" data-kind="${k}">
        <h3>${label} (${items.length}) <a data-all>all</a></h3>
        ${items.length ? items.map((i) => `<label><input type="checkbox" value="${esc(i.id)}" /> <span>${esc(i.name)}${i.enabled === false ? ' <span class="muted">(disabled)</span>' : ''}${i.detail ? `<br><span class="muted detail">${esc(i.detail)}</span>` : ''}</span></label>`).join('') : '<span class="muted">None</span>'}
      </div>`;
    }).join('');
    box.querySelectorAll('[data-all]').forEach((a) =>
      a.addEventListener('click', () => {
        const cbs = [...a.closest('.kind').querySelectorAll('input')];
        const on = cbs.some((c) => !c.checked);
        cbs.forEach((c) => (c.checked = on));
        updateButtons();
      })
    );
    box.addEventListener('change', updateButtons);
  } catch (e) {
    box.innerHTML = `<span class="err">${esc(e.message)}</span>`;
    clientLog('error', `Load configuration failed: ${e.message}`);
  }
  updateButtons();
});

function renderJob(job) {
  document.querySelectorAll('.step').forEach((s) => {
    const p = s.dataset.phase;
    $('.bar > div', s).style.width = `${job.progress[p]}%`;
    s.classList.toggle('active', job.status === 'running' && job.phase === p);
  });
  const st = $('#jobStatus');
  st.className = `status ${job.status === 'failed' ? 'err' : job.status === 'done' ? 'ok' : ''}`;
  st.textContent = job.status === 'running' ? `Running: ${job.phase}…` : `Job ${job.status}`;

  const cls = { created: 'ok', updated: 'ok', renamed: 'ok', skipped: 'warn', failed: 'err' };
  $('#results').innerHTML = job.results
    .map((r) => `<tr><td>${esc(r.kind)}</td><td>${esc(r.name)}</td><td class="${cls[r.action] || ''}">${esc(r.action)}</td><td>${esc(r.detail)}</td></tr>`)
    .join('');

  const log = $('#log');
  log.classList.remove('muted');
  log.innerHTML = job.log
    .map((l) => `<div class="${l.level === 'error' ? 'err' : l.level === 'warn' ? 'warn' : ''}">${esc(l.time.slice(11, 19))} [${l.level}]${l.status ? ` [HTTP ${l.status}]` : ''} ${esc(l.message)}</div>`)
    .join('');
  log.scrollTop = log.scrollHeight;
}

$('#migrate').addEventListener('click', async () => {
  const selection = {};
  document.querySelectorAll('#kinds .kind').forEach((k) => {
    selection[k.dataset.kind] = [...k.querySelectorAll('input:checked')].map((c) => c.value);
  });
  const btn = $('#migrate');
  btn.disabled = true;
  try {
    const { jobId } = await api('POST', '/api/migrate', {
      srcAppId: $('#srcApp').value,
      dstAppId: $('#dstApp').value,
      selection,
      conflict: $('#conflict').value,
      renameSuffix: $('#suffix').value,
      dryRun: $('#dryRun').checked,
    });
    const poll = async () => {
      const job = await api('GET', `/api/jobs/${jobId}`);
      renderJob(job);
      if (job.status === 'running') setTimeout(poll, 700);
      else updateButtons();
    };
    poll();
  } catch (e) {
    clientLog('error', `Migration start failed: ${e.message}`);
    updateButtons();
  }
});

(async () => {
  const { sessionId } = await api('POST', '/api/session');
  state.sessionId = sessionId;
  try {
    const saved = await api('GET', '/api/config');
    for (const [role, cfg] of Object.entries(saved)) {
      const card = document.querySelector(`[data-role="${role}"]`);
      for (const f of ['url', 'account', 'clientName', 'caFile', 'certFile', 'keyFile']) if (cfg[f]) $(`input[name=${f}]`, card).value = cfg[f];
      for (const f of ['useSystemCa', 'insecure']) $(`input[name=${f}]`, card).checked = Boolean(cfg[f]);
      if (cfg.caFile || cfg.certFile || cfg.useSystemCa || cfg.insecure) $('details.tls', card).open = true;
      if (cfg.hasSecret) $('input[name=clientSecret]', card).placeholder = '(saved in .env - leave blank to use)';
    }
  } catch (e) {
    clientLog('warn', `Could not load saved connections: ${e.message}`);
  }
})();
