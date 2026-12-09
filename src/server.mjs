import { createServer } from "node:http";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";

const port = Number(process.env.PORT ?? 4173);
const workflowTypes = new Set(["circuit_activation", "maintenance"]);
const circuitStates = new Set(["planned", "active", "degraded", "suspended", "retired"]);

class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

function requireText(value, field) {
  if (typeof value !== "string" || !value.trim()) throw new HttpError(422, `${field} is required`);
  return value.trim();
}

function requireRecord(value, label) {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new HttpError(400, `${label} must be a JSON object`);
  return value;
}

function findById(items, id, label) {
  const item = items.find((candidate) => candidate.id === id);
  if (!item) throw new HttpError(404, `${label} not found`);
  return item;
}

function workflowStatus(workflow) {
  if (workflow.exception) return "exception";
  if (workflow.approvals.filter((item) => item.decision === "approved").length < workflow.approvalsRequired) return "awaiting_approval";
  if (workflow.tasks.every((task) => task.state === "completed")) return "completed";
  const runnable = workflow.tasks.some((task) => task.state === "pending" && task.dependsOn.every((id) => workflow.tasks.find((candidate) => candidate.id === id)?.state === "completed"));
  return runnable ? "ready" : "blocked";
}

function validateDependencies(tasks) {
  const ids = new Set();
  for (const task of tasks) {
    task.id = requireText(task.id, "task.id");
    task.title = requireText(task.title, "task.title");
    if (ids.has(task.id)) throw new HttpError(422, `duplicate task id: ${task.id}`);
    ids.add(task.id);
    if (task.dependsOn !== undefined && (!Array.isArray(task.dependsOn) || task.dependsOn.some((id) => typeof id !== "string"))) {
      throw new HttpError(422, `task ${task.id} dependsOn must be an array of task ids`);
    }
    task.dependsOn = task.dependsOn ?? [];
  }
  for (const task of tasks) {
    if (task.dependsOn.some((id) => !ids.has(id) || id === task.id)) throw new HttpError(422, `task ${task.id} has an unknown or self dependency`);
  }
  const visited = new Set();
  const active = new Set();
  function visit(id) {
    if (active.has(id)) throw new HttpError(422, "task dependencies must be acyclic");
    if (visited.has(id)) return;
    active.add(id);
    const task = tasks.find((candidate) => candidate.id === id);
    for (const dependency of task.dependsOn) visit(dependency);
    active.delete(id);
    visited.add(id);
  }
  for (const task of tasks) visit(task.id);
}

function addCircuit(store, input) {
  const id = requireText(input.id, "id");
  if (store.circuits.some((item) => item.id === id)) throw new HttpError(409, "circuit id already exists");
  const capacityMbps = Number(input.capacityMbps);
  if (!Number.isFinite(capacityMbps) || capacityMbps <= 0) throw new HttpError(422, "capacityMbps must be a positive number");
  const state = input.state ?? "planned";
  if (!circuitStates.has(state)) throw new HttpError(422, `state must be one of ${[...circuitStates].join(", ")}`);
  const circuit = {
    id,
    service: requireText(input.service, "service"),
    endpoints: Array.isArray(input.endpoints) ? input.endpoints.map((endpoint) => requireText(endpoint, "endpoint")) : [],
    capacityMbps,
    state,
  };
  if (circuit.endpoints.length < 2) throw new HttpError(422, "at least two circuit endpoints are required");
  store.circuits.push(circuit);
  return circuit;
}

