import assert from "node:assert/strict";
import { request } from "node:http";
import { it, type TestContext } from "node:test";
import { BACKGROUND_CONTEXT as ctx, obj, str, untilAborted } from "@earendil-works/pi-roam/v1";
import {
	CODEMODE_TOOL_NAME,
	createModels,
	createRegistry,
	defineTask,
	defineTool,
	fauxAssistantMessage,
	fauxProvider,
	fauxToolCall,
	GenerationTask,
	Harness,
	hook,
	McpClient,
	MemoryStorage,
	StreamableHttpTransport,
	type TaskId,
	ToolTask,
} from "@earendil-works/pi-roam/v1/worker";
import { type Bridge, createBridge } from "../../provider/bridge.ts";

const READ = "pi__docs__tools__read";
const LIST = "pi__subagents__tools__list";
const SEND = "pi__agent_to_agent__messages__send";
const SPAWN = "pi__subagents__tools__spawn";
const SESSION = "pi__sessions__session__config";
const STOP = "pi__agent_to_agent__messages__stop";

function headers(bridge: Bridge) {
	return Object.fromEntries(bridge.server.headers.map(({ name, value }) => [name, value]));
}

function post(bridge: Bridge, message: unknown, extra = {}) {
	return fetch(bridge.server.url, {
		method: "POST",
		headers: { ...headers(bridge), "Content-Type": "application/json", ...extra },
		body: typeof message === "string" ? message : JSON.stringify(message),
	});
}

function call(name: string, args = {}, id = 1) {
	return { jsonrpc: "2.0", id, method: "tools/call", params: { name, arguments: args } };
}

const ping = { jsonrpc: "2.0", id: 0, method: "ping" };

