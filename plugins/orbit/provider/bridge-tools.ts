// The bridge is a caller of Pi tools, not a second registry and never a script runner.
import { randomUUID } from "node:crypto";
import { BACKGROUND_CONTEXT, withAbortSignal } from "@earendil-works/pi-roam/v1";
import {
	CODEMODE_TOOL_NAME,
	GenerationTask,
	LiveDoc,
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

export type Binding = {
	readonly durable: Harness;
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
async function available({ conversation, durable, signal }: Binding): Promise<readonly Tool[]> {
	const context = withAbortSignal(signal, BACKGROUND_CONTEXT);
	const handle = await durable.conversation(conversation, context);
	const agent = await handle?.agent(context);
	return agent?.tools.some(({ name }) => name === CODEMODE_TOOL_NAME) ? agent.callable : [];
}

// Only this session's configuration. Spawn inherits the caller's model and location. The native CLI does not offer a per-subagent tool sandbox.
const SPAWN_FIELDS = new Set(["name", "task", "context", "wait", "once"]);
function permits(name: string, field: string): boolean {
	return name !== SESSION && (name !== SPAWN || SPAWN_FIELDS.has(field));
}

export async function listTools(binding: Binding) {
	const tools = await available(binding);
	const context = withAbortSignal(binding.signal, BACKGROUND_CONTEXT);
	const caller = await binding.durable.commit((tx) => scope(tx, binding), context);
	return tools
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
}

export async function callTool(binding: Binding, name: string, args: JsonObject): Promise<CallToolResult | undefined> {
	if (!Object.keys(args).every((key) => permits(name, key))) return undefined;
	const tool = (await available(binding)).find((candidate) => candidate.name === name);
	if (!tool) return undefined;

	const { durable, parent, signal } = binding;
	const key = randomUUID();
	const parentCallId = `orbit-${parent}`;
	// The provider has no ToolExecutionApi. Admit a real nested ToolTask and its result index
	// atomically. Durable resolves the exact name again, validates, runs the guards and hooks,
	// and records the result under the generation, without adding an assistant/tool message.
	const task = await durable.commit(async (tx) => {
		if (!allowed(tool, await scope(tx, binding))) return undefined;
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
	if (!result || result.taskId !== task || result.isError || result.structuredOutput === undefined) {
		// Do not export internal exceptions, diagnostics, UI details or task ids over MCP.
		const invalid = result?.diagnostics.some(({ code }) => code === "invalid_arguments");
		const text = invalid
			? "Invalid Pi tool arguments. Check the input schema."
			: "Pi denied or could not complete the call.";
		return { isError: true, content: [{ type: "text", text }] };
	}
	const value = result.structuredOutput;
	const text = typeof value === "string" ? value : JSON.stringify(value);
	return { content: [{ type: "text", text }] };
}
