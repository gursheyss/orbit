import type { Context } from "@earendil-works/pi-roam/v1";
import {
	AssistantEntry,
	defineDoc,
	LiveDoc,
	ProviderDoc,
	ResetEntry,
	type ConversationId,
	type Cursor,
	type EntryId,
	type Harness,
	type HookApi,
	type TaskId,
} from "@earendil-works/pi-roam/v1/worker";
import { acpPlugin } from "../plugin.ts";
import { receiptOf, type Receipt } from "./continuity.ts";

export type Progress = { cursor: EntryId; receipt?: Receipt; executor?: { identity: string; pending: Interaction[] } };
export type Interaction = {
	requestId: string;
	viaUrl: boolean;
	status: string;
	operation: string;
	message?: string;
	expires: number;
};
export const OrbitDoc = defineDoc<{ providers: Record<string, Progress> }>({
	kind: acpPlugin.id("progress"),
	version: 1,
	scope: "conversation",
	history: "latest",
	fork: "initial",
	initial: () => ({ providers: {} }),
	checkpointWhen: () => true,
});
export async function progress(
	api: Pick<HookApi, "entries" | "conversationId">,
	provider: string,
	prior: Progress | undefined,
	ctx: Context,
): Promise<Progress> {
	let cursor: Cursor | undefined;
	let newest: EntryId | undefined;
	let receipt: Receipt | undefined;
	do {
		const page = await api.entries(
			{ order: "descending", ...(prior ? { minEntryId: prior.cursor } : {}) },
			64,
			cursor,
			ctx,
		);
		for (const entry of page.items) {
			newest ??= entry.id;
			if (entry.conversationId !== api.conversationId) return { cursor: newest, ...(receipt ? { receipt } : {}) };
			if (entry.id === prior?.cursor) return { ...prior, cursor: newest, ...(receipt ? { receipt } : {}) };
			if (entry.kind === ResetEntry.kind) return { cursor: newest, ...(receipt ? { receipt } : {}) };
			if (!receipt && entry.kind === AssistantEntry.kind) {
				const candidate = receiptOf(entry.model ?? [], provider);
				if (candidate) {
					if (!prior) return { cursor: newest, receipt: candidate };
					receipt = candidate;
					if (prior.receipt?.id === candidate.id) receipt.at = Math.max(receipt.at, prior.receipt.at);
				}
			}
		}
		cursor = page.next;
	} while (cursor);
	if (!newest) throw Error("Orbit requires a committed input.");
	return { ...prior, cursor: newest, ...(receipt ? { receipt } : {}) };
}
export async function prepare(durable: Harness, api: HookApi, provider: string, ctx: Context) {
	const id = api.conversationId;
	const prior = (await api.snapshot(OrbitDoc, id, ctx))?.providers[provider];
	const state = await progress(api, provider, prior, ctx);
	const session = await durable.commit(async (tx) => {
		const live = await tx.doc(LiveDoc, id);
		if (live.run?.taskId !== api.taskId) throw Error("Orbit turn has ended.");
		const doc = await tx.doc(OrbitDoc, id);
		const current = doc.providers[provider];
		if (state.executor && current?.executor)
			state.executor = {
				identity: current.executor.identity,
				pending: current.executor.pending.map((item) => ({ ...item })),
			};
		doc.providers[provider] = state;
		return (await tx.doc(ProviderDoc, id)).sessionId;
	}, ctx);
	return { session, state };
}
export function checkpoints(
	durable: Harness,
	conversation: ConversationId,
	provider: string,
	parent: TaskId,
	ctx: Context,
) {
	const update = <T>(change: (state: Progress) => T) =>
		durable.commit(async (tx) => {
			if ((await tx.doc(LiveDoc, conversation)).run?.taskId !== parent)
				throw Error("Orbit generation is no longer active.");
			const state = (await tx.doc(OrbitDoc, conversation)).providers[provider];
			if (!state) throw Error("No Orbit checkpoint.");
			return change(state);
		}, ctx);
	return {
		dispatch: (id: string, at: number, identity: string) =>
			update((state) => {
				state.receipt = { id, at, interrupted: true };
				if (!identity) {
					delete state.executor;
					return [];
				}
				const pending =
					state.executor?.identity === identity
						? state.executor.pending.filter((item) => item.expires > Date.now()).map((item) => ({ ...item }))
						: [];
				state.executor = { identity, pending };
				return pending;
			}),
		save: (identity: string, pending: Interaction[]) =>
			update((state) => {
				if (state.executor?.identity !== identity) throw Error("Executor authorization changed.");
				state.executor.pending = pending;
			}),
	};
}
