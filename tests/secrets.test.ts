import { expect, test } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { Hono } from "hono";
import { freshStoresEnv } from "./helpers/fixtures.js";
import { SecretStore, SecretRefusal } from "../src/server/modules/secrets/secret-store.js";
import { SecretRequests } from "../src/server/modules/secrets/secret-requests.js";
import { buildSecretsTool, secretsDescription, secretsDutyDescription, secretsPersonalDescription, secretsWorkerDescription } from "../src/server/modules/secrets/secrets-tool.js";
import { secretsModule } from "../src/server/modules/secrets/module.js";
import { openSecretRequests, secretRequestStates, secretSettledMetadata } from "../src/shared/secrets.js";
import { SSE_EVENTS } from "../src/shared/api/sse.js";
import { attentionEntries } from "../src/shared/waiting-on-user.js";
import { attentionInputs } from "../src/server/modules/personal/waiting-on-user.js";
import type { AppDeps } from "../src/server/app/deps.js";
import type { ToolContext } from "../src/server/modules/agent/tool-registry.js";
import { testAgentRuntime } from "./helpers/agent-runtime.js";

// The user's secrets: a file each. Agents list them and (managers, the
// personal agent) ask the user for one on a card, whose value goes to its file
// and never through the conversation.


function setup() {
  const env = freshStoresEnv("md-secrets-");
  const dir = path.join(env.dir, "private", "secrets");
  const store = new SecretStore({ db: env.store.db, dir });
  const woken: string[] = [];
  const requests = new SecretRequests({ db: env.store.db, store, agentStore: env.agentStore, wake: (id) => woken.push(id) });
  return { env, dir, store, requests, woken };
}

const KEY = "ak-dev-0123456789abcdef";
const mode = (p: string) => (fs.statSync(p).mode & 0o777).toString(8);

test("a secret is a file of its value alone, only the user's to read; the list names it, never its value", () => {
  const s = setup();
  s.store.put("staging-api-admin-key", { value: `  ${KEY}\n`, for: "Staging API admin key" }, { create: true });
  const file = path.join(s.dir, "staging-api-admin-key");
  expect([fs.readFileSync(file, "utf8"), mode(file), mode(s.dir), mode(path.dirname(s.dir))]).toEqual([KEY, "600", "700", "700"]);
  const listed = s.store.list();
  expect(listed.secrets).toEqual([{ name: "staging-api-admin-key", for: "Staging API admin key", path: `${s.dir}/staging-api-admin-key`, updatedAt: expect.any(String) }]);
  expect(JSON.stringify(listed)).not.toContain(KEY);
  // A multi-line value (a PEM key) keeps its lines and ends in a line break.
  s.store.put("deploy-key", { value: "-----BEGIN KEY-----\nAAAAB3NzaC1yc2EAAAADAQABAAABAQC\n-----END KEY-----" });
  expect(fs.readFileSync(path.join(s.dir, "deploy-key"), "utf8")).toBe("-----BEGIN KEY-----\nAAAAB3NzaC1yc2EAAAADAQABAAABAQC\n-----END KEY-----\n");
});

test("a name is a file name; a new one is refused over a kept one; a replace keeps what it is for; a delete takes the file", () => {
  const s = setup();
  for (const bad of ["../x", ".hidden", "a b", "a/b", ""]) {
    expect(() => s.store.put(bad, { value: KEY })).toThrow("Use only letters, digits, -, _ and .");
  }
  s.store.put("azure-mai-test", { value: KEY, for: "Azure MAI East US key" }, { create: true });
  let refusal: unknown;
  try { s.store.put("azure-mai-test", { value: KEY }, { create: true }); } catch (err) { refusal = err; }
  expect(refusal).toBeInstanceOf(SecretRefusal);
  expect([(refusal as SecretRefusal).status, (refusal as SecretRefusal).message]).toEqual([409, "A secret with this name exists. Replace it from its row."]);
  expect(s.store.put("azure-mai-test", { value: "new-value-0123456789" })).toEqual({ replaced: true, name: "azure-mai-test" });
  expect(s.store.get("azure-mai-test")?.for).toBe("Azure MAI East US key");
  // What it is for alone changes no value.
  expect(s.store.put("azure-mai-test", { for: "Azure MAI East US key (prod)" })).toEqual({ replaced: false, name: "azure-mai-test" });
  expect(fs.readFileSync(path.join(s.dir, "azure-mai-test"), "utf8")).toBe("new-value-0123456789");
  s.store.remove("azure-mai-test");
  expect([fs.existsSync(path.join(s.dir, "azure-mai-test")), s.store.list().secrets]).toEqual([false, []]);
  expect(() => s.store.remove("azure-mai-test")).toThrow("No secret named azure-mai-test.");
});

