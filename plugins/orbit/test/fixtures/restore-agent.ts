import { createInterface } from "node:readline";
const say = (packet: object) => process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", ...packet })}\n`);
const mode = process.argv[2];
const agentCapabilities = {
	loadSession: mode === "load" || mode === "both",
	sessionCapabilities: mode === "both" || mode === "resume" ? { resume: {} } : {},
};
function message(sessionId: string, text: string) {
	say({
		method: "session/update",
		params: { sessionId, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text } } },
	});
}
function title(sessionId: string, text: string) {
	say({
		method: "session/update",
		params: { sessionId, update: { sessionUpdate: "session_info_update", title: text } },
	});
}
const configOptions = ["model", "mode"].map((id) => {
	const value = id === "model" ? "demo" : "default";
	return { id, name: id, type: "select", currentValue: value, options: [{ name: value, value }] };
});
let resumed = false;
createInterface({ input: process.stdin }).on("line", (line) => {
	const { id, method, params }: { id: string | number; method: string; params: { sessionId: string } } =
		JSON.parse(line);
	const reply = (result: object) => say({ id, result });
	switch (method) {
		case "initialize":
			return reply({ protocolVersion: 1, agentCapabilities });
		case "session/new":
			return reply({ sessionId: "fresh", configOptions });
		case "session/resume":
			title(params.sessionId, "Failed resume");
			resumed = true;
			return say({ id, error: { code: -32000, message: "missing session" } });
		case "session/load":
			if (mode === "both" && !resumed) process.exit(1);
			title(params.sessionId, "Restored title");
			title("unrelated", "Other session");
			message(params.sessionId, "old");
			return reply({ configOptions });
		case "session/prompt":
			title("unrelated", "Not current");
			title(params.sessionId, "Live title");
			message(params.sessionId, `live:${params.sessionId}`);
			return reply({ stopReason: "end_turn" });
		default:
			process.exit(1);
	}
});