// Real Pi Durable scheduler, generation, hooks and nested ToolTask. Only the model and
// the implementations behind the sample tool names are local test doubles.
async function fixture(t: TestContext, mode: "main" | "subagent" | "step" = "main") {
	const bridge = await createBridge();
	const models = createModels();
	const fake = fauxProvider();
	models.setProvider(fake.provider);
	const model = { provider: fake.provider.id, modelId: fake.getModel().id };
	const registry = createRegistry();
	const controller = new AbortController();
	const ready = Promise.withResolvers<TaskId>();
	const next = Promise.withResolvers<TaskId>();
	const step = Promise.withResolvers<void>();
	const release = Promise.withResolvers<void>();
	const started = Promise.withResolvers<TaskId>();
	const seen: string[] = [];
	const parents: (TaskId | undefined)[] = [];
	const anchor = defineTask<null, { phase: "idle" }, null>({
		name: "test.anchor",
		version: 1,
		initial: () => ({ phase: "idle" }),
		phases: {
			idle: async (_, runtime, context) => runtime.sleepUntil(runtime.now() + 60_000, { phase: "idle" }, context),
		},
		abort: async (_, runtime, context) =>
			runtime.commit(() => ({ status: "terminal", outcome: { status: "aborted" } }), context),
	});
	const read = defineTool({
		name: READ,
		description: "Only for tests",
		callers: ["tools"],
		parameters: obj({ doc: str() }),
		structuredOutputSchema: obj({ doc: str(), caller: str(), conversation: str() }),
		execute: async ({ doc }, api, context) => {
			seen.push(doc);
			if (doc === "wait") {
				started.resolve(api.taskId);
				await untilAborted(context);
			}
			return {
				structuredOutput: {
					doc: doc === "large" ? "x".repeat(300_000) : doc,
					caller: api.caller,
					conversation: String(api.conversationId),
				},
				details: { private: "not part of the tool result" },
			};
		},
	});
	let requests = 0;
	registry.install({
		name: "test.bridge",
		tasks: [anchor],
		tools: [
			read,
			...[CODEMODE_TOOL_NAME, LIST, SEND, SPAWN, SESSION, STOP, "bash", "pi__sessions__session__configure"].map(
				(name) =>
					defineTool({
						name,
						description: name,
						parameters: obj({}),
						execute: async () => {
							seen.push(name);
							return {};
						},
					}),
			),
			defineTool({
				name: "step",
				description: "ACP step",
				parameters: obj({}),
				execute: async () => {
					step.resolve();
					await release.promise;
					return {};
				},
			}),
		],
		hooks: [
			hook(GenerationTask, {
				beforeRequest: (_, api) => {
					(requests++ === 0 ? ready : next).resolve(api.taskId);
					return undefined;
				},
			}),
			hook(ToolTask, {
				beforeTool: (invocation) => {
					if (invocation.name === READ) parents.push(invocation.parent?.taskId);
					return invocation.arguments.doc === "blocked" ? { block: "internal denial" } : undefined;
				},
			}),
		],
	});
	const durable = await Harness.open(new MemoryStorage(), { models, registry }, ctx);
	const finish = Promise.withResolvers<void>();
	t.after(async () => {
		bridge.close();
		release.resolve();
		finish.resolve();
		await durable.close(ctx);
	});
	const root = await durable.root(ctx, { agent: { model } });
	let conversation = root;
	if (mode === "subagent") {
		const taskId = await root.commit(
			(tx) => tx.createTask(anchor, null, { ownership: { kind: "conversation" }, background: true }),
			ctx,
		);
		conversation = await durable.createConversation({ ownership: { kind: "task", taskId }, agent: { model } }, ctx);
	}
	if (mode === "step")
		fake.appendResponses([fauxAssistantMessage(fauxToolCall("step", {}), { stopReason: "toolUse" })]);
	fake.appendResponses([
		async () => {
			await finish.promise;
			return fauxAssistantMessage("done");
		},
	]);
	const submission = await conversation.submit({ type: "input", content: "test" }, ctx);
	const parent = await ready.promise;
	const binding = { durable, parent, conversation: conversation.id, signal: controller.signal };
	const deactivate = bridge.activate(binding);
	if (mode === "step") await step.promise;
	return {
		bridge,
		binding,
		root,
		conversation,
		controller,
		deactivate,
		read,
		seen,
		parents,
		started,
		release,
		next,
		finish,
		submission,
	};
}

it("starts closed to requests and issues a distinct capability for each local chat", async (t) => {
	const first = await createBridge();
	t.after(first.close);
	const second = await createBridge();
	t.after(second.close);
	assert.equal((await post(first, ping)).status, 403);
	assert.equal((await post(first, ping, headers(second))).status, 401);
});

it("authenticates a loopback POST, refuses browser and foreign-host requests, and bounds wire input", async (t) => {
	const { bridge } = await fixture(t);
	assert.equal(new URL(bridge.server.url).hostname, "127.0.0.1");
	assert.equal((await fetch(bridge.server.url, { method: "POST" })).status, 401);
	assert.equal((await post(bridge, ping, { Authorization: "Bearer invalid" })).status, 401);
	assert.equal((await post(bridge, ping, { Origin: "https://other.invalid" })).status, 403);
	const foreign = await new Promise<number | undefined>((resolve, reject) => {
		const opts = { method: "POST", headers: { ...headers(bridge), Host: "other.invalid" } };
		const req = request(bridge.server.url, opts, (res) => {
			res.resume();
			resolve(res.statusCode);
		});
		req.on("error", reject).end();
	});
	assert.equal(foreign, 403);
	assert.equal((await fetch(bridge.server.url, { headers: headers(bridge) })).status, 405);
	assert.equal((await post(bridge, ping, { "Content-Type": "text/plain" })).status, 415);
	assert.equal((await post(bridge, ping, { "MCP-Protocol-Version": "unsupported" })).status, 400);
	const oversized = await post(bridge, "x".repeat(1_048_577)).then(
		({ status }) => status,
		() => "closed",
	);
	assert.ok(oversized === 413 || oversized === "closed");
	const chunked = await new Promise<number | undefined>((resolve, reject) => {
		const opts = { method: "POST", headers: { ...headers(bridge), "Content-Type": "application/json" } };
		const req = request(bridge.server.url, opts, (res) => {
			res.resume();
			resolve(res.statusCode);
		});
		req.on("error", () => resolve(undefined));
		req.write("x".repeat(524_288));
		req.end("x".repeat(524_289));
	});
	assert.ok(chunked === 413 || chunked === undefined);
	assert.equal((await post(bridge, "{")).status, 400);
	assert.equal((await post(bridge, [ping])).status, 400);
	assert.equal((await post(bridge, { ...ping, params: JSON.parse("[".repeat(40) + "]".repeat(40)) })).status, 400);
	assert.deepEqual(await (await post(bridge, ping)).json(), { jsonrpc: "2.0", id: 0, result: {} });
});