test("a worker's secrets only lists; a manager's asks, and an ask for a name it asked for already stands in its place", async () => {
  const s = setup();
  s.store.put("dev-key", { value: KEY, for: "dev key" });
  const workerTool = buildSecretsTool({ store: s.store });
  const askingTool = buildSecretsTool({ store: s.store, requests: s.requests });
  expect([workerTool.description, askingTool.description]).toEqual([secretsWorkerDescription(s.dir), secretsDescription(s.dir)]);
  // Tool description interpolates this server's secrets directory.
  expect(askingTool.description.split("\n")[0]).toBe(`Secrets the user keeps for agents: API keys, tokens, passwords. Each is a file at \`${s.dir}/<name>\` that holds only the value; your commands can read it.`);
  expect(askingTool.description).toContain(`\`TOKEN="$(cat ${s.dir}/<name>)"; curl -H "Authorization: Bearer $TOKEN" …\``);
  expect(workerTool.parameters.safeParse({ action: "ask", name: "x", for: "x", why: "x" }).success).toBe(false);
  const thread = s.env.agentStore.createManagerThread("Release");
  const ctx = { threadId: thread.id, wakeId: "wake_x", scope: { kind: "manager" } } as never;
  expect(await workerTool.handler({ action: "list" }, ctx)).toEqual({ dir: s.dir, secrets: [{ name: "dev-key", for: "dev key", path: `${s.dir}/dev-key`, updatedAt: expect.any(String) }] });
  expect(askingTool.parameters.safeParse({ action: "list", name: null, for: null, why: null }).success).toBe(true);
  const bad = askingTool.parameters.safeParse({ action: "ask", name: "a b" });
  expect(bad.success ? [] : bad.error.issues.map((i) => i.message)).toEqual(["Use only letters, digits, -, _ and .", "`ask` needs what the secret is `for`", "`ask` needs `why` you need it now"]);
  const first = await askingTool.handler({ action: "ask", name: "dev-key", for: "dev key", why: "to check the admin API" }, ctx) as { requestId: string };
  expect(first as unknown).toEqual({ asked: true, requestId: expect.stringMatching(/^sreq_/), name: "dev-key", for: "dev key", why: "to check the admin API", replaces: true, replacesUpdatedAt: expect.any(String), dir: s.dir });
  const second = await askingTool.handler({ action: "ask", name: "dev-key", for: "dev key", why: "again" }, ctx) as { requestId: string };
  const states = s.env.store.db.prepare(`select id, status from secret_requests order by created_at, rowid`).all() as Array<{ id: string; status: string }>;
  expect(states).toEqual([{ id: first.requestId, status: "withdrawn" }, { id: second.requestId, status: "open" }]);
  expect(s.requests.openLines(thread.id)).toEqual(["Asks for secret dev-key"]);
});

test("an answer saves or replaces the secret, tells the agent by name and path in its own message, and wakes it; one answer per request", () => {
  const s = setup();
  const thread = s.env.agentStore.createManagerThread("Release");
  const asked = s.requests.ask(thread.id, { name: "dev-key", for: "dev key", why: "to check" });
  expect(s.requests.answer(asked.requestId, { value: KEY })).toBe("saved");
  expect(fs.readFileSync(path.join(s.dir, "dev-key"), "utf8")).toBe(KEY);
  expect(s.store.get("dev-key")?.for).toBe("dev key");
  const again = s.requests.ask(thread.id, { name: "dev-key", for: "dev key", why: "rotated" });
  expect(s.requests.answer(again.requestId, { value: "rotated-0123456789" })).toBe("replaced");
  const declined = s.requests.ask(thread.id, { name: "other-key", for: "other", why: "maybe" });
  expect(s.requests.answer(declined.requestId, { decline: true })).toBe("declined");
  const mail = s.env.store.db.prepare(`select source, content from agent_mailbox where thread_id = ? order by created_at, rowid`).all(thread.id) as Array<{ source: string; content: string }>;
  expect(mail.map((m) => [m.source, JSON.parse(m.content).text])).toEqual([
    ["secret", `[Secret saved] \`dev-key\` is at \`${s.dir}/dev-key\`.`],
    ["secret", `[Secret replaced] \`dev-key\` at \`${s.dir}/dev-key\` has a new value.`],
    ["secret", "[Secret declined] The user declined to give `other-key`."]
  ]);
  expect(mail.some((m) => m.content.includes(KEY) || m.content.includes("rotated-0123456789"))).toBe(false);
  expect(s.woken).toEqual([thread.id, thread.id, thread.id]);
  expect(() => s.requests.answer(asked.requestId, { value: KEY })).toThrow("This request was already answered or taken back.");
  expect(() => s.requests.answer("sreq_none", { decline: true })).toThrow("This request is gone.");
  expect(s.requests.openLines(thread.id)).toEqual([]);
});

test("the page reads a request as open from its ask until its answer, or until a later ask for the same name", () => {
  const ask = (requestId: string, name: string, at: string) => ({ role: "tool" as const, source: "self" as const, createdAt: at, content: { type: "tool_result" as const, toolCallId: requestId, toolName: "secrets", result: { asked: true, requestId, name, for: "f", why: "w", replaces: false } } });
  const settled = (requestId: string, name: string, outcome: string) => ({ role: "user" as const, source: "secret" as const, createdAt: "", content: { type: "text" as const, text: "", metadata: { secretRequest: { requestId, name, outcome } } } });
  // The same name in another case is the same file: it stands in its place too.
  const rows = [ask("r1", "Dev-Key", "1"), ask("r2", "b", "2"), settled("r2", "b", "saved"), ask("r3", "dev-key", "3")];
  expect(secretRequestStates(rows as never).map((e) => [e.request.requestId, e.state])).toEqual([["r1", "withdrawn"], ["r2", "saved"], ["r3", "open"]]);
  expect(openSecretRequests(rows as never).map((r) => r.requestId)).toEqual(["r3"]);
});

