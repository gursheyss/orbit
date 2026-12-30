import {
	Caller,
	checkValue,
	constant,
	type Ctx,
	type FacetHost,
	type FacetSelf,
	invalid,
	type JsonValue,
	method,
	obj,
	type PiRoamPrincipal,
	WorkspaceId,
} from "@earendil-works/pi-roam/v1";
import type { ModelsRefreshedAt } from "@earendil-works/pi-roam/v1/providers";
import { ThisDevice } from "@earendil-works/pi-roam/v1/environments";
import { nearestDefaults } from "@earendil-works/pi-roam/v1/server/sessions";
import { checkMachine, machineAnswer } from "@earendil-works/pi-roam/v1/server/environments";
import { OneThing, Things, serveRequestTypes, thingServer } from "@earendil-works/pi-roam/v1/server";
import { modelDefinition, ModelDefinitions } from "@earendil-works/pi-roam/v1/server/providers";
import {
	DEFAULT_MODE,
	AgentSetup,
	CodingAgentId,
	CodingAgentKind,
	LAUNCH,
	NEVER_ASK,
	PermissionRequest,
	providerTypeOf,
} from "./contract.ts";
import { modelsOf } from "./effort.ts";
import { AgentModels, AgentStore, serveAgentStore } from "./store.ts";
import { AGENT_TITLES } from "../acp/agents.ts";
import { AgentName } from "../acp/types.ts";
import { acpPlugin } from "../plugin.ts";
import { probeOrbit } from "./catalog.ts";

const AgentCatalog = acpPlugin.local("agent-catalog", {
	version: 1,
	params: {},
	members: { probe: method(obj({ workspace: WorkspaceId, caller: Caller, agent: AgentName }), AgentSetup) },
});

export function modeOf({ agent, mode, modes }: Pick<AgentSetup, "agent" | "mode" | "modes">): string {
	return !NEVER_ASK.includes(mode) && modes.some(({ value }) => value === mode) ? mode : DEFAULT_MODE[agent];
}

async function checkedMachine(workspace: WorkspaceId, caller: Caller, ctx: Ctx<PiRoamPrincipal>) {
	const { location } = await nearestDefaults(workspace, ctx);
	const machine =
		location === null
			? (await ctx.get(OneThing, { kind: ThisDevice.name })).thing.value
			: location.kind === "folder"
				? location.location.machine
				: location.machine;
	if (machine === "") throw invalid("args", "Choose a machine for the agent.");
	checkMachine(machine, caller, await machineAnswer(await ctx.get(Things, {}), workspace, machine, caller, ctx));
	return machine;
}

