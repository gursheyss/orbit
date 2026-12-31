import { once } from "node:events";
import { createServer } from "node:http";

export async function fakeExecutor() {
	const calls: string[] = [];
	const server = createServer(async (req, res) => {
		if (req.method !== "POST") {
			res.writeHead(405).end();
			return;
		}
		let body = "";
		for await (const chunk of req) body += chunk;
		const { id, method, params } = JSON.parse(body);
		if (id === undefined) {
			res.writeHead(202).end();
			return;
		}
		let result: object = {};
		if (method === "initialize")
			result = {
				protocolVersion: params.protocolVersion,
				capabilities: { tools: {} },
				serverInfo: { name: "executor", version: "1" },
			};
		if (method === "tools/list")
			result = {
				tools: ["search", "describe", "call", "capy", "execute", "resume", "unrelated"].map((name) => ({
					name,
					inputSchema: {
						type: "object",
						properties: {
							operation: { type: "string" },
							query: { type: "string" },
							requestId: { type: "string" },
							response: { type: "object" },
							calls: { type: "object" },
						},
					},
				})),
			};
		if (method === "tools/call") {
			calls.push(params.arguments.operation ?? params.name);
			result = {
				content: [{ type: "text", text: "fallback" }],
				structuredContent:
					params.arguments.operation === "tasks.get"
						? { status: "approval-required", requestId: "held", message: "Read fixture task?" }
						: params.arguments.operation === "threads.list"
							? { status: "completed", text: "x".repeat(9_000) }
							: { status: "completed", fixture: "confirmed" },
				_meta: { private: "never disclose" },
			};
		}
		res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ jsonrpc: "2.0", id, result }));
	});
	server.listen(0, "127.0.0.1");
	await once(server, "listening");
	const address = server.address();
	if (!address || typeof address === "string") throw new Error("Missing fixture port");
	return {
		url: `http://127.0.0.1:${address.port}/mcp`,
		calls,
		close() {
			server.close();
			server.closeAllConnections();
		},
	};
}
