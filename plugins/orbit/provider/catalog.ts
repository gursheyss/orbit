import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { epochNow } from "@earendil-works/pi-roam/v1";
import { AGENT_TITLES } from "../acp/agents.ts";
import { AgentChat, optionOf } from "../acp/chat-client.ts";
import { localProgram } from "../acp/local.ts";
import { pipeTo } from "../acp/process-pipe.ts";
import type { AgentName } from "../acp/types.ts";
import { DEFAULT_MODE, type AgentSetup } from "./contract.ts";
import { preferences } from "./routing.ts";

export async function probeOne(agent: AgentName): Promise<AgentSetup> {
	const program = await localProgram(agent);
	const folder = await mkdtemp(path.join(tmpdir(), "orbit-check-"));
	const chat = new AgentChat({
		folder,
		open: async () => pipeTo(program.file, program.args, { cwd: folder, env: program.env }),
	});
	try {
		await chat.start();
		const choices = (wanted: "model" | "effort" | "mode") => optionOf(chat.options, wanted)?.choices ?? [];
		const models = choices("model").map(({ value, name }) => ({ value, name }));
		const modes = choices("mode");
		const mode = DEFAULT_MODE[agent];
		if (!modes.some(({ value }) => value === mode))
			throw new Error(`${AGENT_TITLES[agent]} does not offer permission mode '${mode}'.`);
		if (!models.length) throw new Error(`${AGENT_TITLES[agent]} returned no models. Check its CLI sign-in.`);
		const profile =
			agent === "claude"
				? program.env.ANTHROPIC_BASE_URL
					? "Claude gateway"
					: "Claude Code CLI"
				: agent === "antigravity"
					? "Profile 1"
					: "Profile 2";
		return {
			agent,
			bridge: "on",
			balance: "auto",
			profiles: [`${profile}: ${models.length} models`],
			models,
			efforts: [...choices("effort")],
			modes: [...modes],
			mode,
			askedAt: epochNow(),
		};
	} finally {
		chat.close();
		await rm(folder, { recursive: true, force: true, maxRetries: 5 });
	}
}

export function commonCatalog(profiles: AgentSetup[]): AgentSetup {
	const first = profiles[0];
	if (!first) throw new Error("No Antigravity profiles enabled. Check ~/.config/pi/orbit.json.");
	const all = (key: "models" | "modes" | "efforts", value: string) =>
		profiles.every((p) => p[key].some((row) => row.value === value));
	const models = first.models.filter((m) => all("models", m.value));
	if (!models.length) throw new Error("No shared models. Check both Antigravity sign-ins.");
	return {
		...first,
		agent: "antigravity",
		profiles: profiles.flatMap((p) => p.profiles),
		models,
		modes: first.modes.filter((m) => all("modes", m.value)),
		efforts: first.efforts.filter((m) => all("efforts", m.value)),
	};
}

export async function probeOrbit(agent: AgentName) {
	if (agent === "claude") return probeOne(agent);
	if (agent !== "antigravity") throw new Error("Add Antigravity or Claude Code in Orbit.");
	const { enabled, routing } = await preferences();
	const catalogs = [];
	for (const profile of enabled) catalogs.push(await probeOne(profile === "first" ? "antigravity" : "antigravity2"));
	return { ...commonCatalog(catalogs), balance: routing };
}
