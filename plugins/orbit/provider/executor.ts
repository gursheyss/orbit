import { hash, randomUUID } from "node:crypto";
import {
	type Context,
	type JsonValue,
	type RequestId,
	type SessionId,
	SessionRequestWrites,
	withAbortSignal,
} from "@earendil-works/pi-roam/v1";
import { defineTool } from "@earendil-works/pi-roam/v1/worker/harness";
import {
	chord,
	CODEMODE_TOOL_NAME,
	hook,
	ToolTask,
	RequestSettled,
	raiseAsAgents,
	withRequestInvocation,
	type JsonObject,
	type Tool,
} from "@earendil-works/pi-roam/v1/worker";
import { EXECUTOR_HANDOFF, HANDOFF, type HandoffResult } from "../acp/handoff.ts";
import { wordsOf } from "../acp/protocol-parse.ts";
import { isRecord } from "../acp/values.ts";
import { EXECUTOR_TOOL, ExecutorArgs, PermissionRequest } from "./contract.ts";
import type { AgentName } from "../acp/types.ts";
import type { Interaction } from "./checkpoints.ts";

const prefix = "mcp__executor__";
const RESUME = `${prefix}resume`;
const advertised = new Map([
	[
		"search",
		"Find operations on Pi's hosted Executor (including Capy). Use this connection instead of signing into another CLI. Use executor_describe then executor_call.",
	],
	["describe", "Look up Executor operations by exact path from executor_search, including complete argument types."],
	[
		"call",
		"Use Pi's hosted Executor to call an app operation by exact path. Prefer a single call. Pi asks a person before actions. If paused, show the approval or input request to the user; never repeat the action.",
	],
	[
		"capy",
		"Access Capy through Pi's signed-in Executor. Call with {} for operations or use executor_search with namespace capy. Never repeat a paused operation.",
	],
	[
		"resume",
		"Continue only a pending request returned here. A person must approve an answer. For an approval URL, have them respond there first and supply only requestId. Never repeat the original action.",
	],
]);
const reads = new Set([
	"captains.list",
	"captains.get",
	"captains.crew",
	"threads.list",
	"threads.get",
	"messages.list",
	"tasks.list",
	"tasks.get",
	"tasks.messages",
	"folders.threads",
	"folders.list",
	"docks.list",
]);
export function executorName(wire: string) {
	if (!wire.startsWith("executor_")) return;
	const key = wire.slice("executor_".length);
	return advertised.has(key) ? prefix + key : undefined;
}
export function executorTool(tool: Tool, pin: string | undefined) {
	if (!pin || !("thing" in tool) || tool.thing !== pin || !tool.name.startsWith(prefix)) return;
	const key = tool.name.slice(prefix.length);
	const description = advertised.get(key);
	if (description) return { name: `executor_${key}`, description, inputSchema: tool.parameters };
}
export function readOnly(name: string, args: JsonObject) {
	if (name === prefix + "search" || name === prefix + "describe") return true;
	if (name === prefix + "capy")
		return Object.keys(args).length === 0 || (typeof args.operation === "string" && reads.has(args.operation));
	if (name !== prefix + "call" || !isRecord(args.calls)) return false;
	const path = args.calls.path;
	return typeof path === "string" && path.startsWith("tools.capy.") && reads.has(path.slice("tools.capy.".length));
}
export function operation(name: string, args: JsonObject) {
	const action =
		name === prefix + "capy"
			? args.operation
			: name === prefix + "call" && isRecord(args.calls)
				? args.calls.path
				: undefined;
	return typeof action === "string" && /^[A-Za-z0-9_.-]{1,160}$/.test(action) ? action : name.slice(prefix.length);
}
const CODING = new Set(["bash", "powershell", "read", "write", "edit"]);
export function scriptRefusal(
	name: string,
	args: JsonObject,
	thing: string | undefined,
	hosted: (thing: string) => boolean,
	native: (provider: string) => boolean = () => false,
	callable: readonly Tool[] = [],
) {
	if (name.startsWith(prefix) || (thing !== undefined && hosted(thing)))
		return "Use the executor_* tools for Executor: Orbit asks a person before actions";
	if (CODING.has(name)) return `Use your own tools instead of ${name}`;
	if (name !== "pi__subagents__tools__spawn" && name !== "pi__subagents__tools__update") return;
	const { model, tools } = args;
	if (isRecord(model) && typeof model.provider === "string" && native(model.provider)) {
		if (!Array.isArray(tools)) return "Give a subagent on a Pi model an explicit tools list";
		const reachesExecutor = (given: unknown) =>
			typeof given !== "string" ||
			`${given}__`.startsWith(prefix) ||
			callable.some(
				(tool) =>
					(tool.name === given || tool.name.startsWith(`${given}__`)) &&
					"thing" in tool &&
					typeof tool.thing === "string" &&
					hosted(tool.thing),
			);
		return tools.some(reachesExecutor) ? "Subagents cannot use Executor: call executor_* yourself" : undefined;
	}
	if (name === "pi__subagents__tools__update" && tools === null)
		return "Give the tools list together with the subagent's Pi model";
	if (["model", "tools", "schema"].some((key) => args[key] != null))
		return "Subagents on Orbit models use your model and native tools: leave out model, tools and schema, or choose a Pi model";
}
export type LiveExecutor = (
	conversation: string,
	provider: string,
	call: string,
) => { readonly replies: ExecutorReplies; readonly cancelled: AbortSignal } | undefined;
type Review = { readonly fingerprint: string; readonly request: RequestId };
const REVIEW = "orbit.executor";