function addWorkflow(store, input) {
  const id = requireText(input.id, "id");
  if (store.workflows.some((item) => item.id === id)) throw new HttpError(409, "workflow id already exists");
  const type = requireText(input.type, "type");
  if (!workflowTypes.has(type)) throw new HttpError(422, `type must be one of ${[...workflowTypes].join(", ")}`);
  const circuitId = requireText(input.circuitId, "circuitId");
  findById(store.circuits, circuitId, "circuit");
  if (!Array.isArray(input.tasks) || input.tasks.length === 0) throw new HttpError(422, "tasks must contain at least one task");
  const tasks = input.tasks.map((task) => ({ ...requireRecord(task, "task"), state: "pending" }));
  validateDependencies(tasks);
  const approvalsRequired = input.approvalsRequired ?? 0;
  if (!Number.isInteger(approvalsRequired) || approvalsRequired < 0 || approvalsRequired > 10) throw new HttpError(422, "approvalsRequired must be an integer from 0 to 10");
  const workflow = { id, type, circuitId, approvalsRequired, approvals: [], tasks, exception: null };
  workflow.status = workflowStatus(workflow);
  store.workflows.push(workflow);
  return workflow;
}

function approveWorkflow(store, workflowId, input) {
  const workflow = findById(store.workflows, workflowId, "workflow");
  if (workflow.exception) throw new HttpError(409, "resolve the workflow exception before approving it");
  if (workflow.status !== "awaiting_approval") throw new HttpError(409, "workflow is not awaiting approvals");
  const approver = requireText(input.approver, "approver");
  if (workflow.approvals.some((approval) => approval.approver === approver)) throw new HttpError(409, "approver has already recorded a decision");
  if (!["approved", "rejected"].includes(input.decision)) throw new HttpError(422, "decision must be approved or rejected");
  const approval = { approver, decision: input.decision, role: input.role ? requireText(input.role, "role") : "operator", note: typeof input.note === "string" ? input.note : "" };
  workflow.approvals.push(approval);
  if (approval.decision === "rejected") workflow.exception = { code: "approval_rejected", message: approval.note || `Approval rejected by ${approver}`, raisedBy: approver };
  workflow.status = workflowStatus(workflow);
  return workflow;
}

function completeTask(store, workflowId, taskId) {
  const workflow = findById(store.workflows, workflowId, "workflow");
  if (workflow.exception) throw new HttpError(409, "resolve the workflow exception before completing tasks");
  const task = findById(workflow.tasks, taskId, "task");
  if (task.state !== "pending") throw new HttpError(409, "task is not pending");
  if (workflow.approvals.filter((item) => item.decision === "approved").length < workflow.approvalsRequired) throw new HttpError(409, "workflow approvals are incomplete");
  if (task.dependsOn.some((id) => workflow.tasks.find((item) => item.id === id)?.state !== "completed")) throw new HttpError(409, "task dependencies are incomplete");
  task.state = "completed";
  workflow.status = workflowStatus(workflow);
  if (workflow.status === "completed" && workflow.type === "circuit_activation") findById(store.circuits, workflow.circuitId, "circuit").state = "active";
  return workflow;
}

function raiseException(store, workflowId, input) {
  const workflow = findById(store.workflows, workflowId, "workflow");
  if (workflow.exception) throw new HttpError(409, "workflow already has an unresolved exception");
  workflow.exception = { code: requireText(input.code, "code"), message: requireText(input.message, "message"), raisedBy: requireText(input.raisedBy, "raisedBy") };
  workflow.status = workflowStatus(workflow);
  return workflow;
}

function resolveException(store, workflowId, input) {
  const workflow = findById(store.workflows, workflowId, "workflow");
  if (!workflow.exception) throw new HttpError(409, "workflow has no unresolved exception");
  const resolution = requireText(input.resolution, "resolution");
  workflow.exception = null;
  workflow.lastResolution = { resolution, resolvedBy: requireText(input.resolvedBy, "resolvedBy") };
  workflow.status = workflowStatus(workflow);
  return workflow;
}

function emptyStore() {
  return { circuits: [], workflows: [] };
}

async function readStore(file) {
  try {
    const store = JSON.parse(await readFile(file, "utf8"));
    if (!Array.isArray(store.circuits) || !Array.isArray(store.workflows)) throw new Error("invalid workflow database shape");
    return store;
  } catch (error) {
    if (error.code === "ENOENT") return emptyStore();
    throw error;
  }
}

