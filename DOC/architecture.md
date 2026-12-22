# Architecture

## Domain model

The file-backed document contains circuit records and work order workflows. Circuits carry a service, endpoint pair, provisioned capacity, and operational state. A workflow binds circuit activation or maintenance work to tasks, prerequisites, a required number of approvals, and an optional unresolved exception.

Each task has a stable caller-supplied ID and a list of prerequisite task IDs. Creation rejects unknown references, self references, duplicate IDs, and cyclic dependency graphs. Task completion is permitted only after the workflow has enough distinct approvals and every prerequisite is complete. Completion recalculates the workflow status (`awaiting_approval`, `ready`, `blocked`, `completed`, or `exception`). Completing a circuit-activation workflow promotes its circuit to `active`.

## Approval and exception handling

Approvals record approver, role, decision, and optional note. Rejections are retained and become an `approval_rejected` exception; they do not silently count as authorization. An operator must explicitly resolve the exception before the workflow can resume. New eligible approvers can then supply approval. Operational exceptions follow the same block/resolve path and retain their resolution record.

## HTTP boundary and durability

The dependency-free Node HTTP service validates request objects and domain fields at the boundary. Invalid data receives 400/422, state conflicts receive 409, and missing records receive 404. Mutations are serialized per server instance, then persisted by writing a sibling temporary JSON file and renaming it atomically. The default file is `.data/telecom-workflow-engine.json`; deployments and tests can isolate it with `ECO_DATA_DIR`.

Endpoints are grouped by circuits and workflows: create/list/get circuits, create/list/get workflows, record approvals, complete tasks, raise exceptions, and resolve exceptions. Task completion uses `POST /workflows/{workflowId}/tasks/{taskId}`; the body is not needed because the task's eligibility is derived from saved state.

## Validation and deployment

`npm run lint` syntax-checks the service and tests; `npm test` exercises workflow gates, dependency validation, and exception resolution over HTTP; `npm run build` runs both. GitHub Actions uses Node.js 22. Static documentation is served from `docs/` on the `main` branch, with a Pages workflow for future documentation updates.
