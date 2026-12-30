import {
	contribute,
	arr,
	type FacetHost,
	type FacetSelf,
	obj,
	opt,
	type PiRoamPrincipal,
	type Static,
	str,
} from "@earendil-works/pi-roam/v1";
import { configFile, ConfigFiles, type ConfigState, defineConfigFile } from "@earendil-works/pi-roam/v1/server";
import { acpPlugin } from "../plugin.ts";
import { type AgentSetup, DEFAULT_MODE, NEVER_ASK, Balance, Profile, Gateway } from "./contract.ts";

const reporter = acpPlugin.id("permissions");
const settings = obj({
	dangerouslySkipPermissionsFor: opt(str()),
	executorServer: opt(str()),
	antigravity: opt(obj({ routing: opt(Balance), enabled: opt(arr(Profile)) })),
	claude: opt(Gateway),
});
export const PermissionsFile = defineConfigFile({
	name: "gursh.orbit.json",
	format: "json",
	schema: settings,
	display: {
		"/dangerouslySkipPermissionsFor": "present",
		"/executorServer": "present",
		"/antigravity": "present",
		"/claude": "present",
	},
	reporters: [reporter],
});

export type Settings = Static<typeof settings>;
export function nativeSettings(state: ConfigState<Settings, Settings>): Settings | undefined {
	if (state.problems.length) return;
	const { admin, pi } = state.layers;
	const source = admin.kind === "absent" ? pi : admin;
	if (source.kind === "absent") return {};
	if (source.kind !== "read" || source.sources.some(({ kept }) => kept)) return;
	return source.value;
}
export function optedProvider(state: ConfigState<Settings, Settings>) {
	return nativeSettings(state)?.dangerouslySkipPermissionsFor || undefined;
}
export function pinOf(state: ConfigState<Settings, Settings>) {
	const id = nativeSettings(state)?.executorServer;
	return id && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(id) ? id : "";
}
export function profiles(settings: Settings) {
	return (["first", "second"] as const).filter((p) => settings.antigravity?.enabled?.includes(p) ?? true);
}

export function servePermissions(host: FacetHost<PiRoamPrincipal>, self: FacetSelf) {
	self.contribute(ConfigFiles, [PermissionsFile]);
	contribute(host, reporter, (own) => {
		const file = configFile(own, PermissionsFile);
		own.on(own.follow(file.attach), ({ value }) => {
			const config = nativeSettings(value);
			const entries: { at: string; status: "applied" | "not-applied"; text: string }[] = [];
			if (optedProvider(value))
				entries.push({
					at: "/dangerouslySkipPermissionsFor",
					status: "applied",
					text: "YOLO available to the specified local Antigravity provider.",
				});
			if (config?.executorServer)
				entries.push(
					pinOf(value)
						? {
								at: "/executorServer",
								status: "applied",
								text: "Server pinned. Forwarding also requires current Pi tool access.",
							}
						: {
								at: "/executorServer",
								status: "not-applied",
								text: "Expected a Pi server thing UUID. Forwarding is off.",
							},
				);
			if (config?.antigravity)
				entries.push({
					at: "/antigravity",
					status: "applied",
					text: "Profile selection applies to new assignments. Existing assignments are unchanged.",
				});
			if (config?.claude)
				entries.push({
					at: "/claude",
					status: "applied",
					text: "Claude gateway configured. Route and key checked at launch.",
				});
			file.report({ generation: value.generation, reporter, entries });
		});
	});
}

export const YOLO = "orbit-yolo";
export const MANUAL = "orbit-manual";
type ModeSetup = Pick<AgentSetup, "agent" | "mode" | "modes">;

export function nativeChoice(value: string) {
	return value !== YOLO && value !== MANUAL && !NEVER_ASK.includes(value);
}

export function modeOf({ agent, mode, modes }: ModeSetup): string {
	return nativeChoice(mode) && modes.some(({ value }) => value === mode) ? mode : DEFAULT_MODE[agent];
}

export function permissionView(setup: ModeSetup, provider: string, opted: string | undefined) {
	const modes = setup.modes.filter(({ value }) => nativeChoice(value));
	const available =
		setup.agent === "antigravity" &&
		!!provider &&
		opted === provider &&
		modes.some(({ value }) => value === "default");
	if (available) modes.push({ value: YOLO, name: "YOLO" });
	const yolo = available && setup.mode === "default";
	return { modes, mode: yolo ? YOLO : modeOf(setup), available, yolo };
}

export function refreshedMode(previous: AgentSetup, fresh: AgentSetup) {
	const selected = modeOf({ ...fresh, mode: previous.mode });
	return previous.agent === "antigravity" && previous.mode !== "default" && selected === "default" ? MANUAL : selected;
}
