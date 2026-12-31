// The bridge is a caller of Pi tools, not a second registry and never a script runner.
import { executorName, executorTool, moreTool, type ExecutorReplies } from "./executor.ts";

import { setTimeout as delay } from "node:timers/promises";
import { hash, randomUUID } from "node:crypto";
import { BACKGROUND_CONTEXT, withAbortSignal } from "@earendil-works/pi-roam/v1";
import {
	CODEMODE_TOOL_NAME,
	GenerationTask,
	LiveDoc,
	namespacesOf,
	NestedCallDoc,
	ToolTask,
	type CallToolResult,
	type ConversationId,
	type Harness,
	type JsonObject,
	type TaskId,
	type Tool,
	type Tx,
} from "@earendil-works/pi-roam/v1/worker";

import { SCRIPT_TOOL, type Handoff } from "../acp/handoff.ts";

export type Binding = {
	readonly handOff?: ((code: string, origin?: string) => Handoff | undefined) | undefined;
	readonly durable: Harness;
	readonly executor?: ExecutorReplies | undefined;
	readonly enabled?: () => boolean;
	readonly conversation: ConversationId;
	readonly parent: TaskId;
	readonly signal: AbortSignal;
};

const SPAWN = "pi__subagents__tools__spawn";
const SESSION = "pi__sessions__session__config";
const MAIN = new Set([
	SPAWN,
	"pi__agent_to_agent__messages__send",
	"pi__agent_to_agent__messages__list",
	"pi__agent_to_agent__messages__answer",
]);
const SHARED = new Set([
	"pi__subagents__tools__list",
	"pi__subagents__tools__send",
	"pi__subagents__tools__answer",
	"pi__docs__tools__list",
	"pi__docs__tools__read",
	"pi__context__tools__search",
	"pi__context__tools__read",
	SESSION,
]);

// The generation can be waiting on an ACP step. It must still own the run, and a task-owned
// conversation (unlike a top-level branch) is a subagent even when it inherited the same tools.
async function scope(tx: Tx, { conversation, parent }: Binding): Promise<"main" | "subagent" | undefined> {
	const owner = await tx.task(parent);
	if (
		owner?.conversationId !== conversation ||
		owner.kind !== GenerationTask.definition.name ||
		owner.abortRequested ||
		owner.state.status === "terminal" ||
		owner.state.status === "completing"
	)
		return undefined;
	const record = await tx.conversation(conversation);
	const { run } = await tx.doc(LiveDoc, conversation);
	if (!record || run?.taskId !== parent || !run.inputs.length || run.yield) return undefined;
	return record.owner === undefined ? "main" : "subagent";
}

function allowed(tool: Tool, caller: "main" | "subagent" | undefined): boolean {
	if (!caller) return false;
	if (caller === "subagent" && "scope" in tool && tool.scope === "main") return false;
	return SHARED.has(tool.name) || (caller === "main" && MAIN.has(tool.name));
}

// Re-resolve on every list *and* call: ACP clients can keep their catalog for the whole chat.
// Pi removes the code mode extension to put all the tools behind it out of reach.
async function available(
	{ conversation, durable, signal, enabled }: Binding,
	waitForExecutor = false,
): Promise<readonly Tool[]> {
	const context = withAbortSignal(signal, BACKGROUND_CONTEXT);
	const handle = await durable.conversation(conversation, context);
	const waits = waitForExecutor ? [60, 180, 360, 640, 1000] : [];
	for (;;) {
		const agent = await handle?.agent(context);
		if (enabled?.() === false || !agent?.tools.some(({ name }) => name === CODEMODE_TOOL_NAME)) return [];
		const wait = waits.shift();
		if (
			!wait ||
			!agent.extensions.some((ext) => ext.namespaces?.some((n) => n.name === "mcp__executor" && n.pending))
		)
			return agent.callable;
		await delay(wait, undefined, { signal });
	}
}