it("calls a native nested task via Pi's MCP client, honoring validation, hooks and live grants", async (t) => {
	const { bridge, binding, conversation, read, seen, parents, finish, submission } = await fixture(t);
	const client = new McpClient({ name: "test", version: "1" });
	t.after(() => client.close());
	const hello = await client.connect(
		new StreamableHttpTransport({ url: bridge.server.url, headers: headers(bridge) }),
	);
	assert.equal(hello.serverInfo.name, bridge.server.name);
	await client.ping();
	const tools = await client.listTools();
	assert.deepEqual(
		tools.map((tool) => tool.name),
		[READ, LIST, SEND, SPAWN, SESSION],
	);
	assert.deepEqual(tools[0].inputSchema.required, ["doc"]);
	const result = await client.callTool(READ, { doc: "intro" });
	const expected = { doc: "intro", caller: "tools", conversation: String(conversation.id) };
	assert.deepEqual(result.content, [{ type: "text", text: JSON.stringify(expected) }]);
	assert.deepEqual(parents, [binding.parent]);
	assert.equal((await client.callTool(READ, {})).isError, true);
	const blocked = await client.callTool(READ, { doc: "blocked" });
	assert.equal(blocked.isError, true);
	assert.ok(!JSON.stringify(blocked).includes("internal denial"));
	for (const name of ["bash", CODEMODE_TOOL_NAME, STOP, "pi__sessions__session__configure", "__proto__"]) {
		await assert.rejects(client.callTool(name, {}));
	}
	await assert.rejects(client.callTool(SESSION, { session: "other" }));
	await assert.rejects(client.callTool(SPAWN, { location: "/elsewhere" }));
	await assert.rejects(client.callTool(SPAWN, { tools: [] }));
	await conversation.configure({ tools: { remove: [read] } }, ctx);
	await assert.rejects(client.callTool(READ, { doc: "revoked" }));
	await conversation.configure({ tools: [read] }, ctx); // code mode was withdrawn
	assert.deepEqual(await client.listTools(), []);
	await assert.rejects(client.callTool(READ, { doc: "revoked" }));
	assert.deepEqual(seen, ["intro"]);
	finish.resolve();
	assert.equal((await submission.wait(ctx)).status, "done");
	const roles = (await conversation.context(ctx)).messages.map(({ role }) => role);
	assert.deepEqual(
		roles.filter((role) => role !== "system"),
		["user", "assistant"],
	);
});

it("rejects main-only calls in a task-owned conversation even with inherited tools", async (t) => {
	const { bridge, binding, root, seen } = await fixture(t, "subagent");
	const response = await post(bridge, { ...ping, method: "tools/list" });
	const body = (await response.json()) as { result: { tools: { name: string }[] } };
	assert.deepEqual(
		body.result.tools.map(({ name }) => name),
		[READ, LIST, SESSION],
	);
	for (const name of [SEND, SPAWN]) assert.match(await (await post(bridge, call(name))).text(), /-32602/);
	assert.throws(() => bridge.activate({ ...binding, conversation: root.id }));
	assert.equal((await post(bridge, ping)).status, 403);
	assert.deepEqual(seen, []);
});