export function serveAgents(host: FacetHost<PiRoamPrincipal>, self: FacetSelf): void {
	serveAgentStore(host);
	host.serve(AgentCatalog, (_params, object) => {
		const device = object.get(OneThing, { kind: ThisDevice.name });
		return {
			probe: async ({ workspace, caller, agent }, ctx) => {
				const machine = await checkedMachine(workspace, caller, ctx);
				if (machine !== device.thing.value)
					throw invalid("args", "Orbit uses local CLI profiles. Choose This device.");
				return probeOrbit(agent);
			},
		};
	});
	serveRequestTypes(self, [PermissionRequest]);
	thingServer(host, CodingAgentKind, {
		implement: ({ thing, workspace, caller, self: object }) => {
			const store = object.get(AgentStore, {});
			const catalog = object.get(AgentCatalog, {});
			const device = object.get(OneThing, { kind: ThisDevice.name });
			const row = object.liveQuery(store.rows.one, { thing }, { first: 1 });
			const of = <T extends JsonValue>(read: (setup: AgentSetup | undefined) => T) =>
				object.derive([row], ([{ rows }]) => read(rows[0]?.setup));
			return {
				balance: of((setup) => setup?.balance ?? "auto"),
				bridge: of((setup) => setup?.bridge ?? "off"),
				profiles: of((setup) => setup?.profiles ?? []),
				setBridge: ({ bridge }, ctx) => store.change({ thing, bridge }, ctx),
				setBalance: ({ balance }, ctx) => store.change({ thing, balance }, ctx),
				agent: of((setup) => setup?.agent ?? "claude"),
				modes: of((setup) => [...(setup?.modes ?? []).filter(({ value }) => !NEVER_ASK.includes(value))]),
				mode: of((setup) => setup?.mode ?? ""),
				info: of((setup) => ({
					providerType: providerTypeOf(setup?.agent ?? "claude"),
					providerName: AGENT_TITLES[setup?.agent ?? "claude"],
					method: "oauth" as const,
					status: "signedIn" as const,
					catalog: { kind: "listed" as const },
				})),
				models: object.list("models", object.get(AgentModels, { thing }).rows).value,
				modelsRefreshedAt: of<ModelsRefreshedAt>((setup) =>
					setup === undefined ? { kind: "never" } : { kind: "refreshed", at: setup.askedAt },
				),

				promptCache: constant({ retention: "short" as const, warm: false }),
				setPromptCache: async () => {
					throw invalid("args", "A coding agent keeps its own prompt cache.");
				},
				signInAgain: async () => {
					throw invalid("args", "Sign in to the agent in a terminal on the selected machine.");
				},
				authorize: async (_args, ctx) => {
					const { setup } = await store.read({ thing }, ctx);
					if (setup === undefined) throw invalid("args", "This coding agent is gone.");
					const launch = {
						thing,
						device: device.thing.value,
						balance: setup.balance,
						bridge: setup.bridge,
						agent: setup.agent,
						mode: modeOf(setup),
					};
					return { auth: { apiKey: "none" }, env: { [LAUNCH]: JSON.stringify(launch) } };
				},
				refreshModels: async (_args, ctx) => {
					const { setup } = await store.read({ thing }, ctx);
					if (setup === undefined) return null;
					const fresh = await said(catalog.probe({ workspace, caller, agent: setup.agent }, ctx));
					const sizes = new Map(setup.models.map(({ value, size }) => [value, size]));
					const models = fresh.models.map((model) => {
						const size = sizes.get(model.value);
						return size === undefined ? model : { ...model, size };
					});
					const mode = modeOf({ ...fresh, mode: setup.mode });
					await store.put(
						{ thing, setup: { ...fresh, models, mode, balance: setup.balance, bridge: setup.bridge } },
						ctx,
					);
					return null;
				},
				setMode: async ({ mode }, ctx) => {
					if (NEVER_ASK.includes(mode)) throw invalid("args", "Orbit requires a native approval mode.");
					await checkedMachine(workspace, caller, ctx);
					const { setup } = await store.read({ thing }, ctx);
					if (setup === undefined || !setup.modes.some(({ value }) => value === mode))
						throw invalid("args", `The agent has no mode ${mode}.`);
					return store.change({ thing, mode }, ctx);
				},
				learned: async ({ model, size }, ctx) => {
					if (!Number.isSafeInteger(size) || size < 1)
						throw invalid("args", "A model's size is a whole number above 0.");
					return store.change({ thing, size: { model, size } }, ctx);
				},
			};
		},
		making: async ({ thing, workspace, input, by }, ctx) => {
			if (checkValue(Caller, by) !== undefined) throw invalid("args", "Only a person adds a coding agent.");

			const setup = await said(
				(await ctx.get(AgentCatalog, {})).probe({ workspace, caller: by as Caller, agent: input.agent }, ctx),
			);
			await (await ctx.get(AgentStore, {})).put({ thing, setup }, ctx);
		},
		deleted: async (thing, ctx) => {
			await (await ctx.get(AgentStore, {})).remove({ thing }, ctx);
		},
	});
	self.contribute(ModelDefinitions, [
		{
			kind: CodingAgentKind.name,
			definition: async (provider, model, ctx) => {
				if (checkValue(CodingAgentId, provider) !== undefined) return undefined;

				const thing = provider as unknown as CodingAgentId;
				const { setup } = await (await ctx.get(AgentStore, {})).read({ thing }, ctx);
				const definition = setup && modelsOf(setup).find(({ id }) => id === model);
				return definition === undefined ? undefined : modelDefinition(definition);
			},
		},
	]);
}

async function said<T>(work: Promise<T>): Promise<T> {
	try {
		return await work;
	} catch (error) {
		throw invalid("args", error instanceof Error ? error.message : String(error));
	}
}
