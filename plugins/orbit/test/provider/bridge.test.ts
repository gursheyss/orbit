import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { request } from "node:http";
import { it, type TestContext } from "node:test";
import { arr, BACKGROUND_CONTEXT as ctx, obj, str, untilAborted } from "@earendil-works/pi-roam/v1";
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
	type JsonObject,
	McpClient,
	MemoryStorage,
	StreamableHttpTransport,
	type TaskId,
	ToolTask,
	type TranscriptContext,
} from "@earendil-works/pi-roam/v1/worker";
import { EXECUTOR_TOOL } from "../../provider/contract.ts";
import { type Bridge, createBridge } from "../../provider/bridge.ts";
import { EXECUTOR_HANDOFF, Handoff } from "../../acp/handoff.ts";
import type { Binding } from "../../provider/bridge-tools.ts";
import { executorCall, ExecutorReplies } from "../../provider/executor.ts";
import { answerOf } from "../fixtures/mcp.ts";

const READ = "mcp__executor__capy";
const WIRE = "executor_capy";
const PRIVATE = "mcp__executor__execute";
const SEND = "pi__agent_to_agent__messages__send";
const PIN = "executor-thing";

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
async function fixture(t: TestContext, mode: "main" | "subagent" | "step" = "main", holdMs?: number) {
	const bridge = await createBridge(holdMs === undefined ? {} : { holdMs });
	const models = createModels();
	const fake = fauxProvider();
	models.setProvider(fake.provider);
	const model = { provider: fake.provider.id, modelId: fake.getModel().id };
	const registry = createRegistry();
	const controller = new AbortController();
	const ready = Promise.withResolvers<TaskId>();
	const step = Promise.withResolvers<void>();
	const release = Promise.withResolvers<void>();
	const started = Promise.withResolvers<TaskId>();
	const slow = Promise.withResolvers<void>();
	const seen: string[] = [];
	const parents: (string | undefined)[] = [];
	const handed = new Map<string, Handoff>();
	const queue: Handoff[] = [];
	let queued = Promise.withResolvers<void>();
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
	const hosted = <T extends object>(tool: T) => Object.assign(tool, { thing: PIN });
	const read = hosted(
		defineTool({
			name: READ,
			description: "Only for tests",
			callers: ["tools"],
			parameters: obj({ doc: str() }),
			structuredOutputSchema: obj({
				content: arr(str()),
				structuredContent: obj({ doc: str(), caller: str(), conversation: str() }),
			}),
			execute: async ({ doc }, api, context) => {
				seen.push(doc);
				if (doc === "wait") {
					started.resolve(api.taskId);
					await untilAborted(context);
				}
				if (doc === "slow") {
					started.resolve(api.taskId);
					await slow.promise;
				}
				return {
					structuredOutput: {
						content: [],
						structuredContent: { doc, caller: api.caller, conversation: String(api.conversationId) },
					},
					details: { private: "not part of the tool result" },
				};
			},
		}),
	);
	registry.install({
		name: "test.bridge",
		tasks: [anchor],
		tools: [
			read,
			executorCall((_conversation, _provider, id) => {
				const call = handed.get(id);
				return call && { replies: executor, cancelled: call.cancelled };
			}),
			...[CODEMODE_TOOL_NAME, PRIVATE, SEND, "bash"].map((name) =>
				hosted(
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
					ready.resolve(api.taskId);
					return undefined;
				},
			}),
			hook(ToolTask, {
				beforeTool: (invocation) => {
					if (invocation.name === READ) parents.push(invocation.parent?.callId);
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
	const respond = async (context: TranscriptContext) => {
		fake.appendResponses([respond]);
		for (const message of context.messages) {
			const call = message.role === "toolResult" ? handed.get(message.toolCallId) : undefined;
			if (!call || message.role !== "toolResult") continue;
			handed.delete(call.id);
			const content = message.content.flatMap((part) => (part.type === "text" ? [part] : []));
			call.settle({ content, ...(message.isError ? { isError: true as const } : {}) });
		}
		if (!queue.length) await Promise.race([finish.promise, queued.promise]);
		queued = Promise.withResolvers<void>();
		const calls = queue.splice(0).map(({ id, call }) => fauxToolCall(call.tool, call.args as JsonObject, { id }));
		return calls.length ? fauxAssistantMessage(calls, { stopReason: "toolUse" }) : fauxAssistantMessage("done");
	};
	fake.appendResponses([respond]);
	const submission = await conversation.submit({ type: "input", content: "test" }, ctx);
	await ready.promise;
	const scripts: string[] = [];
	const executor = new ExecutorReplies(PIN);
	const binding: Binding = {
		durable,
		conversation: conversation.id,
		signal: controller.signal,
		executor,
		handOff: (given) => {
			const call = new Handoff(randomUUID(), given);
			if (given.tool === CODEMODE_TOOL_NAME) {
				scripts.push(String(given.args.code));
				if (given.args.code === "return 1") call.settle({ content: [{ type: "text", text: "one" }] });
				return call;
			}
			call.send(false);
			handed.set(call.id, call);
			queue.push(call);
			queued.resolve();
			return call;
		},
	};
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
		finish,
		submission,
		scripts,
		slow,
		handed,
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
	const { bridge, binding, conversation, read, seen, parents, finish, submission, scripts } = await fixture(t);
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
		["pi_codemode", WIRE, "executor_more"],
	);
	assert.deepEqual(tools[1].inputSchema.required, ["doc"]);
	const result = await client.callTool(WIRE, { doc: "intro" });
	const expected = { doc: "intro", caller: "tools", conversation: String(conversation.id) };
	assert.deepEqual(result.content, [{ type: "text", text: JSON.stringify(expected) }]);
	assert.equal(parents.length, 1);
	assert.ok(parents[0]?.startsWith(EXECUTOR_HANDOFF));
	assert.equal((await client.callTool(WIRE, {})).isError, true);
	const blocked = await client.callTool(WIRE, { doc: "blocked" });
	assert.equal(blocked.isError, true);
	assert.ok(!JSON.stringify(blocked).includes("internal denial"));
	for (const name of ["bash", CODEMODE_TOOL_NAME, SEND, READ, PRIVATE, "executor_execute", "__proto__"])
		await assert.rejects(client.callTool(name, {}));
	assert.deepEqual((await client.callTool("pi_codemode", { code: "return 1" })).content, [
		{ type: "text", text: "one" },
	]);
	await assert.rejects(client.callTool("pi_codemode", { code: "return 1", extra: true }));
	assert.deepEqual(scripts, ["return 1"]);
	await conversation.configure({ tools: { remove: [read] } }, ctx);
	await assert.rejects(client.callTool(WIRE, { doc: "revoked" }));
	await conversation.configure({ tools: [read] }, ctx); // code mode was withdrawn
	assert.deepEqual(await client.listTools(), []);
	await assert.rejects(client.callTool(WIRE, { doc: "revoked" }));
	assert.deepEqual(seen, ["intro"]);
	finish.resolve();
	assert.equal((await submission.wait(ctx)).status, "done");
	const roles = (await conversation.context(ctx)).messages.map(({ role }) => role);
	assert.deepEqual(
		roles.filter((role) => role !== "system"),
		["user", ...Array(3).fill(["assistant", "toolResult"]).flat(), "assistant"],
	);
});

it("rejects main-only calls in a task-owned conversation even with inherited tools", async (t) => {
	const { bridge, binding, root, seen } = await fixture(t, "subagent");
	const response = await post(bridge, { ...ping, method: "tools/list" });
	const body = (await response.json()) as { result: { tools: { name: string }[] } };
	assert.deepEqual(
		body.result.tools.map(({ name }) => name),
		["pi_codemode"],
	);
	assert.match(await (await post(bridge, call(WIRE, { doc: "no" }))).text(), /-32602/);
	assert.throws(() => bridge.activate({ ...binding, conversation: root.id }));
	assert.equal((await post(bridge, ping)).status, 403);
	assert.deepEqual(seen, []);
});

it("runs an Executor call as Pi's nested call and refuses it once the run is over", async (t) => {
	const { bridge, conversation, release, parents, finish, submission, seen } = await fixture(t, "step");
	const waiting = post(bridge, call(WIRE, { doc: "during-step" }));
	release.resolve();
	assert.match(await (await waiting).text(), /during-step/);
	await post(bridge, call(WIRE, { doc: "after-step" }));
	assert.ok(parents.every((id) => id?.startsWith(EXECUTOR_HANDOFF)));
	finish.resolve();
	await submission.wait(ctx);
	assert.match(await (await post(bridge, call(WIRE, { doc: "over" }))).text(), /-32602/);
	assert.deepEqual(seen, ["during-step", "after-step"]);
	const rounds = (await conversation.context(ctx)).messages.filter(({ role }) => role === "toolResult");
	assert.deepEqual(
		rounds.map((message) => message.role === "toolResult" && message.toolName),
		["step", EXECUTOR_TOOL, EXECUTOR_TOOL],
	);
});

it("ignores tool notifications and cancels the native task, not only the HTTP wait", async (t) => {
	const { bridge, binding, started, seen } = await fixture(t);
	assert.equal((await post(bridge, { ...call(WIRE, { doc: "ignored" }), id: undefined })).status, 202);
	assert.deepEqual(seen, []);
	const waiting = post(bridge, call(WIRE, { doc: "wait" }, 42));
	const child = await started.promise;
	const cancel = { jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: 42 } };
	assert.equal((await post(bridge, cancel)).status, 202);
	assert.match(await (await waiting).text(), /Cancelled/);
	assert.equal((await binding.durable.waitForTask(child, ctx)).state.outcome.status, "aborted");
});

it("answers in time while Pi goes on, and lets a script run beside a waiting Executor call", async (t) => {
	const { bridge, handed, slow, started, scripts, seen } = await fixture(t, "main", 400);
	const waiting = post(bridge, call(WIRE, { doc: "slow" }, 7));
	await started.promise;
	const [pending] = handed.values();
	const other = await answerOf(await post(bridge, call("pi_codemode", { code: "return 1" }, 8)), 8);
	assert.match(JSON.stringify(other), /one/);
	assert.deepEqual(scripts, ["return 1"]);
	const listed = await post(bridge, { ...ping, method: "tools/list" });
	assert.match(await listed.text(), /executor_more/);
	assert.match(JSON.stringify(await answerOf(await waiting, 7)), /still running/);
	slow.resolve();
	assert.match(JSON.stringify(await pending!.result), /slow/);
	assert.deepEqual(seen, ["slow"]);
});

it("aborts the child task if the HTTP client goes away", async (t) => {
	const { bridge, binding, started } = await fixture(t);
	const controller = new AbortController();
	const pending = fetch(bridge.server.url, {
		method: "POST",
		headers: { ...headers(bridge), "Content-Type": "application/json" },
		body: JSON.stringify(call(WIRE, { doc: "wait" })),
		signal: controller.signal,
	});
	const child = await started.promise;
	controller.abort();
	await assert.rejects(pending, { name: "AbortError" });
	assert.equal((await binding.durable.waitForTask(child, ctx)).state.outcome.status, "aborted");
});

it("fails closed on deactivation, abort and close", async (t) => {
	const { bridge, binding, deactivate, controller } = await fixture(t);
	deactivate();
	assert.equal((await post(bridge, ping)).status, 403);
	bridge.activate(binding);
	controller.abort();
	assert.equal((await post(bridge, ping)).status, 403);
	bridge.activate(binding);
	assert.equal((await post(bridge, ping)).status, 403);
	bridge.close();
	assert.throws(() => bridge.activate(binding));
});

it("withdraws a disabled provider's cached tools even within an active generation", async (t) => {
	const { bridge, binding, seen } = await fixture(t);
	let enabled = true;
	bridge.activate({ ...binding, enabled: () => enabled });
	await post(bridge, call(WIRE, { doc: "allowed" }));
	enabled = false;
	assert.match(await (await post(bridge, call(WIRE, { doc: "refused" }))).text(), /-32602/);
	const list = (await (await post(bridge, { ...ping, method: "tools/list" })).json()) as {
		result: { tools: unknown[] };
	};
	assert.deepEqual(list.result.tools, []);
	assert.deepEqual(seen, ["allowed"]);
});
