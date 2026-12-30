import type { AgentName } from "./types.ts";

export const AGENT_TITLES: Readonly<Record<AgentName, string>> = {
	claude: "Claude Code · Orbit",
	codex: "Codex",
	antigravity: "Antigravity · Orbit",
	antigravity2: "Antigravity 2",
};

export const AGENT_NAMES: readonly ("claude" | "antigravity")[] = ["antigravity", "claude"];

export const COMMANDS: Readonly<Record<AgentName, string>> = {
	claude: "claude",
	codex: "codex",
	antigravity: "agy",
	antigravity2: "roam-agy-2",
};
