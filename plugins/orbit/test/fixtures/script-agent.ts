import { appendFileSync, existsSync } from "node:fs";
import { createInterface } from "node:readline";
import { type Connection, rpc } from "./mcp.ts";
const send = (packet: object) => process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", ...packet })}\n`);
const log = process.argv[2]!;
let server: Connection = { url: "", headers: [] };
let n = 0;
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
			const { result } = await rpc(server, "tools/list");
			text = JSON.stringify(result?.tools?.find((tool) => tool.name === "pi_codemode"));
		}
		if (last.includes("WAIT ") && !/^(RUN|BESIDE) /.test(last)) {
			const file = last.slice(last.indexOf("WAIT ") + 5).trim();
			while (!existsSync(file)) await new Promise((resolve) => setTimeout(resolve, 25));
			text = "child finished";
		}
		if (last.startsWith("EXECUTOR ")) {
			const step = async (name: string, args: object) => {
				const toolCallId = `t${++n}`;
				update({ sessionUpdate: "tool_call", toolCallId, title: name, kind: "other", status: "in_progress" });
				const { result, error } = await rpc(server, "tools/call", { name, arguments: args });
				update({ sessionUpdate: "tool_call_update", toolCallId, status: "completed" });
				return result?.content?.[0]?.text ?? JSON.stringify(error);
			};
			text = await step("executor_capy", { operation: last.slice(9) });
			const next = /key:"([^"]+)",offset:(\d+)/.exec(text);
			if (next) {
				await new Promise((resolve) => setTimeout(resolve, 400));
				text = `second page: ${(await step("executor_more", { key: next[1], offset: Number(next[2]) })).slice(0, 60)}`;
			}
		}
		if (last === "BOTH") {
			const answers = await Promise.all([
				rpc(server, "tools/call", { name: "pi_codemode", arguments: { code: "return 'from the script'" } }),
				rpc(server, "tools/call", { name: "executor_capy", arguments: { operation: "captains.list" } }),
			]);
			text = `both ${JSON.stringify(answers.map((answer) => answer.result ?? answer.error))}`;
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
					const answering = rpc(server, "tools/call", { name: "pi_codemode", arguments: { code } });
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
