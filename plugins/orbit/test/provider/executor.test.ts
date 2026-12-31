import assert from "node:assert/strict";
import { it } from "node:test";
import type { Tool, CallToolResult } from "@earendil-works/pi-roam/v1/worker";
import { ExecutorReplies, executorTool, executorName, readOnly, scriptRefusal } from "../../provider/executor.ts";

const name = "mcp__executor__capy";
const server = "thing";
function text(result: CallToolResult) {
	const item = result.content[0];
	assert.ok(item?.type === "text");
	return item.text;
}
it("requires the pinned Pi server, exact tool and namespace; no file MCP, JavaScript or lookalike", () => {
	const tool = { name, thing: server, parameters: { type: "object" } } as unknown as Tool;
	assert.equal(executorTool(tool, server)?.name, "executor_capy");
	assert.equal(executorTool(tool, undefined), undefined);
	assert.equal(executorTool(tool, "shadow"), undefined);
	assert.equal(executorTool({ name } as Tool, server), undefined);
	for (const alternate of [
		"mcp__other__capy",
		"mcp__executor_123456__capy",
		"mcp__executor__execute",
		"mcp__executor__privileged",
	])
		assert.equal(executorTool({ ...tool, name: alternate }, server), undefined);
	assert.equal(executorName("executor_capy"), name);
	assert.equal(executorName("executor_execute"), undefined);
	assert.equal(executorName("mcp__executor__capy"), undefined);
});
it("only discovery and audited Capy reads skip review, never batches, mutation, secrets or resume", () => {
	const call = "mcp__executor__call";
	assert.ok(readOnly(name, { operation: "threads.list" }));
	assert.ok(readOnly(call, { calls: { path: "tools.capy.captains.get", input: {} } }));
	for (const operation of [
		"threads.rename",
		"threads.read",
		"messages.send",
		"projects.listEnvironmentVariables",
		"captains.list.unexpected",
	]) {
		assert.ok(!readOnly(name, { operation }));
		assert.ok(!readOnly(call, { calls: { path: `tools.capy.${operation}` } }));
	}
	assert.ok(!readOnly(call, { calls: [{ path: "tools.capy.threads.list" }, { path: "tools.capy.messages.send" }] }));
	assert.ok(!readOnly("mcp__executor__resume", { response: { action: "accept" } }));
});
it("keeps resume bound to requests returned in this conversation and rejects answers to URL approvals", () => {
	const first = new ExecutorReplies(server),
		other = new ExecutorReplies(server);
	const pause = (viaUrl: boolean) =>
		first.result(
			name,
			{},
			{
				content: [],
				structuredContent: {
					status: "approval-required",
					requestId: "pending",
					...(viaUrl ? { approvalUrl: "https://approval.invalid" } : {}),
				},
			},
		);
	const answer = { requestId: "pending", response: { action: "accept" } };
	assert.equal(first.mayResume(answer), false);
	assert.match(text(pause(false)), /Never repeat/);
	assert.equal(first.mayResume(answer), true);
	assert.equal(first.review(answer), undefined);
	const release = first.reserve(answer);
	assert.ok(release);
	assert.equal(first.reserve(answer), undefined);
	assert.equal(first.review(answer)?.status, "approval-required");
	release();
	assert.equal(first.review(answer), undefined);
	assert.equal(first.mayResume({ ...answer, response: { action: "accept", _meta: {} } }), false);
	assert.equal(other.mayResume(answer), false);
	assert.equal(first.mayResume({ requestId: "pending" }), false);
	pause(true);
	assert.equal(first.mayResume(answer), false);
	assert.equal(first.mayResume({ requestId: "pending" }), true);
	first.result(
		"mcp__executor__resume",
		{ requestId: "pending" },
		{ content: [], structuredContent: { status: "completed" } },
	);
	assert.equal(first.mayResume({ requestId: "pending" }), false);
});
it("uses byte-bounded, lossless pages scoped to a turn without re-executing or leaking metadata", () => {
	const ex = new ExecutorReplies(server);
	const raw = { status: "completed", text: "🟢漢字".repeat(4200) };
	let page = text(
		ex.result(
			name,
			{},
			{ _meta: { private: "hidden" }, content: [{ type: "text", text: "alternate" }], structuredContent: raw },
		),
	);
	let result = "",
		key = "";
	for (let i = 0; i < 20; i++) {
		assert.ok(Buffer.byteLength(page) < 8000);
		const line = page.indexOf("\n");
		assert.ok(line > 0);
		result += page.slice(line + 1);
		const next = /key:"([^"]+)",offset:(\d+)/.exec(page.slice(0, line));
		if (!next) break;
		key = next[1];
		assert.equal(new ExecutorReplies(server).page(key, 0), undefined);
		const later = ex.page(key, Number(next[2]));
		assert.equal(later?.name, name);
		page = later!.text;
	}
	assert.equal(result, JSON.stringify(raw));
	const next = new ExecutorReplies(server);
	assert.equal(next.page(key, 0), undefined);
	const error = ex.result(
		name,
		{},
		{ content: [{ type: "text", text: "Connection unavailable" }], isError: true, _meta: { private: "internal" } },
	);
	assert.equal(error.isError, true);
	assert.equal(text(error), "Connection unavailable");
});

