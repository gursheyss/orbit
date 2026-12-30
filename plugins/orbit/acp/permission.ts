import type { PermissionOption, RequestPermissionResponse } from "@agentclientprotocol/sdk/unstable";

export function grant(options: readonly PermissionOption[]): RequestPermissionResponse | undefined {
	const yes = options.find(({ kind }) => kind === "allow_once") ?? options.find(({ kind }) => kind === "allow_always");
	return yes === undefined ? undefined : { outcome: { outcome: "selected", optionId: yes.optionId } };
}
