import type { AgentName } from "./types.ts";

export const AGENT_TITLES: Readonly<Record<AgentName, string>> = {
	claude: "Claude Code · Orbit",
	opencode: "OpenCode · Orbit",
	codex: "Codex",
	antigravity: "Antigravity · Orbit",
	antigravity2: "Antigravity 2",
};

export const AGENT_NAMES = ["antigravity", "claude", "opencode"] as const;
export const AGENT_LABELS = { antigravity: "Antigravity", claude: "Claude Code", opencode: "OpenCode" } as const;

export const COMMANDS: Readonly<Record<AgentName, string>> = {
	claude: "claude",
	opencode: "opencode",
	codex: "codex",
	antigravity: "agy",
	antigravity2: "roam-agy-2",
};
