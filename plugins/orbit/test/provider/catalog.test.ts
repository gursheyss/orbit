import { it } from "node:test";
import assert from "node:assert/strict";
import { commonCatalog } from "../../provider/catalog.ts";
import { epochNow } from "@earendil-works/pi-roam/v1";
import type { AgentSetup } from "../../provider/contract.ts";
function sample(...keys: string[]): AgentSetup {
	const choices = keys.map((value) => ({ value, name: value }));
	return {
		agent: "antigravity",
		bridge: "on",
		profiles: ["local"],
		balance: "auto",
		models: choices,
		efforts: choices,
		modes: choices,
		mode: "default",
		askedAt: epochNow(),
	};
}
it("offers only options shared across both signed-in profiles", () => {
	const both = commonCatalog([sample("x", "y"), sample("y", "z")]);
	assert.deepEqual(both.models, [{ name: "y", value: "y" }]);
	assert.deepEqual(both.efforts, both.models);
	assert.deepEqual(both.modes, both.models);
	assert.throws(() => commonCatalog([sample("x"), sample("y")]), /No shared/);
	assert.throws(() => commonCatalog([]), /No Antigravity/);
});
