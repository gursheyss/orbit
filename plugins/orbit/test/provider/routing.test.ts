import assert from "node:assert/strict";
import { hash } from "node:crypto";
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { it } from "node:test";
import { fileURLToPath } from "node:url";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/pi-roam/v1";
import { testServer } from "@earendil-works/pi-roam/v1/testing";
import { Routes, legacyRoutes } from "../../provider/routing.ts";
import { profiles, nativeSettings, pinOf } from "../../provider/permissions.ts";

const key = (value: string) => hash("sha256", value);
function seed(file: string) {
	using db = new DatabaseSync(file);
	db.exec(
		"CREATE TABLE assignments (id INTEGER PRIMARY KEY,scope TEXT NOT NULL UNIQUE,profile TEXT NOT NULL,rotated INTEGER NOT NULL) STRICT",
	);
	const put = db.prepare("INSERT INTO assignments(scope,profile,rotated) VALUES (?,?,?)");
	put.run(key("balanced"), "first", 1);
	put.run(key("pinned"), "second", 0);
}
it("does not create or replace a missing or damaged legacy store", async (t) => {
	const home = await mkdtemp(join(tmpdir(), "orbit-import-"));
	t.after(() => rm(home, { recursive: true, force: true }));
	const path = join(home, "routing.sqlite");
	assert.deepEqual(legacyRoutes(path).slots, []);
	await assert.rejects(readFile(path), { code: "ENOENT" });
	await writeFile(path, "corrupt");
	assert.throws(() => legacyRoutes(path));
	assert.equal(await readFile(path, "utf8"), "corrupt");
});
it("reads old pins without changing the store or advancing rotation for a forced profile", async (t) => {
	const home = await mkdtemp(join(tmpdir(), "orbit-import-"));
	t.after(() => rm(home, { recursive: true, force: true }));
	const path = join(home, "routing.sqlite");
	seed(path);
	const before = await readFile(path);
	assert.deepEqual(legacyRoutes(path), {
		cursor: { id: "global", next: "second", first: 1, second: 1 },
		slots: [
			{ scope: key("balanced"), profile: "first" },
			{ scope: key("pinned"), profile: "second" },
		],
	});
	assert.deepEqual(await readFile(path), before);
	{
		using db = new DatabaseSync(path);
		db.exec("UPDATE assignments SET profile='invalid' WHERE id=2");
	}
	assert.throws(() => legacyRoutes(path), /Invalid Orbit assignment/);
});
it("defaults to both profiles and no Executor connection; malformed, stale and ambiguous pins stay off", () => {
	assert.deepEqual(profiles({}), ["first", "second"]);
	assert.deepEqual(profiles({ antigravity: { enabled: [] } }), []);
	const file = (value: unknown, kept = false, problems: unknown[] = []) =>
		({
			layers: { admin: { kind: "absent" }, pi: { kind: "read", sources: [{ kept }], value } },
			problems,
		}) as unknown as Parameters<typeof nativeSettings>[0];
	const executorServer = "12345678-1111-4222-8888-111111111111";
	assert.equal(pinOf(file({ executorServer })), executorServer);
	for (const bad of [
		file({}),
		file({ executorServer: "executor" }),
		file({ executorServer }, true),
		file({ executorServer }, false, [{}]),
	])
		assert.equal(pinOf(bad), "");
});
it(
	"imports once into a real Pi, serializes concurrent assignments and retains the cursor on restart",
	{ timeout: 60000 },
	async (t) => {
		const plugin = fileURLToPath(new URL("../../", import.meta.url));
		const home = await mkdtemp(join(plugin, "../../.orbit-test-"));
		const copy = join(home, "candidate");
		let stop = async () => {};
		t.after(async () => {
			await stop();
			await rm(home, { recursive: true, force: true });
		});
		await cp(plugin, copy, { recursive: true, filter: (src) => !src.includes("node_modules") });
		for (const dep of ["@agentclientprotocol/sdk", "zod"])
			await cp(join(plugin, "node_modules", dep), join(copy, "node_modules", dep), { recursive: true });
		const state = join(copy, "provider/routing.ts");
		await writeFile(state, (await readFile(state, "utf8")).replaceAll("homedir()", JSON.stringify(home)));
		const folder = join(home, ".local/state/pi/orbit");
		await mkdir(folder, { recursive: true });
		const legacy = join(folder, "routing.sqlite");
		seed(legacy);
		let server = await testServer({ plugins: [copy] }, context);
		stop = () => server.close(context);
		const assign = (name: string, balance: "auto" | "first" | "second" = "auto") =>
			server.host.root(
				async (ctx) => (await ctx.get(Routes, {})).assign({ scope: key(name), balance }, ctx),
				context,
			);
		const counts = () => server.host.root(async (ctx) => (await ctx.get(Routes, {})).counts({}, ctx), context);
		assert.equal(await assign("balanced", "second"), "first");
		assert.equal(await assign("pinned", "first"), "second");
		assert.equal(await assign("one"), "second");
		assert.equal(await assign("two", "first"), "first");
		const names = Array.from({ length: 50 }, (_, i) => String(i));
		const results = await Promise.all([...names, ...names].map((n) => assign(n)));
		assert.deepEqual(results.slice(0, 50), results.slice(50));
		assert.deepEqual(await counts(), { first: 27, second: 27 });
		await writeFile(legacy, "no second import");
		const config = join(server.dataDir, "gursh.orbit.json");
		async function configure(enabled: string[]) {
			await writeFile(config, JSON.stringify({ antigravity: { enabled } }));
			server = await server.restart(context);
		}
		await configure(["second"]);
		await assert.rejects(assign("blocked", "first"), /disabled/);
		assert.equal(await assign("balanced"), "first");
		await configure([]);
		await assert.rejects(assign("blocked"), /No Antigravity/);
		await configure(["first", "second"]);
		assert.equal(await assign("pinned"), "second");
		assert.equal(await assign("new"), "first");
		assert.deepEqual(await counts(), { first: 28, second: 27 });
		assert.deepEqual(server.errors, []);
	},
);
