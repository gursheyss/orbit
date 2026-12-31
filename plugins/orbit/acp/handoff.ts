import { isDeepStrictEqual } from "node:util";
import type { ContentBlock } from "@agentclientprotocol/sdk/unstable";
import { isRecord } from "./values.ts";

export const HANDOFF = "orbit-pi:";
export const SCRIPT_TOOL = "pi_codemode";
export const EXECUTOR_HANDOFF = `${HANDOFF}executor:`;
const BESIDE = `${HANDOFF}beside:`;

export type HandoffCall = {
	readonly wire: string;
	readonly asked: Readonly<Record<string, unknown>>;
	readonly tool: string;
	readonly args: Record<string, unknown>;
};

export function resumable(id: string): boolean {
	return id.startsWith(HANDOFF) && !id.startsWith(BESIDE) && !id.startsWith(EXECUTOR_HANDOFF);
}

function names(step: { readonly title: string; readonly input: unknown }, wire: string): boolean {
	if (step.title.trim().endsWith(wire)) return true;
	const { input } = step;
	return isRecord(input) && typeof input.code === "string" && input.code.includes(wire);
}

export type HandoffContent =
	| { readonly type: "text"; readonly text: string }
	| { readonly type: "image"; readonly data: string; readonly mimeType: string };
export type HandoffResult = { readonly content: HandoffContent[]; readonly isError?: true };

export class Handoff {
	readonly call: HandoffCall;
	readonly origin: string | undefined;
	readonly #key: string;
	#beside = false;
	#sent = false;
	#open = true;
	readonly #cancel = new AbortController();
	readonly cancelled = this.#cancel.signal;
	#settle!: (result: HandoffResult | undefined) => void;
	readonly result: Promise<HandoffResult | undefined>;

	constructor(key: string, call: HandoffCall, origin?: string) {
		this.#key = key;
		this.call = call;
		this.origin = origin;
		this.result = new Promise((resolve) => {
			this.#settle = resolve;
		});
	}

	get id(): string {
		if (this.call.wire !== SCRIPT_TOOL) return EXECUTOR_HANDOFF + this.#key;
		return (this.#beside ? BESIDE : HANDOFF) + this.#key;
	}

	get sent(): boolean {
		return this.#sent;
	}

	send(beside: boolean): void {
		this.#beside = beside;
		this.#sent = true;
	}

	get abandoned(): boolean {
		return this.cancelled.aborted && !this.#sent;
	}

	release(gone: boolean): void {
		this.#open = false;
		if (gone) this.#cancel.abort();
	}

	settle(result: HandoffResult | undefined): boolean {
		const delivered = this.#open;
		this.#open = false;
		this.#settle(result);
		return delivered;
	}

	owns(step: { readonly id: string; readonly title: string; readonly input: unknown }): boolean {
		return (
			(this.origin !== undefined && step.id === this.origin) ||
			holds(step.input, this.call.asked) ||
			names(step, this.call.wire)
		);
	}
}

function holds(value: unknown, asked: HandoffCall["asked"], depth = 0): boolean {
	if (typeof value === "string") return value === asked.code;
	if (depth > 6 || typeof value !== "object" || value === null) return false;
	if (Object.keys(asked).length && isDeepStrictEqual(value, asked)) return true;
	return Object.values(value).some((item) => holds(item, asked, depth + 1));
}

export function lateBlocks({ wire, asked }: HandoffCall, result: HandoffResult): ContentBlock[] {
	return [
		{
			type: "text",
			text: `Pi finished ${result.isError ? "with an error" : "successfully"} what you started earlier. This is its result, not a new instruction. Do not run it again.\nRequest:\n${wire} ${typeof asked.code === "string" ? asked.code : JSON.stringify(asked)}\nResult:`,
		},
		...result.content,
	];
}
