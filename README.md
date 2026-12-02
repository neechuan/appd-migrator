# AppDynamics Configuration Migrator

A small web app for copying **APM, browser (BRUM) and mobile (MRUM) application configuration** from one AppDynamics Controller to another, for example from an on-premises Controller to SaaS. You pick a source and destination application, select what to copy, and it runs a three-phase migration: **Extraction → Transformation → Deployment**. A dry-run mode, per-item results and a detailed log are included.

It covers the APM, browser and mobile application steps of the Config Exporter runbook ([doc/Config Exporter v0.1.txt](doc/Config%20Exporter%20v0.1.txt), sections 3.2, 3.3 and 3.5) and deploys in the same order.

## Features at a glance

- **Application types:** APM, Browser (BRUM) and Mobile (MRUM) applications. The UI groups them, and each type gets the sections its runbook steps call for.
- **25 configuration sections**, deployed in runbook order:
  - APM agent settings: app agent properties, call graph, error detection, JMX rules, slow transaction thresholds
  - metric baselines
  - browser and mobile EUM configuration
  - Config 2.0 scopes and rules
  - transaction detection rules
  - backend detection rules and custom exit points
  - service endpoint detection and custom service endpoints
  - information points and data collectors (HTTP and method invocation)
  - alerting: email and HTTP request templates, schedules, actions, health rules, policies, action suppressions
- **Conflict handling:** skip, overwrite, or create a renamed copy. References to renamed items (actions, health rules, schedules, scopes, baselines) are updated automatically.
- **Cross-Controller matching:**
  - Ids are rebuilt for the destination.
  - Tiers, business transactions and mobile apps are matched by name or bundle id.
  - A browser app keeps its own app key and EUM collector URLs.
- **Fallbacks:** health rules the Alert & Respond API can't read (some EUM rule types) go through the XML health rule import/export API instead.
- **HTTPS Controllers with any certificate setup:** publicly trusted, self-signed or internal-CA certificates, the OS certificate store, and mutual TLS (client certificates). Each Controller has its own settings, and connection and certificate problems get clear error messages.
- **Safe to try:** dry run, per-item results, a detailed log, and failures isolated per item.

## What's new

| Change | Adds |
|---|---|
| HTTPS / TLS settings | Per-Controller CA certificate file, "trust OS certificate store", client certificate and key (mutual TLS), and skip verification (with a warning); saved to `.env`. Clear messages for certificate, host name, protocol, DNS, refused and timeout errors instead of "fetch failed". |
| Browser and mobile applications | App types in the app lists; Browser EUM Configs (7 sections) and Mobile EUM Configs (settings, network requests, per-mobile-app sampling); baselines and alerting for EUM apps; XML fallback for EUM health rules; same-type check between source and destination. |
| Instrumentation settings | Error detection, JMX rules, slow transaction thresholds, service endpoint detection, custom service endpoints, information points. |
| Application settings | App agent properties, call graph settings, metric baselines (renames update health rule references). |
| Backends | Backend detection rules and custom exit points. |
| Data collectors | HTTP request and method invocation (POJO) data collectors, including their business transaction assignments (matched by tier + BT name). |
| Alerting dependencies | Email and HTTP request action templates (account-wide), action suppressions; renamed templates are rewritten into actions, renamed health rules into suppressions. `npm test` unit/engine tests. |
| Earlier | Config 2.0 scopes and rules, transaction detection rules, alerting (schedules, actions, health rules, policies). |

## Quick start

