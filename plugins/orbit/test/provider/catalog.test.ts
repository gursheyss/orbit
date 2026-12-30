import { it } from "node:test";
import assert from "node:assert/strict";
import { commonCatalog } from "../../provider/catalog.ts";
import { epochNow } from "@earendil-works/pi-roam/v1";
import { PermissionRequest, type AgentSetup } from "../../provider/contract.ts";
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

it("reads the previous Orbit permission requests and their answers unchanged", () => {
	const input = {
		agent: "claude",
		title: "Read a file",
		detail: "test.txt",
		changes: [],
		answers: [{ id: "once", name: "Once", allows: true }],
	};
	assert.deepEqual(PermissionRequest.inputAt(input, 1), input);
	assert.deepEqual(PermissionRequest.answerAt({ choice: "once" }, 1), { choice: "once" });
	assert.equal(PermissionRequest.version, 2);
	const next = { ...input, agent: "opencode" };
	assert.deepEqual(PermissionRequest.inputAt(next), next);
});
