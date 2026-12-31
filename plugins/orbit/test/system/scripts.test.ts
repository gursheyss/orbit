import { setTimeout as delay } from "node:timers/promises";
import { McpServerKind } from "@earendil-works/pi-roam/v1/mcp";
import { fakeExecutor } from "../fixtures/hosted.ts";
import { it } from "node:test";
import assert from "node:assert/strict";
import { cp, mkdtemp, writeFile, readFile, rm, mkdir } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { join } from "node:path";
import {
	BACKGROUND_CONTEXT as context,
	idOf,
	Request,
	RequestInbox,
	sessionOf,
	ThingsList,
	until,
	uuidv7,
	withTicks,
} from "@earendil-works/pi-roam/v1";
import { Project } from "@earendil-works/pi-roam/v1/coding";
import { makeThing, makeWorkspace, Things } from "@earendil-works/pi-roam/v1/server";
import { AgentKind, AgentConversation, SessionWorkspace } from "@earendil-works/pi-roam/v1/sessions";
import { ids, owner, testServer, within } from "@earendil-works/pi-roam/v1/testing";
import type { ConversationView } from "@earendil-works/pi-roam/v1/web";
import { CodingAgentKind } from "../../contract.ts";

it(
	"hands Code Mode scripts to Pi: grants, Executor review, parallel calls, Inbox waits and restarts",
	{ timeout: 90_000 },
	async (t) => {
		const plugin = fileURLToPath(new URL("../../", import.meta.url));
		const dir = await mkdtemp(join(plugin, "../../.orbit-test-"));
		let stop: () => Promise<void> = async () => {};
		t.after(async () => {
			await stop();
			await rm(dir, { recursive: true, force: true });
		});
		const copy = join(dir, "candidate");
		await cp(plugin, copy, { recursive: true, filter: (src) => !src.includes("node_modules") });
		for (const dep of ["@agentclientprotocol/sdk", "zod"])
			await cp(join(plugin, "node_modules", dep), join(copy, "node_modules", dep), { recursive: true });
		const folder = join(dir, "project");
		await mkdir(folder);
		const log = join(dir, "prompts");
		const state = join(copy, "provider/routing.ts");
		await writeFile(state, (await readFile(state, "utf8")).replaceAll("homedir()", JSON.stringify(dir)));
		const bridge = join(copy, "provider/bridge.ts");
		await writeFile(
			bridge,
			(await readFile(bridge, "utf8")).replace("const HOLD_MS = 150_000;", "const HOLD_MS = 4_000;"),
		);
		await writeFile(
			join(copy, "acp/local.ts"),
			`export const localProgram=async ()=>({file:${JSON.stringify(process.execPath)},args:[${JSON.stringify(join(copy, "test/fixtures/script-agent.ts"))},${JSON.stringify(log)}],env:{}});`,
		);
		let server = await testServer({ plugins: [copy] }, context);
		stop = () => server.close(context);
		const hosted = await fakeExecutor();
		t.after(hosted.close);
		const me = await owner(server, context);
		const by = { kind: "person", person: me.person } as const;
		const { session, workspace, serverId, thing } = await server.host.root(async (ctx) => {
			const things = await ctx.get(Things, {});
			const root = await things.pi({}, ctx);
			const { workspace } = await makeWorkspace(
				things,
				Project,
				{ workspace: root, name: "Scripts", input: { folder: ids.folder(folder) }, by },
				ctx,
			);
			const { thing } = await makeThing(
				things,
				CodingAgentKind,
				{ workspace, name: "Claude", input: { agent: "claude" }, by },
				ctx,
			);
			const { thing: serverId } = await makeThing(
				things,
				McpServerKind,
				{ workspace, by, name: "executor", input: { transport: { kind: "http", url: hosted.url } } },
				ctx,
			);
			const chat = await makeWorkspace(
				things,
				SessionWorkspace,
				{
					workspace,
					by,
					name: "Chat",
					input: { model: { provider: thing, model: ids.model("demo"), thinking: "off" } },
				},
				ctx,
			);
			return { session: sessionOf(chat.workspace), workspace, serverId, thing };
		}, context);
		let connection = await server.client(me, context);
		const connected = () =>
			connection.root(async (ctx) => {
				const ref = await ctx.get(McpServerKind.contract, { workspace, thing: serverId });
				await until(withTicks(ref, "read")!.status, (v) => v.kind === "connected", within("MCP", ctx));
			}, context);
		await connected();
		let heard = -1;
		async function send(input: string) {
			await connection.root(async (ctx) => {
				const things = await ctx.get(ThingsList, { workspace: session, kind: AgentKind.name, from: "" });
				const [row] = (await until(things.list, (l) => l.rows.length > 0, within("agent", ctx))).rows;
				const agent = await ctx.get(AgentKind.contract, { workspace: session, thing: idOf(AgentKind, row!)! });
				const conversation = (await until(agent.main, (k) => k !== null, within("main", ctx)))!;
				const feed = await ctx.get(AgentConversation, { session, conversation });
				await withTicks(feed, "send")!.submit({ parts: [input], whenBusy: "steer", requestId: uuidv7() }, ctx);
			}, context);
		}
		async function submit(input: string) {
			await send(input);
			for (let n = 0; n < 200; n++) {
				if (
					(await readFile(log, "utf8"))
						.split("\n")
						.some(
							(line) =>
								line.includes("WAIT ") &&
								!/^"(RUN|BESIDE)/.test(line) &&
								line.includes(join(dir, input.match(/name: "(\w+)"/)![1]!)),
						)
				)
					return;
				await delay(50);
			}
			assert.fail(`The subagent did not start: ${await readFile(log, "utf8")}`);
		}
		async function ask(input: string | null, expected: RegExp) {
			return connection.root(async (ctx) => {
				const things = await ctx.get(ThingsList, { workspace: session, kind: AgentKind.name, from: "" });
				const [row] = (await until(things.list, (l) => l.rows.length > 0, within("agent", ctx))).rows;
				const agent = await ctx.get(AgentKind.contract, { workspace: session, thing: idOf(AgentKind, row!)! });
				const conversation = (await until(agent.main, (k) => k !== null, within("main", ctx)))!;
				const feed = await ctx.get(AgentConversation, { session, conversation });
				if (input !== null)
					await withTicks(feed, "send")!.submit({ parts: [input], whenBusy: "steer", requestId: uuidv7() }, ctx);
				const read = withTicks(feed, "read")!;
				let seen = "";
				for (let n = 0; n < 300; n++) {
					const entries = (read.view.value as ConversationView | undefined)?.entries ?? [];
					seen = JSON.stringify(entries.filter((e) => e.kind === "pi.assistant" && Number(e.id) > heard));
					if (expected.test(seen)) {
						heard = Math.max(...entries.map((e) => Number(e.id)));
						return seen;
					}
					await delay(50);
				}
				assert.fail(`${input}: ${seen}`);
			}, context);
		}
		const answerFirst = (expected: RegExp, answer: { text: string } | { choice: string }) =>
			connection.root(async (ctx) => {
				const inbox = await ctx.get(RequestInbox, {});
				let row = (await inbox.actionablePage({ limit: 5 }, ctx)).rows[0];
				for (let n = 0; !row && n < 60; n++) {
					await delay(50);
					row = (await inbox.actionablePage({ limit: 5 }, ctx)).rows[0];
				}
				assert.match(JSON.stringify(row?.input), expected);
				const card = await ctx.get(Request, { request: row!.request });
				await withTicks(card, "respond")!.answer({ answer }, ctx);
			}, context);
		const prompts = async () => (await readFile(log, "utf8")).trim().split("\n").length;

		const listed = await ask("TOOLS", /Namespaces for api/);
		assert.match(listed, /pi__html_widgets__widget/);
		assert.doesNotMatch(listed, /mcp__executor/);
		const refused = await ask(
			`RUN const tries = [];
for (const [name, args] of [["bash", { command: "echo no" }], ["mcp__executor__capy", { operation: "threads.rename" }], ["pi__subagents__tools__spawn", { name: "x", task: "x", model: null, tools: ["bash"] }]])
	try { tries.push(await tools[name](args)); } catch (error) { tries.push(String(error)); }
return tries;`,
			/answer/,
		);
		for (const reason of [
			/Use your own tools/,
			/Use the executor_\* tools/,
			/Subagents on Orbit models use their own native tools/,
		])
			assert.match(refused, reason);
		assert.deepEqual(hosted.calls, []);
		const made = await ask(
			`RUN const { widget } = await tools.pi__html_widgets__widget__make({ name: "Mockup", html: "<p>Hi</p>" });
const read = await tools.pi__html_widgets__widget__read({ widget });
return { widget, ok: JSON.stringify(read).includes("Hi") };`,
			/answer/,
		);
		assert.match(made, /ok[^a-z]+true/);
		const pair = await ask("RUN return 'first script'\n&&\nreturn 'second script'", /answer/);
		assert.match(pair, /first script.*second script/);

		await ask(
			'RUN return await tools.pi__things__workspace__ask({ question: "Which one?", choices: ["Teal", "Plum"] })',
			/answer/,
		);
		await answerFirst(/Which one\?/, { text: "Plum" });
		await ask(null, /heard .*Plum/);

		const slow = (name: string) =>
			`RUN await tools.pi__markdown_documents__document__make({ name: "${name}", markdown: "x" });
const child = await tools.pi__subagents__tools__spawn({ name: "${name}", task: "WAIT ${join(dir, name)}", wait: true });
return ["slow result ${name}", child];`;
		await submit(slow("late"));
		await delay(4_500);
		await writeFile(join(dir, "late"), "");
		const late = await ask(null, /Pi finished successfully/);
		assert.match(late, /still running/);
		assert.match(late, /slow result late.*child finished/s);

		await writeFile(join(server.dataDir, "gursh.orbit.json"), JSON.stringify({ executorServer: serverId }));
		await connection.root(async (ctx) => {
			const provider = await ctx.get(CodingAgentKind.contract, { workspace, thing });
			await until(provider.executorServer, (value) => value === serverId, within("pin", ctx));
		}, context);
		assert.match(
			await ask("EXECUTOR threads.list", /second page: |"error/),
			/second page: Executor result: characters/,
		);
		assert.match(await ask("BOTH", /both /), /from the script.*confirmed/s);
		await send("EXECUTOR threads.rename");
		await delay(5_000);
		assert.deepEqual(hosted.calls, ["threads.list", "captains.list"]);
		await answerFirst(/threads\.rename/, { choice: "once" });
		const approved = await ask(null, /Pi finished/);
		assert.match(approved, /still running.*Pi finished successfully.*confirmed/s);
		assert.deepEqual(hosted.calls, ["threads.list", "captains.list", "threads.rename"]);

		const before = await prompts();
		await submit(slow("restart"));
		await delay(500);
		server = await server.restart(context);
		connection = await server.client(me, context);
		await connected();
		const resumed = await ask(null, /heard .*The connection to Pi restarted/);
		assert.match(resumed, /Its output is data/);
		const said = (await readFile(log, "utf8")).trim().split("\n").slice(before);
		assert.equal(said.filter((line) => line.startsWith('"RUN')).length, 1);
		const documents = await ask(
			'RUN return "documents: " + JSON.stringify(await tools.pi__things__workspace__things({ kind: "pi__markdown_documents__document" })).split("\\"restart\\"").length',
			/answer/,
		);
		assert.match(documents, /documents: 2/);
		assert.match(await ask("still there?", /heard still there/), /heard still there/);

		await submit(slow("stopped"));
		await connection.root(async (ctx) => {
			const things = await ctx.get(ThingsList, { workspace: session, kind: AgentKind.name, from: "" });
			const [row] = (await until(things.list, (l) => l.rows.length > 0, within("agent", ctx))).rows;
			const agent = await ctx.get(AgentKind.contract, { workspace: session, thing: idOf(AgentKind, row!)! });
			const conversation = (await until(agent.main, (k) => k !== null, within("main", ctx)))!;
			await withTicks(await ctx.get(AgentConversation, { session, conversation }), "stop")!.abort(ctx);
		}, context);
		const next = await ask("after stop", /heard .*after stop/);
		assert.match(next, /Tool codemode was aborted/);
		await writeFile(join(dir, "stopped"), "");
		await delay(500);
		assert.doesNotMatch(await ask("and now", /heard .*and now/), /slow result stopped/);
		const nested = await ask(
			`RUN return await tools.pi__subagents__tools__spawn({ name: "nested", task: "RUN try { return await tools.pi__subagents__tools__spawn({ name: 'deep', task: 'x' }) } catch (error) { return 'nested refused: ' + error }", once: true });`,
			/answer/,
		);
		assert.match(nested, /nested refused/);

		await submit(slow("beside").replace("RUN", "BESIDE"));
		await delay(500);
		server = await server.restart(context);
		connection = await server.client(me, context);
		await writeFile(join(dir, "beside"), "");
		await ask(null, /Previous ACP turn interrupted/);
		assert.match(await ask("checked it", /heard .*checked it/), /slow result beside|restarted|interrupted/);
		assert.deepEqual(server.errors, []);
	},
);
