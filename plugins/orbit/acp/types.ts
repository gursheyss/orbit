import { arr, obj, oneOf, type Static, str } from "@earendil-works/pi-roam/v1";

export const AgentNameV1 = oneOf("claude", "codex", "antigravity", "antigravity2");
export const AgentName = oneOf("claude", "codex", "antigravity", "antigravity2", "opencode");
export type AgentName = Static<typeof AgentName>;

export const FileChange = obj({ path: str(), before: str(), after: str() });
export type FileChange = Static<typeof FileChange>;

export const ToolKind = oneOf("read", "edit", "run", "search", "other");
export type ToolKind = Static<typeof ToolKind>;

export const Option = obj({
	id: str(),
	name: str(),
	value: str(),
	choices: arr(obj({ value: str(), name: str() })),
});
export type Option = Static<typeof Option>;