function withdraw(session: SessionId, request: RequestId, context: Context): Promise<void> {
	return chord(async (ctx) => {
		await (await ctx.get(SessionRequestWrites, { session })).withdraw({ request }, ctx);
	}, context).catch(() => {});
}

export function executorGate(
	session: () => SessionId | undefined,
	agents: ReadonlyMap<string, AgentName>,
	live: LiveExecutor,
	hosted: (thing: string) => boolean = () => false,
) {
	return hook(ToolTask, {
		beforeTool: async (call, api, ctx) => {
			const parent = call.parent?.callId;
			if (!parent?.startsWith(HANDOFF)) return;
			const agent = await api.agent(ctx);
			const tool = agent.callable.find(({ name }) => name === call.name);
			if (!parent.startsWith(EXECUTOR_HANDOFF)) {
				const thing = tool && "thing" in tool && typeof tool.thing === "string" ? tool.thing : undefined;
				const block = scriptRefusal(
					call.name,
					call.arguments,
					thing,
					hosted,
					(id) => !agents.has(id),
					agent.callable,
				);
				return block ? { block } : undefined;
			}

			const asked = await api.memo<Review>(REVIEW, ctx);
			const refuse = async (block: string) => {
				const at = session();
				if (asked && at) await withdraw(at, asked.request, ctx);
				return { block };
			};
			const id = agent.model?.provider ?? "";
			const provider = agents.get(id);
			const current = live(String(api.conversationId), id, parent)?.replies;
			const pin = current?.currentPin();
			if (
				!pin ||
				current?.pin !== pin ||
				!provider ||
				!agent.tools.some((t) => t.name === CODEMODE_TOOL_NAME) ||
				!tool ||
				!executorTool(tool, pin)
			)
				return refuse("Orbit Executor grant changed");
			if (readOnly(call.name, call.arguments)) return;
			const resume = call.name === RESUME;
			const pending = resume ? current.review(call.arguments) : undefined;
			if (resume && !pending) return refuse("No matching Executor interaction");
			const detail = JSON.stringify(resume ? { pending, proposedAnswer: call.arguments } : call.arguments, null, 2);
			if (detail.length > 20000) return refuse("Executor request too large for review. Send a smaller operation.");
			const fingerprint = hash("sha256", JSON.stringify([parent, pin, call.name, tool.parameters, detail]));
			if (asked && asked.fingerprint !== fingerprint) return refuse("Executor operation changed during approval");

			const settled = asked && (await api.readSignal(RequestSettled, asked.request, ctx));
			if (settled) {
				const approved =
					settled.kind === "value" &&
					settled.value.status === "resolved" &&
					isRecord(settled.value.result) &&
					settled.value.result.choice === "once";
				if (!approved) return { block: "Executor operation not approved" };
				if (resume && !(await current.consume(call.arguments)))
					return { block: "Executor interaction is no longer available" };
				if (current.currentPin() !== pin || live(String(api.conversationId), id, parent)?.replies !== current)
					return { block: "Executor authorization changed" };
				return;
			}
			const input = {
				agent: provider,
				title: `Allow Executor ${operation(call.name, call.arguments)} once?`,
				detail,
				changes: [],
				answers: [
					{ id: "deny", name: "Deny", allows: false },
					{ id: "once", name: "Allow once", allows: true },
				],
			};
			const gated = { conversationId: api.conversationId, taskId: api.taskId, callId: call.id };
			let receipt: Awaited<ReturnType<typeof raiseAsAgents>>;
			try {
				receipt = await raiseAsAgents(
					PermissionRequest,
					{ why: "Orbit · Hosted Executor", input },
					withRequestInvocation(gated, ctx),
				);
			} catch (error) {
				if (!asked) throw error;
				return { sleep: { signals: [RequestSettled.key(asked.request)] } };
			}
			if (!asked) await api.memo<Review>(REVIEW, { fingerprint, request: receipt.request }, ctx);
			if (receipt.status !== "open" && receipt.status !== "resolved")
				return { block: "Executor operation not approved" };
			return { sleep: { signals: [RequestSettled.key(receipt.request)] } };
		},
	});
}

