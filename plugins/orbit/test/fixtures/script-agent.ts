import { appendFileSync, existsSync } from "node:fs";
import { createInterface } from "node:readline";
const send = (packet: object) => process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", ...packet })}\n`);
const log = process.argv[2]!;
let server: { url: string; headers: { name: string; value: string }[] };
let n = 0;
async function rpc(method: string, params: object = {}, id = ++n) {
	const response = await fetch(server.url, {
		method: "POST",
		headers: {
			"content-type": "application/json",
			accept: "application/json, text/event-stream",
			...Object.fromEntries(server.headers.map(({ name, value }) => [name, value])),
		},
		body: JSON.stringify({ jsonrpc: "2.0", id, method, params }),
	});
	const text = await response.text();
	const packets = response.headers.get("content-type")?.includes("event-stream")
		? text.split("\n").flatMap((line) => (line.startsWith("data: ") ? [JSON.parse(line.slice(6))] : []))
		: [JSON.parse(text)];
	return packets.find((packet) => packet.id === id);
}
const option = (id: string, value: string) => ({
	id,
	name: id,
	type: "select",
	currentValue: value,
	options: [{ name: value, value }],
});
const configOptions = [option("model", "demo"), option("mode", "default")];
for await (const line of createInterface({ input: process.stdin })) {
	const { id, method, params } = JSON.parse(line);
	const reply = (result: object) => send({ id, result });
	if (method === "initialize")
		reply({
			protocolVersion: 1,
			agentCapabilities: { mcpCapabilities: { http: true }, sessionCapabilities: { resume: {} } },
		});
	if (method === "session/new" || method === "session/resume") {
		server = params.mcpServers[0];
		reply({ sessionId: params.sessionId ?? "script", configOptions });
	}
	if (method === "session/set_config_option") reply({ configOptions });
	if (method !== "session/prompt") continue;
	const update = (change: object) =>
		send({ method: "session/update", params: { sessionId: params.sessionId, update: change } });
	const said = params.prompt.map((part: { text?: string }) => part.text ?? "").join("\n");
	const last = String(params.prompt.at(-1).text).replace(/^<sender kind="conversation"[^>]*\/>\n/, "");
	appendFileSync(log, `${JSON.stringify(said)}\n`);
	void (async () => {
		let text = `heard ${said}`;
		if (last === "TOOLS") {
			const { result } = await rpc("tools/list");
			text = JSON.stringify(result.tools.find((tool: { name: string }) => tool.name === "pi_codemode"));
		}
		if (last.includes("WAIT ") && !/^(RUN|BESIDE) /.test(last)) {
			const file = last.slice(last.indexOf("WAIT ") + 5).trim();
			while (!existsSync(file)) await new Promise((resolve) => setTimeout(resolve, 25));
			text = "child finished";
		}
		if (last.startsWith("BESIDE "))
			update({
				sessionUpdate: "tool_call",
				toolCallId: "own",
				title: "npm run deploy",
				kind: "execute",
				status: "in_progress",
			});
		if (last.startsWith("RUN ") || last.startsWith("BESIDE ")) {
			const scripts = last.slice(last.indexOf(" ") + 1).split("\n&&\n");
			const answers = await Promise.all(
				scripts.map(async (code) => {
					const toolCallId = `t${++n}`;
					update({
						sessionUpdate: "tool_call",
						toolCallId,
						title: "execute",
						kind: "other",
						status: "pending",
						rawInput: {},
					});
					const answering = rpc("tools/call", { name: "pi_codemode", arguments: { code } });
					await new Promise((resolve) => setTimeout(resolve, 20));
					update({
						sessionUpdate: "tool_call_update",
						toolCallId,
						status: "in_progress",
						rawInput: { code: `return await tools.orbit.pi_codemode({ code: ${JSON.stringify(code)} });` },
					});
					const answer = await answering;
					update({ sessionUpdate: "tool_call_update", toolCallId, status: "completed" });
					return answer;
				}),
			);
			text = `answer ${JSON.stringify(answers.map((answer) => answer?.result ?? answer?.error))}`;
		}
		update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text } });
		reply({ stopReason: "end_turn" });
	})();
}
