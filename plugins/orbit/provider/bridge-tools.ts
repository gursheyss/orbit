// The bridge hands scripts to Pi and calls hosted Executor through Pi. It is not a second tool registry.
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
	type ConversationId,
	type Harness,
	type JsonObject,
	type TaskId,
	type Tool,
	type Tx,
} from "@earendil-works/pi-roam/v1/worker";

import { SCRIPT_TOOL, type Handoff, type HandoffResult } from "../acp/handoff.ts";

export type Binding = {
	readonly handOff?: ((code: string, origin?: string) => Handoff | undefined) | undefined;
	readonly defer?: ((request: string, result: Promise<HandoffResult>) => void) | undefined;
	readonly durable: Harness;
	readonly executor?: ExecutorReplies | undefined;
	readonly enabled?: () => boolean;
	readonly conversation: ConversationId;
	readonly parent: TaskId;
	readonly signal: AbortSignal;
};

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

// Re-resolve on every list *and* call: ACP clients can keep their catalog for the whole chat.
// Pi removes the code mode extension to put all the tools behind it out of reach.
async function agentOf({ conversation, durable, signal, enabled }: Binding, waitForExecutor = false) {
	const context = withAbortSignal(signal, BACKGROUND_CONTEXT);
	const handle = await durable.conversation(conversation, context);
	const waits = waitForExecutor ? [60, 180, 360, 640, 1000] : [];
	for (;;) {
		const agent = await handle?.agent(context);
		const codemode = agent?.tools.find(({ name }) => name === CODEMODE_TOOL_NAME);
		if (enabled?.() === false || !agent || !codemode) return undefined;
		const wait = waits.shift();
		if (
			!wait ||
			!agent.extensions.some((ext) => ext.namespaces?.some((n) => n.name === "mcp__executor" && n.pending))
		)
			return { codemode, extensions: agent.extensions, callable: agent.callable };
		await delay(wait, undefined, { signal });
	}
}

const CODEMODE_NOTE =
	"Pi's Code Mode, not your own code or script tool: pass a whole Pi script as `code`, and Pi runs it where its `tools` and `api()` exist. Use Pi's own features from a script, such as widgets, canvases, documents, side panes, workspaces, sessions and questions to the person. Use your own tools for files and commands, and the executor_* tools for Executor. Pi checks permissions on every call. If a script waits for the person, do not run it again: its result will reach you.";

export async function startScript(binding: Binding, args: JsonObject, origin: string | undefined) {
	const { code } = args;
	if (typeof code !== "string" || !code.trim() || Object.keys(args).length !== 1) return undefined;
	if (!binding.handOff || !(await agentOf(binding))) return undefined;
	binding.signal.throwIfAborted();
	return binding.handOff(code, origin);
}

function scriptTool({ codemode, extensions, callable }: NonNullable<Awaited<ReturnType<typeof agentOf>>>) {
	const spaces = namespacesOf(extensions);
	const names = new Set(callable.flatMap(({ name }) => spaces.get(name)?.name ?? []));
	names.delete("mcp__executor");
	const list = names.size ? `\nNamespaces for api("<namespace>"): ${[...names].sort().join(", ")}` : "";
	return {
		name: SCRIPT_TOOL,
		description: `${CODEMODE_NOTE}${list}`,
		inputSchema: {
			type: "object",
			properties: { code: { type: "string", description: codemode.description } },
			required: ["code"],
			additionalProperties: false,
		},
	};
}

export async function executorCatalog(binding: Binding, pin: string | undefined) {
	if (!pin) return "";
	const entries = ((await agentOf(binding, true))?.callable ?? [])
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
	const agent = await agentOf(binding);
	const context = withAbortSignal(binding.signal, BACKGROUND_CONTEXT);
	const caller = await binding.durable.commit((tx) => scope(tx, binding), context);
	if (!agent || !caller) return [];
	const own = binding.handOff ? [scriptTool(agent)] : [];
	const ex = caller === "main" ? linked(binding) : undefined;
	const remote = ex ? agent.callable.flatMap((tool) => executorTool(tool, ex.pin) ?? []) : [];
	return remote.length ? [...own, ...remote, moreTool] : own;
}

async function executorNamed(binding: Binding, name: string, pin: string) {
	return (await agentOf(binding))?.callable.find((tool) => tool.name === name && executorTool(tool, pin));
}

export async function callTool(binding: Binding, wire: string, args: JsonObject): Promise<HandoffResult | undefined> {
	const ex = linked(binding);
	if (!ex) return;
	const page =
		wire === moreTool.name && typeof args.key === "string" && typeof args.offset === "number"
			? ex.page(args.key, args.offset)
			: undefined;
	const name = page?.name ?? executorName(wire);
	const tool = name && (await executorNamed(binding, name, ex.pin));
	if (!tool) return;
	if (page) {
		if ((await binding.durable.commit((tx) => scope(tx, binding), BACKGROUND_CONTEXT)) !== "main") return;
		return { content: [{ type: "text", text: page.text }] };
	}
	const resume = wire === "executor_resume";
	const release = resume ? ex.reserve(args) : undefined;
	if (resume && !release) return;
	try {
		return await dispatch(binding, tool, args, ex);
	} finally {
		release?.();
	}
}

async function dispatch(
	binding: Binding,
	tool: Tool,
	args: JsonObject,
	ex: ExecutorReplies,
): Promise<HandoffResult | undefined> {
	const { name } = tool;

	const { durable, parent, signal } = binding;
	const key = randomUUID();
	const parentCallId = ex.parent;
	// The provider has no ToolExecutionApi. Admit a real nested ToolTask and its result index
	// atomically. Durable resolves the exact name again, validates, runs the guards and hooks,
	// and records the result under the generation, without adding an assistant/tool message.
	const task = await durable.commit(async (tx) => {
		const caller = await scope(tx, binding);
		if (binding.enabled?.() === false || caller !== "main" || linked(binding) !== ex) return undefined;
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
	if (!result || result.taskId !== task || result.structuredOutput === undefined) {
		// Do not export internal exceptions, diagnostics, UI details or task ids over MCP.
		const invalid = result?.diagnostics.some(({ code }) => code === "invalid_arguments");
		const text = invalid
			? "Invalid Pi tool arguments. Check the input schema."
			: "Pi denied or could not complete the Executor call. Do not retry automatically. Check the outcome with the user.";
		return { isError: true, content: [{ type: "text", text }] };
	}
	if (!linked(binding) || !(await executorNamed(binding, name, ex.pin))) return;
	const reply = ex.result(name, args, result.structuredOutput);
	await ex.flush();
	return reply;
}
