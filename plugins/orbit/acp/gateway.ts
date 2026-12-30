import { readFile } from "node:fs/promises";
import { isIPv4 } from "node:net";
import { homedir } from "node:os";
import { join } from "node:path";

/** A trusted route prefix, not a request URL. Check the raw form before URL normalization. */
export function gatewayBaseUrl(value: unknown, protocol: "responses" | "messages"): string {
	const invalid = "Expected a gateway base URL (HTTPS or loopback HTTP) without credentials, query or fragment.";
	if (typeof value !== "string") throw new Error(invalid);
	// Only plain route segments: no userinfo, escapes, ambiguous slashes or URL parameters.
	const parts = /^https?:\/\/([a-z0-9.-]+|\[[a-f0-9:]+\])(?::\d+)?((?:\/[a-z0-9._~-]+)*\/?)$/i.exec(value);
	const url = parts && URL.parse(value);
	if (!url || url.hostname !== parts[1].toLowerCase() || url.pathname !== (parts[2] || "/") || url.port === "0") {
		throw new Error(invalid);
	}
	const host = url.hostname;
	if (
		!host.startsWith("[") &&
		host.split(".").some((label) => !label || label.startsWith("-") || label.endsWith("-"))
	) {
		throw new Error(invalid);
	}
	const loopback = host === "localhost" || host === "[::1]" || (isIPv4(host) && host.startsWith("127."));
	if (!loopback && url.protocol !== "https:") throw new Error(invalid);
	const path = url.pathname.replace(/\/$/, "");
	if (/\/(?:sk-|(?:key|api[-_]?key|token|bearer|secret)(?:\/|$))/i.test(path)) throw new Error(invalid);
	if (/\/(?:responses|messages|chat\/completions)$/i.test(path) || (protocol === "messages" && /\/v1$/i.test(path))) {
		throw new Error("Use a gateway base URL. The client appends /responses or /v1/messages.");
	}
	return url.origin + path;
}

/** Only names for dedicated gateway credentials, never another client's ordinary login variable. */
export function gatewayTokenEnv(value: unknown): string {
	if (
		typeof value !== "string" ||
		!/^[A-Z][A-Z0-9_]*_(KEY|TOKEN)$/.test(value) ||
		!/(^|_)(SOL|ORBIT|GATEWAY)_/.test(value) ||
		/(^|_)(OAUTH|SESSION|SUBSCRIPTION)_/.test(value)
	) {
		throw new Error("Use a dedicated gateway environment variable name such as SOL_CLAUDE_GATEWAY_KEY.");
	}
	return value;
}

function object(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

export async function defaultSettings() {
	let config: unknown;
	try {
		config = JSON.parse(
			await readFile(join(homedir(), ".config", "pi", "server", "default", "gursh.orbit.json"), "utf8"),
		);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return {};
		throw new Error("Could not read gursh.orbit.json as JSON.");
	}
	if (!object(config)) throw new Error("Expected a JSON object in gursh.orbit.json.");
	return config;
}

export async function claudeGatewayEnv(native?: Record<string, unknown>): Promise<Record<string, string>> {
	const config = native ?? (await defaultSettings());
	if (!Object.hasOwn(config, "claude")) return {};
	const { claude } = config;
	if (!object(claude) || Object.keys(claude).some((key) => key !== "baseUrl" && key !== "tokenEnv")) {
		throw new Error("Expected claude: { baseUrl, tokenEnv } in gursh.orbit.json.");
	}
	const baseUrl = gatewayBaseUrl(claude.baseUrl, "messages");
	const token = process.env[gatewayTokenEnv(claude.tokenEnv)];
	if (!token || !/^[\x21-\x7e]+$/.test(token)) {
		throw new Error("Claude gateway tokenEnv is missing or invalid in the Orbit process environment.");
	}
	return { ANTHROPIC_BASE_URL: baseUrl, ANTHROPIC_AUTH_TOKEN: token };
}