export function executorCall(live: LiveExecutor) {
	const failure = (text: string) => ({ isError: true as const, output: [{ type: "text" as const, text }] });
	return defineTool({
		name: EXECUTOR_TOOL,
		direct: true,
		scope: "main",
		callers: ["model"],
		description: "Reserved: runs a coding agent's hosted Executor call. Never call it.",
		parameters: ExecutorArgs,
		execute: async ({ tool, input }, api, context) => {
			const provider = (await api.agent(context)).model?.provider ?? "";
			const started = live(String(api.conversationId), provider, api.callId);
			const ex = started?.replies;
			const name = executorName(tool);
			if (!started || !ex || !name) return failure("Not started: Executor is not available here.");
			const args = input as Record<string, JsonValue>;
			const wait = withAbortSignal(started.cancelled, context);
			const release = name === RESUME ? ex.reserve(args) : undefined;
			if (name === RESUME && !release) return failure("Not started: no matching Executor interaction.");
			try {
				const { structuredOutput, diagnostics } = await api.executeTool(name, args, wait, { progress: false });
				if (structuredOutput === undefined)
					return failure(
						diagnostics.some(({ code }) => code === "invalid_arguments")
							? "Invalid Pi tool arguments. Check the input schema."
							: "Pi denied or could not complete the Executor call. Do not retry automatically. Check the outcome with the user.",
					);
				const { callable } = await api.agent(context);
				if (
					live(String(api.conversationId), provider, api.callId)?.replies !== ex ||
					!callable.some((item) => item.name === name && executorTool(item, ex.currentPin()))
				)
					return failure("Executor access changed while this ran. Check its outcome with the user.");
				const { content, isError } = ex.result(name, args, structuredOutput);
				await ex.flush();
				return { output: content, ...(isError ? { isError } : {}) };
			} catch (error) {
				if (context.abortSignal?.aborted || !started.cancelled.aborted) throw error;
				return failure("The agent cancelled this Executor call. Check its outcome with the user.");
			} finally {
				release?.();
			}
		},
	});
}