test("an open request waits on the user where their attention is gathered, as a question does", () => {
  const thread = { id: "thr_1", title: "Release", running: false, failed: false, stopReason: null, questions: [] } as never;
  const deps = {
    agentStore: { getThreadByScope: () => null, getLatestWakeForThread: () => null },
    workersStore: { listAllActive: () => [] }, projectsStore: { listActive: () => [] }, workStore: { getByWorker: () => null },
    planStore: { statesOfActive: () => new Map() },
    secretAsks: (id: string) => (id === "thr_1" ? ["Asks for secret dev-key"] : [])
  } as never;
  const inputs = attentionInputs(deps, [thread]);
  expect(attentionEntries(inputs.threads, inputs.workers).map((e) => [e.kind, e.waiting, e.threadId, e.text])).toEqual([["question", "input", "thr_1", "Asks for secret dev-key"]]);
});

test("the user's routes list without values, write, delete, and take an answer", async () => {
  const s = setup();
  const app = new Hono();
  secretsModule.mountRoutes!(app, { deps: { secrets: { store: s.store, requests: s.requests } } as unknown as AppDeps, upgradeWebSocket: (() => {}) as never });
  const call = (method: string, url: string, body?: unknown) => app.request(url, { method, ...(body ? { body: JSON.stringify(body), headers: { "content-type": "application/json" } } : {}) });
  let res = await call("PUT", "/api/secrets/dev-key", { value: KEY, for: "dev key", create: true });
  expect(res.status).toBe(200);
  const listed = await res.text();
  expect([listed.includes("dev-key"), listed.includes(KEY)]).toEqual([true, false]);
  res = await call("PUT", "/api/secrets/dev-key", { value: KEY, create: true });
  expect([res.status, await res.json()]).toEqual([409, { error: "A secret with this name exists. Replace it from its row." }]);
  res = await call("PUT", "/api/secrets/a%20b", { value: KEY, create: true });
  expect(res.status).toBe(400);
  const thread = s.env.agentStore.createManagerThread("Release");
  const asked = s.requests.ask(thread.id, { name: "new-key", for: "new", why: "w" });
  res = await call("POST", `/api/secrets/requests/${asked.requestId}`, {});
  expect(res.status).toBe(400);
  res = await call("POST", `/api/secrets/requests/${asked.requestId}`, { value: "new-value-0123456789" });
  expect([res.status, await res.json()]).toEqual([200, { outcome: "saved" }]);
  res = await call("POST", `/api/secrets/requests/${asked.requestId}`, { decline: true });
  expect(res.status).toBe(409);
  res = await call("DELETE", "/api/secrets/dev-key");
  expect(((await res.json()) as { secrets: Array<{ name: string }> }).secrets.map((x) => x.name)).toEqual(["new-key"]);
  res = await call("DELETE", "/api/secrets/dev-key");
  expect(res.status).toBe(404);
});

test("the secrets tool by scope: a worker lists, a manager and the personal agent ask, a duty thread only lists, a subagent has none", async () => {
  const s = setup();
  s.store.put("dev-key", { value: KEY, for: "dev key" });
  const runtime = testAgentRuntime(s.env, {
    secrets: { store: s.store, requests: s.requests },
    scheduleRunner: { run: async () => ({ stdout: '{"wake":false}', stderr: "", exitCode: 0, timedOut: false }) }
  });
  try {
    const tool = (scope: "personal" | "manager" | "worker" | "subagent") => runtime.scopes[scope].toolDefinitions.find((t) => t.name === "secrets");
    const asks = (scope: "personal" | "manager" | "worker") => tool(scope)!.parameters.safeParse({ action: "ask", name: "dev-key", for: "dev key", why: "now" }).success;
    const withdraws = (scope: "personal" | "manager" | "worker") => tool(scope)!.parameters.safeParse({ action: "withdraw", name: "dev-key" }).success;
    const withdrawsOther = (scope: "personal" | "manager" | "worker") => tool(scope)!.parameters.safeParse({ action: "withdraw", name: "dev-key", threadId: "thr_other" }).success;
    expect([asks("worker"), asks("manager"), asks("personal")]).toEqual([false, true, true]);
    expect([withdraws("worker"), withdraws("manager"), withdraws("personal")]).toEqual([false, true, true]);
    expect([withdrawsOther("worker"), withdrawsOther("manager"), withdrawsOther("personal")]).toEqual([false, false, true]);
    expect(tool("personal")!.parameters.safeParse({ action: "ask", name: "dev-key", for: "dev key", why: "now", threadId: "thr_other" }).success).toBe(false);
    expect(tool("manager")!.parameters.safeParse({ action: "withdraw" }).success).toBe(false);
    expect([tool("worker")!.description, tool("manager")!.description, tool("personal")!.description]).toEqual([secretsWorkerDescription(s.dir), secretsDescription(s.dir), secretsPersonalDescription(s.dir)]);
    expect(tool("subagent") === undefined).toBe(true);

    // A duty thread gets the list-only variant with its own report-oriented wording.
    const made = await runtime.schedules.create({
      name: "watch", cron: "0 9 * * *", timezone: "UTC", check: "c", brief: "Watch.",
      thread: { newTitle: "Watch" }
    });
    if (!("schedule" in made)) throw new Error(JSON.stringify(made));
    const dutyThreadId = made.schedule.threadId;
    const dutyDispatcher = runtime.scopes.manager.dispatcherForThread!(dutyThreadId);
    const ctx = { threadId: dutyThreadId, wakeId: "w1" } as ToolContext;
    const dutyDesc = await dutyDispatcher.dispatch({ toolCallId: "d1", toolName: "describe_tools", args: { tools: ["secrets"] } }, ctx);
    expect(dutyDesc.isError).toBeFalsy();
    const dutySecretsSpec = String((dutyDesc.result as { specs?: string }).specs);
    expect(dutySecretsSpec).toContain(secretsDutyDescription(s.dir));
    expect(dutySecretsSpec).toContain("When a secret you need is not listed, name it and what it is for in your report; never ask for the value itself.");
    expect(dutySecretsSpec).not.toContain("tell your manager");
    expect(buildSecretsTool({ store: s.store, mode: "duty" }).parameters.safeParse({ action: "ask", name: "dev-key", for: "dev key", why: "now" }).success).toBe(false);
    expect(await dutyDispatcher.dispatch({ toolCallId: "c1", toolName: "call_tool", args: { tool: "secrets", args: { action: "ask", name: "dev-key", for: "dev", why: "now" } } }, ctx))
      .toMatchObject({ isError: true });
    expect(await dutyDispatcher.dispatch({ toolCallId: "c2", toolName: "call_tool", args: { tool: "secrets", args: { action: "list" } } }, ctx))
      .toEqual({ result: { dir: s.dir, secrets: [expect.objectContaining({ name: "dev-key" })] } });

    // Deleting its last schedule restores the asking tool.
    runtime.schedules.delete(made.schedule.id);
    const restoredDispatcher = runtime.scopes.manager.dispatcherForThread!(dutyThreadId);
    const restoredDesc = await restoredDispatcher.dispatch({ toolCallId: "d2", toolName: "describe_tools", args: { tools: ["secrets"] } }, ctx);
    expect(String((restoredDesc.result as { specs?: string }).specs)).toContain(secretsDescription(s.dir));
    expect(await restoredDispatcher.dispatch({ toolCallId: "c3", toolName: "call_tool", args: { tool: "secrets", args: { action: "ask", name: "dev-key", for: "dev key", why: "now" } } }, ctx))
      .toMatchObject({ result: { asked: true, name: "dev-key" } });
  } finally {
    runtime.dispose();
  }
});

