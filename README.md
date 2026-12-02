# AppDynamics Configuration Migrator

A small web app for copying **APM application configuration** from one AppDynamics Controller to another, for example from an on-premises Controller to SaaS. You pick a source and destination application, select what to copy, and it runs a three-phase migration: **Extraction → Transformation → Deployment**. A dry-run mode, per-item results and a detailed log are included.

It covers the APM application steps of the Config Exporter runbook ([doc/Config Exporter v0.1.txt](doc/Config%20Exporter%20v0.1.txt), section 3.2) and deploys in the same order.

## Quick start

Requirements: Node.js 18+ and an API client on each Controller (see [Permissions](#permissions)).

```bash
npm install
npm start            # http://localhost:3000  (PORT=xxxx to change)
```

1. Enter the **Source** and **Destination** Controller URL, account name, API client name and client secret, then click **Connect**. **Save to .env** stores the details so you don't need to retype them (see [Credentials](#credentials)).
2. Pick the source and destination applications and click **Load configuration**.
3. Tick the items to migrate. Use the *all* link to select a whole section.
4. Choose what happens when the name already exists on the destination, optionally tick **Dry run**, then click **Start migration**.
5. Watch the progress bars and review the **Results** table and **Log**.

## Capabilities

### What can be migrated

Items are listed and deployed in this order (the runbook order):

| # | Section in the UI | How items are matched | Notes |
|---|---|---|---|
| 1 | App Agent Properties | agent type | Values are copied by property name. Properties missing on the destination are added; ones that exist only on the destination are kept. |
| 2 | Call Graph Settings | agent type | Java, .NET, PHP, Node.js, Python. |
| 3 | Error Detection | agent type | Java, .NET, PHP, Node.js, Python, Web Server. Per-business-transaction error settings are matched by tier and BT name. |
| 4 | JMX Rules | collection name | Rules inside a collection are matched by name and created or updated. |
| 5 | Slow Transaction Thresholds | user / background | Request thresholds, snapshot collection policy and snapshot quiet time. |
| 6 | Metric Baselines | name | The default baseline is preserved. |
| 7 | Config 2.0 Scopes | name | Tiers in a scope are matched by tier name. |
| 8 | Config 2.0 Rules | name | Each rule is placed into the destination scope with the same name. |
| 9 | Auto Discovery Rules | name | Transaction detection, via the Configuration Import/Export API (XML). |
| 10 | Custom Match Rules | name | Transaction detection, via the Configuration Import/Export API (XML). |
| 11 | Backend Detection Rules | agent type + name | Custom rules, plus default rules that have been modified. |
| 12 | Custom Exit Points | agent type + name | Business transactions the exit point applies to are matched by tier and BT name. |
| 13 | Service Endpoint Detection | agent type + entry point type | Only modified auto-detection settings are listed. |
| 14 | Custom Service Endpoints | tier + name | The tier must already exist on the destination. |
| 15 | Information Points | name | |
| 16–19 | Schedules, Actions, Health Rules, Policies | name | Alert & Respond REST API v1. |

### When the name already exists on the destination

| Option | Behaviour |
|---|---|
| **Skip** | The item is left alone and reported as `skipped`. |
| **Overwrite** | The destination item is updated in place, keeping its id. |
| **Create renamed copy** | A copy is created with a suffix (default ` (migrated)`). A number is added if needed to make the name unique. |

**Settings that always exist on the destination** can only be overwritten. Skip and Rename report them as skipped, so use **Overwrite** to apply them. They are:
- per-agent settings: agent properties, call graph, error detection, thresholds, service endpoint auto-detection
- default backend detection rules
- auto discovery rules

### Transformation details

- **Ids are rebuilt for the destination.** Ids are specific to each Controller, so every payload is rebuilt with destination ids. Child objects (method definitions, match conditions, data gatherers and so on) are created fresh.
- **References are updated after renames.** When an item is renamed, anything else in the same run that refers to it is updated:
  - policy → action and health rule
  - health rule → schedule and baseline (`baselineName`)
  - Config 2.0 rule → scope
- **Baseline names are cleaned up.** The Controller only allows letters, digits, spaces, `_` and `-` (max 50 characters), so a ` (migrated)` suffix becomes ` migrated`.
- **Business transaction references are matched by tier + BT name.** This applies to custom exit points and per-transaction error settings. References that can't be matched are dropped, and the item is reported with a warning.
- **Version conflicts are retried.** Config 2.0 writes are retried once after reloading. Baseline updates re-read the current version first.

### Other features

- **Dry run**: runs Extraction and Transformation and reports `would-create`, `would-update` and `would-rename` without writing anything.
- **Results and log**: every item gets a result (`created`, `updated`, `renamed`, `skipped`, `failed`) with details. Log lines show HTTP status codes and hints for 401, 403, 409 and 5xx.
- **Error isolation**: one failed item doesn't stop the rest of the run. Only a 401 (bad or expired credentials) stops it.

## Limitations

- **Application-level settings only.** Tier and node overrides are not migrated: tier-level agent properties, backend and exit point rules, error detection and auto-detection. Custom service endpoints are the exception, because they only exist at tier level.
- **Tiers, nodes, business transactions and backends are not created.** Agents create these. Migrate them first (e.g. ConfigMigrator `TIER_SERVICE_ENDPOINTS`), or let the agents register. Anything that refers to them by name (scope tiers, custom service endpoint tiers, BT-scoped settings, health-rule entities) only resolves if they already exist on the destination.
- **APM applications only.** The application list comes from `/controller/rest/applications`. Browser, mobile, database, server and analytics applications aren't offered, so their baselines and health rules can't be selected.
- **Items are added or updated, never deleted.** Nothing is removed from the destination. Destination-only JMX rules and agent properties are kept.
- **Thresholds keep destination per-BT overrides.** Slow transaction thresholds are applied as application defaults (`applyToAllTransactions=false`), so per-BT thresholds on the destination are not overwritten.
- **Partial agent-type coverage.**
  - Error detection has no Ruby support, because the Controller has no save endpoint for it.
  - Call graph covers only the agent types on the Controller's Call Graph Settings page.
- **Some modified defaults can be missed.** "Modified" defaults are detected by a version number above 0. A default that was changed and then changed back still counts as modified. A default changed in a way that doesn't bump the version won't be listed, but it can still be migrated by overwriting.
- **Not included:** controller-level configuration (users, roles, groups, email/HTTP templates, licence rules), custom dashboards, EUM, analytics, DB collectors, custom metrics, and the runbook's *BT CONFIG* step.
- **Internal APIs.** Most settings use the Controller's internal `restui` API, the same one the Controller web UI uses, because the public Configuration Import/Export API doesn't cover them. These endpoints are undocumented and may change between Controller versions. The endpoints and payloads were taken from the Controller's own UI and tested against an on-premises Controller.
- **Single user, local only.** Jobs and sessions are kept in memory and lost on restart. There is no authentication, and the server only listens on `127.0.0.1`.

## Permissions

Each Controller needs an **API client** (Administration → API Clients) with roles that can read and change application configuration and alerting on the chosen applications. For example, *Applications & Dashboards Viewer* + *Application Admin*, or *Account Owner* for a full migration. Missing permissions show up as `403 Forbidden` on the affected items.

## Credentials

- Credentials stay on the server. The browser only receives a session id; Controller clients and OAuth tokens (client-credentials grant, refreshed automatically) are held in server memory.
- **Save to .env** writes the connection details to `.env` (file mode `0600`, git-ignored). Set `APPD_ENV_FILE` to use a different location. The secret is never sent back to the browser; leave the secret field blank to use the saved one. See [.env.example](.env.example).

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
│ sessions → {source, destination} clients    │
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
│  backends.js         backend rules, custom  │
│                      exit points, BT mapper │
├─────────────────────────────────────────────┤
│ lib/controller.js — ControllerClient        │
│ OAuth token, JSON/XML requests, ApiError    │
│ alerting/rest/v1 · rest · transactiondetect │
│ restui/* (UI API)                           │
└──────────────────────┬──────────────────────┘
                       ▼
       Source and destination Controllers
```

### Components

| File | Responsibility |
|---|---|
| [server.js](server.js) | Express server: static UI, session handling, REST endpoints for the UI. Starts migrations as background jobs. |
| [lib/controller.js](lib/controller.js) | `ControllerClient`: OAuth token handling, JSON and multipart/XML requests, one method per Controller endpoint. `ApiError` carries the HTTP status and the Controller's message. |
| [lib/migrate.js](lib/migrate.js) | Migration engine: the list and order of kinds, inventory, the three-phase job runner, conflict handling, rename bookkeeping and reference rewriting. |
| [lib/config2.js](lib/config2.js) | Config 2.0 (MDS) business transaction scopes and rules: tier UUID resolution and payload rebuilding. |
| [lib/txdetection.js](lib/txdetection.js) | Parses and builds the `<mds-data>` XML used by the transaction detection import/export API. |
| [lib/appsettings.js](lib/appsettings.js) | Handlers for app agent properties, call graph settings and metric baselines. |
| [lib/instrumentation.js](lib/instrumentation.js) | Handlers for error detection, JMX rules, slow transaction thresholds, service endpoint detection, custom service endpoints and information points. |
| [lib/backends.js](lib/backends.js) | Handlers for backend detection rules and custom exit points, plus the business transaction mapper (tier + BT name). |
| [lib/envstore.js](lib/envstore.js) | Reads and writes saved connections in `.env` without extra dependencies. |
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
  deploy(dst, dstAppId, p, ctx), // create when p.existing is unset, otherwise update; returns {detail, warn}
}
```

To add a new configuration type:
1. Add the Controller calls to `ControllerClient`.
2. Write a handler and register it in `KEYED`.
3. Add its kind to `KINDS` in the right deploy order.
4. Add a label to `KINDS` in [public/app.js](public/app.js).

### Controller APIs used

| Area | API |
|---|---|
| Authentication | `POST /controller/api/oauth/access_token` (client credentials) |
| Applications, tiers, BTs | `/controller/rest/applications…?output=JSON` |
| Alerting | `/controller/alerting/rest/v1/applications/{id}/{schedules,actions,health-rules,policies}` |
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

## Recommended workflow

1. Migrate tiers (and BTs, if needed) to the destination first, or let agents register them.
2. Migrate application configuration **before** pointing agents at the new Controller. This keeps the number of agent and CLR restarts down.
3. Do a **Dry run** first, then the real run with **Overwrite** for agent-level settings.
4. Check the results, e.g. with Dexter or in the Controller UI. Then re-point the agents and confirm tiers, nodes and BTs report.
