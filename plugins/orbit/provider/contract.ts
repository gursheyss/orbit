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
import { AGENT_NAMES } from "../acp/agents.ts";
import { AgentName, AgentNameV1, FileChange, ToolKind } from "../acp/types.ts";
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
	opencode: "build",
};
export function remoteMode(agent: AgentName, mode: string) {
	return NEVER_ASK.includes(mode) || !mode ? DEFAULT_MODE[agent] : mode;
}

export const Profile = oneOf("first", "second");
export const Gateway = obj({ baseUrl: str(), tokenEnv: str() });
export const Balance = oneOf("auto", "first", "second");
export const BridgeMode = oneOf("on", "off");
const OrbitAgentV1 = oneOf("antigravity", "claude");
export const OrbitAgent = oneOf(...AGENT_NAMES);
const modelFields = { value: str(), name: str(), size: opt(num()) };
const setupFields = {
	balance: Balance,
	bridge: BridgeMode,
	profiles: arr(str()),
	models: arr(obj(modelFields)),

	efforts: arr(Choice),

	modes: arr(Choice),
	mode: str(),
	askedAt: EpochMs,
};
export const AgentSetupV1 = obj({ agent: AgentNameV1, ...setupFields });
export const AgentSetup = obj({
	agent: AgentName,
	...setupFields,
	models: arr(obj({ ...modelFields, efforts: opt(arr(str())) })),
});
export type AgentSetup = Static<typeof AgentSetup>;

const CodingAgentKindV1 = acpPlugin.thing("agent", {
	implements: ModelProvider,
	version: 1,
	make: { atLeast: editor, for: "people" },
	state: {
		agent: AgentNameV1,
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
	input: obj({ agent: OrbitAgentV1 }),
});
const CodingAgentKindV2 = CodingAgentKindV1.evolve((e) => e.state("agent", AgentName), {
	input: obj({ agent: OrbitAgent }),
});
export const CodingAgentKind = CodingAgentKindV2.evolve((e) =>
	e
		.addMembers({
			state: { executorServer: str() },
			methods: { assign: method(obj({ scope: str({ min: 64, max: 64 }) }), Profile) },
		})
		.changeTick("report", { gives: ["learned", "assign"] }),
);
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
	gateway: opt(Gateway),
	bridge: BridgeMode,
});

export const IMAGE_TOOL = "orbit_agent_image";
export const STEP_TOOL = "orbit_agent_step";
export const StepArgs = obj({ step: str(), title: str(), kind: ToolKind });
export type StepArgs = Static<typeof StepArgs>;
export const StepDetails = obj({ changes: arr(FileChange) });

const PermissionInput = obj({
	agent: AgentName,
	title: str({ max: 2_000 }),
	detail: str({ max: 20_000 }),
	changes: arr(FileChange),
	answers: arr(obj({ id: str(), name: str(), allows: bool() })),
});
const PermissionAnswer = obj({ choice: str({ max: 200 }) });
export const PermissionRequest = acpPlugin.request("permission", {
	version: 2,
	input: PermissionInput,
	answer: PermissionAnswer,
	migrate: {
		input: (old) => old as Static<typeof PermissionInput>,
		answer: (old) => old as Static<typeof PermissionAnswer>,
	},
	answeredBy: { atLeast: participant },
	raisedBy: "agents",
	workerRaise: true,

	notice: false,
	title: messages.message("wantsTo"),
	describe: ({ title }) => title,
});
