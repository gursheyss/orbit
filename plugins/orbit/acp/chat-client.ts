import { randomUUID } from "node:crypto";
import { interruption, unknownOutcome } from "./prompt-outcome.ts";
import { Handoff, type HandoffResult, lateBlocks, SCRIPT_TOOL } from "./handoff.ts";
import {
	type ContentBlock,
	methods,
	type PermissionOption,
	type RequestPermissionRequest,
	type RequestPermissionResponse,
	type SessionUpdate,
	type StopReason,
	type ToolCallUpdate,
	type Usage as TurnUsage,
} from "@agentclientprotocol/sdk/unstable";
import { NEVER_ASK } from "../provider/contract.ts";
import { changesOf, detailOf, optionsOf, textOf, toolOf } from "./protocol-parse.ts";
import type { AgentName, FileChange, Option, ToolKind } from "./types.ts";

import { AcpSession, type Pipe } from "./session.ts";
export { sessionRequest, type Pipe } from "./session.ts";

export type Permission = {
	readonly title: string;
	readonly detail: string;
	readonly changes: FileChange[];
	readonly answers: { id: string; name: string; allows: boolean }[];
};

export type Choice = { readonly model: string; readonly effort: string | undefined; readonly mode: string };

type Picture = { type: "image"; data: string; mimeType: string };

export class Step {
	picture?: Picture;
	readonly id: string;
	title = "";
	kind: ToolKind = "other";
	text = "";
	changes: FileChange[] = [];
	status: "running" | "done" | "failed" = "running";
	input: unknown;
	yielded = false;
	unfinished = false;
	held = false;

	asks: (Permission & { readonly answer: (id: string | undefined) => void }) | undefined;

	readonly stop: () => Promise<void>;
	#watching = new Set<() => void>();

	constructor(id: string, stop: () => Promise<void>) {
		this.id = id;
		this.stop = stop;
	}

	changed(): void {
		for (const look of this.#watching) look();
	}

	settled(signal: AbortSignal | undefined): Promise<void> {
		return new Promise((resolve, reject) => {
			const stop = () => {
				this.#watching.delete(look);
				signal?.removeEventListener("abort", aborted);
			};
			const look = () => {
				if (this.held) return;
				if (this.status === "running" && this.asks === undefined && !this.yielded) return;
				stop();
				resolve();
			};
			const aborted = () => {
				stop();
				reject(signal?.reason);
			};
			if (signal?.aborted === true) return reject(signal.reason);
			this.#watching.add(look);
			signal?.addEventListener("abort", aborted);
			look();
		});
	}
}

export type TurnEvent =
	| { readonly kind: "text" | "thought"; readonly text: string }
	| { readonly kind: "step"; readonly step: Step }
	| { readonly kind: "call"; readonly call: Handoff }
	| {
			readonly kind: "end";
			readonly denied: boolean;
			readonly error: string | undefined;
			readonly reason: StopReason | undefined;
	  };

export type Figures = {
	used: number;
	size: number;

	cost: number;
};

export class AgentChat {
	readonly #link: AcpSession;
	readonly #activity: (() => void) | undefined;
	#selectedMode: string | undefined;
	#denied = false;
	#restored = false;
	#options: readonly Option[] = [];
	#images = false;
	#steps = new Map<string, Step>();
	#calls = new Set<Handoff>();
	#yielded = new Set<Step>();
	#late: { id?: string; blocks: ContentBlock[] }[] = [];
	#deferred = new Set<Promise<void>>();
	#held = new Set<Step>();
	#received = new Set<string>();
	#pictures = new Set<string>();
	#pictureBytes = 0;
	#events: TurnEvent[] = [];
	#waiters: (() => void)[] = [];
	#turn: Promise<void> | undefined;
	#costOffset = 0;
	#freshCost = false;

	told = 0;
	readonly figures: Figures = { used: 0, size: 0, cost: 0 };

	last: TurnUsage | undefined;

	heard = 0;

