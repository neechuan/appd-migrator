// Browser (BRUM) and mobile (MRUM) application EUM configuration via the Controller restui API.
// Every section always exists on the destination application, so all items are update-only.
//  - browser-config: instrumentation, settings, AJAX, error detection, pages & frames, virtual pages, session replay
//  - mobile-config: settings (incl. agent/device settings), network requests, per-mobile-app sampling

const KINDS = ['browser-config', 'mobile-config'];

const BROWSER_SECTIONS = [
  { key: 'Settings', label: 'Configuration Settings' },
  { key: 'Instrumentation', label: 'JavaScript Agent Instrumentation' },
  { key: 'PagesAndFrames', label: 'Pages & Frames Naming' },
  { key: 'VirtualPages', label: 'Virtual Pages Naming' },
  { key: 'AJAX', label: 'Ajax Requests' },
  { key: 'ErrorDetection', label: 'Error Detection' },
  { key: 'SessionReplay', label: 'Session Replay' },
];
// Instrumentation fields that belong to the destination app/EUM collector (app key snippet, beacon URLs).
const DESTINATION_ONLY_INSTRUMENTATION = ['codeSnippet', 'beaconUrlHttp', 'beaconUrlHttps'];

const MOBILE_SECTIONS = [
  { key: 'settingsConfig', label: 'Configuration Settings' },
  { key: 'networkRequestsConfig', label: 'Network Requests Naming' },
];

const count = (a) => (Array.isArray(a) ? a.length : 0);
const rulesDetail = (c) =>
  [`${count(c?.customNamingIncludeRules)} include`, `${count(c?.customNamingExcludeRules)} exclude rules`, c?.eventServiceIncludeRules && `${count(c.eventServiceIncludeRules) + count(c.eventServiceExcludeRules)} analytics rules`].filter(Boolean).join(' · ');
const thresholdsDetail = (t) => t && `slow ${t.slowThreshold?.value} ${t.slowThreshold?.type === 'STANDARD_DEVIATION' ? 'SD' : 'ms'}`;

function browserDetail(section, c) {
  if (!c) return '';
  switch (section) {
    case 'Settings':
      return [thresholdsDetail(c.thresholds), c.sessionsMonitor && `session timeout ${c.sessionsMonitor.sessionTimeoutMins} min`, c.sessionSamplingConfig && `sampling ${c.sessionSamplingConfig.sessionSamplingPercentage}%`].filter(Boolean).join(' · ');
    case 'Instrumentation':
      return c.hostOption ? 'custom-hosted JS agent' : 'AppDynamics CDN';
    case 'ErrorDetection':
      return [`JS errors ${c.javaScriptErrorCaptureEnabled ? 'on' : 'off'}`, `Ajax errors ${c.ajaxRequestErrorCaptureEnabled ? 'on' : 'off'}`, `${count(c.ignoreJavaScriptErrorConfigRules) + count(c.ignorePageNames) + count(c.ignoreUrls)} ignore rules`].join(' · ');
    case 'SessionReplay':
      return c.enabled ? 'enabled' : 'disabled';
    default:
      return rulesDetail(c);
  }
}

async function listBrowserConfigs(client, appId) {
  return Promise.all(BROWSER_SECTIONS.map(async (s) => ({ ...s, name: s.label, config: await client.getBrowserConfig(appId, s.key) })));
}

async function listMobileConfigs(client, appId) {
  const sections = await Promise.all(MOBILE_SECTIONS.map(async (s) => ({ ...s, name: s.label, config: await client.getMobileConfig(appId, s.key) })));
  const mobileApps = ((await client.listMobileApps()) || []).filter((m) => m.applicationId === Number(appId));
  const sampling = await Promise.all(
    mobileApps.map(async (m) => ({
      key: `sampling|${m.platform}|${m.internalName}`,
      label: `Sampling: ${m.name} (${m.platform})`,
      name: m.name,
      mobileAppId: m.id,
      config: await client.getMobileSampling(appId, m.id),
    }))
  );
  return [...sections, ...sampling];
}

const fixed = {
  key: (c) => c.key,
  isFixed: () => true,
  fixedLabel: 'EUM configuration sections',
};

/** Keyed-kind handlers used by the migration engine (see backends.HANDLERS). */
const HANDLERS = {
  'browser-config': {
    ...fixed,
    display: (c) => `Browser EUM: ${c.label}`,
    listAll: listBrowserConfigs,
    async listInventory(client, appId) {
      return (await listBrowserConfigs(client, appId)).map((c) => ({ id: c.key, name: this.display(c), enabled: true, detail: browserDetail(c.key, c.config) }));
    },
    async deploy(dst, dstAppId, p) {
      const section = p.item.config.key;
      const config = structuredClone(p.item.config.config);
      if (section === 'Instrumentation') for (const f of DESTINATION_ONLY_INSTRUMENTATION) config[f] = p.existing.config?.[f] ?? null;
      await dst.setBrowserConfig(dstAppId, section, config);
      return { detail: '' };
    },
  },
  'mobile-config': {
    ...fixed,
    display: (c) => `Mobile EUM: ${c.label}`,
    missingDetail: (c) => c.mobileAppId !== undefined && `mobile app ${c.key.split('|').slice(1).join(' ')} has not reported to the destination application yet`,
    listAll: listMobileConfigs,
    async listInventory(client, appId) {
      return (await listMobileConfigs(client, appId)).map((c) => ({
        id: c.key,
        name: this.display(c),
        enabled: true,
        detail:
          c.key === 'settingsConfig'
            ? [thresholdsDetail(c.config?.thresholds), c.config?.sessionsMonitor && `session timeout ${c.config.sessionsMonitor.sessionTimeoutMins} min`, c.config?.crashConfiguration && `crash reporting ${c.config.crashConfiguration.isCrashReportingEnabled ? 'on' : 'off'}`].filter(Boolean).join(' · ')
            : c.key === 'networkRequestsConfig'
              ? rulesDetail(c.config)
              : `mode ${c.config?.mode}`,
      }));
    },
    async deploy(dst, dstAppId, p) {
      const src = p.item.config;
      const config = structuredClone(src.config);
      // Sampling is per mobile app: the destination mobile app (same platform + bundle id) is p.existing.
      await (src.mobileAppId !== undefined ? dst.setMobileSampling(dstAppId, p.existing.mobileAppId, config) : dst.setMobileConfig(dstAppId, src.key, config));
      return { detail: '' };
    },
  },
};

module.exports = { KINDS, HANDLERS, BROWSER_SECTIONS, MOBILE_SECTIONS };
