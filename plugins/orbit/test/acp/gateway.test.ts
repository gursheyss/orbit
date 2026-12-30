import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { it, type TestContext } from "node:test";
import { claudeGatewayEnv, gatewayBaseUrl, gatewayTokenEnv } from "../../acp/gateway.ts";

const baseUrl = "https://gateway.invalid/anthropic";
const tokenEnv = "ORBIT_MOCK_CLAUDE_GATEWAY_KEY";

async function configFile(t: TestContext) {
	const home = await mkdtemp(join(tmpdir(), "orbit-gateway-"));
	const oldHome = process.env.HOME;
	process.env.HOME = home;
	t.after(async () => {
		if (oldHome === undefined) delete process.env.HOME;
		else process.env.HOME = oldHome;
		delete process.env[tokenEnv];
		await rm(home, { recursive: true, force: true });
	});
	assert.equal(homedir(), home);
	delete process.env[tokenEnv];
	const dir = join(home, ".config", "pi", "server", "default");
	await mkdir(dir, { recursive: true });
	return join(dir, "gursh.orbit.json");
}

it("leaves ordinary Claude launches alone until a local claude entry exists", async (t) => {
	const file = await configFile(t);
	process.env[tokenEnv] = "mock-only";
	assert.deepEqual(await claudeGatewayEnv(), {});
	await writeFile(file, JSON.stringify({ other: {} }));
	assert.deepEqual(await claudeGatewayEnv(), {});
	await writeFile(file, JSON.stringify({ claude: { baseUrl: `${baseUrl}/`, tokenEnv } }));
	assert.deepEqual(await claudeGatewayEnv(), { ANTHROPIC_BASE_URL: baseUrl, ANTHROPIC_AUTH_TOKEN: "mock-only" });
	assert.deepEqual(await claudeGatewayEnv({}), {});
	assert.deepEqual(await claudeGatewayEnv({ claude: { baseUrl: "https://native.invalid", tokenEnv } }), {
		ANTHROPIC_BASE_URL: "https://native.invalid",
		ANTHROPIC_AUTH_TOKEN: "mock-only",
	});
	assert.equal(process.env[tokenEnv], "mock-only");
	await rm(file);
	assert.deepEqual(await claudeGatewayEnv(), {});
});

it("rejects invalid configs without echoing input or attaching a parser error", async (t) => {
	const file = await configFile(t);
	const marker = "private-sample";
	process.env[tokenEnv] = "mock-only";
	for (const input of [
		`{"claude":${marker}}`,
		"null",
		"[]",
		...[
			null,
			false,
			[],
			{},
			{ baseUrl },
			{ tokenEnv },
			{ baseUrl, tokenEnv, apiKey: marker },
			{ baseUrl: `https://${marker}@gateway.invalid`, tokenEnv },
			{ baseUrl, tokenEnv: marker },
			{ baseUrl, tokenEnv: "$SOL_KEY" },
			{ baseUrl, tokenEnv: "!command" },
		].map((claude) => JSON.stringify({ claude })),
	]) {
		await writeFile(file, input);
		await assert.rejects(claudeGatewayEnv, (error: Error) => !error.message.includes(marker) && !error.cause);
	}
});

it("requires a dedicated gateway variable, not another client's login", () => {
	for (const name of ["ANTHROPIC_API_KEY", "CLAUDE_CODE_OAUTH_TOKEN", "OPENAI_API_KEY", "SOL_OAUTH_TOKEN"]) {
		assert.throws(() => gatewayTokenEnv(name), /gateway environment variable/);
	}
});

it("fails closed on missing or malformed environment values, and rereads the value on launch", async (t) => {
	const file = await configFile(t);
	await writeFile(file, JSON.stringify({ claude: { baseUrl, tokenEnv } }));
	await assert.rejects(claudeGatewayEnv, /tokenEnv/);
	for (const token of ["", " ", "mock\ninvalid", "Bearer mock"]) {
		process.env[tokenEnv] = token;
		await assert.rejects(claudeGatewayEnv, (error: Error) => !error.message.includes("mock"));
	}
	process.env[tokenEnv] = "local-fixture";
	assert.equal((await claudeGatewayEnv()).ANTHROPIC_AUTH_TOKEN, "local-fixture");
});

it("allows plain HTTP only for unambiguous loopback hosts", () => {
	for (const host of ["localhost", "127.0.0.1", "127.0.0.2", "[::1]"]) {
		const local = `http://${host}:8080`;
		assert.equal(gatewayBaseUrl(local, "messages"), local);
	}
	for (const bad of [
		"file:///tmp",
		"http://gateway.invalid",
		"http://localhost.invalid",
		"http://127.0.0.1.invalid",
		"http://127.1",
		"http://0.0.0.0",
		"https://user:pass@gateway.invalid",
		"https://gateway..invalid",
		"https://gateway.invalid\\@host.invalid",
		`${baseUrl}?key=value`,
		`${baseUrl}#value`,
		`${baseUrl}/%3Fkey`,
		`${baseUrl}/../tenant`,
		`${baseUrl}/sk-example`,
		`${baseUrl}/token/example`,
		`${baseUrl}/v1/messages`,
		`${baseUrl}/v1`,
	]) {
		assert.throws(() => gatewayBaseUrl(bad, "messages"), /base URL/);
	}
});
