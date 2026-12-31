import type { JsonObject } from "@earendil-works/pi-roam/v1/worker";

export function isRecord(value: unknown): value is JsonObject {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function stderrTail(env: Record<string, string>) {
	let text = "";
	let omitted = 0;
	return {
		add(bytes: Uint8Array) {
			if (env.ANTHROPIC_AUTH_TOKEN) return;
			const all = text + Buffer.from(bytes).toString();
			omitted += Math.max(0, all.length - 2_000);
			text = all.slice(-2_000);
		},
		failed(message: string) {
			text ||= message;
		},
		read: () => (omitted ? `[${omitted} characters omitted] ${text}` : text),
	};
}
