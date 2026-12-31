// The bridge hands scripts and hosted Executor calls to Pi. It is not a second tool registry.
import { EXECUTOR_TOOL } from "./contract.ts";
import { executorName, executorTool, moreTool, operation, type ExecutorReplies } from "./executor.ts";

import { setTimeout as delay } from "node:timers/promises";
import { hash } from "node:crypto";
import { BACKGROUND_CONTEXT, withAbortSignal } from "@earendil-works/pi-roam/v1";
import {
	CODEMODE_TOOL_NAME,
	LiveDoc,
	namespacesOf,
	type ConversationId,
	type Harness,
	type JsonObject,
	type Tx,
} from "@earendil-works/pi-roam/v1/worker";

import { SCRIPT_TOOL, type Handoff, type HandoffCall, type HandoffResult } from "../acp/handoff.ts";

export type Binding = {
	readonly handOff?: ((call: HandoffCall, origin?: string) => Handoff | undefined) | undefined;
	readonly durable: Harness;
	readonly executor?: ExecutorReplies | undefined;
	readonly enabled?: () => boolean;
	readonly conversation: ConversationId;
	readonly signal: AbortSignal;
};

// A handed-off call outlives its generation, so the run decides, not one generation. A task-owned
// conversation (unlike a top-level branch) is a subagent even when it inherited the same tools.
async function scope(tx: Tx, { conversation }: Binding): Promise<"main" | "subagent" | undefined> {
	const record = await tx.conversation(conversation);
	const { run } = await tx.doc(LiveDoc, conversation);
	if (!record || !run || run.yield) return undefined;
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

export async function startCall(
	binding: Binding,
	wire: string,
	args: JsonObject,
	origin: string | undefined,
): Promise<Handoff | HandoffResult | undefined> {
	const agent = await agentOf(binding);
	if (!agent || !binding.handOff) return undefined;
	if (wire === SCRIPT_TOOL) {
		const { code } = args;
		if (typeof code !== "string" || !code.trim() || Object.keys(args).length !== 1) return undefined;
		binding.signal.throwIfAborted();
		return binding.handOff({ wire, asked: args, tool: CODEMODE_TOOL_NAME, args: { code } }, origin);
	}
	const ex = linked(binding);
	const page =
		wire === moreTool.name && typeof args.key === "string" && typeof args.offset === "number"
			? ex?.page(args.key, args.offset)
			: undefined;
	const name = page?.name ?? executorName(wire);
	if (!ex || !name || !agent.callable.some((tool) => tool.name === name && executorTool(tool, ex.pin)))
		return undefined;
	const caller = await binding.durable.commit((tx) => scope(tx, binding), BACKGROUND_CONTEXT);
	if (caller !== "main" || linked(binding) !== ex) return undefined;
	if (page) return { content: [{ type: "text", text: page.text }] };
	binding.signal.throwIfAborted();
	const title = `Executor ${operation(name, args)}`;
	return binding.handOff({ wire, asked: args, tool: EXECUTOR_TOOL, args: { title, tool: wire, input: args } }, origin);
}
