import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as wait } from "node:timers/promises";
import { createServer } from "node:http";
import { once } from "node:events";
import { AgentChat, optionOf } from "../plugins/orbit/acp/chat-client.ts";
import { localProgram } from "../plugins/orbit/acp/local.ts";
import { pipeTo } from "../plugins/orbit/acp/process-pipe.ts";
import { commandOf } from "../plugins/orbit/acp/machine.ts";
import { defaultSettings } from "../plugins/orbit/acp/gateway.ts";
import { randomUUID } from "node:crypto";

const settings = await defaultSettings();
const configured = settings.antigravity as { enabled?: unknown } | undefined;
const profiles = configured?.enabled ?? ["first", "second"];
if (!Array.isArray(profiles) || profiles.some((p) => p !== "first" && p !== "second"))
	throw Error("Check antigravity.enabled in gursh.orbit.json");
const enabled = (["first", "second"] as const).filter((p) => profiles.includes(p));
if (process.argv.includes("--counts"))
	console.log("Assignment counts are now held in Pi's routing table, not the legacy file.");
const choices = [
	...enabled.map((p) => (p === "first" ? ("antigravity" as const) : ("antigravity2" as const))),
	"claude" as const,
	...(process.argv.includes("--opencode") ? ["opencode" as const] : []),
];
for (const agent of choices) {
	const cwd = await mkdtemp(join(tmpdir(), "orbit-check-"));
	const header = "Bearer " + randomUUID();
	const methods = new Set<string>();
	const server = createServer(async (req, res) => {
		if (req.headers.authorization !== header || req.method !== "POST") {
			res.writeHead(405).end();
			return;
		}
		let raw = "";
		for await (const part of req) {
			raw += part;
			if (raw.length > 64000) {
				res.writeHead(413).end();
				return;
			}
		}
		try {
			const { method, params, id } = JSON.parse(raw);
			methods.add(method);
			if (id == null) {
				res.writeHead(202).end();
				return;
			}
			const result =
				method === "initialize"
					? {
							protocolVersion: params.protocolVersion,
							capabilities: { tools: {} },
							serverInfo: { name: "orbit", version: "1" },
						}
					: method === "tools/list"
						? { tools: [] }
						: {};
			res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ jsonrpc: "2.0", id, result }));
		} catch {
			res.writeHead(400).end();
		}
	});
	let chat: AgentChat | undefined;
	try {
		const program = await localProgram(agent, settings);
		const [file, ...args] = commandOf(program);
		server.listen(0, "127.0.0.1");
		await once(server, "listening");
		const address = server.address();
		if (!address || typeof address === "string") throw new Error("Unknown port");
		chat = new AgentChat({
			folder: cwd,
			agent,
			open: async () => pipeTo(file, args, { env: program.env, cwd }),
			servers: [
				{
					type: "http",
					name: "orbit",
					url: `http://127.0.0.1:${address.port}/mcp`,
					headers: [{ name: "Authorization", value: header }],
				},
			],
		});
		await chat.start();
		for (let n = 0; n < 20 && !methods.has("tools/list"); n++) await wait(100);
		const models = optionOf(chat.options, "model")?.choices.length ?? 0;
		console.log(
			agent,
			models,
			"models · HTTP MCP supported ·",
			methods.has("tools/list") ? "authenticated discovery verified" : "discovery not observed during startup",
		);
		if (!models) process.exitCode = 1;
	} catch {
		console.error(`${agent}: check CLI installation, sign-in, local permissions and gateway configuration.`);
		process.exitCode = 1;
	} finally {
		chat?.close();
		server.close();
		server.closeAllConnections();
		await rm(cwd, { recursive: true, force: true, maxRetries: 5 });
	}
}
