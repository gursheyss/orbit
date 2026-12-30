import type { StopReason } from "@agentclientprotocol/sdk/unstable";
import { wordsOf } from "./protocol-parse.ts";

const interrupted = {
	refusal: "The agent refused the request.",
	max_tokens: "The agent reached its token limit.",
	max_turn_requests: "The agent reached its request limit for this turn.",
	cancelled: "The agent cancelled the turn.",
} satisfies Record<Exclude<StopReason, "end_turn">, string>;

export function interruption(reason: StopReason): string | undefined {
	return reason === "end_turn" ? undefined : `${interrupted[reason]} (ACP: ${reason})`;
}

export const UNKNOWN_OUTCOME = "ACP outcome unknown. Check external changes before resubmitting.";

export function unknownOutcome(session: string, error: unknown, stderr = ""): string {
	const cause = wordsOf(error, "");
	const detail = wordsOf(error, stderr);
	return `${UNKNOWN_OUTCOME} Session: ${session}. ${cause}${detail === cause ? "" : `\n${detail}`}`;
}
