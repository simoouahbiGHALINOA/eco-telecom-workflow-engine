# ECO Telecom Workflow Engine

A small, persistent operations engine for telecom circuit activation and maintenance workflows. It models real work gates instead of storing generic status records: named tasks have dependencies, approval counts are enforced before execution, and exceptions suspend progress until an operator records a resolution.

## Run and validate

Requires Node.js 22 or later. No runtime dependencies are required.

```sh
npm ci
npm run lint
npm test
npm run build
npm start
```

The API listens on `127.0.0.1:4173` by default. Set `PORT` to change the port and `ECO_DATA_DIR` to choose a data directory; otherwise the engine persists to `.data/telecom-workflow-engine.json`.

## Operations

- `GET /health`
- `GET /circuits`, `GET /circuits/{id}`, `POST /circuits`
- `GET /workflows`, `GET /workflows/{id}`, `POST /workflows`
- `POST /workflows/{id}/approvals`
- `POST /workflows/{id}/tasks/{taskId}` to complete an eligible task
- `POST /workflows/{id}/exceptions` and `POST /workflows/{id}/exceptions/resolve`

Example circuit:

```json
{"id":"metro-01","service":"Metro Ethernet","endpoints":["POP-A","POP-B"],"capacityMbps":10000,"state":"planned"}
```

Example maintenance workflow (submit after creating its circuit):

```json
{"id":"maint-01","type":"maintenance","circuitId":"metro-01","approvalsRequired":1,"tasks":[{"id":"notify","title":"Notify customer"},{"id":"work","title":"Perform maintenance","dependsOn":["notify"]}]}
```

A workflow remains `awaiting_approval` until the configured number of distinct approvers approves it. A task is completable only after approval and after all of its dependencies have completed. Dependency cycles and unknown task references are rejected. An unresolved exception blocks task work; resolving it resumes the workflow at its correct approval/dependency state. A rejected approval is recorded as an exception and can be superseded after explicit resolution.

## Design and documentation

See [architecture](docs/architecture.md) and the [project documentation page](docs/index.html). The `main` branch `/docs` Pages site contains these docs; `.github/workflows/pages.yml` publishes future documentation updates.

This is a self-contained reference service, not a carrier-grade OSS/BSS or a substitute for production identity, authorization, operational change controls, or external network integrations.
