import { homedir } from "node:os";
import { join } from "node:path";
import { claudeGatewayEnv } from "./gateway.ts";
import { programOf, type Program } from "./programs.ts";
import type { AgentName } from "./types.ts";

export async function localProgram(agent: AgentName, settings: Record<string, unknown>): Promise<Program> {
	if (agent === "codex") throw new Error("Use Pi's native Responses provider for Codex.");
	const gateway = agent === "claude" ? await claudeGatewayEnv(settings) : {};
	const program = await programOf(agent, join(homedir(), "Library/Caches/pi-orbit"));
	return { ...program, env: { ...program.env, ...gateway } };
}
