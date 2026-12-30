import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { it } from "node:test";
import { fileURLToPath } from "node:url";
import { gatewaySnippet } from "./gateway.ts";

const entry = fileURLToPath(new URL("./gateway.ts", import.meta.url));
const baseUrl = "https://gateway.invalid/openai/v1";
const models = ["models", "--base-url", baseUrl, "--model", "fixture-one"];

it("prints a separate compatible endpoint, only the supplied IDs and no resolved value", () => {
	const args = [...models, "--token-env", "SOL_CODEX_GATEWAY_KEY", "--model", "demo/fixture:two"];
	const { status, stderr, stdout } = spawnSync(process.execPath, [entry, ...args], {
		encoding: "utf8",
		env: { SOL_CODEX_GATEWAY_KEY: "mock-only" },
	});
	assert.equal(status, 0);
	assert.equal(stderr, "");
	assert.deepEqual(JSON.parse(stdout), {
		providers: {
			"sol-responses": {
				baseUrl,
				api: "openai-responses",
				apiKey: "$SOL_CODEX_GATEWAY_KEY",
				models: [{ id: "fixture-one" }, { id: "demo/fixture:two" }],
			},
		},
	});
	assert.ok(!JSON.stringify(gatewaySnippet(models)).includes("apiKey"));
});

it("requires an explicit route, no duplicate options, and distinct supported IDs", () => {
	for (const args of [
		["models", "--model", "fixture"],
		["models", "--base-url", baseUrl],
		["models", "--base-url", `${baseUrl}/responses`, "--model", "fixture"],
		[...models, "--base-url", baseUrl],
		[...models, "--model", "fixture-one"],
		[...models, "--model", "*"],
		[...models, "--model", baseUrl],
		[...models, "--token-env", "OPENAI_API_KEY"],
		["claude", "--base-url", "https://gateway.invalid"],
	]) {
		assert.throws(() => gatewaySnippet(args));
	}
});

it("never echoes arbitrary input in CLI diagnostics", () => {
	for (const args of [
		[...models, "--private-sample"],
		[...models, "--token-env", "private-sample"],
		["models", "--base-url", `${baseUrl}?key=private-sample`, "--model", "fixture"],
	]) {
		const { status, stderr, stdout } = spawnSync(process.execPath, [entry, ...args], { encoding: "utf8", env: {} });
		assert.equal(status, 1);
		assert.equal(stdout, "");
		assert.ok(stderr && !stderr.includes("private-sample"));
	}
});