// Only this session's configuration. Spawn inherits the caller's model and location. The native CLI does not offer a per-subagent tool sandbox.
const SPAWN_FIELDS = new Set(["name", "task", "context", "wait", "once"]);
function permits(name: string, field: string): boolean {
	return name !== SESSION && (name !== SPAWN || SPAWN_FIELDS.has(field));
}

const CODEMODE_NOTE =
	"Pi's Code Mode, not your own code or script tool: pass a whole Pi script as `code`, and Pi runs it where its `tools` and `api()` exist. Use Pi's own features from a script, such as widgets, canvases, documents, side panes, workspaces, sessions and questions to the person. Use your own tools for files and commands, and the executor_* tools for Executor. Pi checks permissions on every call. If a script waits for the person, do not run it again: its result will reach you.";

export async function startScript(binding: Binding, args: JsonObject, origin: string | undefined) {
	const { code } = args;
	if (typeof code !== "string" || !code.trim() || Object.keys(args).length !== 1) return undefined;
	if (!binding.handOff || !(await available(binding)).length) return undefined;
	binding.signal.throwIfAborted();
	return binding.handOff(code, origin);
}

async function scriptTool(binding: Binding) {
	if (!binding.handOff || binding.enabled?.() === false) return [];
	const context = withAbortSignal(binding.signal, BACKGROUND_CONTEXT);
	const agent = await (await binding.durable.conversation(binding.conversation, context))?.agent(context);
	const tool = agent?.tools.find(({ name }) => name === CODEMODE_TOOL_NAME);
	if (!agent || !tool) return [];
	const spaces = namespacesOf(agent.extensions);
	const names = new Set(agent.callable.flatMap(({ name }) => spaces.get(name)?.name ?? []));
	names.delete("mcp__executor");
	const list = names.size ? `\nNamespaces for api("<namespace>"): ${[...names].sort().join(", ")}` : "";
	return [
		{
			name: SCRIPT_TOOL,
			description: `${CODEMODE_NOTE}${list}`,
			inputSchema: {
				type: "object",
				properties: { code: { type: "string", description: tool.description } },
				required: ["code"],
				additionalProperties: false,
			},
		},
	];
}

export async function executorCatalog(binding: Binding, pin: string | undefined) {
	if (!pin) return "";
	const tools = await available(binding, true);
	const entries = tools
		.filter((t) => executorTool(t, pin))
		.map((t) => JSON.stringify([t.name, t.parameters]))
		.sort();
	return entries.length ? hash("sha256", JSON.stringify(entries)) : "";
}

function linked(binding: Binding) {
	const ex = binding.executor;
	return ex && ex.pin === ex.currentPin() ? ex : undefined;
}

export async function listTools(binding: Binding) {
	const tools = await available(binding);
	const context = withAbortSignal(binding.signal, BACKGROUND_CONTEXT);
	const caller = await binding.durable.commit((tx) => scope(tx, binding), context);
	const native = tools
		.filter((tool) => allowed(tool, caller))
		.map(({ name, description, parameters }) => {
			const schema = parameters as { properties?: Record<string, unknown> };
			const fields = Object.entries(schema.properties ?? {}).filter(([field]) => permits(name, field));
			if (name === SESSION) description = "Read this session's settings for the calling conversation.";
			if (name === SPAWN)
				description =
					"Start a Pi subagent with your current model and folder, including its native tools. Give it a name and task. Not a sandbox.";
			return { name, description, inputSchema: { ...parameters, properties: Object.fromEntries(fields) } };
		});
	if (caller) native.unshift(...(await scriptTool(binding)));
	const ex = caller === "main" ? linked(binding) : undefined;
	if (!ex) return native;
	const remote = tools.flatMap((tool) => {
		const spec = executorTool(tool, ex.pin);
		return spec ? [spec] : [];
	});
	return remote.length ? [...native, ...remote, moreTool] : native;
}