test("a conversation's open requests are read whole from the server, however little of it is loaded", async () => {
  const s = setup();
  s.store.put("dev-key", { value: KEY });
  const app = new Hono();
  secretsModule.mountRoutes!(app, { deps: { secrets: { store: s.store, requests: s.requests } } as unknown as AppDeps, upgradeWebSocket: (() => {}) as never });
  const thread = s.env.agentStore.createManagerThread("Release");
  const first = s.requests.ask(thread.id, { name: "dev-key", for: "dev key", why: "to check" });
  const second = s.requests.ask(thread.id, { name: "other-key", for: "other", why: "too" });
  s.requests.answer(second.requestId, { decline: true });
  const res = await app.request(`/api/secrets/requests?threadId=${thread.id}`);
  expect(await res.json()).toEqual({ requests: [{ requestId: first.requestId, name: "dev-key", for: "dev key", why: "to check", replaces: true, replacesUpdatedAt: expect.any(String), askedAt: expect.any(String), dir: s.dir }] });
  expect((await app.request("/api/secrets/requests")).status).toBe(400);
});

test("names the disk takes for one are one secret: Add refuses, a replace keeps the kept one's name", () => {
  const s = setup();
  s.store.put("Example-Key", { value: KEY, for: "example" }, { create: true });
  expect(() => s.store.put("example-key", { value: "other-value-0123" }, { create: true })).toThrow("A secret with this name exists. Replace it from its row.");
  expect(fs.readFileSync(path.join(s.dir, "Example-Key"), "utf8")).toBe(KEY);
  expect(s.store.put("EXAMPLE-KEY", { value: "new-value-0123456789" })).toEqual({ replaced: true, name: "Example-Key" });
  expect(s.store.list().secrets.map((x) => [x.name, x.for])).toEqual([["Example-Key", "example"]]);
  const thread = s.env.agentStore.createManagerThread("Release");
  const asked = s.requests.ask(thread.id, { name: "example-key", for: "example", why: "now" });
  expect([asked.name, asked.replaces]).toEqual(["Example-Key", true]);
  s.store.remove("example-key");
  expect(s.store.list().secrets).toEqual([]);
});

test("an ask for a name the disk takes for one stands in the place of the open one", () => {
  const s = setup();
  const thread = s.env.agentStore.createManagerThread("Release");
  const first = s.requests.ask(thread.id, { name: "Dev-Key", for: "dev", why: "now" });
  const second = s.requests.ask(thread.id, { name: "dev-key", for: "dev", why: "again" });
  expect(s.requests.open(thread.id).map((r) => r.requestId)).toEqual([second.requestId]);
  expect(() => s.requests.answer(first.requestId, { value: KEY })).toThrow("This request was already answered or taken back.");
});

