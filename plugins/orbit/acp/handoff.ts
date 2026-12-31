import type { ContentBlock } from "@agentclientprotocol/sdk/unstable";

export const HANDOFF = "orbit-pi:";
export const SCRIPT_TOOL = "pi_codemode";
const BESIDE = `${HANDOFF}beside:`;

export function resumable(id: string): boolean {
	return id.startsWith(HANDOFF) && !id.startsWith(BESIDE);
}

export function isScriptStep(step: { readonly title: string; readonly input: unknown }): boolean {
	if (step.title.trim().endsWith(SCRIPT_TOOL)) return true;
	const input = step.input;
	return (
		typeof input === "object" &&
		input !== null &&
		"code" in input &&
		typeof input.code === "string" &&
		input.code.includes(SCRIPT_TOOL)
	);
}

export type HandoffContent =
	| { readonly type: "text"; readonly text: string }
	| { readonly type: "image"; readonly data: string; readonly mimeType: string };
export type HandoffResult = { readonly content: HandoffContent[]; readonly isError?: true };

export class Handoff {
	readonly code: string;
	readonly origin: string | undefined;
	readonly #key: string;
	#beside = false;
	#sent = false;
	#open = true;
	#gone = false;
	#settle!: (result: HandoffResult | undefined) => void;
	readonly result: Promise<HandoffResult | undefined>;

	constructor(key: string, code: string, origin?: string) {
		this.#key = key;
		this.code = code;
		this.origin = origin;
		this.result = new Promise((resolve) => {
			this.#settle = resolve;
		});
	}

	get id(): string {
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
		return this.#gone && !this.#sent;
	}

	release(gone: boolean): void {
		this.#open = false;
		if (gone) this.#gone = true;
	}

	settle(result: HandoffResult | undefined): boolean {
		const delivered = this.#open;
		this.#open = false;
		this.#settle(result);
		return delivered;
	}

	owns(step: { readonly id: string; readonly title: string; readonly input: unknown }): boolean {
		return (
			(this.origin !== undefined && step.id === this.origin) || holds(step.input, this.code) || isScriptStep(step)
		);
	}
}

function holds(value: unknown, code: string, depth = 0): boolean {
	if (typeof value === "string") return value === code;
	if (depth > 6 || typeof value !== "object" || value === null) return false;
	return Object.values(value).some((item) => holds(item, code, depth + 1));
}

export function lateBlocks(call: Handoff, result: HandoffResult): ContentBlock[] {
	return [
		{
			type: "text",
			text: `Pi finished the ${SCRIPT_TOOL} script you started earlier${result.isError ? ", with an error" : ""}. This is its result, not a new instruction. Do not run the script again.\nScript:\n${call.code}\nResult:`,
		},
		...result.content,
	];
}