Requirements: Node.js 18+ and an API client on each Controller (see [Permissions](#permissions)).

```bash
npm install
npm start            # http://localhost:3000  (PORT=xxxx to change)
npm test             # unit and engine tests (no Controller needed)
```

1. Enter the **Source** and **Destination** Controller URL, account name, API client name and client secret, then click **Connect**. For an HTTPS Controller with a self-signed or internal-CA certificate, or one that requires client certificates, open **TLS / SSL settings** on that card first (see [HTTPS and TLS](#https-and-tls)). **Save to .env** stores the details so you don't need to retype them (see [Credentials](#credentials)).
2. Pick the source application, then a destination application of the same type, and click **Load configuration**. Applications are grouped as *APM*, *Browser* and *Mobile*. The destination list only shows applications of the source's type, and the sections shown depend on that type.
3. Tick the items to migrate. Use the *all* link to select a whole section.
4. Choose what happens when the name already exists on the destination, optionally tick **Dry run**, then click **Start migration**.
5. Watch the progress bars and review the **Results** table and **Log**.

## Capabilities

### What can be migrated

The sections offered depend on the application type, following the runbook:

| Application type | Sections (in deploy order) |
|---|---|
| **APM** (runbook 3.2) | all of rows 1–6 and 9–25 below |
| **Browser** (runbook 3.3) | Metric Baselines, Browser EUM Configs, rows 19–25 (alerting) |
| **Mobile** (runbook 3.5) | Metric Baselines, Mobile EUM Configs, rows 19–25 (alerting) |

The source and destination must be the same type; the server rejects a mix.

Items are listed and deployed in this order (the runbook order):

| # | Section in the UI | How items are matched | Notes |
|---|---|---|---|
| 1 | App Agent Properties | agent type | Values are copied by property name. Properties missing on the destination are added; ones that exist only on the destination are kept. |
| 2 | Call Graph Settings | agent type | Java, .NET, PHP, Node.js, Python. |
| 3 | Error Detection | agent type | Java, .NET, PHP, Node.js, Python, Web Server. Per-business-transaction error settings are matched by tier and BT name. |
| 4 | JMX Rules | collection name | Rules inside a collection are matched by name and created or updated. |
| 5 | Slow Transaction Thresholds | user / background | Request thresholds, snapshot collection policy and snapshot quiet time. |
| 6 | Metric Baselines | name | All application types. The default baseline is preserved. |
| 7 | Browser EUM Configs | section | Browser apps only: configuration settings (thresholds, percentiles, session timeout and sampling, snapshot policy, user journeys), JavaScript agent instrumentation, pages & frames naming, virtual pages naming, Ajax requests, error detection, session replay. |
| 8 | Mobile EUM Configs | section; sampling by mobile app | Mobile apps only: configuration settings (thresholds, percentiles, session timeout, crash reporting, ANR, device metrics and screenshot settings, user journeys), network request naming, and sampling per mobile app. |
| 9 | Config 2.0 Scopes | name | Tiers in a scope are matched by tier name. |
| 10 | Config 2.0 Rules | name | Each rule is placed into the destination scope with the same name. |
| 11 | Auto Discovery Rules | name | Transaction detection, via the Configuration Import/Export API (XML). |
| 12 | Custom Match Rules | name | Transaction detection, via the Configuration Import/Export API (XML). |
| 13 | Backend Detection Rules | agent type + name | Custom rules, plus default rules that have been modified. |
| 14 | Custom Exit Points | agent type + name | Business transactions the exit point applies to are matched by tier and BT name. |
| 15 | Service Endpoint Detection | agent type + entry point type | Only modified auto-detection settings are listed. |
| 16 | Custom Service Endpoints | tier + name | The tier must already exist on the destination. |
| 17 | Information Points | name | |
| 18 | Data Collectors | name | HTTP request and method invocation (POJO) collectors. The business transactions a collector is applied to are matched by tier + BT name; BTs missing on the destination are reported with a warning. Assignments are only added, never removed. |
| 19–20 | Email Templates, HTTP Request Templates | name | Account-wide (the same list for every application), via the Configuration Import/Export API (`/controller/actiontemplate`). Deployed before actions, which refer to them by name. |
| 21–24 | Schedules, Actions, Health Rules, Policies | name | All application types, via the Alert & Respond REST API v1. Health rules that API can't read (some EUM rule types) are migrated through the XML health rule import/export API instead. |
| 25 | Action Suppressions | name | Alert & Respond REST API v1. Affected tiers, nodes and BTs are referenced by name, so they must exist on the destination. |

### When the name already exists on the destination

| Option | Behaviour |
|---|---|
| **Skip** | The item is left alone and reported as `skipped`. |
| **Overwrite** | The destination item is updated in place, keeping its id. |
| **Create renamed copy** | A copy is created with a suffix (default ` (migrated)`). A number is added if needed to make the name unique. |

**Settings that always exist on the destination** can only be overwritten. Skip and Rename report them as skipped, so use **Overwrite** to apply them. They are:
- per-agent settings: agent properties, call graph, error detection, thresholds, service endpoint auto-detection
- browser and mobile EUM configuration sections
- default backend detection rules
- auto discovery rules

### Transformation details

- **Ids are rebuilt for the destination.** Ids are specific to each Controller, so every payload is rebuilt with destination ids. Child objects (method definitions, match conditions, data gatherers and so on) are created fresh.
- **References are updated after renames.** When an item is renamed, anything else in the same run that refers to it is updated:
  - action → email / HTTP request template
  - policy → action and health rule
  - action suppression → health rule
  - health rule → schedule and baseline (`baselineName`)
  - Config 2.0 rule → scope
- **Baseline names are cleaned up.** The Controller only allows letters, digits, spaces, `_` and `-` (max 50 characters), so a ` (migrated)` suffix becomes ` migrated`.
- **Business transaction references are matched by tier + BT name.** This applies to custom exit points, per-transaction error settings and data collector assignments. References that can't be matched are dropped, and the item is reported with a warning.
- **Browser instrumentation keeps the destination's identity.** The JavaScript agent code snippet (which contains the app key) and the EUM collector beacon URLs are taken from the destination application, not the source.
- **Mobile sampling is matched per mobile app** by platform and bundle id (e.g. `Android com.example.app`). The mobile app must already have reported to the destination application.
- **Health rule XML fallback.** The Alert & Respond API rejects some EUM health rule types (e.g. mobile network request rules: `Affects type APPLICATION_DIAGNOSTIC_DATA not supported`). Those rules are exported and imported as XML (`/controller/healthrules/{id}`), with the name, `<schedule>` and `<metric-baseline>` references rewritten after renames. The import answers HTTP 200 for rejections too, so only an explicit *Imported N health rules successfully* counts as success.
- **Version conflicts are retried.** Config 2.0 writes are retried once after reloading. Baseline updates re-read the current version first.

### Other features

- **Dry run**: runs Extraction and Transformation and reports `would-create`, `would-update` and `would-rename` without writing anything.
- **Results and log**: every item gets a result (`created`, `updated`, `renamed`, `skipped`, `failed`) with details. Log lines show HTTP status codes and hints for 401, 403, 409 and 5xx.
- **Error isolation**: one failed item doesn't stop the rest of the run. Only a 401 (bad or expired credentials) stops it.

## Limitations

- **Application-level settings only.** Tier and node overrides are not migrated: tier-level agent properties, backend and exit point rules, error detection and auto-detection. Custom service endpoints are the exception, because they only exist at tier level.
- **Tiers, nodes, business transactions and backends are not created.** Agents create these. Migrate them first (e.g. ConfigMigrator `TIER_SERVICE_ENDPOINTS`), or let the agents register. Anything that refers to them by name (scope tiers, custom service endpoint tiers, BT-scoped settings, health-rule entities) only resolves if they already exist on the destination.
- **APM, browser and mobile applications only.** Database, server & infrastructure, analytics and API monitoring applications (runbook 3.4, 3.6, 3.7) aren't offered.
- **Browser and mobile apps are not created.** The destination browser or mobile application must already exist. Mobile apps (platforms and bundle ids) only appear after their agents report, so sampling for them can only be migrated afterwards.
- **Mobile EUM configuration writes are untested.** The mobile save calls mirror the Controller UI, but the test Controllers had no mobile apps that could safely be changed. Browser EUM configuration was tested end to end against SaaS. Check mobile results in the Controller UI after the first migration.
- **Data collector writes are untested against a live Controller.** Listing and dry runs were checked against SaaS; the create, update and apply-to-BT calls and payloads were taken from the Controller UI's own code. SQL data collectors are not migrated. Check the first real migration in the Controller UI.
- **Action templates are account-wide and not yet tested against a live Controller.** Templates are imported one at a time; identical templates are left alone. Whether **Overwrite** replaces an existing template depends on the Controller's import behaviour: if it rejects the import, the item fails with the Controller's message, so use **Create renamed copy** instead (actions are updated to the new name).
- **Not migrated for EUM:** browser/mobile app creation, the APM ↔ EUM app integration (runbook *EUM APP INTEGRATION* step), source maps, dSYM/ProGuard/mapping files, and the account-wide EUM preferences.
- **Items are added or updated, never deleted.** Nothing is removed from the destination. Destination-only JMX rules and agent properties are kept.
- **Thresholds keep destination per-BT overrides.** Slow transaction thresholds are applied as application defaults (`applyToAllTransactions=false`), so per-BT thresholds on the destination are not overwritten.
- **Partial agent-type coverage.**
  - Error detection has no Ruby support, because the Controller has no save endpoint for it.
  - Call graph covers only the agent types on the Controller's Call Graph Settings page.
- **Some modified defaults can be missed.** "Modified" defaults are detected by a version number above 0. A default that was changed and then changed back still counts as modified. A default changed in a way that doesn't bump the version won't be listed, but it can still be migrated by overwriting.
- **Not included:** controller-level configuration (users, roles, groups, licence rules), custom dashboards, analytics searches and metrics, DB collectors, custom metrics, and the runbook's *BT CONFIG* step.
- **Internal APIs.** Most settings use the Controller's internal `restui` API, the same one the Controller web UI uses, because the public Configuration Import/Export API doesn't cover them. These endpoints are undocumented and may change between Controller versions. The endpoints and payloads were taken from the Controller's own UI and tested against an on-premises Controller (APM) and SaaS (browser).
- **TLS:** passphrase-protected client keys, PKCS#12 (`.p12`/`.pfx`) files and outbound HTTP proxies aren't supported. Convert keys and certificates to unencrypted PEM.
- **Single user, local only.** Jobs and sessions are kept in memory and lost on restart. There is no authentication, and the server only listens on `127.0.0.1`.

## Permissions

Each Controller needs an **API client** (Administration → API Clients) with roles that can read and change application configuration and alerting on the chosen applications. For example, *Applications & Dashboards Viewer* + *Application Admin*, or *Account Owner* for a full migration. Missing permissions show up as `403 Forbidden` on the affected items.

For browser and mobile applications the API client also needs EUM access: view and configure EUM, e.g. through *Application Admin* on those applications. If the client can't read the EUM application lists, or the Controller has no EUM configured, browser and mobile apps are simply left out of the lists. APM migration still works.

## Credentials

- Credentials stay on the server. The browser only receives a session id; Controller clients and OAuth tokens (client-credentials grant, refreshed automatically) are held in server memory.
- **Save to .env** writes the connection details to `.env` (file mode `0600`, git-ignored). Set `APPD_ENV_FILE` to use a different location. The secret is never sent back to the browser; leave the secret field blank to use the saved one. TLS settings are saved too; for certificate and key files only the **paths** are stored, never their contents. See [.env.example](.env.example).

## HTTPS and TLS

Each Controller card has a **TLS / SSL settings** section. The settings apply only to that Controller, so the source and destination can differ, e.g. an on-premises source with an internal CA and a SaaS destination with a public certificate. File paths refer to the machine running the app.

| Setting | `.env` key (`SOURCE_` / `DEST_`) | Use when |
|---|---|---|
| *(none)* | | The certificate is issued by a public CA (e.g. SaaS Controllers). Nothing to configure. |
| CA certificate file (PEM) | `*_CA_FILE` | The Controller uses a self-signed certificate or one from an internal/corporate CA. Put the root CA (and any intermediate CAs the server doesn't send) in one PEM file; for a self-signed certificate, the certificate itself. These are trusted **in addition to** the public CAs. |
| Trust OS certificate store | `*_TLS_USE_SYSTEM_CA` | The CA is already trusted by the operating system (e.g. installed in the macOS keychain). Needs Node.js 22.15+ / 23.10+. |
| Client certificate file + client key file (PEM) | `*_CLIENT_CERT_FILE`, `*_CLIENT_KEY_FILE` | The Controller (or a load balancer in front of it) requires mutual TLS. Both are required; the key must not be passphrase-protected. |
| Skip certificate verification | `*_TLS_INSECURE` | Last resort for testing only. The connection is still encrypted but the server isn't verified, so it isn't protected against impersonation. The UI log shows a warning when it's on. |

Plain `http://` Controller URLs still work as before.

**Troubleshooting:** failed connections show the cause and what to do, for example:

| Message (shortened) | Meaning / fix |
|---|---|
| *certificate is issued by a CA that is not trusted* / *self-signed certificate* | Set the CA certificate file or trust the OS store. |
| *certificate does not match the host name in the Controller URL* | Use the host name the certificate was issued for, not an IP or alias. |
| *the Controller requires a client certificate (mutual TLS)* | Set the client certificate and key files. |
| *TLS handshake failed - the port may be plain HTTP* | The URL says `https://` but the port speaks HTTP: use `http://`. |
| *connection reset by the server - if this port uses HTTPS, use https://* | The URL says `http://` but the port speaks HTTPS. |
| *Controller certificate has expired* | Renew the Controller certificate. |
| *Cannot use CA certificate file ...: file not found / not a PEM file* | Fix the path, or convert the certificate to PEM (`openssl x509 -inform der -in ca.cer -out ca.pem`). |
| *host name not found* / *connection refused* / *timed out* | Check the URL, port, DNS, firewall or VPN. |

## Architecture

```text
┌───────────── Browser (public/) ─────────────┐
│ index.html + app.js                         │
│ connect · load inventory · select · migrate │
│ polls job progress, results and log         │
└──────────────────────┬──────────────────────┘
                       │ JSON over HTTP (X-Session-Id header)
┌──────────────────────▼──────────────────────┐
│ server.js (Express, 127.0.0.1)              │
│ sessions → clients + app types (APM/BRUM/   │
│ MRUM); kinds limited to the app's type      │
│ /api/session  /api/config  /api/connect     │
│ /api/inventory  /api/migrate  /api/jobs/:id │
└──────────────────────┬──────────────────────┘
                       │
┌──────────────────────▼──────────────────────┐
│ lib/migrate.js — migration engine           │
│ KINDS (deploy order), runMigration():       │
│ Extraction → Transformation → Deployment    │
│ conflict handling, renames, ref rewriting   │
├─────────────────────────────────────────────┤
│ Handlers by area                            │
│  config2.js          Config 2.0 scopes/rules│
│  txdetection.js      tx detection XML       │
│  appsettings.js      agent props, call      │
│                      graph, baselines       │
│  instrumentation.js  error detection, JMX,  │
│                      thresholds, endpoints, │
│                      information points     │
│  datacollectors.js   HTTP / method data     │
│                      collectors + BTs       │
│  backends.js         backend rules, custom  │
│                      exit points, BT mapper │
│  eum.js              browser & mobile EUM   │
│                      configuration          │
│  templates.js        email/HTTP templates   │
│  healthrulexml.js    XML health rule        │
│                      fallback               │
├─────────────────────────────────────────────┤
│ lib/controller.js — ControllerClient        │
│ OAuth token, JSON/XML requests, ApiError    │
│ alerting/rest/v1 · rest · transactiondetect │
│ restui/* (UI API)                           │
├─────────────────────────────────────────────┤
│ lib/transport.js — HTTP(S) per Controller   │
│ CA bundle · OS store · mutual TLS ·         │
│ redirects · readable connection errors      │
└──────────────────────┬──────────────────────┘
                       ▼
       Source and destination Controllers
```

### Components

| File | Responsibility |
|---|---|
| [server.js](server.js) | Express server: static UI, session handling, REST endpoints for the UI. Records each application's type at connect, limits inventory to that type's sections, rejects mixed-type migrations, and starts migrations as background jobs. |
| [lib/controller.js](lib/controller.js) | `ControllerClient`: OAuth token handling, JSON and multipart/XML requests, one method per Controller endpoint. `ApiError` carries the HTTP status and the Controller's message. |
| [lib/migrate.js](lib/migrate.js) | Migration engine: the list and order of kinds (`KINDS`, and `KINDS_BY_TYPE` per application type), inventory, the three-phase job runner, conflict handling, rename bookkeeping and reference rewriting. |
| [lib/config2.js](lib/config2.js) | Config 2.0 (MDS) business transaction scopes and rules: tier UUID resolution and payload rebuilding. |
| [lib/txdetection.js](lib/txdetection.js) | Parses and builds the `<mds-data>` XML used by the transaction detection import/export API. |
| [lib/appsettings.js](lib/appsettings.js) | Handlers for app agent properties, call graph settings and metric baselines. |
| [lib/instrumentation.js](lib/instrumentation.js) | Handlers for error detection, JMX rules, slow transaction thresholds, service endpoint detection, custom service endpoints and information points. |
| [lib/backends.js](lib/backends.js) | Handlers for backend detection rules and custom exit points, plus the business transaction mapper (tier + BT name). |
| [lib/eum.js](lib/eum.js) | Handlers for browser EUM configuration sections and mobile EUM configuration (settings, network requests, per-mobile-app sampling). |
| [lib/datacollectors.js](lib/datacollectors.js) | HTTP and method invocation data collectors: payload rebuilding (ids, application id, method definition) and business transaction assignment. |
| [lib/templates.js](lib/templates.js) | Email and HTTP request action templates: export/import, identical-template detection, import response checks. |
| [lib/healthrulexml.js](lib/healthrulexml.js) | XML health rule fallback: detecting unsupported rules, rewriting names and references, checking import responses. |
| [lib/transport.js](lib/transport.js) | Dependency-free HTTP(S) client used for all Controller calls. Gives each Controller its own HTTPS agent with its TLS settings, serializes JSON, form and multipart bodies, follows redirects like `fetch` (without forwarding credentials to another origin), and turns network and TLS errors into messages with hints. |
| [lib/envstore.js](lib/envstore.js) | Reads and writes saved connections, including TLS settings, in `.env` without extra dependencies. |
| [public/](public) | Plain HTML/JS UI with no build step. |

### Migration pipeline

1. **Extraction**: for each selected kind, the full source list is fetched once and the selected items are taken from it (by id, name or key).
2. **Transformation**: the destination list is fetched, and each item is given an action (`create`, `update`, `rename` or `skip`) according to the conflict option. All renames are recorded, then references between items are rewritten.
3. **Deployment**: items are written in `KINDS` order. Failures are recorded per item; a 401 stops the job. Progress, results and log are kept on the in-memory job object that the UI polls.

### Keyed handlers (extension point)

Most of the newer kinds plug into the engine through a common handler interface, registered in `KEYED` in [lib/migrate.js](lib/migrate.js):

```js
{
  listAll(client, appId),        // full list of items from the Controller
  listInventory(client, appId),  // [{id, name, enabled, detail}] for the UI
  key(item),                     // identity across Controllers, e.g. "APP_AGENT|name"
  display(item),                 // label used in results and logs
  isFixed(item),                 // true = always exists on the destination: update-only, no rename
  renameName?(name, suffix),     // optional name clean-up for renamed copies
  fixedLabel?,                   // optional wording for "cannot be renamed" messages
  missingDetail?(item),          // optional message when a fixed item has no destination counterpart
  deploy(dst, dstAppId, p, ctx), // create when p.existing is unset, otherwise update; returns {detail, warn}
}
```

To add a new configuration type:
1. Add the Controller calls to `ControllerClient`.
2. Write a handler and register it in `KEYED`.
3. Add its kind to `KINDS` in the right deploy order, and to `KINDS_BY_TYPE` for the application types it applies to.
4. Add a label to `KINDS` in [public/app.js](public/app.js).

### Controller APIs used

| Area | API |
|---|---|
| Authentication | `POST /controller/api/oauth/access_token` (client credentials) |
| Applications, tiers, BTs | `/controller/rest/applications…?output=JSON` |
| Browser and mobile applications | `/controller/restui/eumApplications/{getEumWebApplications,getAllMobileApplicationsData,getAllMobileApplications}` |
| Alerting | `/controller/alerting/rest/v1/applications/{id}/{schedules,actions,health-rules,policies,action-suppressions}` |
| Action templates | `/controller/actiontemplate/{email,httprequest}` (JSON import/export, account-wide) |
| Health rules (XML fallback) | `/controller/healthrules/{id}` (XML import/export) |
| Transaction detection | `/controller/transactiondetection/{id}/{auto,custom}` (XML import/export) |
| Config 2.0 | `/controller/restui/transactionConfigProto/*` |
| Agent properties | `/controller/restui/agentManager/*` |
| Application configuration, call graph | `/controller/restui/applicationManagerUiBean/applicationConfiguration/{id}`, `/controller/restui/configuration/callGraph/save` |
| Error detection | `/controller/restui/errorDetection/update*ErrorConfig` |
| Thresholds | `/controller/restui/thresholds/*` |
| Baselines | `/controller/restui/baselines/*` |
| JMX | `/controller/restui/jmxConfiguration/*` |
| Backend detection | `/controller/restui/backendConfig/*` |
| Custom exit points | `/controller/restui/customExitPoint/*` |
| Service endpoints | `/controller/restui/serviceEndpoint/*` |
| Information points | `/controller/restui/informationPointUiService/*` |
| Data collectors | `/controller/restui/MidcUiService/*` (list, method invocation), `/controller/restui/HttpdcUiService/*` (HTTP), `/controller/restui/v1/bt/allBusinessTransactions/{id}` (BT assignments) |
| Browser EUM configuration | `/controller/restui/browserRUMConfig/{get,set}*Config/{id}` |
| Mobile EUM configuration | `/controller/restui/mobileRUMConfig/{settingsConfig,networkRequestsConfig,mrumSamplingConfig}/{id}` |

## Recommended workflow

1. Migrate tiers (and BTs, if needed) to the destination first, or let agents register them.
2. Migrate application configuration **before** pointing agents at the new Controller. This keeps the number of agent and CLR restarts down.
3. Do a **Dry run** first, then the real run with **Overwrite** for agent-level settings.
4. Check the results, e.g. with Dexter or in the Controller UI. Then re-point the agents and confirm tiers, nodes and BTs report.
5. For browser and mobile apps: create the destination app, re-point the BRUM/MRUM agents to the new EUM endpoint, confirm data is reporting, then migrate baselines, EUM configs and alerting (runbook 3.3 / 3.5). Run it again for mobile sampling once all mobile apps have reported.