	#inFlight = 0;
	#cancelled = 0;
	#interruptedThrough: number | undefined;
	get interruptedThrough() {
		return this.#interruptedThrough;
	}
	waiting: { blocks: ContentBlock[]; through: number } | undefined;
	get sentThrough() {
		return Math.max(this.heard, this.#inFlight, this.#cancelled, this.#interruptedThrough ?? 0);
	}
	session = "";

	constructor(at: {
		readonly servers?: import("./session.ts").Servers | undefined;
		readonly agent: AgentName;
		readonly activity?: () => void;
		readonly title?: ((name: string) => void) | undefined;
		readonly open: () => Promise<Pipe>;
		readonly folder: string;
		readonly resume?: string | undefined;
		readonly interruptedThrough?: number | undefined;
	}) {
		this.#activity = at.activity;
		this.#interruptedThrough = at.interruptedThrough;
		this.#link = new AcpSession({
			...at,
			update: (update) => this.#update(update),
			ask: (request) => this.#ask(request),
			ready: ({ id, restored, images, options }) => {
				this.#selectedMode = undefined;
				this.session = id;
				this.#restored = restored;
				this.#images = images;
				this.#options = options;
				this.#freshCost = restored;
				if (!restored) {
					this.#received.clear();
					this.heard = 0;
					this.#cancelled = 0;
					this.#costOffset = 0;
					this.figures.cost = 0;
					this.told = 0;
				}
			},
		});
	}

	get working(): boolean {
		return this.#turn !== undefined;
	}

	get busy(): boolean {
		return this.working || this.#calls.size > 0 || this.#deferred.size > 0;
	}

