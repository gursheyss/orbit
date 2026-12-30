import { type Context, NAME_MAX, withTicks } from "@earendil-works/pi-roam/v1";
import { conversationId, type ConversationKey, inputAuthor, saidParts } from "@earendil-works/pi-roam/v1/harness";
import { type Cursor, type EntryRecord } from "@earendil-works/pi-roam/v1/worker";
import type { OpenHarness, SessionSettings } from "@earendil-works/pi-roam/v1/worker/harness";

export function firstMessageLabel(text: string) {
	const compact = text.replace(/[\s\p{Cc}]+/gu, " ").trim();
	const prefix = compact.slice(0, 100);
	return prefix.replace(/[\uD800-\uDBFF]$/, "").trimEnd();
}

export function suggestedName(title: string, first: string, current: string) {
	const placeholder = firstMessageLabel(first);
	if (!placeholder || current !== placeholder) return;
	const name = title.replace(/\s+/gu, " ").trim();
	if (!name || name.length > NAME_MAX || /[\p{Cc}\p{Bidi_Control}]/u.test(name)) return;
	if (name === current || name.startsWith("<conversation_so_far>") || name.startsWith("<sender")) return;
	if (firstMessageLabel(name) === placeholder) return;
	return name;
}

function firstWords(entry: EntryRecord) {
	const content = entry.model?.[0]?.content;
	if (!Array.isArray(content)) return "";
	const part = saidParts<{ type: string; text?: string }>(content, entry)[0];
	return part?.type === "text" ? (part.text ?? "") : "";
}

export function titleWriter(
	harness: OpenHarness,
	key: ConversationKey,
	provider: string,
	context: Context,
	settings: () => SessionSettings | undefined | null,
) {
	const current = () => {
		const state = settings();
		if (harness.closing || context.abortSignal?.aborted || !state?.known || state.ended || state.main !== key)
			return false;
		return (state.conversations.get(key)?.model ?? state.model)?.provider === provider;
	};
	let queue = Promise.resolve();
	let done = false;
	async function accept(title: string) {
		if (done || !current()) return;
		const id = conversationId(key);
		const conversation = await harness.durable.conversation(id, context);
		if (!conversation) return;
		let cursor: Cursor | undefined;
		do {
			const page = await conversation.entries({ order: "ascending" }, 8, cursor, context);
			for (const entry of page.items) {
				if (entry.conversationId !== id) return;
				const author = inputAuthor(entry);
				if (!author) continue;
				if (author.kind !== "person" || !current()) return;
				const here = harness.objects?.here;
				if (!here) return;
				const rename = withTicks(here, "rename");
				const name = suggestedName(title, firstWords(entry), here.info.value.name);
				if (rename && name) {
					await rename.setName({ name }, context);
					done = true;
				}
				return;
			}
			cursor = page.next;
		} while (cursor && current());
	}
	return (title: string) => {
		queue = queue.then(() => accept(title)).catch(() => {});
	};
}