export async function callTool(binding: Binding, wire: string, args: JsonObject): Promise<CallToolResult | undefined> {
	const more = wire === "executor_more";
	const routed = executorName(wire);
	const ex = more || routed ? linked(binding) : undefined;
	if ((more || routed) && !ex) return;
	const page =
		more && typeof args.key === "string" && typeof args.offset === "number"
			? ex?.page(args.key, args.offset)
			: undefined;
	if (more && !page) return;
	const name = page?.name ?? routed ?? wire;
	if (!Object.keys(args).every((key) => permits(name, key))) return undefined;
	const tool = (await available(binding)).find((candidate) => candidate.name === name);
	if (!tool) return undefined;
	if (ex && !executorTool(tool, ex.pin)) return;
	const release = wire === "executor_resume" ? ex?.reserve(args) : undefined;
	if (wire === "executor_resume" && !release) return;
	try {
		return await dispatch(binding, tool, args, ex, page);
	} finally {
		release?.();
	}
}
async function dispatch(
	binding: Binding,
	tool: Tool,
	args: JsonObject,
	ex: ExecutorReplies | undefined,
	page: { text: string } | undefined,
): Promise<CallToolResult | undefined> {
	const { name } = tool;

	const { durable, parent, signal } = binding;
	const key = randomUUID();
	const parentCallId = ex ? ex.parent : `orbit-${parent}`;
	if (page) {
		if ((await durable.commit((tx) => scope(tx, binding), BACKGROUND_CONTEXT)) !== "main") return;
		return { content: [{ type: "text", text: page.text }] };
	}
	// The provider has no ToolExecutionApi. Admit a real nested ToolTask and its result index
	// atomically. Durable resolves the exact name again, validates, runs the guards and hooks,
	// and records the result under the generation, without adding an assistant/tool message.
	const task = await durable.commit(async (tx) => {
		const caller = await scope(tx, binding);
		if (binding.enabled?.() === false || (ex ? caller !== "main" || linked(binding) !== ex : !allowed(tool, caller)))
			return undefined;
		signal.throwIfAborted();
		const index = await tx.doc(NestedCallDoc, parent, key, null);
		const id = await tx.createTask(
			ToolTask,
			{
				kind: "nested",
				parent,
				key,
				parentCallId,
				progress: false,
				call: { type: "toolCall", id: `${parentCallId}/${key}`, name, arguments: args },
			},
			{ ownership: { kind: "task", taskId: parent }, abandonOnRestart: true },
		);
		index.kind = "nested";
		index.taskId = id;
		signal.throwIfAborted();
		return id;
	}, BACKGROUND_CONTEXT); // Always collect the new id, even if cancelled during storage admission.
	if (task === undefined) return undefined;

	const context = withAbortSignal(signal, BACKGROUND_CONTEXT);
	try {
		signal.throwIfAborted();
		await durable.waitForTask(task, context);
	} catch (error) {
		// Cancelling a Durable wait alone does not stop the invocation.
		void durable.abortTask(task, BACKGROUND_CONTEXT).catch(() => {});
		throw error;
	}
	const result = (await durable.snapshot(NestedCallDoc, parent, key, context))?.result;
	if (ex && result?.taskId === task && result.structuredOutput !== undefined) {
		if (
			parentCallId !== ex.parent ||
			!linked(binding) ||
			!(await available(binding)).some((t) => t.name === name && executorTool(t, ex.pin))
		)
			return;
		const reply = ex.result(name, args, result.structuredOutput);
		await ex.flush();
		return reply;
	}
	if (!result || result.taskId !== task || result.isError || result.structuredOutput === undefined) {
		// Do not export internal exceptions, diagnostics, UI details or task ids over MCP.
		const invalid = result?.diagnostics.some(({ code }) => code === "invalid_arguments");
		const text = invalid
			? "Invalid Pi tool arguments. Check the input schema."
			: ex
				? "Pi denied or could not complete the Executor call. Do not retry automatically. Check the outcome with the user."
				: "Pi denied or could not complete the call.";
		return { isError: true, content: [{ type: "text", text }] };
	}
	const value = result.structuredOutput;
	const text = typeof value === "string" ? value : JSON.stringify(value);
	return { content: [{ type: "text", text }] };
}
