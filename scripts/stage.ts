import { BACKGROUND_CONTEXT as context, until, withTicks } from "@earendil-works/pi-roam/v1";
import { makeThing, Things } from "@earendil-works/pi-roam/v1/server";
import { owner, testServer, within } from "@earendil-works/pi-roam/v1/testing";
import { fileURLToPath } from "node:url";
import { CodingAgentKind } from "../plugins/orbit/contract.ts";

const folder = fileURLToPath(new URL("../plugins/orbit/", import.meta.url));
const server = await testServer(
	{ plugins: [folder, ...process.argv.slice(2).filter((arg) => arg !== "--opencode")] },
	context,
);
try {
	const person = await owner(server, context);
	const by = { kind: "person", person: person.person } as const;
	const client = await server.client(person, context);
	const agents = ["antigravity" as const, "claude" as const];
	for (const agent of process.argv.includes("--opencode") ? [...agents, "opencode" as const] : agents) {
		const params = await server.host.root(async (ctx) => {
			const things = await ctx.get(Things, {});
			const workspace = await things.pi({}, ctx);
			const { thing } = await makeThing(
				things,
				CodingAgentKind,
				{ workspace, by, name: `Orbit stage ${agent}`, input: { agent } },
				ctx,
			);
			return { workspace, thing };
		}, context);
		await client.root(async (ctx) => {
			const provider = await ctx.get(CodingAgentKind.contract, params);
			const profiles = await until(provider.profiles, (rows) => rows.length > 0, within("catalog", ctx));
			const configure = withTicks(provider, "configure");
			if (!configure) throw new Error("settings unavailable");
			await configure.setBridge({ bridge: "off" }, ctx);
			await until(provider.bridge, (v) => v === "off", within("off", ctx));
			await configure.setBridge({ bridge: "on" }, ctx);
			if (agent === "antigravity") {
				await configure.setBalance({ balance: "second" }, ctx);
				await until(provider.balance, (v) => v === "second", within("manual pin", ctx));
				await configure.setBalance({ balance: "auto" }, ctx);
			}
			console.log("Temporary Pi:", agent, profiles.join("; "), "· settings OK");
		}, context);
	}
	if (server.errors.length) throw new Error(`Pi reported ${server.errors.length} errors`);
} finally {
	await server.close(context);
}
