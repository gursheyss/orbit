import { parseArgs } from "node:util";
import { gatewayBaseUrl, gatewayTokenEnv } from "../plugins/orbit/acp/gateway.ts";

const usage = `Usage:
  node scripts/gateway.ts models --base-url URL --model ID [--model ID ...] [--token-env NAME]
  node scripts/gateway.ts claude --base-url URL --token-env NAME`;

function flags(args: string[]) {
	try {
		const { values } = parseArgs({
			args,
			options: {
				"base-url": { type: "string", multiple: true },
				"token-env": { type: "string", multiple: true },
				model: { type: "string", multiple: true },
			},
		});
		return values;
	} catch {
		// parseArgs errors can include arbitrary user input.
		throw new Error(usage);
	}
}

/** Formats a snippet only. No config reads, environment lookup, network or file writes. */
export function gatewaySnippet([command, ...args]: string[]) {
	const { "base-url": urls, "token-env": names = [], model: ids = [] } = flags(args);
	if (urls?.length !== 1 || names.length > 1) throw new Error(usage);
	if (command === "claude") {
		if (ids.length || !names.length) throw new Error(usage);
		return { claude: { baseUrl: gatewayBaseUrl(urls[0], "messages"), tokenEnv: gatewayTokenEnv(names[0]) } };
	}
	if (command !== "models" || !ids.length) throw new Error(usage);
	const modelId = (id: string) => id.split("/").every((part) => /^(?!sk-)[a-z0-9][a-z0-9._:-]*$/i.test(part));
	if (new Set(ids).size !== ids.length || !ids.every(modelId)) {
		throw new Error("Supply a separate --model for each distinct, supported model ID.");
	}
	return {
		providers: {
			"sol-responses": {
				baseUrl: gatewayBaseUrl(urls[0], "responses"),
				api: "openai-responses",
				...(names.length ? { apiKey: `$${gatewayTokenEnv(names[0])}` } : {}),
				models: ids.map((id) => ({ id })),
			},
		},
	};
}

if (import.meta.main) {
	try {
		console.log(JSON.stringify(gatewaySnippet(process.argv.slice(2)), null, 2));
	} catch (error) {
		console.error(error instanceof Error ? error.message : usage);
		process.exitCode = 1;
	}
}