test("a thread with an open request for a secret has stopped needing the user, as the runtime judges its waits", async () => {
  const s = setup();
  const { stopOfTarget } = await import("../src/server/modules/personal/thread-signals.js");
  const { WorkItemStore } = await import("../src/server/modules/agent/work-item-store.js");
  const { PlanStore } = await import("../src/server/modules/plans/plan-store.js");
  const runtime = testAgentRuntime(s.env, { secrets: { store: s.store, requests: s.requests } });
  try {
    const thread = s.env.agentStore.createManagerThread("Release");
    const deps = { agentStore: s.env.agentStore, workersStore: s.env.workers, workStore: new WorkItemStore(s.env.store.db), planStore: new PlanStore(s.env.store.db), ...runtime.threadActivity };
    expect(stopOfTarget(deps, thread.id)).toBe("stopped");
    const asked = s.requests.ask(thread.id, { name: "dev-key", for: "dev", why: "now" });
    expect(stopOfTarget(deps, thread.id)).toBe("needs_you");
    s.requests.answer(asked.requestId, { decline: true });
    expect(stopOfTarget(deps, thread.id)).toBe("stopped");
  } finally {
    runtime.dispose();
  }
});

test("an answer for a conversation archived since its ask is refused, and keeps nothing", () => {
  const s = setup();
  const thread = s.env.agentStore.createManagerThread("Release");
  const asked = s.requests.ask(thread.id, { name: "dev-key", for: "dev", why: "now" });
  s.env.agentStore.archiveThread(thread.id);
  expect(() => s.requests.answer(asked.requestId, { value: KEY })).toThrow("This request is gone.");
  expect([fs.existsSync(path.join(s.dir, "dev-key")), s.woken]).toEqual([false, []]);
});

test("the personal agent's state counts its open requests for a secret, so its row shows it waits on the user", async () => {
  const s = setup();
  const { PersonalAgentService } = await import("../src/server/modules/personal/personal-agent-service.js");
  const { DEFAULT_CONFIG } = await import("../src/server/config/defaults.js");
  const service = new PersonalAgentService({
    agentStore: s.env.agentStore, handoffs: { byIds: () => [] } as never, config: structuredClone(DEFAULT_CONFIG),
    secretAsks: (threadId) => s.requests.openLines(threadId)
  });
  const thread = s.env.agentStore.getOrCreatePersonalThread();
  expect(service.state().secretRequests).toBe(0);
  const asked = s.requests.ask(thread.id, { name: "dev-key", for: "dev", why: "now" });
  expect(service.state().secretRequests).toBe(1);
  s.requests.answer(asked.requestId, { decline: true });
  expect(service.state().secretRequests).toBe(0);
});

test("with the tool-call review on, a write into the secrets folder is reviewed; a command that only reads one is not", async () => {
  const s = setup();
  const { reviewKind } = await import("../src/server/modules/tool-review/gate.js");
  s.store.put("dev-key", { value: KEY });
  const scope = { kind: "manager" as const, managerDir: s.env.dir, projectWorkingDirs: [] as string[] };
  const deps = { thread: "manager" as const, registeredRepos: [], workers: s.env.workers, home: s.env.dir, dataDir: s.env.dir, scratch: [s.env.dir] };
  const file = path.join(s.dir, "dev-key");
  expect(await reviewKind({ toolCallId: "w1", toolName: "write", args: { path: file, content: "x" } }, scope, deps)).toEqual({ kind: "review" });
  expect(await reviewKind({ toolCallId: "e1", toolName: "edit", args: { path: path.join(s.dir, "new-key"), old_string: "", new_string: "x" } }, scope, deps)).toEqual({ kind: "review" });
  expect(await reviewKind({ toolCallId: "b1", toolName: "bash", args: { command: `cat '${file}'` } }, scope, deps)).toEqual({ kind: "skip" });
});

test("a manager withdraws its own open request by name or id, without adding a mid-turn message or waking, and cannot withdraw another thread's", async () => {
  const s = setup();
  const manager = s.env.agentStore.createManagerThread("Release");
  const other = s.env.agentStore.createManagerThread("Other");
  const managerTool = buildSecretsTool({ store: s.store, requests: s.requests });
  const ctx = { threadId: manager.id, wakeId: "w1", scope: { kind: "manager" } } as never;

  const first = s.requests.ask(manager.id, { name: "Dev-Key", for: "dev", why: "now" });
  const second = s.requests.ask(manager.id, { name: "other-key", for: "other", why: "now" });
  const foreign = s.requests.ask(other.id, { name: "foreign-key", for: "foreign", why: "now" });

  // Withdraw by case-insensitive name.
  expect(await managerTool.handler({ action: "withdraw", name: "dev-key" }, ctx)).toEqual({
    withdrawn: true, requestId: first.requestId, name: "Dev-Key", threadId: manager.id
  });
  // Withdraw by requestId.
  expect(await managerTool.handler({ action: "withdraw", requestId: second.requestId }, ctx)).toEqual({
    withdrawn: true, requestId: second.requestId, name: "other-key", threadId: manager.id
  });

  expect(s.requests.open(manager.id)).toEqual([]);
  expect(s.requests.openLines(manager.id)).toEqual([]);
  expect(s.woken).toEqual([]);
  // Self-withdraw does not insert a role=user row mid-turn.
  expect(s.env.agentStore.getActiveMessages(manager.id)).toEqual([]);
  expect(s.env.store.db.prepare(`select count(*) as n from agent_mailbox where thread_id = ?`).get(manager.id)).toEqual({ n: 0 });
  // Already withdrawn: cannot answer or withdraw again.
  expect(() => s.requests.answer(first.requestId, { value: KEY })).toThrow("This request was already answered or taken back.");
  expect(() => s.requests.withdraw(manager.id, { requestId: first.requestId })).toThrow("This request was already answered or taken back.");
  expect(() => s.requests.withdraw(manager.id, { name: "dev-key" })).toThrow("No open secret request for dev-key.");
  // Manager cannot withdraw another thread's open request.
  await expect(managerTool.handler({ action: "withdraw", requestId: foreign.requestId }, ctx))
    .rejects.toThrow("You can only withdraw secret requests from this conversation.");
  expect(s.requests.open(other.id).map((r) => r.requestId)).toEqual([foreign.requestId]);
});

