import assert from "node:assert/strict";
import { it } from "node:test";
import { modelInfo } from "@earendil-works/pi-roam/v1/server/providers";
import { modelsOf } from "../../provider/effort.ts";

function modelWith(...values: string[]) {
	const [model] = modelsOf({
		agent: "codex",
		models: [{ value: "test", name: "Test" }],
		efforts: values.map((value) => ({ value, name: value })),
	});
	assert.ok(model);
	return model;
}
it("advertises only mapped efforts in Pi order without adding off or filling gaps", () => {
	const model = modelWith("max", "high", "low", "high", "auto");
	assert.deepEqual(modelInfo(model).thinkingLevels, ["low", "high", "max"]);
	assert.deepEqual(model.thinkingLevelMap, {
		off: null,
		minimal: null,
		low: "low",
		medium: null,
		high: "high",
		xhigh: null,
		max: "max",
	});
});
it("retains the exact ACP option ID and prefers exact matches", () => {
	const model = modelWith("none", "HIGH", "high", "EXTRA_HIGH");
	assert.deepEqual(modelInfo(model).thinkingLevels, ["off", "high", "xhigh"]);
	assert.equal(model.thinkingLevelMap?.off, "none");
	assert.equal(model.thinkingLevelMap?.high, "high");
	assert.equal(model.thinkingLevelMap?.xhigh, "EXTRA_HIGH");
});
it("reports off alone for a missing, unrecognized or off-only selector", () => {
	for (const model of [modelWith(), modelWith("auto"), modelWith("off")]) {
		assert.equal(model.reasoning, false);
		assert.deepEqual(modelInfo(model).thinkingLevels, ["off"]);
	}
});
