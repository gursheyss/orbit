import { appendFileSync } from "node:fs";
import { createInterface } from "node:readline";
import { type Connection, rpc as request } from "./mcp.ts";
const send = (packet: object) => process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", ...packet })}\n`);
const profile = process.argv[2];
let connection: Connection | undefined;
let restored = false;
async function rpc(method: string, params: object = {}) {
	if (!connection) throw new Error("no bridge");
	const { result, error } = await request(connection, method, params);
	if (!result || result.isError) throw new Error(`MCP ${method} failed: ${error?.code ?? result?.content?.[0]?.text}`);
	return result;
}
async function script(code: string) {
	const { content } = await rpc("tools/call", { name: "pi_codemode", arguments: { code } });
	return JSON.parse(content!.at(-1)!.text);
}
function select(id: string, currentValue: string, values: string[]) {
	return { id, name: id, type: "select", currentValue, options: values.map((value) => ({ name: value, value })) };
}
const openCode = profile === "opencode";
const model = select("model", openCode ? "one/demo" : "demo", openCode ? ["one/demo", "two/demo"] : ["demo"]);
const mode = select("mode", openCode ? "build" : "default", openCode ? ["build", "plan"] : ["default"]);
const effort = select("effort", "default", ["low", "high", "default"]);
function options() {
	return model.currentValue === "two/demo" ? [model, effort, mode] : [model, mode];
}
for await (const line of createInterface({ input: process.stdin })) {
	const { id, method, params } = JSON.parse(line);
	const reply = (result: object) => send({ id, result });
	if (method === "initialize")
		reply({
			protocolVersion: 1,
			agentCapabilities: {
				mcpCapabilities: { http: true },
				promptCapabilities: { image: true },
				sessionCapabilities: { resume: {} },
			},
		});
	if (method === "session/new" || method === "session/resume") {
		restored = method === "session/resume";
		connection = params.mcpServers[0];
		if (connection) await rpc("initialize", { protocolVersion: "2025-06-18" });
		reply({ sessionId: params.sessionId ?? profile, configOptions: options() });
	}
	if (method === "session/set_config_option") {
		const option = options().find((o) => o.id === params.configId);
		if (option?.options.some((o) => o.value === params.value)) option.currentValue = params.value;
		reply({ configOptions: options() });
	}
	if (method === "session/prompt") {
		let text = `${profile}: `;
		try {
			const question = String(params.prompt.at(-1).text);
			if (question === "Crash after dispatch" || question === "Hold after dispatch") {
				appendFileSync(process.argv[3], question + "\n");
				if (question.startsWith("Crash")) process.exit(7);
				await new Promise((resolve) => setTimeout(resolve, 25000));
			}
			if (question.includes("Title fixture") || question.includes("Child fixture")) {
				const title = question.includes("Child fixture")
					? "Unrelated subagent title"
					: "Understanding maple leaves";
				send({
					method: "session/update",
					params: { sessionId: params.sessionId, update: { sessionUpdate: "session_info_update", title } },
				});
			}
			if (!connection) throw new Error(restored ? "disabled (restored)" : "disabled");
			const { tools } = await rpc("tools/list");
			const names = tools?.map(({ name }) => name) ?? [];
			if (!names.includes("pi_codemode") || names.some((name) => /^(pi|mcp)__/.test(name)))
				throw new Error(`unexpected tools: ${names}`);
			if (question.includes("Child fixture")) {
				if (names.some((name) => name.startsWith("executor_"))) throw new Error("excess authority");
				text += "child scope OK";
			} else {
				const listed = question.startsWith("Executor ")
					? { sessions: [] }
					: await script("return await tools.pi__agent_to_agent__messages__list({})");
				if (!Array.isArray(listed.sessions)) throw new Error("bad session list");
				text += "messaging ready";
				if (question.startsWith("Executor ")) {
					if (names.includes("executor_execute") || names.includes("executor_unrelated"))
						throw new Error("exposed private tool");
					if (!names.includes("executor_capy")) {
						const attempt = await rpc("tools/call", {
							name: "executor_capy",
							arguments: { operation: "captains.list" },
						}).then(
							() => true,
							() => false,
						);
						if (attempt) throw new Error("stale access");
						text += " / unavailable";
					} else {
						const op =
							question === "Executor read"
								? "captains.list"
								: question === "Executor pause"
									? "tasks.get"
									: "threads.rename";
						try {
							const response = await rpc(
								"tools/call",
								question === "Executor resume"
									? {
											name: "executor_resume",
											arguments: { requestId: "held", response: { action: "accept" } },
										}
									: { name: "executor_capy", arguments: { operation: op } },
							);
							if (response.content?.[0]?.text.includes("Executor paused")) text += " / paused";
							if (
								response.content?.[0]?.text.includes("confirmed") &&
								!JSON.stringify(response).includes("never disclose")
							)
								text += " / confirmed";
						} catch {
							text += " / denied";
						}
					}
				}
				if (openCode && question === "Check native options.") {
					text += ` / ${model.currentValue} / ${effort.currentValue} / ${mode.currentValue}`;
					if (process.argv.includes("--dangerously-skip-permissions")) throw new Error("Unexpected bypass");
				}
				if (question === "Check other provider." && params.prompt[0].text.includes("Contact the other chat."))
					text += " / history";
				if (question === "Check permission flag.") {
					text += process.argv.includes("--dangerously-skip-permissions") ? " / YOLO" : " / normal";
					if (restored) text += " / resumed";
				}
				if (question === "Check restore." && restored) text += " / restored";
				if (question === "Verify subagent.") {
					const outcome = await script(
						'return await tools.pi__subagents__tools__spawn({ name: "check", task: "Child fixture", once: true })',
					);
					if (!outcome.text?.includes("child scope OK"))
						throw new Error("child mismatch: " + JSON.stringify(outcome));
					text += " / subagent";
				}
				if (question === "Return a picture." || question === "Executor pause") {
					send({
						method: "session/update",
						params: {
							sessionId: params.sessionId,
							update: {
								sessionUpdate: "agent_message_chunk",
								content: {
									type: "image",
									mimeType: "image/png",
									data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
								},
							},
						},
					});
					text += " / picture";
				}
				if (question === "Contact the other chat.") {
					const target = listed.sessions.find((s: { name: string }) => s.name === "Two");
					if (!target) throw new Error("target chat missing");
					const message = { session: target.session, message: "Hello, second profile." };
					await script(`return await tools.pi__agent_to_agent__messages__send(${JSON.stringify(message)})`);
					text += " / sent";
				} else if (question.includes("Hello, second profile.")) {
					text += question.includes('<sender kind="agent"') ? " / received" : " / missing sender";
				}
			}
		} catch (e) {
			text += String(e);
		}
		send({
			method: "session/update",
			params: {
				sessionId: params.sessionId,
				update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text } },
			},
		});
		reply({ stopReason: "end_turn" });
	}
}
