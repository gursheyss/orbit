import { it } from "node:test";
import assert from "node:assert/strict";
import { cp, mkdtemp, writeFile, readFile, rm, mkdir } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { join } from "node:path";
import {
	BACKGROUND_CONTEXT as context,
	idOf,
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

it(
	"Pi workers: profile affinity, messaging, model switches, bridge resume, subagents, titles, images, YOLO and OpenCode variants",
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
		const state = join(copy, "provider/routing.ts");
		await writeFile(state, (await readFile(state, "utf8")).replaceAll("homedir()", JSON.stringify(dir)));
		await writeFile(
			join(copy, "acp/local.ts"),
			`export const localProgram=async (profile:string)=>({file:${JSON.stringify(process.execPath)},args:[${JSON.stringify(join(copy, "test/fixtures/orbit-agent.ts"))},profile],env:{}});`,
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
		const server = page?.server ?? (await testServer({ plugins: [copy] }, context));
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
		const connection = await server.client(me, context);
		async function check(
			index: number,
			turn: number,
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
				const read = withTicks(feed, "read")!;
				const view = await until(
					read.view,
					(v) => !!v && (v as ConversationView).entries.filter((e) => e.kind === "pi.assistant").length >= turn,
					within("output", ctx),
				);
				const entry = (view as ConversationView).entries.filter((e) => e.kind === "pi.assistant").at(-1);
				const actual = JSON.stringify(entry?.model);
				const profile = change ?? ["antigravity", "antigravity2", "claude", "opencode"][index];
				const expected = suffix === "off" ? "Error: disabled (restored)" : `messaging ready${suffix}`;
				assert.ok(actual?.includes(`${profile}: ${expected}`), actual?.slice(0, 900));
			}, context);
		}
		async function expectTitle(index: number, name: string) {
			await connection.root(async (ctx) => {
				const here = await ctx.get(Workspace, { workspace: sessions[index] });
				await until(here.info, (v) => v.name === name, within(`title: ${name}`, ctx));
			}, context);
		}
		await check(2, 1, "qwerty");
		await expectTitle(2, "qwerty");
		await check(2, 2, "Title fixture");
		await expectTitle(2, "Understanding maple leaves");
		await check(0, 1, "Title fixture");
		await check(1, 1);
		await check(0, 2, "Contact the other chat.", " / sent");
		await check(1, 2, null, " / received");
		await check(0, 3, "Check other provider.", " / history", "claude");
		await check(0, 4, "Back.", "", "antigravity");
		async function bridge(bridge: "on" | "off") {
			await connection.root(async (ctx) => {
				const provider = await ctx.get(CodingAgentKind.contract, { workspace, thing });
				await withTicks(provider, "configure")!.setBridge({ bridge }, ctx);
				await until(provider.bridge, (v) => v === bridge, within("bridge", ctx));
			}, context);
		}
		await bridge("off");
		await check(0, 5, "No bridge.", "off");
		await bridge("on");
		await check(0, 6, "Check restore.", " / restored");
		await check(0, 7, "Verify subagent.", " / subagent");
		await check(0, 9, "Return a picture.", " / picture");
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
		await check(0, 10, "Check permission flag.", " / YOLO / resumed");
		await check(1, 3, "Check permission flag.", " / YOLO / resumed");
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
		await check(3, 1, "Check native options.", " / two/demo / high / build");
		if (page) {
			const b = page.browser;
			await page.open(`/w/${root}/${workspace}/${sessions[0]}?app=pi.coding.app`);
			await b.wait(`document.body.innerText.includes('messaging ready / picture')`);
			await b.click("[data-transcript-activity]");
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
		await check(3, 2, "Check native options.", " / two/demo / high / plan");
		await permission("default", !page);
		await connection.root(async (ctx) => {
			const provider = await ctx.get(CodingAgentKind.contract, { workspace, thing });
			await withTicks(provider, "manage")!.refreshModels({}, ctx);
		}, context);
		await permission("default");
		await check(0, 11, "Check permission flag.", " / normal / resumed");
		await permission("orbit-yolo", true);
		await check(0, 12, "Check permission flag.", " / YOLO / resumed");
		await writeFile(config, "{broken");
		await permission("default");
		await check(0, 13, "Check permission flag.", " / normal / resumed");
		await expectTitle(0, "One");
		await expectTitle(2, "Understanding maple leaves");
		await rm(config);
		assert.deepEqual(server.errors, []);
	},
);