test("the personal agent withdraws its own or another open thread's request without waking the target thread, handling resting vs busy targets", async () => {
  const env = freshStoresEnv("md-secrets-personal-");
  const dir = path.join(env.dir, "private", "secrets");
  const store = new SecretStore({ db: env.store.db, dir });
  const woken: string[] = [];
  const emitted: Array<{ event: string; data: unknown }> = [];
  const changed: string[] = [];
  const busyThreads = new Set<string>();
  const requests = new SecretRequests({
    db: env.store.db,
    store,
    agentStore: env.agentStore,
    wake: (id) => woken.push(id),
    sse: { emit: (event, data) => { emitted.push({ event, data }); } },
    isBusy: (id) => busyThreads.has(id),
    onChanged: (id) => changed.push(id)
  });

  const personal = env.agentStore.getOrCreatePersonalThread();
  const resting = env.agentStore.createManagerThread("Resting");
  const busy = env.agentStore.createManagerThread("Busy");
  const archived = env.agentStore.createManagerThread("Archived");
  const personalTool = buildSecretsTool({ store, requests, mode: "personal" });
  const ctx = { threadId: personal.id, wakeId: "w1", scope: { kind: "personal" } } as never;

  const ownAsk = requests.ask(personal.id, { name: "personal-key", for: "personal", why: "now" });
  const restingAsk = requests.ask(resting.id, { name: "resting-key", for: "resting", why: "now" });
  const busyAsk = requests.ask(busy.id, { name: "busy-key", for: "busy", why: "now" });
  const archivedAsk = requests.ask(archived.id, { name: "archived-key", for: "archived", why: "now" });
  env.agentStore.archiveThread(archived.id);
  changed.length = 0;

  // 1. Personal self-withdraw: no extra user message, no wake.
  const { PersonalAgentService } = await import("../src/server/modules/personal/personal-agent-service.js");
  const { DEFAULT_CONFIG } = await import("../src/server/config/defaults.js");
  const service = new PersonalAgentService({
    agentStore: env.agentStore, handoffs: { byIds: () => [] } as never, config: structuredClone(DEFAULT_CONFIG),
    secretAsks: (threadId) => requests.openLines(threadId)
  });
  expect(service.state().secretRequests).toBe(1);
  expect(await personalTool.handler({ action: "withdraw", name: "personal-key" }, ctx)).toEqual({
    withdrawn: true, requestId: ownAsk.requestId, name: "personal-key", threadId: personal.id
  });
  expect(service.state().secretRequests).toBe(0);
  expect(env.agentStore.getActiveMessages(personal.id)).toEqual([]);

  // 2. Cross-thread withdraw on a resting thread (by name + threadId): appends passive settlement row + emits SSE, never wakes.
  expect(await personalTool.handler({ action: "withdraw", name: "resting-key", threadId: resting.id }, ctx)).toEqual({
    withdrawn: true, requestId: restingAsk.requestId, name: "resting-key", threadId: resting.id
  });
  const restingMessages = env.agentStore.getActiveMessages(resting.id);
  expect(restingMessages.length).toBe(1);
  expect(restingMessages[0]).toMatchObject({
    role: "user",
    source: "secret",
    sourceThreadId: personal.id,
    content: {
      type: "text",
      text: "[Secret withdrawn] Request for `resting-key` was withdrawn by the personal agent.",
      metadata: secretSettledMetadata(restingAsk.requestId, "resting-key", "withdrawn")
    }
  });
  expect(emitted).toEqual([{ event: SSE_EVENTS.agentMessageAppended, data: { threadId: resting.id, message: restingMessages[0] } }]);
  expect(env.store.db.prepare(`select count(*) as n from agent_mailbox where thread_id = ?`).get(resting.id)).toEqual({ n: 0 });

  // 3. Cross-thread withdraw on a busy thread (by requestId alone): enqueues triggerTurn=false mailbox note, does not append mid-turn or wake.
  busyThreads.add(busy.id);
  expect(await personalTool.handler({ action: "withdraw", requestId: busyAsk.requestId }, ctx)).toEqual({
    withdrawn: true, requestId: busyAsk.requestId, name: "busy-key", threadId: busy.id
  });
  expect(env.agentStore.getActiveMessages(busy.id)).toEqual([]);
  const busyMail = env.store.db.prepare(`select source, source_thread_id, trigger_turn, content from agent_mailbox where thread_id = ?`).all(busy.id) as Array<{
    source: string; source_thread_id: string | null; trigger_turn: number; content: string;
  }>;
  expect(busyMail).toEqual([{
    source: "secret",
    source_thread_id: personal.id,
    trigger_turn: 0,
    content: JSON.stringify({
      type: "text",
      text: "[Secret withdrawn] Request for `busy-key` was withdrawn by the personal agent.",
      metadata: secretSettledMetadata(busyAsk.requestId, "busy-key", "withdrawn")
    })
  }]);

  // 4. Archived thread and mismatched requestId/threadId are refused.
  await expect(personalTool.handler({ action: "withdraw", requestId: archivedAsk.requestId }, ctx))
    .rejects.toThrow("That thread is archived or gone.");
  await expect(personalTool.handler({ action: "withdraw", name: "archived-key", threadId: archived.id }, ctx))
    .rejects.toThrow("That thread is archived or gone.");
  const mismatch = requests.ask(resting.id, { name: "another-key", for: "a", why: "w" });
  await expect(personalTool.handler({ action: "withdraw", requestId: mismatch.requestId, threadId: busy.id }, ctx))
    .rejects.toThrow("That secret request belongs to a different thread.");
  await expect(personalTool.handler({ action: "withdraw", requestId: mismatch.requestId, name: "wrong-key" }, ctx))
    .rejects.toThrow("That secret request is for a different secret name.");

  expect(woken).toEqual([]);
  expect(changed).toEqual([personal.id, resting.id, busy.id, resting.id]);
});

