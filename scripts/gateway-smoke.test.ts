import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { it } from "node:test";
import {
	anthropicMessagesApi,
	normalizeContext,
	openAIResponsesApi,
	type Api,
	type Model,
} from "@earendil-works/pi-roam/v1/worker";
import { claudeGatewayEnv } from "../plugins/orbit/acp/gateway.ts";
import { gatewaySnippet } from "./gateway.ts";

// A synthetic loopback origin. Pi's real protocol clients run against in-memory SSE, never a socket.
const origin = "http://127.0.0.1:9876";
const fixture = "mock-gateway-only";

async function smoke(
	model: Pick<Model<Api>, "id" | "api" | "baseUrl">,
	auth: { apiKey: string } | { headers: { Authorization: string } },
	events: { type: string; [field: string]: unknown }[],
) {
	const messages = model.api === "anthropic-messages";
	const client = messages ? anthropicMessagesApi() : openAIResponsesApi();
	const requests: Request[] = [];
	const stream = client.stream(
		{
			...model,
			provider: "compatible",
			name: "Mock",
			input: ["text"],
			reasoning: false,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			contextWindow: 4096,
			maxTokens: 32,
		},
		normalizeContext({ messages: [{ role: "user", content: "ping", timestamp: 1 }] }),
		{
			...auth,
			maxRetries: 0,
			transport: "sse",
			fetch: async (url, init) => {
				requests.push(new Request(url, init));
				const sse = events.map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join("");
				return new Response(sse, { headers: { "content-type": "text/event-stream" } });
			},
		},
	);
	let text = "";
	for await (const event of stream) if (event.type === "text_delta") text += event.delta;
	assert.equal(requests.length, 1);
	const [request] = requests;
	const url = new URL(request.url);
	assert.equal(url.origin, origin);
	assert.equal(url.pathname, messages ? "/anthropic/v1/messages" : "/openai/v1/responses");
	assert.equal(request.method, "POST");
	assert.ok(request.headers.get("authorization") === `Bearer ${fixture}`);
	assert.ok(!request.headers.has("x-api-key"));
	if (messages) assert.ok(request.headers.has("anthropic-version"));
	const body = await request.json();
	assert.equal(body.model, model.id);
	assert.equal(body.stream, true);
	assert.match(JSON.stringify(messages ? body.messages : body.input), /ping/);
	assert.equal((await stream.result()).stopReason, "stop");
	assert.equal(text, "pong");
}

it("streams Responses with the generated compatible endpoint and a mock key lookup", async () => {
	const { providers } = gatewaySnippet([
		"models",
		"--base-url",
		`${origin}/openai/v1`,
		"--token-env",
		"SOL_MOCK_KEY",
		"--model",
		"mock-coder",
	]);
	assert.ok(providers);
	const { api, baseUrl, models, apiKey } = providers["sol-responses"];
	assert.equal(api, "openai-responses");
	assert.equal(apiKey, "$SOL_MOCK_KEY");
	const env: Record<string, string> = { SOL_MOCK_KEY: fixture };
	const message = { id: "msg_mock", type: "message", role: "assistant", content: [] };
	const item = { ...message, content: [{ type: "output_text", text: "pong", annotations: [] }] };
	const response = { id: "resp_mock", status: "completed", output: [item] };
	await smoke({ api, baseUrl, id: models[0].id }, { apiKey: env[apiKey.slice(1)] }, [
		{ type: "response.created", response: { id: response.id, status: "in_progress" } },
		{ type: "response.output_item.added", output_index: 0, item: message },
		{ type: "response.output_text.delta", output_index: 0, content_index: 0, delta: "pong" },
		{ type: "response.output_item.done", output_index: 0, item },
		{ type: "response.completed", response },
	]);
});

it("streams Messages using the local Claude config's route and bearer header", async (t) => {
	const home = await mkdtemp(join(tmpdir(), "orbit-smoke-"));
	const oldHome = process.env.HOME;
	t.after(async () => {
		if (oldHome === undefined) delete process.env.HOME;
		else process.env.HOME = oldHome;
		delete process.env.SOL_MOCK_KEY;
		await rm(home, { recursive: true, force: true });
	});
	process.env.HOME = home;
	assert.equal(homedir(), home);
	process.env.SOL_MOCK_KEY = fixture;
	const config = gatewaySnippet(["claude", "--base-url", `${origin}/anthropic`, "--token-env", "SOL_MOCK_KEY"]);
	const dir = join(home, ".config", "pi", "server", "default");
	await mkdir(dir, { recursive: true });
	await writeFile(join(dir, "gursh.orbit.json"), JSON.stringify(config));
	const { ANTHROPIC_BASE_URL: baseUrl, ANTHROPIC_AUTH_TOKEN: token } = await claudeGatewayEnv();
	const model = { api: "anthropic-messages", baseUrl, id: "mock-writer" };
	const message = { id: "msg_mock", role: "assistant", model: model.id, content: [], usage: { input_tokens: 1 } };
	await smoke(model, { headers: { Authorization: `Bearer ${token}` } }, [
		{ type: "message_start", message },
		{ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
		{ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "pong" } },
		{ type: "content_block_stop", index: 0 },
		{ type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 1 } },
		{ type: "message_stop" },
	]);
});
