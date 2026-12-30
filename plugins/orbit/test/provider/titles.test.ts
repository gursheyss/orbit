import { it } from "node:test";
import assert from "node:assert/strict";
import { firstMessageLabel, suggestedName } from "../../provider/titles.ts";

it("matches the Pi first-message label without using sender data or splitting a surrogate", () => {
	assert.equal(firstMessageLabel("  Hi\t there\u0000! \n"), "Hi there !");
	assert.equal(firstMessageLabel("a".repeat(99) + "🍁"), "a".repeat(99));
	assert.equal(firstMessageLabel("a".repeat(110)).length, 100);
});

it("accepts useful ACP titles only over an unchanged first-message label", () => {
	assert.equal(suggestedName("  Autumn\n leaves ", "  abc\t123", "abc 123"), "Autumn leaves");
	assert.equal(suggestedName("Leaves", "hello", "Manual name"), undefined);
	assert.equal(suggestedName("Leaves", "", ""), undefined);
	for (const name of [
		" ",
		"abc",
		"invalid\u202e",
		"nul\u0000",
		"x".repeat(201),
		"<conversation_so_far> old",
		"<sender name='A'>",
	])
		assert.equal(suggestedName(name, "abc", "abc"), undefined);
	const long = "a".repeat(123);
	assert.equal(suggestedName(long, long, firstMessageLabel(long)), undefined);
});
