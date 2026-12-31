import assert from "node:assert/strict";
import { tmpdir } from "node:os";
import { it } from "node:test";
import { fileURLToPath } from "node:url";
import { AgentChat, type Pipe } from "../../acp/chat-client.ts";
import { pipeTo } from "../../acp/process-pipe.ts";

const folder = tmpdir();
function open(mode: string) {
	const file = fileURLToPath(new URL("../fixtures/restore-agent.ts", import.meta.url));
	return pipeTo(process.execPath, [file, mode], { cwd: folder, env: {} });
}

it("keeps the provider cursor on load without exposing replay", async (t) => {
	const titles: string[] = [];
	const chat = new AgentChat({
		agent: "claude",
		folder,
		resume: "saved",
		open: async () => open("load"),
		title: (name) => titles.push(name),
	});
	t.after(() => chat.close());
	chat.heard = 42;
	assert.equal(await chat.start(), true);
	assert.equal(chat.heard, 42);
	assert.deepEqual(titles, ["Restored title"]);
	await chat.choose({ model: "demo", mode: "default", effort: undefined });
	chat.prompt([{ type: "text", text: "hello" }]);
	assert.deepEqual(await chat.next(), { kind: "text", text: "live:saved" });
	assert.deepEqual(titles, ["Restored title", "Live title"]);
	assert.equal((await chat.next())?.kind, "end");
});

it("resets the provider cursor for a new session after failed resume", async (t) => {
	const titles: string[] = [];
	const chat = new AgentChat({
		agent: "claude",
		folder,
		resume: "saved",
		open: async () => open("resume"),
		title: (name) => titles.push(name),
	});
	t.after(() => chat.close());
	chat.heard = 42;
	assert.equal(await chat.start(), false);
	assert.equal(chat.heard, 0);
	assert.equal(chat.session, "fresh");
	assert.deepEqual(titles, []);
});

it("closes a late pipe without disturbing its replacement", async (t) => {
	const late = Promise.withResolvers<Pipe>();
	let first = true;
	const chat = new AgentChat({
		agent: "claude",
		folder,
		open: async () => {
			if (first) return late.promise;
			return open("none");
		},
	});
	t.after(() => chat.close());
	const pending = chat.start();
	chat.close();
	first = false;
	await chat.start();
	const pipe = open("none");
	t.after(() => pipe.close());
	late.resolve(pipe);
	await assert.rejects(pending, /closed/);
	await pipe.ended;
	await chat.choose({ model: "demo", mode: "default", effort: undefined });
	chat.prompt([{ type: "text", text: "hello" }]);
	assert.deepEqual(await chat.next(), { kind: "text", text: "live:fresh" });
	assert.equal((await chat.next())?.kind, "end");
});

it("reaps an agent that closes its protocol output but keeps running", { timeout: 5000 }, async (t) => {
	const pipe = pipeTo(process.execPath, ["-e", 'require("node:fs").closeSync(1); setInterval(()=>{},1000)'], {
		cwd: folder,
		env: {},
	});
	t.after(() => pipe.close());
	assert.equal((await pipe.output.getReader().read()).done, true);
	await pipe.ended;
	assert.equal(pipe.stderr(), "");
});

it(
	"cleans up the adapter child when its parent exits",
	{ skip: process.platform === "win32", timeout: 5000 },
	async (t) => {
		const program = `const child=require('node:child_process').spawn(process.execPath,['-e','setTimeout(()=>{},4000)'],{stdio:'ignore'});child.unref();process.stdout.write(String(child.pid))`;
		const pipe = pipeTo(process.execPath, ["-e", program], { cwd: folder, env: {} });
		t.after(() => pipe.close());
		const pid = Number(new TextDecoder().decode((await pipe.output.getReader().read()).value));
		assert.ok(Number.isInteger(pid) && pid > 1);
		await pipe.ended;
		for (let n = 0; n < 100; n++) {
			try {
				process.kill(pid, 0);
			} catch (error) {
				assert.ok(error instanceof Error && "code" in error && error.code === "ESRCH");
				return;
			}
			await new Promise((resolve) => setTimeout(resolve, 10));
		}
		assert.fail("child still running after the adapter exited");
	},
);

it("does not relay private URLs or credential-shaped diagnostics to the transcript", async () => {
	const { wordsOf } = await import("../../acp/protocol-parse.ts");
	for (const line of [
		"go to https://login.invalid/authorize?state=sample",
		"Authorization: Bearer example",
		"api_key=sample",
		"[200 characters omitted] example",
	]) {
		assert.match(wordsOf(new Error("closed"), line), /diagnostic hidden/);
	}
	assert.match(wordsOf(new Error("Basic example"), ""), /diagnostic hidden/);
	assert.equal(wordsOf(new Error("closed"), "missing CLI"), "The agent ended: missing CLI");
});

it("reasserts the requested permission before another prompt after a mode-only event", async (t) => {
	const file = fileURLToPath(new URL("../fixtures/fake-agent.ts", import.meta.url));
	const chat = new AgentChat({
		folder,
		agent: "claude",
		open: async () => pipeTo(process.execPath, [file, "default"], { cwd: folder, env: {} }),
	});
	t.after(() => chat.close());
	await chat.start();
	const choice = { model: "a", mode: "default", effort: undefined };
	await chat.choose(choice);
	chat.prompt([{ type: "text", text: "change mode" }]);
	assert.equal((await chat.next())?.kind, "end");
	assert.throws(() => chat.prompt([{ type: "text", text: "mode" }]), /permission mode/);
	await chat.choose(choice);
	chat.prompt([{ type: "text", text: "mode" }]);
	assert.deepEqual(await chat.next(), { kind: "text", text: "default" });
	assert.equal((await chat.next())?.kind, "end");
});
