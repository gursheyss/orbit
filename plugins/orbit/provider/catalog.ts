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
import { profiles, type Settings } from "./permissions.ts";

async function openCodeModels(chat: AgentChat, mode: string): Promise<AgentSetup["models"]> {
	const current = optionOf(chat.options, "model");
	if (!current) return [];
	const models: AgentSetup["models"] = [];
	const limit = setTimeout(() => chat.close(), 30_000);
	try {
		for (const { name, value } of current.choices) {
			await chat.choose({ model: value, mode, effort: undefined });
			const efforts = optionOf(chat.options, "effort")?.choices.map((choice) => choice.value) ?? [];
			models.push({ name, value, efforts });
		}
		if (current.choices.some(({ value }) => value === current.value))
			await chat.choose({ model: current.value, mode, effort: undefined });
		return models;
	} finally {
		clearTimeout(limit);
	}
}

function profileLabel(agent: AgentName, gateway: boolean) {
	if (agent === "opencode") return "OpenCode CLI";
	if (agent === "claude") return gateway ? "Claude gateway" : "Claude Code CLI";
	return agent === "antigravity" ? "Profile 1" : "Profile 2";
}

export async function probeOne(agent: AgentName, settings: Settings = {}): Promise<AgentSetup> {
	const program = await localProgram(agent, settings);
	const folder = await mkdtemp(path.join(tmpdir(), "orbit-check-"));
	const chat = new AgentChat({
		agent,
		folder,
		open: async () => pipeTo(program.file, program.args, { cwd: folder, env: program.env }),
	});
	try {
		await chat.start();
		const choices = (wanted: "model" | "effort" | "mode") => optionOf(chat.options, wanted)?.choices ?? [];
		const efforts = agent === "opencode" ? [] : [...choices("effort")];
		const modes = choices("mode");
		const mode =
			agent === "opencode" && optionOf(chat.options, "mode")?.value === "plan" ? "plan" : DEFAULT_MODE[agent];
		if (!modes.some(({ value }) => value === mode))
			throw new Error(`${AGENT_TITLES[agent]} does not offer permission mode '${mode}'.`);
		const models =
			agent === "opencode"
				? await openCodeModels(chat, mode)
				: choices("model").map(({ value, name }) => ({ value, name }));
		if (!models.length) throw new Error(`${AGENT_TITLES[agent]} returned no models. Check its CLI sign-in.`);
		const profile = profileLabel(agent, Boolean(program.env.ANTHROPIC_BASE_URL));
		return {
			agent,
			bridge: "on",
			balance: "auto",
			profiles: [`${profile}: ${models.length} models`],
			models,
			efforts,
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
	if (!first) throw new Error("No Antigravity profiles enabled. Check gursh.orbit.json.");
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

export async function probeOrbit(agent: AgentName, settings: Settings = {}) {
	if (agent === "claude" || agent === "opencode") return probeOne(agent, settings);
	if (agent !== "antigravity") throw new Error("Add Antigravity, Claude Code or OpenCode in Orbit.");
	const enabled = profiles(settings),
		routing = settings.antigravity?.routing ?? "auto";
	const catalogs = [];
	for (const profile of enabled) catalogs.push(await probeOne(profile === "first" ? "antigravity" : "antigravity2"));
	return { ...commonCatalog(catalogs), balance: routing };
}
