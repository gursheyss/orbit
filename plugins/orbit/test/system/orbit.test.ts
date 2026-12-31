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
	Workspace,
	until,
	uuidv7,
	withTicks,
} from "@earendil-works/pi-roam/v1";
import { Project } from "@earendil-works/pi-roam/v1/coding";
import { makeThing, makeWorkspace, Things } from "@earendil-works/pi-roam/v1/server";
import { AgentKind, AgentConversation, SessionWorkspace } from "@earendil-works/pi-roam/v1/sessions";
import { ids, owner, testServer, within, openPage } from "@earendil-works/pi-roam/v1/testing";
import type { ConversationView } from "@earendil-works/pi-roam/v1/web";
import { CodingAgentKind } from "../../contract.ts";
import { AgentStore } from "../../provider/store.ts";

const finished = ({ entries }: ConversationView) =>
	entries.filter((e) => e.kind === "pi.assistant" && !JSON.stringify(e.model).includes('"stopReason":"toolUse"'));

it(
	"Pi workers: profile affinity, messaging, model switches, bridge resume, subagents, titles, images, YOLO, OpenCode and hosted Executor grants and approvals",
	{ timeout: 90_000 },
	async (t) => {
		const plugin = fileURLToPath(new URL("../../", import.meta.url));
		const dir = await mkdtemp(join(plugin, "../../.orbit-test-"));
		t.after(async () => {
			await stop();
			await rm(dir, { recursive: true, force: true });
		});
		let stop: () => Promise<void> = async () => {};
		const copy = join(dir, "candidate");
		await cp(plugin, copy, { recursive: true, filter: (src) => !src.includes("node_modules") });
		for (const dep of ["@agentclientprotocol/sdk", "zod"])
			await cp(join(plugin, "node_modules", dep), join(copy, "node_modules", dep), { recursive: true });
		const folder = join(dir, "project");
		await mkdir(folder);
		const actions = join(dir, "fixture-actions");
		const state = join(copy, "provider/routing.ts");
		await writeFile(state, (await readFile(state, "utf8")).replaceAll("homedir()", JSON.stringify(dir)));
		await writeFile(
			join(copy, "acp/local.ts"),
			`export const localProgram=async (profile:string)=>({file:${JSON.stringify(process.execPath)},args:[${JSON.stringify(join(copy, "test/fixtures/orbit-agent.ts"))},profile,${JSON.stringify(actions)}],env:{}});`,
		);
		const page =
			process.env.ORBIT_BROWSER === "1"
				? await openPage(
						{
							plugins: [copy],
							as: owner,
							viewport: { width: 1150, height: 810, phone: false },
							ownServer: "Orbit preview",
						},
						context,
					)
				: undefined;
		let server = page?.server ?? (await testServer({ plugins: [copy] }, context));
		stop = () => (page ? page.close(context) : server.close(context));
		const me = await owner(server, context);
		const by = { kind: "person", person: me.person } as const;
		const { sessions, workspace, thing, other, root } = await server.host.root(async (ctx) => {
			const things = await ctx.get(Things, {});
			const root = await things.pi({}, ctx);
			const { workspace } = await makeWorkspace(
				things,
				Project,
				{ workspace: root, name: "Orbit", input: { folder: ids.folder(folder) }, by },
				ctx,
			);
			const { thing } = await makeThing(
				things,
				CodingAgentKind,
				{ workspace, name: "Orbit test", input: { agent: "antigravity" }, by },
				ctx,
			);
			const model = { provider: thing, model: ids.model("demo"), thinking: "off" } as const;
			const chats = [];
			for (const name of ["One", "Two"]) {
				const made = await makeWorkspace(things, SessionWorkspace, { workspace, by, name, input: { model } }, ctx);
				chats.push(sessionOf(made.workspace));
			}
			const { thing: other } = await makeThing(
				things,
				CodingAgentKind,
				{ workspace, by, name: "Orbit Claude", input: { agent: "claude" } },
				ctx,
			);
			const named = await makeWorkspace(
				things,
				SessionWorkspace,
				{
					workspace,
					by,
					name: "Session",
					input: { model: { ...model, provider: other }, nameFromFirstMessage: true },
				},
				ctx,
			);
			chats.push(sessionOf(named.workspace));
			return { sessions: chats, workspace, thing, other, root };
		}, context);
		let connection = await server.client(me, context);
		const heard = new Map<number, number>();
		async function check(
			index: number,
			input: string | null = "Verify messages.",
			suffix = "",
			change?: "claude" | "antigravity",
		) {
			return connection.root(async (ctx) => {
				const session = sessions[index];
				const things = await ctx.get(ThingsList, { workspace: session, kind: AgentKind.name, from: "" });
				const [row] = (await until(things.list, (l) => l.rows.length > 0, within("agent", ctx))).rows;
				const agent = await ctx.get(AgentKind.contract, { workspace: session, thing: idOf(AgentKind, row!)! });
				const conversation = (await until(agent.main, (k) => k !== null, within("main", ctx)))!;
				if (change)
					await withTicks(agent, "configure")!.setModel(
						{
							conversation,
							model: {
								provider: change === "claude" ? other : thing,
								model: ids.model("demo"),
								thinking: "off",
							},
						},
						ctx,
					);
				const feed = await ctx.get(AgentConversation, { session, conversation });
				if (input)
					await withTicks(feed, "send")!.submit({ parts: [input], whenBusy: "steer", requestId: uuidv7() }, ctx);
				if (input === "Hold after dispatch" || input === "Executor wait") return;
				const read = withTicks(feed, "read")!;
				const view = await until(
					read.view,
					(v) => !!v && Number(finished(v as ConversationView).at(-1)?.id ?? 0) > (heard.get(index) ?? 0),
					within("output", ctx),
				);
				const entry = finished(view as ConversationView).at(-1)!;
				heard.set(index, Number(entry.id));
				const actual = JSON.stringify(entry.model);
				if (input === "Crash after dispatch" || suffix === "interrupted") {
					assert.match(actual, /ACP outcome unknown|Previous ACP turn interrupted/i);
					return;
				}
				const profile = change ?? ["antigravity", "antigravity2", "claude", "opencode"][index];
				const expected = suffix === "off" ? "Error: disabled (restored)" : `messaging ready${suffix}`;
				assert.ok(actual.includes(`${profile}: ${expected}`), `chat ${index}: ${actual}`);
			}, context);
		}
		async function expectTitle(index: number, name: string) {
			await connection.root(async (ctx) => {
				const here = await ctx.get(Workspace, { workspace: sessions[index] });
				await until(here.info, (v) => v.name === name, within(`title: ${name}`, ctx));
			}, context);
		}
		await check(2, "qwerty");
		await expectTitle(2, "qwerty");
		await check(2, "Title fixture");
		await expectTitle(2, "Understanding maple leaves");
		await check(0, "Title fixture");
		await check(1);
		await check(0, "Contact the other chat.", " / sent");
		await check(1, null, " / received");
		await check(0, "Check other provider.", " / history", "claude");
		await check(0, "Back.", "", "antigravity");
		async function bridge(bridge: "on" | "off") {
			await connection.root(async (ctx) => {
				const provider = await ctx.get(CodingAgentKind.contract, { workspace, thing });
				await withTicks(provider, "configure")!.setBridge({ bridge }, ctx);
				await until(provider.bridge, (v) => v === bridge, within("bridge", ctx));
			}, context);
		}
		await bridge("off");
		await check(0, "No bridge.", "off");
		await bridge("on");
		await check(0, "Check restore.", " / restored");
		await check(0, "Verify subagent.", " / subagent");
		await check(0, "Return a picture.", " / picture");
		const config = join(server.dataDir, "gursh.orbit.json");
		async function permission(mode: string, set = false) {
			await connection.root(async (ctx) => {
				const provider = await ctx.get(CodingAgentKind.contract, { workspace, thing });
				const claude = await ctx.get(CodingAgentKind.contract, { workspace, thing: other });
				if (set) await withTicks(provider, "configure")!.setMode({ mode }, ctx);
				await until(provider.mode, (v) => v === mode, within(`mode: ${mode}`, ctx));
				assert.ok(!claude.modes.value.some((m) => m.value === "orbit-yolo"));
			}, context);
		}
		await permission("default");
		await writeFile(config, JSON.stringify({ dangerouslySkipPermissionsFor: thing }), { mode: 0o600 });
		await permission("orbit-yolo");
		await check(0, "Check permission flag.", " / YOLO / resumed");
		await check(1, "Check permission flag.", " / YOLO / resumed");
		const openCode = await server.host.root(async (ctx) => {
			const things = await ctx.get(Things, {});
			const { thing } = await makeThing(
				things,
				CodingAgentKind,
				{ workspace, by, name: "OpenCode · Orbit", input: { agent: "opencode" } },
				ctx,
			);
			const { workspace: chat } = await makeWorkspace(
				things,
				SessionWorkspace,
				{
					workspace,
					by,
					name: "OpenCode",
					input: { model: { provider: thing, model: ids.model("two/demo"), thinking: "high" } },
				},
				ctx,
			);
			sessions.push(sessionOf(chat));
			return thing;
		}, context);
		await server.host.root(async (ctx) => {
			const store = await ctx.get(AgentStore, {});
			const { setup } = await store.read({ thing }, ctx);
			assert.ok(setup);
			await assert.rejects(store.put({ thing, setup: { ...setup, bridge: "off" }, generation: -1 }, ctx));
			await assert.rejects(store.change({ thing, mode: "default", generation: -1 }, ctx));
			assert.deepEqual((await store.read({ thing }, ctx)).setup, setup);
		}, context);
		await check(3, "Check native options.", " / two/demo / high / build");
		if (page) {
			const b = page.browser;
			await page.open(`/w/${root}/${workspace}/${sessions[0]}?app=pi.coding.app`);
			await b.wait(`document.body.innerText.includes('messaging ready / picture')`);
			await b.wait(
				`(() => { const picture = [...document.querySelectorAll('[data-transcript-activity]')].at(-2); picture?.click(); return !!picture; })()`,
			);
			await b.wait(`document.querySelector('[data-transcript-step="orbit_agent_image"]')`);
			await b.click('[data-transcript-step="orbit_agent_image"] button');
			await b.wait(
				`document.querySelector('[data-transcript-image="loaded"]')?.checkVisibility({visibilityProperty:true,opacityProperty:true})`,
			);
			await b.wait(`document.querySelector('[data-acp-mode="orbit-yolo"]')?.textContent.includes('YOLO')`);
			await b.click("[data-acp-mode]");
			await b.click('[data-acp-mode-choice="default"]');
			await b.wait(`document.querySelector('[data-acp-mode="default"]')`);
			await page.open(`/w/${root}/${workspace}/${sessions[3]}?app=pi.coding.app`);
			await b.wait(`document.querySelector('[data-acp-mode="build"]')?.textContent.includes('build')`);
			await b.click("[data-acp-mode]");
			await b.click('[data-acp-mode-choice="plan"]');
			await b.wait(`document.querySelector('[data-acp-mode="plan"]')`);
			await b.leave();
			assert.deepEqual(b.errors, []);
			assert.deepEqual(server.pageErrors, []);
		}
		await connection.root(async (ctx) => {
			const provider = await ctx.get(CodingAgentKind.contract, { workspace, thing: openCode });
			assert.deepEqual(
				provider.modes.value.map((m) => m.value),
				["build", "plan"],
			);
			if (!page) await withTicks(provider, "configure")!.setMode({ mode: "plan" }, ctx);
			await withTicks(provider, "manage")!.refreshModels({}, ctx);
			assert.equal(provider.mode.value, "plan");
		}, context);
		await check(3, "Check native options.", " / two/demo / high / plan");
		await permission("default", !page);
		await connection.root(async (ctx) => {
			const provider = await ctx.get(CodingAgentKind.contract, { workspace, thing });
			await withTicks(provider, "manage")!.refreshModels({}, ctx);
		}, context);
		await permission("default");
		await check(0, "Check permission flag.", " / normal / resumed");
		await permission("orbit-yolo", true);
		await check(0, "Check permission flag.", " / YOLO / resumed");
		const hosted = await fakeExecutor();
		t.after(hosted.close);
		const serverId = await server.host.root(async (ctx) => {
			const things = await ctx.get(Things, {});
			return (
				await makeThing(
					things,
					McpServerKind,
					{ workspace, by, name: "executor", input: { transport: { kind: "http", url: hosted.url } } },
					ctx,
				)
			).thing;
		}, context);
		await connection.root(async (ctx) => {
			const ref = await ctx.get(McpServerKind.contract, { workspace, thing: serverId });
			await until(withTicks(ref, "read")!.status, (v) => v.kind === "connected", within("fixture MCP ready", ctx));
		}, context);
		async function configurePin(executorServer: string) {
			await writeFile(config, JSON.stringify({ dangerouslySkipPermissionsFor: thing, executorServer }));
			await connection.root(async (ctx) => {
				const ref = await ctx.get(CodingAgentKind.contract, { workspace, thing });
				await until(ref.executorServer, (value) => value === executorServer, within("Executor pin", ctx));
			}, context);
		}
		await configurePin(serverId);
		await check(3, "Executor read", " / confirmed");
		await check(2, "Executor read", " / confirmed");
		await connection.root(async (ctx) => {
			const place = await ctx.get(Workspace, { workspace: sessions[2] });
			await withTicks(place, "hide")!.hideThing({ thing: serverId, shown: false }, ctx);
		}, context);
		await check(2, "Executor read", " / unavailable");
		await check(3, "Verify subagent.", " / subagent");
		async function approve(choice: "once" | "deny" | "wait", revoke = false, resume = false) {
			return connection.root(async (ctx) => {
				const inbox = await ctx.get(RequestInbox, {});
				for (let n = 0; n < 80; n++) {
					const { rows } = await inbox.actionablePage({ limit: 5 }, ctx);
					if (rows.length) {
						const row = rows[0]!;
						const input = JSON.stringify(row.input);
						assert.ok(input.includes(resume ? "tasks.get" : "threads.rename"));
						if (resume) assert.ok(input.includes("accept") && input.includes("Read fixture task?"));
						if (choice === "wait") return row.request;
						if (revoke) await configurePin(uuidv7());
						const card = await ctx.get(Request, { request: row.request });
						await withTicks(card, "respond")!.answer({ answer: { choice } }, ctx);
						return;
					}
					await delay(70);
				}
				assert.fail("Missing approval for Executor");
			}, context);
		}
		await Promise.all([check(0, "Executor write", " / denied"), approve("deny")]);
		assert.deepEqual(hosted.calls, ["captains.list", "captains.list"]);
		await Promise.all([check(0, "Executor write", " / confirmed"), approve("once")]);
		await check(0, "Executor pause", " / paused");
		if (!page) {
			await check(3, "Executor wait");
			const interruptedRequest = await approve("wait");
			assert.ok(interruptedRequest);
			assert.deepEqual(server.errors, []);
			server = await server.restart(context);
			connection = await server.client(me, context);
			await connection.root(async (ctx) => {
				const ref = await ctx.get(McpServerKind.contract, { workspace, thing: serverId });
				await until(withTicks(ref, "read")!.status, (v) => v.kind === "connected", within("reconnected", ctx));
			}, context);
			await check(3, null, "interrupted");
			assert.deepEqual(hosted.calls, ["captains.list", "captains.list", "threads.rename", "tasks.get"]);
			await connection.root(async (ctx) => {
				const inbox = await ctx.get(RequestInbox, {});
				const { rows } = await inbox.actionablePage({ limit: 5 }, ctx);
				if (rows.length) {
					assert.equal(rows.length, 1);
					assert.equal(rows[0].request, interruptedRequest);
					const stale = await ctx.get(Request, { request: interruptedRequest });
					await withTicks(stale, "respond")!.answer({ answer: { choice: "once" } }, ctx);
				}
			}, context);
		}
		await Promise.all([check(0, "Executor resume", " / denied"), approve("deny", false, true)]);
		await Promise.all([check(0, "Executor resume", " / confirmed"), approve("once", false, true)]);
		await check(0, "Executor resume", " / denied");
		await check(1, "Executor wait");
		const parked = await approve("wait");
		assert.ok(parked);
		await connection.root(async (ctx) => {
			const place = await ctx.get(Workspace, { workspace: sessions[1] });
			for (const provider of [openCode, other, thing])
				await withTicks(place, "hide")!.hideThing({ thing: provider, shown: false }, ctx);
		}, context);
		await connection.root(async (ctx) => {
			const things = await ctx.get(ThingsList, { workspace: sessions[1], kind: AgentKind.name, from: "" });
			const [row] = (await until(things.list, (l) => l.rows.length > 0, within("agent", ctx))).rows;
			const agent = await ctx.get(AgentKind.contract, { workspace: sessions[1], thing: idOf(AgentKind, row!)! });
			const conversation = (await until(agent.main, (k) => k !== null, within("main", ctx)))!;
			const feed = await ctx.get(AgentConversation, { session: sessions[1], conversation });
			const ended = await until(
				withTicks(feed, "read")!.view,
				(v) => JSON.stringify(v ?? null).includes('"no_model"'),
				within("Pi reports the missing provider", ctx),
			);
			assert.match(JSON.stringify(ended), /Pi denied or could not complete the Executor call/);
			const inbox = await ctx.get(RequestInbox, {});
			const { rows } = await inbox.actionablePage({ limit: 5 }, ctx);
			assert.ok(!rows.some((item) => item.request === parked), "the refused call's question is withdrawn");
		}, context);
		await Promise.all([check(0, "Executor write", " / denied"), approve("once", true)]);
		await check(0, "Executor read", " / unavailable");
		assert.deepEqual(hosted.calls, ["captains.list", "captains.list", "threads.rename", "tasks.get", "resume"]);
		await writeFile(config, "{broken");
		await permission("default");
		await check(0, "Check permission flag.", " / normal / resumed");
		await expectTitle(0, "One");
		await expectTitle(2, "Understanding maple leaves");
		await rm(config);
		if (!page) {
			await check(3, "Crash after dispatch");
			await check(3, "Check restore.", " / restored");
			await check(3, "Hold after dispatch");
			const expected = "Crash after dispatch\nHold after dispatch\n";
			for (let n = 0; n < 100 && (await readFile(actions, "utf8")) !== expected; n++) await delay(50);
			assert.equal(await readFile(actions, "utf8"), expected);
			assert.deepEqual(server.errors, []);
			server = await server.restart(context);
			connection = await server.client(me, context);
			await check(3, null, "interrupted");
			await check(3, "Check restore.", " / restored");
			assert.equal(await readFile(actions, "utf8"), expected);
		}
		assert.deepEqual(server.errors, []);
	},
);
