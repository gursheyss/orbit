import type { Api, Model } from "@earendil-works/pi-roam/v1";
import { THINKING_LEVELS } from "@earendil-works/pi-roam/v1/harness";
import { ACP_API, type AgentSetup, providerTypeOf } from "./contract.ts";

function canonical(value: string): string {
	const id = value.toLowerCase();
	if (id === "none") return "off";
	if (id === "extra_high" || id === "extra-high") return "xhigh";
	return id;
}

function settings(values: readonly string[]) {
	const pairs = THINKING_LEVELS.map(
		(level) =>
			[
				level,
				values.find((value) => value === level) ?? values.find((value) => canonical(value) === level) ?? null,
			] as const,
	);
	const reasoning = pairs.some(([level, value]) => level !== "off" && value !== null);
	const thinkingLevelMap = Object.fromEntries(pairs);
	return { reasoning, thinkingLevelMap };
}

export function modelsOf({ agent, models, efforts }: Pick<AgentSetup, "agent" | "models" | "efforts">): Model<Api>[] {
	const shared = settings(efforts.map(({ value }) => value));
	return models.map(({ value, name, size, efforts }) => ({
		id: value,
		name,
		...(efforts === undefined ? shared : settings(efforts)),
		api: ACP_API,
		provider: providerTypeOf(agent),
		baseUrl: "http://localhost",
		input: ["text", "image"],
		maxTokens: 64_000,
		contextWindow: size ?? 1_000_000,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	}));
}
