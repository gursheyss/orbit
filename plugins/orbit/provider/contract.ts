import {
	arr,
	bool,
	editor,
	EpochMs,
	type IdOf,
	method,
	num,
	obj,
	oneOf,
	opt,
	participant,
	type Static,
	str,
	viewer,
} from "@earendil-works/pi-roam/v1";
import { ModelProvider, type ProviderTypeId } from "@earendil-works/pi-roam/v1/providers";
import { AgentName, FileChange, ToolKind } from "../acp/types.ts";
import { messages } from "../i18n/messages.ts";
import { acpPlugin } from "../plugin.ts";

const Choice = obj({ value: str(), name: str() });

export const ALLOW_ALL = "allow-all";

export const NEVER_ASK: readonly string[] = [ALLOW_ALL, "bypassPermissions", "agent-full-access", "yolo"];

export const DEFAULT_MODE: Readonly<Record<AgentName, string>> = {
	claude: "default",
	codex: "read-only",
	antigravity: "default",
	antigravity2: "default",
};
export function remoteMode(agent: AgentName, mode: string) {
	return NEVER_ASK.includes(mode) || !mode ? DEFAULT_MODE[agent] : mode;
}

export const Balance = oneOf("auto", "first", "second");
export const BridgeMode = oneOf("on", "off");
export const OrbitAgent = oneOf("antigravity", "claude");
export const AgentSetup = obj({
	agent: AgentName,
	balance: Balance,
	bridge: BridgeMode,
	profiles: arr(str()),
	models: arr(obj({ value: str(), name: str(), size: opt(num()) })),

	efforts: arr(Choice),

	modes: arr(Choice),
	mode: str(),
	askedAt: EpochMs,
});
export type AgentSetup = Static<typeof AgentSetup>;

export const CodingAgentKind = acpPlugin.thing("agent", {
	implements: ModelProvider,
	version: 1,
	make: { atLeast: editor, for: "people" },
	state: {
		agent: AgentName,
		balance: Balance,
		bridge: BridgeMode,
		profiles: arr(str()),
		modes: arr(Choice),
		mode: str(),
	},
	methods: {
		setBalance: method(obj({ balance: Balance })),
		setBridge: method(obj({ bridge: BridgeMode })),
		setMode: method(obj({ mode: str({ max: 200 }) })),

		learned: method(obj({ model: str({ max: 500 }), size: num() })),
	},
	ticks: {
		configure: {
			label: messages.message("tickConfigure"),
			gives: ["setMode", "setBalance", "setBridge"],
			for: "people",
		},
		report: { label: messages.message("tickReport"), gives: ["learned"], for: "agents", atLeast: viewer },
	},
	input: obj({ agent: OrbitAgent }),
});
export type CodingAgentId = IdOf<typeof CodingAgentKind>;
export const CodingAgentId = str<CodingAgentId>();

export const ACP_API = "orbit-acp";

export const providerTypeOf = (agent: AgentName) => `orbit-${agent}` as ProviderTypeId;

export const LAUNCH = "ORBIT_LAUNCH";
export const Launch = obj({
	thing: str(),
	device: str(),
	agent: OrbitAgent,
	mode: str(),
	nativeYolo: opt(bool()),
	balance: Balance,
	bridge: BridgeMode,
});

export const IMAGE_TOOL = "orbit_agent_image";
export const STEP_TOOL = "orbit_agent_step";
export const StepArgs = obj({ step: str(), title: str(), kind: ToolKind });
export type StepArgs = Static<typeof StepArgs>;
export const StepDetails = obj({ changes: arr(FileChange) });

export const PermissionRequest = acpPlugin.request("permission", {
	version: 1,
	input: obj({
		agent: AgentName,
		title: str({ max: 2_000 }),
		detail: str({ max: 20_000 }),
		changes: arr(FileChange),
		answers: arr(obj({ id: str(), name: str(), allows: bool() })),
	}),
	answer: obj({ choice: str({ max: 200 }) }),
	answeredBy: { atLeast: participant },
	raisedBy: "agents",
	workerRaise: true,

	notice: false,
	title: messages.message("wantsTo"),
	describe: ({ title }) => title,
});
