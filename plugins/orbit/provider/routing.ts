import { hash } from "node:crypto";
import { mkdir, readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

const agents = { first: "antigravity", second: "antigravity2" } as const;
export type Profile = keyof typeof agents;
export type Routing = "auto" | Profile;
type Preferences = { routing: Routing; enabled: Profile[] };

function isProfile(value: unknown): value is Profile {
	return value === "first" || value === "second";
}

/** Only Orbit's routing preferences; never inspect the CLI profiles. */
export async function preferences(): Promise<Preferences> {
	const both: Profile[] = ["first", "second"];
	let raw: string;
	try {
		raw = await readFile(join(homedir(), ".config/pi/orbit.json"), "utf8");
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return { routing: "auto", enabled: both };
		throw error;
	}
	let settings: { routing?: unknown; enabled?: unknown };
	try {
		settings = JSON.parse(raw)?.antigravity ?? {};
	} catch {
		// Parse errors can include unrelated configuration values.
		throw new Error("Invalid JSON in ~/.config/pi/orbit.json.");
	}
	const { routing, enabled = both } = settings;
	return {
		routing: isProfile(routing) ? routing : "auto",
		enabled: Array.isArray(enabled) ? both.filter((profile) => enabled.includes(profile)) : [],
	};
}

const schema = `CREATE TABLE IF NOT EXISTS assignments (
	id INTEGER PRIMARY KEY,
	scope TEXT NOT NULL UNIQUE,
	profile TEXT NOT NULL CHECK (profile IN ('first', 'second')),
	rotated INTEGER NOT NULL CHECK (rotated IN (0, 1))
) STRICT`;

async function openStore(): Promise<DatabaseSync> {
	const directory = join(homedir(), ".local/state/pi/orbit");
	await mkdir(directory, { recursive: true, mode: 0o700 });
	return new DatabaseSync(join(directory, "routing.sqlite"), { timeout: 5000 });
}

/** Assign once, even when separate workers first encounter the same scope concurrently. */
export async function chooseProfile(key: string, override?: Routing): Promise<(typeof agents)[Profile]> {
	if (!key) throw new Error("An Orbit routing scope is required.");
	const scope = hash("sha256", key);
	using db = await openStore();
	db.exec(schema);
	const lookup = db.prepare("SELECT profile FROM assignments WHERE scope = ?");
	const assigned = () => {
		const row = lookup.get(scope);
		if (!row) return undefined;
		if (!isProfile(row.profile)) throw new Error("Invalid Orbit profile assignment.");
		return agents[row.profile];
	};
	const existing = assigned();
	if (existing) return existing;

	const { routing, enabled } = await preferences();
	// No awaits while holding the write lock. Closing on any error rolls back the transaction.
	db.exec("BEGIN IMMEDIATE");
	const concurrent = assigned();
	if (concurrent) return concurrent;
	const mode = override ?? routing;
	const rotate = mode === "auto" && enabled.length === 2;
	let profile = mode === "auto" ? enabled[0] : mode;
	if (rotate) {
		// The last round-robin assignment is the cursor. Pins and single-profile periods don't consume turns.
		const last = db.prepare("SELECT profile FROM assignments WHERE rotated = 1 ORDER BY id DESC LIMIT 1").get();
		profile = last?.profile === "first" ? "second" : "first";
	}
	if (!profile) throw new Error("No Antigravity profile is enabled in Orbit.");
	if (!enabled.includes(profile)) throw new Error(`The ${profile} Antigravity profile is disabled in Orbit.`);
	db.prepare("INSERT INTO assignments (scope, profile, rotated) VALUES (?, ?, ?)").run(scope, profile, Number(rotate));
	db.exec("COMMIT");
	return agents[profile];
}

export async function profileStatus(): Promise<Record<Profile, number>> {
	using db = await openStore();
	db.exec(schema);
	const counts = db
		.prepare(`SELECT count(*) FILTER (WHERE profile = 'first') AS first,
		count(*) FILTER (WHERE profile = 'second') AS second FROM assignments`)
		.get()!;
	return { first: Number(counts.first), second: Number(counts.second) };
}

export async function executorPin(): Promise<string | undefined> {
	try {
		const id: unknown = JSON.parse(await readFile(join(homedir(), ".config/pi/orbit.json"), "utf8"))?.executorServer;
		return typeof id === "string" && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(id) ? id : undefined;
	} catch {
		return undefined;
	}
}