	handOff(code: string, origin?: string): Handoff | undefined {
		if (this.#turn === undefined) return undefined;
		const running = [...this.#steps.values()].filter(({ status }) => status === "running");
		const call = new Handoff(randomUUID(), code, origin);
		this.#calls.add(call);
		for (const step of running) this.#yield(step);
		this.#tell({ kind: "call", call });
		return call;
	}

	send(calls: readonly Handoff[]): void {
		const known = [...this.#calls];
		const beside = [...this.#steps.values()].some(
			(step) => step.status === "running" && !known.some((call) => call.owns(step)),
		);
		for (const call of calls) call.send(beside);
	}

	#sent(id: string): Handoff | undefined {
		return [...this.#calls].find((call) => call.sent && call.id === id);
	}

	handedOff(id: string): boolean {
		return this.#sent(id) !== undefined;
	}

	deliver(id: string, result: HandoffResult): void {
		const call = this.#sent(id);
		if (!call) return;
		this.#calls.delete(call);
		for (const step of this.#yielded) if (call.owns(step)) this.#yielded.delete(step);
		if (call.settle(result)) this.#received.add(id);
		else this.#late.push({ id, blocks: lateBlocks(`${SCRIPT_TOOL}:\n${call.code}`, result) });
		this.#resumeSteps();
		this.#activity?.();
	}

	forget(call: Handoff): void {
		this.#calls.delete(call);
		call.settle(undefined);
		this.#resumeSteps();
	}

	defer(request: string, result: Promise<HandoffResult>): void {
		for (const step of this.#steps.values())
			if (step.status === "running") {
				step.held = true;
				this.#held.add(step);
			}
		const wait = result.then((value) => {
			if (!this.#deferred.delete(wait)) return;
			this.#late.push({ blocks: lateBlocks(request, value) });
			this.#releaseSteps();
			this.#activity?.();
		});
		this.#deferred.add(wait);
	}

	async lateReady(): Promise<void> {
		if (!this.#late.length && this.#deferred.size) await Promise.race(this.#deferred);
	}

	dropLate(): void {
		this.#late = [];
		this.#deferred.clear();
		this.#releaseSteps();
	}

	#releaseSteps(): void {
		if (this.#deferred.size) return;
		for (const step of this.#held) {
			step.held = false;
			step.changed();
		}
		this.#held.clear();
	}

	get handing(): boolean {
		return this.#calls.size > 0;
	}

	received(id: string): boolean {
		return this.#received.has(id);
	}

	takeLate(): ContentBlock[] {
		return this.#late
			.splice(0)
			.flatMap(({ id, blocks }) => {
				if (id !== undefined) this.#received.add(id);
				return blocks;
			})
			.map((block) =>
				block.type === "image" && !this.#images
					? { type: "text", text: "[Image omitted: this agent cannot receive images.]" }
					: block,
			);
	}

	#yield(step: Step): void {
		step.yielded = true;
		this.#yielded.add(step);
		step.changed();
	}

	#resumeSteps(): void {
		if (this.#calls.size) return;
		for (const step of this.#yielded) {
			step.yielded = false;
			if (!step.unfinished) continue;
			step.unfinished = false;
			if (this.#turn) this.#tell({ kind: "step", step });
		}
		this.#yielded.clear();
	}

	#dropCalls(): void {
		for (const call of this.#calls) call.settle(undefined);
		this.#calls.clear();
		this.#yielded.clear();
		this.dropLate();
	}

	get options(): readonly Option[] {
		return this.#options;
	}

	async start(): Promise<boolean> {
		await this.#link.connect();
		return this.#restored;
	}

	async choose({ model, effort, mode }: Choice): Promise<void> {
		this.#selectedMode = undefined;
		await this.#set("model", model);
		if (effort !== undefined) await this.#set("effort", effort);
		if (!mode || NEVER_ASK.includes(mode)) throw new Error("Choose a permission mode that can ask for approval.");
		await this.#set("mode", mode);
		this.#selectedMode = mode;
	}

	prompt(content: readonly ContentBlock[], through = this.heard): void {
		const connection = this.#link.connection;
		if (connection === undefined || this.#turn !== undefined) throw new Error("The agent is not ready.");
		if (!this.#selectedMode || optionOf(this.#options, "mode")?.value !== this.#selectedMode)
			throw new Error("The agent has not confirmed the requested permission mode.");
		if (!this.#images && content.some(({ type }) => type === "image"))
			throw new Error("This agent cannot receive images. Choose an image-capable agent or send text instead.");
		const prompt = [...content];
		this.#denied = false;
		this.#inFlight = through;
		this.last = undefined;
		this.#turn = (async () => {
			let error: string | undefined;
			let reason: StopReason | undefined;
			try {
				const { stopReason, usage } = await connection.agent.request(methods.agent.session.prompt, {
					sessionId: this.session,
					prompt,
				});
				reason = stopReason;
				error = interruption(reason);
				this.last = usage ?? undefined;
			} catch (caught) {
				error = unknownOutcome(this.session, caught);
			}
			for (const step of this.#steps.values()) {
				step.asks?.answer(undefined);
				if (step.status === "running") step.status = error === undefined ? "done" : "failed";
				step.changed();
			}
			this.#steps.clear();
			this.#pictures.clear();
			this.#pictureBytes = 0;
			if (error === undefined) {
				this.heard = through;
				this.#interruptedThrough = undefined;
			} else {
				this.waiting = undefined;
				this.dropLate();
				this.#interruptedThrough = through;
			}
			this.#inFlight = 0;
			this.#turn = undefined;
			this.#tell({ kind: "end", error, reason, denied: this.#denied });
			this.#activity?.();
		})();
		this.#activity?.();
	}

	async next(ms?: number): Promise<TurnEvent | undefined> {
		if (this.#events.length === 0) {
			let timer: NodeJS.Timeout | undefined;
			await new Promise<void>((resolve) => {
				const done = () => {
					clearTimeout(timer);
					const at = this.#waiters.indexOf(done);
					if (at !== -1) this.#waiters.splice(at, 1);
					resolve();
				};
				this.#waiters.push(done);
				if (ms !== undefined) timer = setTimeout(done, ms);
			});
		}
		return this.#events.shift();
	}

	peek(): TurnEvent | undefined {
		return this.#events[0];
	}

	async stop(): Promise<void> {
		const turn = this.#turn;
		this.#dropCalls();
		if (!this.#link.connection && !turn) this.close();
		this.waiting = undefined;
		this.#cancelled = Math.max(this.#cancelled, this.#inFlight);
		if (turn !== undefined) {
			for (const step of this.#steps.values()) step.asks?.answer(undefined);
			const cancelled = this.#link.connection?.agent
				.notify(methods.agent.session.cancel, { sessionId: this.session })
				.catch(() => {});
			let timer: NodeJS.Timeout | undefined;
			const late = new Promise<"late">((resolve) => {
				timer = setTimeout(() => resolve("late"), STOP_MS);
			});

			if ((await Promise.race([Promise.all([cancelled, turn]), late])) === "late") {
				this.close();
				await turn;
			}
			clearTimeout(timer);
		}
		this.#dropCalls();
		this.#events = [];
		this.#activity?.();
	}

	close(): void {
		this.#dropCalls();
		this.#link.close();
	}

	async #set(wanted: "model" | "effort" | "mode", value: string): Promise<void> {
		const option = optionOf(this.#options, wanted);
		if (!option?.choices.some((choice) => choice.value === value)) {
			if (wanted === "effort" || (wanted === "model" && !option && value === "default")) return;
			throw new Error(`The agent on this machine does not offer ${wanted} '${value}'.`);
		}
		if (option.value === value) return;
		const connection = this.#link.connection;
		if (!connection) throw new Error("The agent is not ready.");
		const { configOptions } = await connection.agent.request(methods.agent.session.setConfigOption, {
			sessionId: this.session,
			configId: option.id,
			value,
		});
		this.#options = optionsOf(configOptions);
		if (wanted !== "effort" && optionOf(this.#options, wanted)?.value !== value)
			throw new Error(`The agent did not confirm ${wanted} '${value}'.`);
	}

	#tell(event: TurnEvent): void {
		this.#events.push(event);
		this.#waiters.shift()?.();
	}

	#update(update: SessionUpdate): void {
		switch (update.sessionUpdate) {
			case "agent_message_chunk":
			case "agent_thought_chunk":
				if (!this.#turn) return;
				if (update.sessionUpdate === "agent_message_chunk" && update.content.type === "image")
					this.#picture(update.content);
				if (update.content.type === "text" && update.content.text !== "")
					this.#tell({
						kind: update.sessionUpdate === "agent_message_chunk" ? "text" : "thought",
						text: update.content.text,
					});
				return;
			case "tool_call":
			case "tool_call_update":
				if (this.#turn && (update.sessionUpdate === "tool_call" || this.#steps.has(update.toolCallId)))
					this.#step(update);
				return;
			case "current_mode_update":
				this.#options = this.#options.map((option) =>
					option.id === "mode" ? { ...option, value: update.currentModeId } : option,
				);
				return;
			case "config_option_update":
				this.#options = optionsOf(update.configOptions);
				return;
			case "usage_update":
				if (update.used > 0) this.figures.used = update.used;
				this.figures.size = update.size;
				if (update.cost?.currency === "USD") {
					if (this.#freshCost) {
						this.#costOffset = update.cost.amount < this.told ? this.told : 0;
						this.#freshCost = false;
					}
					this.figures.cost = this.#costOffset + update.cost.amount;
				}
				return;
			default:
		}
	}

	#picture({ data, mimeType }: Picture): void {
		if (this.#pictures.has(data)) return;
		if (
			!/^image\/(?:png|jpeg|gif|webp)$/i.test(mimeType) ||
			!data ||
			!/^[A-Za-z0-9+/]+={0,2}$/.test(data) ||
			this.#pictureBytes + data.length > 16 * 1024 * 1024 ||
			this.#pictures.size >= 16
		) {
			this.#tell({
				kind: "text",
				text: "\n[Image omitted: unsupported format or over the Orbit image limit. Ask the agent to save it as a project file.]\n",
			});
			return;
		}
		this.#pictures.add(data);
		this.#pictureBytes += data.length;
		const picture = new Step(randomUUID(), async () => {});
		picture.title = "Image from agent";
		picture.picture = { type: "image", mimeType, data };
		picture.status = "done";
		this.#tell({ kind: "step", step: picture });
	}

	#step(call: ToolCallUpdate): Step {
		let step = this.#steps.get(call.toolCallId);
		const fresh = step === undefined;
		if (step === undefined) {
			step = new Step(call.toolCallId, () => this.stop());
			this.#steps.set(call.toolCallId, step);
		}
		if (call.rawInput !== undefined) step.input = call.rawInput;
		if (fresh && this.#calls.size) this.#yield(step);
		if (call.title != null) step.title = call.title;
		if (call.kind != null) step.kind = toolOf(call.kind);
		if (call.content != null) {
			step.text = textOf(call.content);
			step.changes = changesOf(call.content);
		}
		if (call.status === "completed") step.status = "done";
		if (call.status === "failed") step.status = "failed";
		step.changed();
		if (fresh) this.#tell({ kind: "step", step });
		for (const part of call.content ?? []) {
			if (part.type === "content" && part.content.type === "image") this.#picture(part.content);
		}
		return step;
	}

	#ask({ toolCall, options }: RequestPermissionRequest): Promise<RequestPermissionResponse> {
		if (this.#turn === undefined) return Promise.resolve({ outcome: { outcome: "cancelled" } });
		if (this.#steps.get(toolCall.toolCallId)?.asks) return Promise.resolve({ outcome: { outcome: "cancelled" } });
		const step = this.#step(toolCall);
		return new Promise((resolve) => {
			step.asks = {
				title: step.title,
				detail: detailOf(toolCall),
				changes: step.changes,
				answers: options.map(({ optionId, name, kind }: PermissionOption) => ({
					id: optionId,
					name,
					allows: kind.startsWith("allow"),
				})),
				answer: (id) => {
					if (step.asks?.answers.some((option) => option.id === id && !option.allows)) this.#denied = true;
					step.asks = undefined;
					resolve({
						outcome: id === undefined ? { outcome: "cancelled" } : { outcome: "selected", optionId: id },
					});
				},
			};
			step.changed();
		});
	}
}

const STOP_MS = 5_000;

const EFFORT = new Set(["effort", "reasoning_effort", "thought_level"]);

export function optionOf(options: readonly Option[], wanted: "model" | "effort" | "mode"): Option | undefined {
	return options.find(({ id }) => (wanted === "effort" ? EFFORT.has(id) : id === wanted));
}