test("secretRequestStates marks requests withdrawn from both same-thread tool results and cross-thread settlement rows", () => {
  const ask = (requestId: string, name: string, at: string) => ({
    role: "tool" as const, source: "self" as const, createdAt: at,
    content: { type: "tool_result" as const, toolCallId: requestId, toolName: "secrets", result: { asked: true, requestId, name, for: "f", why: "w", replaces: false } }
  });
  const withdrawResult = (requestId: string, name: string, threadId: string, at: string) => ({
    role: "tool" as const, source: "self" as const, createdAt: at,
    content: { type: "tool_result" as const, toolCallId: `w_${requestId}`, toolName: "secrets", result: { withdrawn: true, requestId, name, threadId } }
  });
  const withdrawnNote = (requestId: string, name: string) => ({
    role: "user" as const, source: "secret" as const, createdAt: "",
    content: { type: "text" as const, text: `[Secret withdrawn] Request for \`${name}\` was withdrawn by the personal agent.`, metadata: secretSettledMetadata(requestId, name, "withdrawn") }
  });
  const rows = [
    ask("r1", "self-key", "1"),
    ask("r2", "other-key", "2"),
    ask("r3", "still-open", "3"),
    withdrawResult("r1", "self-key", "thr_1", "4"),
    withdrawnNote("r2", "other-key"),
    // A cross-thread withdrawal for an unrelated requestId does not affect this thread's open asks.
    withdrawResult("r_foreign", "still-open", "thr_other", "5")
  ];
  expect(secretRequestStates(rows as never).map((e) => [e.request.requestId, e.state])).toEqual([
    ["r1", "withdrawn"],
    ["r2", "withdrawn"],
    ["r3", "open"]
  ]);
  expect(openSecretRequests(rows as never).map((r) => r.requestId)).toEqual(["r3"]);
});