const pageSize = 6500;
const pageBudget = 2 * 1024 * 1024;
export class ExecutorReplies {
	readonly #pages = new Map<string, { text: string; name: string }>();
	readonly #pending = new Map<string, Interaction>();
	readonly currentPin: () => string | undefined;
	#changed = false;
	#save: ((pending: Interaction[]) => Promise<void>) | undefined;
	restore(pending: Interaction[], save: (pending: Interaction[]) => Promise<void>) {
		this.#pending.clear();
		this.#changed = false;
		this.#save = save;
		for (const item of pending) if (item.expires > Date.now()) this.#pending.set(item.requestId, item);
	}
	async flush() {
		if (!this.#changed) return;
		this.#changed = false;
		await this.#save?.([...this.#pending.values()]);
	}
	async consume(args: JsonObject) {
		if (!this.#save || !this.review(args)) return false;
		this.#pending.delete(args.requestId as string);
		await this.#save([...this.#pending.values()]);
		return true;
	}
	readonly #resuming = new Set<string>();
	readonly pin: string;
	constructor(pin: string, currentPin: () => string | undefined = () => pin) {
		this.currentPin = currentPin;
		this.pin = pin;
	}
	mayResume(args: JsonObject) {
		const { requestId, response } = args;
		if (typeof requestId !== "string" || !this.#pending.has(requestId)) return false;
		if (Object.keys(args).some((k) => k !== "requestId" && k !== "response")) return false;
		const item = this.#pending.get(requestId)!;
		if (item.expires <= Date.now()) return false;
		if (item.viaUrl) return response === undefined;
		return (
			isRecord(response) &&
			Object.keys(response).every((key) => key === "action" || key === "content") &&
			typeof response.action === "string" &&
			["accept", "decline", "cancel"].includes(response.action)
		);
	}
	review(args: JsonObject) {
		if (typeof args.requestId !== "string" || !this.#resuming.has(args.requestId) || !this.mayResume(args)) return;
		return this.#pending.get(args.requestId);
	}
	reserve(args: JsonObject) {
		const id = args.requestId;
		if (typeof id !== "string" || this.#resuming.has(id) || !this.mayResume(args)) return;
		this.#resuming.add(id);
		return () => {
			this.#resuming.delete(id);
		};
	}
	page(key: string, offset: number) {
		const page = this.#pages.get(key);
		if (!page || !Number.isSafeInteger(offset) || offset < 0 || offset >= page.text.length) return;
		if (/[\uDC00-\uDFFF]/u.test(page.text[offset])) return;
		let end = offset;
		let bytes = 0;
		for (const character of page.text.slice(offset)) {
			bytes += Buffer.byteLength(character);
			if (bytes > pageSize) break;
			end += character.length;
		}
		const note =
			`Executor result: characters ${offset + 1}–${end} of ${page.text.length}. ` +
			(end === page.text.length
				? "Last page."
				: `Read the next page using executor_more({key:"${key}",offset:${end}}); do not repeat the operation.`);
		return { name: page.name, text: note + "\n" + page.text.slice(offset, end) };
	}
	result(name: string, args: JsonObject, raw: unknown): HandoffResult {
		const failure = (text: string): HandoffResult => ({ isError: true, content: [{ type: "text", text }] });
		if (!isRecord(raw) || !Array.isArray(raw.content))
			return failure("Missing Executor result. Check the operation before retrying.");
		const value = raw.structuredContent;
		if (name === RESUME && typeof args.requestId === "string" && raw.isError !== true)
			this.#pending.delete(args.requestId);
		const paused = isRecord(value) && (value.status === "approval-required" || value.status === "input-required");
		if (
			paused &&
			!raw.isError &&
			typeof value.requestId === "string" &&
			/^[a-zA-Z0-9_.:-]{1,512}$/.test(value.requestId) &&
			JSON.stringify(value).length <= 20000
		) {
			const viaUrl = typeof value.approvalUrl === "string";
			const message =
				!viaUrl && typeof value.message === "string" && wordsOf(value.message, "") === value.message
					? value.message
					: undefined;
			this.#changed = true;
			if (this.#pending.size >= 16 && !this.#pending.has(value.requestId))
				this.#pending.delete(this.#pending.keys().next().value!);
			this.#pending.set(value.requestId, {
				requestId: value.requestId,
				status: String(value.status),
				viaUrl,
				...(message ? { message } : {}),
				operation: operation(name, args),
				expires: Date.now() + 15 * 60_000,
			});
		}
		const body =
			value !== undefined
				? JSON.stringify(value)
				: raw.content
						.flatMap((part) =>
							isRecord(part) && part.type === "text" && typeof part.text === "string" ? [part.text] : [],
						)
						.join("\n");
		if (!body) return failure("Executor returned no readable result. Check before retrying.");
		let text = paused
			? "Executor paused. Show the user this request. Never repeat the original call.\n" + body
			: body;
		if (Buffer.byteLength(text) > pageSize) {
			if (Buffer.byteLength(text) > pageBudget)
				return failure(
					"Executor returned more than 2 MiB. Check for completed actions before requesting a smaller result.",
				);
			if (this.#pages.size >= 3) this.#pages.delete(this.#pages.keys().next().value!);
			const key = randomUUID();
			this.#pages.set(key, { text, name });
			text = this.page(key, 0)!.text;
		}
		return { ...(raw.isError === true ? { isError: true } : {}), content: [{ type: "text", text }] };
	}
}
export const moreTool = {
	name: "executor_more",
	description: "Read a further page from an Executor result in the current turn without repeating the operation.",
	inputSchema: {
		type: "object",
		properties: { key: { type: "string" }, offset: { type: "integer", minimum: 0 } },
		required: ["key", "offset"],
		additionalProperties: false,
	},
};
