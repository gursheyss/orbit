import { createServer } from "node:http";
import { once } from "node:events";
import { mkdtemp, rm, mkdir, writeFile } from "node:fs/promises";
import { tmpdir, homedir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { programOf } from "../plugins/orbit/acp/programs.ts";
import { commandOf } from "../plugins/orbit/acp/machine.ts";
import { claudeGatewayEnv } from "../plugins/orbit/acp/gateway.ts";
import { AgentChat, optionOf } from "../plugins/orbit/acp/chat-client.ts";
import { pipeTo } from "../plugins/orbit/acp/process-pipe.ts";

const cli = await programOf("claude", join(homedir(), "Library/Caches/pi-orbit"));
const tmp = await mkdtemp(join(tmpdir(), "orbit-claude-"));
const key = randomUUID();
const image = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";
const answer = randomUUID();
let requested = false,
	called = false,
	returned = false,
	hasImage = false;
const bearer = `Bearer ${key}`;
const mcpHeader = `Bearer ${randomUUID()}`;
let messages = 0,
	tools = 0,
	attached = false;
const server = createServer(async (req, res) => {
	const url = new URL(req.url ?? "/", "http://localhost");
	const json = (value: unknown, status = 200) =>
		res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(value));
	const isMcp = url.pathname === "/mcp";
	if (req.headers.authorization !== (isMcp ? mcpHeader : bearer)) return void json({}, 401);
	if (req.method === "GET" && isMcp) return void json({}, 405);
	if (url.pathname === "/v1/models")
		return void json({
			data: [{ id: "claude-sonnet-4-6", display_name: "Claude Sonnet", type: "model" }],
			has_more: false,
		});
	let raw = "";
	for await (const chunk of req) {
		raw += chunk;
		if (raw.length > 2_000_000) {
			res.writeHead(413).end();
			return;
		}
	}
	let b;
	try {
		b = JSON.parse(raw);
	} catch {
		return void json({}, 400);
	}
	if (isMcp) {
		if (b.id === undefined) {
			res.writeHead(202).end();
			return;
		}
		if (b.method === "tools/call" && b.params.name === "orbit_lookup") {
			called = true;
			return void json({ jsonrpc: "2.0", id: b.id, result: { content: [{ type: "text", text: answer }] } });
		}
		const result =
			b.method === "initialize"
				? {
						protocolVersion: b.params.protocolVersion,
						capabilities: { tools: {} },
						serverInfo: { name: "orbit", version: "1" },
					}
				: b.method === "tools/list"
					? {
							tools: [
								{
									name: "orbit_lookup",
									description: "Fixture lookup",
									inputSchema: { type: "object", properties: {} },
								},
							],
						}
					: {};
		if (b.method === "tools/list") tools++;
		return void json({ jsonrpc: "2.0", id: b.id, result });
	}
	if (url.pathname === "/v1/messages/count_tokens") return void json({ input_tokens: 50 });
	if (url.pathname !== "/v1/messages") return void json({}, 404);
	messages++;
	if (b.tools?.some((tool: { name?: string }) => tool.name === "mcp__orbit__orbit_lookup")) attached = true;
	if (raw.includes(answer)) returned = true;
	if (raw.includes('"type":"image"')) hasImage = true;
	const invoke = attached && !requested && b.stream && hasImage;
	if (invoke) requested = true;
	const message = {
		id: `msg_orbit_${messages}`,
		type: "message",
		role: "assistant",
		model: b.model,
		content: [],
		stop_reason: null,
		stop_sequence: null,
		usage: { input_tokens: 10, output_tokens: 1 },
	};
	if (!b.stream)
		return void json({ ...message, stop_reason: "end_turn", content: [{ type: "text", text: "Orbit passed." }] });
	res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
	for (const event of [
		{ type: "message_start", message },
		{
			type: "content_block_start",
			index: 0,
			content_block: invoke
				? { type: "tool_use", id: "toolu_orbit", name: "mcp__orbit__orbit_lookup", input: {} }
				: { type: "text", text: "" },
		},
		{
			type: "content_block_delta",
			index: 0,
			delta: invoke
				? { type: "input_json_delta", partial_json: "{}" }
				: { type: "text_delta", text: "Orbit passed." },
		},
		{ type: "content_block_stop", index: 0 },
		{
			type: "message_delta",
			delta: { stop_reason: invoke ? "tool_use" : "end_turn", stop_sequence: null },
			usage: { output_tokens: 3 },
		},
		{ type: "message_stop" },
	])
		res.write(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`);
	res.end();
});
let chat: AgentChat | undefined;
try {
	server.listen(0, "127.0.0.1");
	await once(server, "listening");
	const addr = server.address();
	if (!addr || typeof addr === "string") throw new Error();
	const baseUrl = `http://127.0.0.1:${addr.port}`;
	process.env.HOME = tmp;
	process.env.ORBIT_FIXTURE_KEY = key;
	const dir = join(tmp, ".config", "pi", "server", "default");
	await mkdir(dir, { recursive: true });
	await writeFile(
		join(dir, "gursh.orbit.json"),
		JSON.stringify({ claude: { baseUrl, tokenEnv: "ORBIT_FIXTURE_KEY" } }),
	);
	const gateway = await claudeGatewayEnv();
	if (gateway.ANTHROPIC_BASE_URL !== baseUrl || !gateway.ANTHROPIC_AUTH_TOKEN) throw new Error();
	const env = {
		...cli.env,
		HOME: tmp,
		CLAUDE_CONFIG_DIR: join(tmp, ".claude"),
		CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
		...gateway,
		ENABLE_TOOL_SEARCH: "false",
	};
	const [file, ...args] = commandOf({ ...cli, env });
	chat = new AgentChat({
		folder: tmp,
		agent: "claude",
		open: async () => pipeTo(file, args, { cwd: tmp, env }),
		servers: [
			{ type: "http", name: "orbit", url: `${baseUrl}/mcp`, headers: [{ name: "Authorization", value: mcpHeader }] },
		],
	});
	await chat.start();
	const model = optionOf(chat.options, "model")?.value;
	if (!model) throw new Error();
	await chat.choose({ model, mode: "default", effort: undefined });
	let text = "";
	for (let turn = 0; turn < 2; turn++) {
		chat.prompt([
			{ type: "text", text: "Use the orbit_lookup fixture then reply OK." },
			{ type: "image", data: image, mimeType: "image/png" },
		]);
		for (;;) {
			const event = await chat.next(30000);
			if (!event) throw new Error("Timeout");
			if (event?.kind === "end") break;
			if (event?.kind === "step") {
				const step = event.step;
				await step.settled(AbortSignal.timeout(10000));
				const ask = step.asks;
				if (ask) ask.answer(ask.title.includes("orbit_lookup") ? ask.answers.find((a) => a.allows)?.id : undefined);
			}
			if (event?.kind === "text") text += event.text;
		}
		if (attached) break;
		await new Promise((r) => setTimeout(r, 500));
	}
	console.log({
		requests: messages,
		mcpDiscovery: tools,
		toolInRequest: attached,
		requested,
		called,
		returned,
		hasImage,
		received: text.includes("Orbit passed."),
	});
	if (!messages || !text.includes("Orbit passed.") || !tools || !attached || !called || !returned || !hasImage)
		process.exitCode = 1;
} catch {
	console.error("Claude loopback check failed.", { requests: messages, mcpDiscovery: tools });
	process.exitCode = 1;
} finally {
	chat?.close();
	server.close();
	server.closeAllConnections();
	await new Promise((r) => setTimeout(r, 550));
	await rm(tmp, { recursive: true, force: true, maxRetries: 6 });
}