it("keeps the bridge on during an ACP step and rebinds only when the next generation takes over", async (t) => {
	const { bridge, binding, deactivate, release, next, parents, finish, submission, seen } = await fixture(t, "step");
	assert.equal((await binding.durable.getTask(binding.parent, ctx))?.state.status, "waiting");
	await post(bridge, call(READ, { doc: "during-step" }));
	release.resolve();
	const parent = await next.promise;
	assert.notEqual(parent, binding.parent);
	assert.match(await (await post(bridge, call(READ, { doc: "stale" }))).text(), /-32602/);
	bridge.activate({ ...binding, parent });
	deactivate(); // an old disposer must not affect the new turn
	await post(bridge, call(READ, { doc: "after-step" }));
	assert.deepEqual(parents, [binding.parent, parent]);
	finish.resolve();
	await submission.wait(ctx);
	assert.match(await (await post(bridge, call(READ, { doc: "over" }))).text(), /-32602/);
	assert.deepEqual(seen, ["during-step", "after-step"]);
});

it("ignores tool notifications, bounds replies and cancels the native task, not only the HTTP wait", async (t) => {
	const { bridge, binding, started, seen } = await fixture(t);
	assert.equal((await post(bridge, { ...call(READ, { doc: "ignored" }), id: undefined })).status, 202);
	assert.deepEqual(seen, []);
	const large = await post(bridge, call(READ, { doc: "large" }));
	assert.match(await large.text(), /Response too large/);
	const waiting = post(bridge, call(READ, { doc: "wait" }, 42));
	const child = await started.promise;
	const cancel = { jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: 42 } };
	assert.equal((await post(bridge, cancel)).status, 202);
	assert.match(await (await waiting).text(), /Cancelled/);
	assert.equal((await binding.durable.waitForTask(child, ctx)).state.outcome.status, "aborted");
});

it("aborts the child task if the HTTP client goes away", async (t) => {
	const { bridge, binding, started } = await fixture(t);
	const controller = new AbortController();
	const pending = fetch(bridge.server.url, {
		method: "POST",
		headers: { ...headers(bridge), "Content-Type": "application/json" },
		body: JSON.stringify(call(READ, { doc: "wait" })),
		signal: controller.signal,
	});
	const child = await started.promise;
	controller.abort();
	await assert.rejects(pending, { name: "AbortError" });
	assert.equal((await binding.durable.waitForTask(child, ctx)).state.outcome.status, "aborted");
});

it("fails closed on deactivation, abort and close", async (t) => {
	const { bridge, binding, deactivate, controller, started } = await fixture(t);
	deactivate();
	assert.equal((await post(bridge, ping)).status, 403);
	bridge.activate(binding);
	const waiting = post(bridge, call(READ, { doc: "wait" }));
	const child = await started.promise;
	controller.abort();
	assert.match(await (await waiting).text(), /Cancelled/);
	assert.equal((await binding.durable.waitForTask(child, ctx)).state.outcome.status, "aborted");
	bridge.activate(binding);
	assert.equal((await post(bridge, ping)).status, 403);
	bridge.close();
	assert.throws(() => bridge.activate(binding));
});

it("withdraws a disabled provider's cached tools even within an active generation", async (t) => {
	const { bridge, binding, seen } = await fixture(t);
	let enabled = true;
	bridge.activate({ ...binding, enabled: () => enabled });
	await post(bridge, call(READ, { doc: "allowed" }));
	enabled = false;
	assert.match(await (await post(bridge, call(READ, { doc: "refused" }))).text(), /-32602/);
	const list = (await (await post(bridge, { ...ping, method: "tools/list" })).json()) as {
		result: { tools: unknown[] };
	};
	assert.deepEqual(list.result.tools, []);
	assert.deepEqual(seen, ["allowed"]);
});