test("a cross-thread withdrawal queued during a target's final turn lands in its transcript when the turn rests, without waking it", async () => {
  const env = freshStoresEnv("md-secrets-busy-flush-");
  const dir = path.join(env.dir, "private", "secrets");
  const store = new SecretStore({ db: env.store.db, dir });
  const manager = env.agentStore.createManagerThread("Deploy");
  const personal = env.agentStore.getOrCreatePersonalThread();
  const emitted: Array<{ event: string; data: unknown }> = [];
  const sse = { emit: (event: string, data: unknown) => { emitted.push({ event, data }); }, addSink: () => () => {} };

  let isBusy = (_threadId: string) => false;
  const requests = new SecretRequests({
    db: env.store.db,
    store,
    agentStore: env.agentStore,
    sse,
    isBusy: (id) => isBusy(id),
    wake: () => {}
  });

  // Seed an open ask in the manager's transcript.
  const asked = requests.ask(manager.id, { name: "deploy-key", for: "deploy", why: "now" });
  env.agentStore.appendMessage({
    threadId: manager.id, role: "assistant", source: "self",
    content: { type: "assistant", text: "", toolCalls: [{ toolCallId: "ask_1", toolName: "secrets", args: { action: "ask", name: "deploy-key", for: "deploy", why: "now" } }] }
  });
  env.agentStore.appendMessage({
    threadId: manager.id, role: "tool", source: "self",
    content: { type: "tool_result", toolCallId: "ask_1", toolName: "secrets", result: asked, isError: false }
  });

  const { createScriptedStreamLLM } = await import("./helpers/mock-llm.js");
  const { waitUntil } = await import("./helpers/wait.js");
  let releaseFinalResponse!: () => void;
  let startedFinalResponse!: () => void;
  const finalResponseStarted = new Promise<void>((resolve) => { startedFinalResponse = resolve; });
  const finalResponseGate = new Promise<void>((resolve) => { releaseFinalResponse = resolve; });
  let modelCalls = 0;

  const baseLlm = createScriptedStreamLLM([[
    { type: "stream-start", warnings: [] },
    { type: "text-start", id: "t1" },
    { type: "text-delta", id: "t1", delta: "Done without the key." },
    { type: "text-end", id: "t1" },
    { type: "finish", finishReason: { unified: "stop", raw: "stop" }, usage: { inputTokens: { total: 10, noCache: 10, cacheRead: undefined, cacheWrite: undefined }, outputTokens: { total: 5, text: 5, reasoning: undefined } } }
  ]]);
  const gatedLlm = {
    ...baseLlm,
    async doStream(options: Parameters<typeof baseLlm.doStream>[0]) {
      modelCalls += 1;
      startedFinalResponse();
      await finalResponseGate;
      return baseLlm.doStream(options);
    }
  };

  const runtime = testAgentRuntime(env, {
    ready: Promise.resolve(),
    sse: sse as never,
    secrets: { store, requests }
  });
  const schedDeps = (runtime.wakeScheduler as unknown as {
    deps: {
      llmForThread?: (threadId: string) => { model: unknown };
      llmCallRecorder?: unknown;
      buildSystemPrompt?: () => string;
      buildRuntimeContext?: () => null;
      buildInitialContext?: () => null;
      beforeModelCallHook?: unknown;
      supportsInputForThread?: () => boolean;
      supportsToolResultImagesForThread?: () => boolean;
    };
  }).deps;
  schedDeps.llmForThread = () => ({ model: gatedLlm });
  schedDeps.llmCallRecorder = undefined;
  schedDeps.buildSystemPrompt = () => "test";
  schedDeps.buildRuntimeContext = () => null;
  schedDeps.buildInitialContext = () => null;
  schedDeps.beforeModelCallHook = undefined;
  schedDeps.supportsInputForThread = () => true;
  schedDeps.supportsToolResultImagesForThread = () => true;
  isBusy = (id) => Boolean(runtime.wakeScheduler.isThreadBusy(id) || runtime.wakeScheduler.getRunningWakeForThread(id));

  try {
    env.agentStore.appendMessage({ threadId: manager.id, role: "user", source: "user", content: { type: "text", text: "status?" } });
    runtime.wakeScheduler.wake(manager.id, "user", null);
    await finalResponseStarted;

    // Personal withdraws while manager is in its final model response: queued, not yet in agent_messages.
    requests.withdraw(personal.id, { name: "deploy-key", threadId: manager.id, allowCrossThread: true });
    expect(secretRequestStates(env.agentStore.getActiveMessages(manager.id)).map((e) => [e.request.requestId, e.state]))
      .toEqual([[asked.requestId, "open"]]);
    expect(env.store.db.prepare(`select count(*) as n from agent_mailbox where thread_id = ? and status = 'queued'`).get(manager.id))
      .toEqual({ n: 1 });

    // Let the manager's final response finish: afterWakeReleasedHook flushes the withdrawal note without waking again.
    releaseFinalResponse();
    await waitUntil(() => !isBusy(manager.id) && secretRequestStates(env.agentStore.getActiveMessages(manager.id))[0]?.state === "withdrawn", { timeout: 5_000 });
    expect(secretRequestStates(env.agentStore.getActiveMessages(manager.id)).map((e) => [e.request.requestId, e.state]))
      .toEqual([[asked.requestId, "withdrawn"]]);
    expect(env.store.db.prepare(`select count(*) as n from agent_mailbox where thread_id = ? and status = 'queued'`).get(manager.id))
      .toEqual({ n: 0 });
    expect(emitted.some((e) => e.event === SSE_EVENTS.agentMessageAppended && (e.data as { threadId: string; message: { source: string } }).threadId === manager.id && (e.data as { message: { source: string } }).message.source === "secret")).toBe(true);
    // Settling the queued withdrawal did not trigger a second turn.
    expect(modelCalls).toBe(1);
  } finally {
    runtime.dispose();
  }
});

test("queued passive cross-thread secret withdrawals flush on startup for resting threads without waking them", () => {
  const env = freshStoresEnv("md-secrets-startup-flush-");
  const dir = path.join(env.dir, "private", "secrets");
  const store = new SecretStore({ db: env.store.db, dir });
  const manager = env.agentStore.createManagerThread("Deploy");
  const personal = env.agentStore.getOrCreatePersonalThread();
  const emitted: Array<{ event: string; data: unknown }> = [];
  const sse = { emit: (event: string, data: unknown) => { emitted.push({ event, data }); } };
  const requests = new SecretRequests({
    db: env.store.db,
    store,
    agentStore: env.agentStore,
    sse,
    isBusy: () => true,
    wake: () => {}
  });
  const asked = requests.ask(manager.id, { name: "startup-key", for: "deploy", why: "now" });
  requests.withdraw(personal.id, { name: "startup-key", threadId: manager.id, allowCrossThread: true });
  expect(env.agentStore.getActiveMessages(manager.id)).toEqual([]);

  // Simulate restart with a fresh runtime where manager is resting.
  const restedRequests = new SecretRequests({
    db: env.store.db,
    store,
    agentStore: env.agentStore,
    sse,
    isBusy: () => false,
    wake: () => {}
  });
  const runtime = testAgentRuntime(env, { secrets: { store, requests: restedRequests } });
  try {
    expect(env.agentStore.getActiveMessages(manager.id)).toMatchObject([{
      role: "user",
      source: "secret",
      content: {
        type: "text",
        text: "[Secret withdrawn] Request for `startup-key` was withdrawn by the personal agent.",
        metadata: secretSettledMetadata(asked.requestId, "startup-key", "withdrawn")
      }
    }]);
    expect(env.store.db.prepare(`select count(*) as n from agent_mailbox where thread_id = ? and status = 'queued'`).get(manager.id))
      .toEqual({ n: 0 });
    expect(env.agentStore.getLatestWakeForThread(manager.id)).toBeNull();
    expect(emitted.some((e) => e.event === SSE_EVENTS.agentMessageAppended)).toBe(true);
  } finally {
    runtime.dispose();
  }
});
