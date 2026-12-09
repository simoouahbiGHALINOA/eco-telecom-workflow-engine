import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { createApp } from "../src/server.mjs";

async function fixture(t) {
  const dataDirectory = await mkdtemp(path.join(process.cwd(), ".test-telecom-"));
  const server = createApp({ dataDirectory });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  t.after(async () => {
    await new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    await rm(dataDirectory, { recursive: true, force: true });
  });
  async function request(url, method = "GET", body) {
    const response = await fetch(`${baseUrl}${url}`, { method, headers: body ? { "content-type": "application/json" } : {}, body: body ? JSON.stringify(body) : undefined });
    return { status: response.status, body: await response.json() };
  }
  return { request };
}

async function createCircuit(request) {
  const result = await request("/circuits", "POST", { id: "circuit-01", service: "Metro Ethernet", endpoints: ["POP-A", "POP-B"], capacityMbps: 1000 });
  assert.equal(result.status, 201);
  return result.body;
}

test("maintenance workflow gates tasks on approvals and dependencies", async (t) => {
  const { request } = await fixture(t);
  await createCircuit(request);
  const created = await request("/workflows", "POST", {
    id: "maint-01", type: "maintenance", circuitId: "circuit-01", approvalsRequired: 1,
    tasks: [{ id: "notify", title: "Notify customer" }, { id: "work", title: "Perform maintenance", dependsOn: ["notify"] }],
  });
  assert.equal(created.status, 201);
  assert.equal(created.body.status, "awaiting_approval");
  assert.equal((await request("/workflows/maint-01/tasks/notify", "POST")).status, 409);
  const approved = await request("/workflows/maint-01/approvals", "POST", { approver: "ops-lead", role: "operations", decision: "approved" });
  assert.equal(approved.body.status, "ready");
  assert.equal((await request("/workflows/maint-01/tasks/work", "POST")).status, 409);
  assert.equal((await request("/workflows/maint-01/tasks/notify", "POST")).body.status, "ready");
  const done = await request("/workflows/maint-01/tasks/work", "POST");
  assert.equal(done.body.status, "completed");
  assert.equal(done.body.tasks.every((task) => task.state === "completed"), true);
});

test("exceptions block execution until explicitly resolved", async (t) => {
  const { request } = await fixture(t);
  await createCircuit(request);
  await request("/workflows", "POST", { id: "activation-01", type: "circuit_activation", circuitId: "circuit-01", tasks: [{ id: "test", title: "Test circuit" }] });
  const raised = await request("/workflows/activation-01/exceptions", "POST", { code: "field_access", message: "Access window missed", raisedBy: "field-team" });
  assert.equal(raised.body.status, "exception");
  assert.equal((await request("/workflows/activation-01/tasks/test", "POST")).status, 409);
  const resolved = await request("/workflows/activation-01/exceptions/resolve", "POST", { resolution: "New access window booked", resolvedBy: "dispatcher" });
  assert.equal(resolved.body.status, "ready");
  assert.deepEqual(resolved.body.lastResolution, { resolution: "New access window booked", resolvedBy: "dispatcher" });
});

test("invalid task dependency graphs are rejected without storing a workflow", async (t) => {
  const { request } = await fixture(t);
  await createCircuit(request);
  const result = await request("/workflows", "POST", { id: "bad", type: "maintenance", circuitId: "circuit-01", tasks: [{ id: "a", title: "A", dependsOn: ["b"] }, { id: "b", title: "B", dependsOn: ["a"] }] });
  assert.equal(result.status, 422);
  assert.match(result.body.error, /acyclic/);
  assert.deepEqual((await request("/workflows")).body.records, []);
});

test("completing activation work moves its circuit to active", async (t) => {
  const { request } = await fixture(t);
  await createCircuit(request);
  const workflow = await request("/workflows", "POST", { id: "activation-01", type: "circuit_activation", circuitId: "circuit-01", tasks: [{ id: "provision", title: "Provision circuit" }, { id: "verify", title: "Verify service", dependsOn: ["provision"] }] });
  assert.equal(workflow.body.status, "ready");
  await request("/workflows/activation-01/tasks/provision", "POST");
  const completed = await request("/workflows/activation-01/tasks/verify", "POST");
  assert.equal(completed.body.status, "completed");
  assert.equal((await request("/circuits/circuit-01")).body.state, "active");
});
test("circuits require endpoints and positive capacity", async (t) => {
  const { request } = await fixture(t);
  const result = await request("/circuits", "POST", { id: "invalid", service: "Backhaul", endpoints: ["POP-A"], capacityMbps: 0 });
  assert.equal(result.status, 422);
  assert.deepEqual((await request("/circuits")).body.records, []);
});