async function writeStore(file, store) {
  await mkdir(path.dirname(file), { recursive: true });
  const temporary = `${file}.tmp`;
  await writeFile(temporary, `${JSON.stringify(store, null, 2)}\n`, "utf8");
  await rename(temporary, file);
}

async function readBody(request) {
  let text = "";
  for await (const chunk of request) {
    text += chunk;
    if (text.length > 1_000_000) throw new HttpError(413, "request body exceeds 1 MB");
  }
  try {
    return requireRecord(JSON.parse(text), "request body");
  } catch (error) {
    if (error instanceof HttpError) throw error;
    throw new HttpError(400, "request body must be valid JSON");
  }
}

function send(response, status, body) {
  response.writeHead(status, { "content-type": "application/json; charset=utf-8" });
  response.end(JSON.stringify(body));
}

export function createApp({ dataDirectory = path.resolve(process.env.ECO_DATA_DIR ?? ".data") } = {}) {
  const file = path.join(dataDirectory, "telecom-workflow-engine.json");
  let queue = Promise.resolve();
  const transact = (operation) => {
    const result = queue.then(async () => {
      const store = await readStore(file);
      const value = operation(store);
      if (value.write) await writeStore(file, store);
      return value.result;
    });
    queue = result.catch(() => {});
    return result;
  };

  return createServer(async (request, response) => {
    try {
      const url = new URL(request.url, "http://localhost");
      const parts = url.pathname.split("/").filter(Boolean).map(decodeURIComponent);
      if (request.method === "GET" && url.pathname === "/health") return send(response, 200, { status: "ok", service: "eco-telecom-workflow-engine" });
      if (parts[0] === "circuits" && parts.length <= 2) {
        if (request.method === "GET") {
          const records = await transact((store) => ({ result: parts[1] ? findById(store.circuits, parts[1], "circuit") : { records: store.circuits } }));
          return send(response, 200, records);
        }
        if (request.method === "POST" && parts.length === 1) {
          const input = await readBody(request);
          const circuit = await transact((store) => ({ result: addCircuit(store, input), write: true }));
          return send(response, 201, circuit);
        }
      }
      if (parts[0] === "workflows" && parts.length <= 2 && request.method === "GET") {
        const result = await transact((store) => ({ result: parts[1] ? findById(store.workflows, parts[1], "workflow") : { records: store.workflows } }));
        return send(response, 200, result);
      }
      if (parts[0] === "workflows" && parts.length === 1 && request.method === "POST") {
        const input = await readBody(request);
        const workflow = await transact((store) => ({ result: addWorkflow(store, input), write: true }));
        return send(response, 201, workflow);
      }
      if (parts[0] === "workflows" && parts.length === 3 && parts[2] === "approvals" && request.method === "POST") {
        const input = await readBody(request);
        const workflow = await transact((store) => ({ result: approveWorkflow(store, parts[1], input), write: true }));
        return send(response, 200, workflow);
      }
      if (parts[0] === "workflows" && parts.length === 4 && parts[2] === "tasks" && parts[3] && request.method === "POST") {
        const workflow = await transact((store) => ({ result: completeTask(store, parts[1], parts[3]), write: true }));
        return send(response, 200, workflow);
      }
      if (parts[0] === "workflows" && parts.length === 3 && parts[2] === "exceptions" && request.method === "POST") {
        const input = await readBody(request);
        const workflow = await transact((store) => ({ result: raiseException(store, parts[1], input), write: true }));
        return send(response, 200, workflow);
      }
      if (parts[0] === "workflows" && parts.length === 4 && parts[2] === "exceptions" && parts[3] === "resolve" && request.method === "POST") {
        const input = await readBody(request);
        const workflow = await transact((store) => ({ result: resolveException(store, parts[1], input), write: true }));
        return send(response, 200, workflow);
      }
      return send(response, 404, { error: "not found" });
    } catch (error) {
      return send(response, error instanceof HttpError ? error.status : 500, { error: error.message || "internal server error" });
    }
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  createApp().listen(port, "127.0.0.1", () => console.log(`eco-telecom-workflow-engine listening on http://127.0.0.1:${port}`));
}
