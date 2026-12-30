import {
	contribute,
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
import { type AgentSetup, DEFAULT_MODE, NEVER_ASK } from "./contract.ts";

const reporter = acpPlugin.id("permissions");
const settings = obj({ dangerouslySkipPermissionsFor: opt(str()) });
export const PermissionsFile = defineConfigFile({
	name: "gursh.orbit.json",
	format: "json",
	schema: settings,
	display: { "/dangerouslySkipPermissionsFor": "present" },
	reporters: [reporter],
});

type Settings = Static<typeof settings>;
export function optedProvider(state: ConfigState<Settings, Settings>): string | undefined {
	if (state.problems.length) return;
	const { admin, pi } = state.layers;
	const source = admin.kind === "absent" ? pi : admin;
	if (source.kind !== "read" || source.sources.some(({ kept }) => kept)) return;
	return source.value.dangerouslySkipPermissionsFor || undefined;
}

export function servePermissions(host: FacetHost<PiRoamPrincipal>, self: FacetSelf) {
	self.contribute(ConfigFiles, [PermissionsFile]);
	contribute(host, reporter, (own) => {
		const file = configFile(own, PermissionsFile);
		own.on(own.follow(file.attach), ({ value }) => {
			const enabled = optedProvider(value) !== undefined;
			file.report({
				generation: value.generation,
				reporter,
				entries: enabled
					? [
							{
								at: "/dangerouslySkipPermissionsFor",
								status: "applied",
								text: "YOLO available to the specified local Antigravity provider.",
							},
						]
					: [],
			});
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
