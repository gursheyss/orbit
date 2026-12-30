import { DatabaseSync } from "node:sqlite";
import { homedir } from "node:os";
import { join } from "node:path";
import { statSync } from "node:fs";
import { type FacetHost, invalid, method, num, obj, str, type PiRoamPrincipal } from "@earendil-works/pi-roam/v1";
import { acpPlugin } from "../plugin.ts";
import { configFile, staleConfig } from "@earendil-works/pi-roam/v1/server";
import { nativeSettings, PermissionsFile, profiles } from "./permissions.ts";
import { Balance, Profile } from "./contract.ts";

type Choice = "first" | "second";
type Slot = { scope: string; profile: Choice };
type Cursor = { id: string; next: Choice; first: number; second: number };
const Assignments = acpPlugin.table("assignments", {
	version: 1,
	columns: { scope: str(), profile: str<Choice>() },
	key: ["scope"],
});
const CursorTable = acpPlugin.table("rotation", {
	version: 1,
	columns: { id: str(), next: str<Choice>(), first: num(), second: num() },
	key: ["id"],
});
const key = { id: "global" };
export const Routes = acpPlugin.local("routes", {
	version: 2,
	params: {},
	members: {
		assign: method(obj({ scope: str(), balance: Balance }), Profile),
		counts: method(obj({}), obj({ first: num(), second: num() })),
	},
});
function advance(cursor: Cursor, profile: Choice, rotate: boolean) {
	cursor[profile]++;
	if (rotate) cursor.next = profile === "first" ? "second" : "first";
}
export function legacyRoutes(file = join(homedir(), ".local/state/pi/orbit/routing.sqlite")) {
	const cursor: Cursor = { ...key, next: "first", first: 0, second: 0 };
	const slots: Slot[] = [];
	if (!statSync(file, { throwIfNoEntry: false })) return { cursor, slots };
	using db = new DatabaseSync(file, { readOnly: true, timeout: 5000 });
	const seen = new Set<string>();
	for (const { scope, profile, rotated } of db
		.prepare("SELECT scope,profile,rotated FROM assignments ORDER BY id")
		.iterate()) {
		if (
			typeof scope !== "string" ||
			!/^[0-9a-f]{64}$/.test(scope) ||
			seen.has(scope) ||
			(profile !== "first" && profile !== "second") ||
			(rotated !== 0 && rotated !== 1)
		)
			throw Error("Invalid Orbit assignment. Restore the previous routing database before assigning a profile.");
		seen.add(scope);
		slots.push({ scope, profile });
		advance(cursor, profile, rotated === 1);
	}
	return { cursor, slots };
}
export function serveRoutes(host: FacetHost<PiRoamPrincipal>) {
	host.serve(Routes, (_params, self) => {
		const file = configFile(self, PermissionsFile);
		const config = self.follow(file.attach);
		const rows = self.table(Assignments),
			rotation = self.table(CursorTable);
		async function initialize(ctx: Parameters<typeof self.tx>[1]) {
			if (await self.tx(async (tx) => !!(await tx.get(rotation, key)), ctx)) return;
			const { cursor, slots } = legacyRoutes();
			await self.tx(async (tx) => {
				if (await tx.get(rotation, key)) return;
				for (const row of slots) tx.put(rows, row);
				tx.put(rotation, cursor);
			}, ctx);
		}
		return {
			assign: async ({ scope, balance }, ctx) => {
				if (!/^[a-f0-9]{64}$/.test(scope)) throw invalid("args", "Invalid route key.");
				await initialize(ctx);
				return self.tx(async (tx) => {
					const assigned = await tx.get(rows, { scope });
					if (assigned) return assigned.profile;
					const cursor = { ...(await tx.get(rotation, key))! };
					const state = config.value;
					const settings = nativeSettings(state);
					if (!settings) throw invalid("args", "Fix gursh.orbit.json before assigning a new profile.");
					const enabled = profiles(settings);
					tx.check(() => {
						if (!file.current(state.generation)) throw staleConfig(PermissionsFile.name);
					});
					const rotate = balance === "auto" && enabled.includes("first") && enabled.includes("second");
					const profile = rotate ? cursor.next : balance === "auto" ? enabled[0] : balance;
					if (!profile) throw invalid("args", "No Antigravity profile is enabled in Orbit.");
					if (!enabled.includes(profile))
						throw invalid("args", `The ${profile} Antigravity profile is disabled in Orbit.`);
					advance(cursor, profile, rotate);
					tx.put(rows, { scope, profile });
					tx.put(rotation, cursor);
					return profile;
				}, ctx);
			},
			counts: async (_, ctx) => {
				await initialize(ctx);
				return self.tx(async (tx) => {
					const { first, second } = (await tx.get(rotation, key))!;
					return { first, second };
				}, ctx);
			},
		};
	});
}