it("restores only unexpired interaction metadata, consumes before dispatch, never saves the approval URL or form", async () => {
	const original = new ExecutorReplies(server);
	let saved: import("../../provider/checkpoints.ts").Interaction[] = [];
	original.restore([], async (items) => {
		saved = items;
	});
	original.result(
		name,
		{ operation: "tasks.get" },
		{
			content: [],
			structuredContent: {
				status: "input-required",
				requestId: "a",
				approvalUrl: "https://private.invalid/secret",
				message: "private question",
			},
		},
	);
	await original.flush();
	assert.equal(saved.length, 1);
	assert.doesNotMatch(JSON.stringify(saved), /private|secret/);
	const restarted = new ExecutorReplies(server);
	restarted.restore([...saved, { ...saved[0], requestId: "expired", expires: 0 }], async (items) => {
		saved = items;
	});
	assert.equal(restarted.reserve({ requestId: "expired" }), undefined);
	assert.equal(restarted.reserve({ requestId: "a", response: { action: "accept" } }), undefined);
	const args = { requestId: "a" };
	const release = restarted.reserve(args);
	assert.ok(release);
	assert.ok(await restarted.consume(args));
	release();
	assert.deepEqual(saved, []);
	assert.equal(restarted.reserve(args), undefined);
});

it("lets a script start subagents on Pi models with listed tools, never with Executor or all tools", () => {
	const callable = [{ name: "mcp__renamed__call", thing: server }] as unknown as Tool[];
	const ask = (verb: string, args: object) =>
		scriptRefusal(
			`pi__subagents__tools__${verb}`,
			args as never,
			undefined,
			(thing) => thing === server,
			(provider) => provider !== "orbit",
			callable,
		);
	const model = { provider: "pi", model: "m", thinking: "high" };
	assert.equal(ask("spawn", { model, tools: ["read", "bash"], schema: {} }), undefined);
	assert.equal(ask("spawn", { model, tools: [] }), undefined);
	assert.equal(ask("spawn", { name: "x", model: null }), undefined);
	assert.equal(ask("update", { model: null }), undefined);
	for (const tools of [undefined, null, ["mcp__executor"], ["mcp__executor__call"], ["mcp__renamed"]])
		for (const verb of ["spawn", "update"]) assert.ok(ask(verb, { model, tools }));
	assert.ok(ask("update", { tools: null }));
	assert.ok(ask("update", { tools: ["read"] }));
	const orbit = { ...model, provider: "orbit" };
	assert.equal(ask("spawn", { model: orbit }), undefined);
	assert.equal(ask("update", { model: orbit, tools: null }), undefined);
	assert.ok(ask("spawn", { model: orbit, tools: ["read"] }));
	assert.ok(ask("spawn", { model: orbit, schema: {} }));
});
