import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { it } from "node:test";
import { sessionRequest } from "../../acp/chat-client.ts";
import { commandOf, machinePipe } from "../../acp/machine.ts";
import type { AgentName } from "../../acp/types.ts";
import { MANUAL, modeOf, permissionView, YOLO } from "../../provider/permissions.ts";
import { sessionScope } from "../../provider/worker.ts";
import { ALLOW_ALL, remoteMode, NEVER_ASK } from "../../provider/contract.ts";

it("keeps unrelated variables out of the agent even when the machine merges environments", () => {
	const program = {
		file: process.execPath,
		args: [
			"-e",
			`console.log(JSON.stringify([process.env.EXTRA,process.env.ANTHROPIC_AUTH_TOKEN?.length===12,process.argv[1]]))`,
			"a path with spaces",
		],
		env: { ANTHROPIC_AUTH_TOKEN: "mock-private" },
	};
	const [file, ...args] = commandOf(program);
	assert.ok(!args.join("").includes("mock-private"));
	const out = execFileSync(file, args, { env: { EXTRA: "unrelated", ...program.env }, encoding: "utf8" });
	assert.deepEqual(JSON.parse(out), [null, true, "a path with spaces"]);
});

it("never forwards the server environment or falls back when the machine is unavailable", async () => {
	let attempts = 0;
	const program = { file: process.execPath, args: [], env: {} };
	await assert.rejects(
		machinePipe(program, async (opts) => {
			attempts++;
			assert.deepEqual(opts.env, {});
			assert.deepEqual(opts.argv, commandOf(program));
			throw new Error("Offline");
		}),
		/Offline/,
	);
	assert.equal(attempts, 1);
});

it("binds the agent session to its provider and machine as well as its folder", () => {
	const at = { machine: "one", folder: "/project" };
	const id = sessionScope("agent", at);
	assert.equal(sessionScope("agent", { ...at }), id);
	assert.notEqual(sessionScope("agent", { ...at, machine: "two" }), id);
	assert.notEqual(sessionScope("agent", { ...at, folder: "/other" }), id);
	assert.notEqual(sessionScope("other", at), id);
});

it("rejects stored blanket grants, preserves chosen modes and resets missing choices", () => {
	for (const [agent, fallback] of [
		["claude", "default"],
		["antigravity", "default"],
		["codex", "read-only"],
		["opencode", "build"],
	] as const) {
		const modes = [...NEVER_ASK, fallback, "plan"].map((value) => ({ value, name: value }));
		for (const mode of [...NEVER_ASK, "gone"]) assert.equal(modeOf({ agent, mode, modes }), fallback);
		assert.equal(modeOf({ agent, mode: "plan", modes }), "plan");
		assert.equal(remoteMode(agent, ALLOW_ALL), fallback);
		assert.equal(remoteMode(agent, "plan"), "plan");
	}
});

it("disables Claude bypass at startup and gives other adapters no Claude configuration", () => {
	assert.deepEqual(sessionRequest("/project", "claude"), {
		cwd: "/project",
		mcpServers: [],
		_meta: { claudeCode: { options: { allowDangerouslySkipPermissions: false } } },
		configOptions: [{ configId: "mode", value: "default" }],
	});
	for (const agent of ["codex", "antigravity", "opencode"] as const)
		assert.deepEqual(sessionRequest("/project", agent), { cwd: "/project", mcpServers: [] });
});

it("requires the exact local Antigravity provider, a real default and an eligible saved mode for YOLO", () => {
	const modes = ["default", "plan", YOLO, MANUAL, ...NEVER_ASK].map((value) => ({ value, name: value }));
	const view = (agent: AgentName, mode: string, opted?: string) =>
		permissionView({ agent, mode, modes }, "target", opted);
	for (const opted of [undefined, "", "other", "*"]) {
		const normal = view("antigravity", "default", opted);
		assert.equal(normal.yolo, false);
		assert.deepEqual(
			normal.modes.map((choice) => choice.value),
			["default", "plan"],
		);
	}
	for (const other of ["claude", "antigravity2", "codex", "opencode"] as const) {
		assert.equal(view(other, "default", "target").yolo, false);
		assert.equal(
			view(other, "default", "target").modes.some((choice) => choice.value === YOLO),
			false,
		);
	}
	for (const mode of ["plan", "unknown", "", MANUAL, YOLO, ...NEVER_ASK])
		assert.equal(view("antigravity", mode, "target").yolo, false);
	assert.equal(view("antigravity", "default", "target").mode, YOLO);
	assert.equal(view("antigravity", MANUAL, "target").mode, "default");
	assert.equal(view("antigravity", "plan", "target").mode, "plan");
	assert.equal(permissionView({ agent: "antigravity", mode: "default", modes: [] }, "target", "target").yolo, false);
});
