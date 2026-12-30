import { programOf } from "../plugins/orbit/acp/programs.ts";
import { homedir, tmpdir } from "node:os";
import { mkdtemp, rm } from "node:fs/promises";
import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
const wd = await mkdtemp(tmpdir() + "/orbitprobe-");
const agents = ["antigravity", "antigravity2", "claude"] as const;
for (const a of process.argv.includes("--opencode") ? [...agents, "opencode" as const] : agents) {
	const p = await programOf(a, homedir() + "/Library/Caches/pi-orbit");
	const child = spawn(p.file, p.args, { cwd: wd, env: p.env, stdio: ["pipe", "pipe", "ignore"] });
	const timer = setTimeout(() => child.kill(), 12000);
	child.stdin.write(
		JSON.stringify({
			jsonrpc: "2.0",
			id: 1,
			method: "initialize",
			params: { protocolVersion: 1, clientCapabilities: {} },
		}) + "\n",
	);
	for await (const l of createInterface({ input: child.stdout })) {
		try {
			const info = JSON.parse(l).result?.agentCapabilities;
			if (info) console.log(a, info.mcpCapabilities, info.promptCapabilities, !!info.sessionCapabilities?.resume);
			break;
		} catch {}
	}
	clearTimeout(timer);
	child.kill();
}
await rm(wd, { recursive: true, force: true });
