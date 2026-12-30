import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { it, type TestContext } from "node:test";
import { promisify } from "node:util";
import { chooseProfile, preferences, profileStatus, executorPin } from "../../provider/routing.ts";

async function isolated(t: TestContext) {
	const home = await mkdtemp(join(tmpdir(), "orbit routing-"));
	const original = process.env.HOME;
	process.env.HOME = home;
	t.after(async () => {
		if (original === undefined) delete process.env.HOME;
		else process.env.HOME = original;
		await rm(home, { force: true, recursive: true });
	});
	assert.equal(homedir(), home);
	await mkdir(join(home, ".config/pi"), { recursive: true });
	const config = join(home, ".config/pi/orbit.json");
	return {
		home,
		config,
		store: join(home, ".local/state/pi/orbit/routing.sqlite"),
		set: (antigravity: unknown) => writeFile(config, JSON.stringify({ antigravity, unrelated: 1 })),
	};
}

it("defaults to both profiles, exposes only aggregate counts, and never stores the original scope", async (t) => {
	const { store } = await isolated(t);
	assert.deepEqual(await preferences(), { routing: "auto", enabled: ["first", "second"] });
	assert.deepEqual(await profileStatus(), { first: 0, second: 0 });
	const scope = "provider/v2:opaque-scope";
	assert.equal(await chooseProfile(scope), "antigravity");
	assert.equal(await chooseProfile(scope), "antigravity");
	assert.equal(await chooseProfile("another"), "antigravity2");
	assert.equal(await chooseProfile("third"), "antigravity");
	assert.deepEqual(await profileStatus(), { first: 2, second: 1 });
	assert.equal((await readFile(store)).includes(scope), false);
});

it("sanitizes preferences and preserves the round-robin turn across pins and config changes", async (t) => {
	const { set } = await isolated(t);
	await set({ routing: "second", enabled: ["second", "other", "first", "second"], extra: true });
	assert.deepEqual(await preferences(), { routing: "second", enabled: ["first", "second"] });
	assert.equal(await chooseProfile("one", "auto"), "antigravity");
	assert.equal(await chooseProfile("two"), "antigravity2");
	assert.equal(await chooseProfile("three", "first"), "antigravity");
	await set({ routing: "invalid", enabled: ["second", "second", 5] });
	assert.deepEqual(await preferences(), { routing: "auto", enabled: ["second"] });
	assert.equal(await chooseProfile("four"), "antigravity2");
	assert.equal(await chooseProfile("one", "second"), "antigravity");
	await assert.rejects(chooseProfile("five", "first"), /disabled/);
	await set({ routing: "second", enabled: ["first"] });
	await assert.rejects(chooseProfile("five"), /disabled/);
	await set({ enabled: [] });
	await assert.rejects(chooseProfile("five"), /No Antigravity profile/);
	assert.equal(await chooseProfile("two"), "antigravity2");
	await set({});
	assert.equal(await chooseProfile("five"), "antigravity2");
	assert.deepEqual(await profileStatus(), { first: 2, second: 3 });
});

it("keeps existing chats usable but rejects new assignments without leaking invalid JSON", async (t) => {
	const { config } = await isolated(t);
	assert.equal(await chooseProfile("existing", "second"), "antigravity2");
	await writeFile(config, "malformed unrelated setting");
	assert.equal(await chooseProfile("existing"), "antigravity2");
	await assert.rejects(chooseProfile("new"), { message: "Invalid JSON in ~/.config/pi/orbit.json." });
	assert.deepEqual(await profileStatus(), { first: 0, second: 1 });
});

it("never silently replaces a corrupted assignment store", async (t) => {
	const { store } = await isolated(t);
	await chooseProfile("existing");
	await writeFile(store, "broken assignment store");
	await assert.rejects(chooseProfile("existing", "second"));
	await assert.rejects(profileStatus());
	assert.equal(await readFile(store, "utf8"), "broken assignment store");
});

async function worker(home: string, keys: string[]): Promise<string[]> {
	const source = `
		import { chooseProfile } from ${JSON.stringify(new URL("../../provider/routing.ts", import.meta.url).href)};
		const profiles = await Promise.all(process.argv.slice(1).map(key => chooseProfile(key)));
		console.log(JSON.stringify(profiles));
	`;
	const { stdout } = await promisify(execFile)(process.execPath, ["--input-type=module", "--eval", source, ...keys], {
		env: { HOME: home },
	});
	return JSON.parse(stdout);
}

it("serializes competing workers and remembers every assignment after restart", async (t) => {
	const { home, set } = await isolated(t);
	const groups = Array.from({ length: 6 }, (_, n) => [
		"shared",
		...Array.from({ length: 8 }, (_, i) => `${n}-${i}`),
		"also-shared",
	]);
	const results = await Promise.all(groups.map((keys) => worker(home, keys)));
	const assigned = new Map<string, string>();
	for (const [n, keys] of groups.entries()) {
		for (const [i, key] of keys.entries()) {
			const profile = results[n][i];
			if (assigned.has(key)) assert.equal(profile, assigned.get(key));
			assigned.set(key, profile);
		}
	}
	assert.deepEqual(await profileStatus(), { first: 25, second: 25 });
	await set({ routing: "second", enabled: ["second"] });
	assert.deepEqual(await worker(home, [...assigned.keys()]), [...assigned.values()]);
	await set({ routing: "auto" });
	assert.deepEqual(await worker(home, ["new"]), ["antigravity"]);
});

it("keeps Executor disabled until the exact hosted server ID is set and rechecks it on changes", async (t) => {
	const { config } = await isolated(t);
	const id = "12345678-1111-4222-8888-111111111111";
	assert.equal(await executorPin(), undefined);
	await writeFile(config, JSON.stringify({ executorServer: id }));
	assert.equal(await executorPin(), id);
	assert.deepEqual(await preferences(), { routing: "auto", enabled: ["first", "second"] });
	for (const invalid of [
		"{broken",
		"{}",
		JSON.stringify({ executorServer: "executor" }),
		JSON.stringify({ executorServer: [id] }),
	]) {
		await writeFile(config, invalid);
		assert.equal(await executorPin(), undefined);
	}
});
