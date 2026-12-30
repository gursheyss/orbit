import assert from "node:assert/strict";
import { it } from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/pi-roam/v1";
import { conversationId } from "@earendil-works/pi-roam/v1/harness";
import { ids } from "@earendil-works/pi-roam/v1/testing";
import {
	AssistantEntry,
	CompactionEntry,
	ResetEntry,
	type EntryRecord,
	type HookApi,
} from "@earendil-works/pi-roam/v1/worker";
import { previous, restore, scopeOf } from "../../provider/continuity.ts";
import { ACP_API } from "../../provider/contract.ts";

const parent = conversationId(ids.conversation("1"));
const child = conversationId(ids.conversation("2"));
const main = scopeOf("agy", "1", "p1", "/a");
function answer(id: string): EntryRecord {
	return {
		conversationId: parent,
		id: ids.entry(1),
		kind: AssistantEntry.kind,
		model: [
			{
				role: "assistant",
				content: [],
				api: ACP_API,
				provider: "acp",
				model: "b",
				stopReason: "stop",
				timestamp: 42,
				responseId: id,
				usage: {
					input: 0,
					output: 0,
					cacheRead: 0,
					cacheWrite: 0,
					totalTokens: 0,
					cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
				},
			},
		],
	};
}
const lookup = (conversation: typeof parent, entries: HookApi["entries"]) =>
	previous({ conversationId: conversation, entries }, "agy", BACKGROUND_CONTEXT);

it("isolates forks, provider identities, providers and working directories", () => {
	const saved = { id: `${main}/saved`, at: 42 };
	assert.deepEqual(restore(saved, main, "agy"), { session: "saved", heard: 42 });
	for (const other of [
		scopeOf("agy", "2", "p1", "/a"),
		scopeOf("agy", "1", "p2", "/a"),
		scopeOf("agy", "1", "p1", "/b"),
		scopeOf("codex", "1", "p1", "/a"),
	])
		assert.equal(restore(saved, other, "agy"), undefined);
});

it("only migrates pre-scope responses local to the conversation and never across a reset", async () => {
	const items = [answer("agy/saved")];
	const own = await lookup(parent, async () => ({ items }));
	assert.equal(restore(own, main, "agy")?.session, "saved");
	assert.equal(await lookup(child, async () => ({ items })), undefined);
	assert.equal(
		await lookup(parent, async () => ({
			items: [{ conversationId: parent, id: ids.entry(2), kind: ResetEntry.kind }, ...items],
		})),
		undefined,
	);
});

it("looks behind a compaction using the native history cursor", async () => {
	const found = await lookup(parent, async (_q, _limit, cursor) =>
		cursor
			? { items: [answer(`${main}/saved`)] }
			: { items: [{ conversationId: parent, id: ids.entry(2), kind: CompactionEntry.kind }], next: { page: 2 } },
	);
	assert.equal(restore(found, main, "agy")?.session, "saved");
});
