import { createHash } from "node:crypto";
import type { Message } from "@earendil-works/pi-roam/v1/worker";

export type Receipt = { id: string; at: number; interrupted?: true };
export function scopeOf(provider: string, conversation: string, identity: string | undefined, folder: string) {
	const scope = createHash("sha256")
		.update(JSON.stringify([conversation, identity, folder]))
		.digest("hex");
	return `${provider}/v2:${scope}`;
}

export function receiptOf(messages: readonly Message[], provider: string) {
	const last = messages.findLast(
		(m) =>
			m.role === "assistant" &&
			m.responseId?.startsWith(`${provider}/`) &&
			(m.stopReason === "stop" ||
				m.stopReason === "toolUse" ||
				m.stopReason === "aborted" ||
				m.stopReason === "error"),
	);
	if (last?.role !== "assistant" || !last.responseId) return undefined;
	const receipt: Receipt = { id: last.responseId, at: last.timestamp };
	if (last.stopReason !== "stop") receipt.interrupted = true;
	return receipt;
}

export function restore(receipt: Receipt | undefined, scope: string, provider: string) {
	if (!receipt) return undefined;
	const prefix = receipt.id.startsWith(`${provider}/v2:`) ? `${scope}/` : `${provider}/`;
	if (!receipt.id.startsWith(prefix)) return undefined;
	const session = receipt.id.slice(prefix.length);
	if (!session) return undefined;
	return receipt.interrupted ? { session, interruptedThrough: receipt.at } : { session, heard: receipt.at };
}
