import {
	eq,
	evolveTable,
	type FacetHost,
	json,
	method,
	nul,
	num,
	obj,
	opt,
	type PiRoamPrincipal,
	queries,
	query,
	str,
} from "@earendil-works/pi-roam/v1";
import { modelInfo, ModelRows, modelRows } from "@earendil-works/pi-roam/v1/server/providers";
import { AgentSetup, AgentSetupV1, Balance, BridgeMode, CodingAgentId } from "./contract.ts";
import { configFile, staleConfig } from "@earendil-works/pi-roam/v1/server";
import { refreshedMode, PermissionsFile } from "./permissions.ts";
import { modelsOf } from "./effort.ts";
import { acpPlugin } from "../plugin.ts";

const Of = { thing: CodingAgentId };
const Row = obj({ ...Of, setup: AgentSetup });

export const AgentStore = acpPlugin.local("agent-store", {
	version: 3,
	params: {},
	members: {
		rows: queries(Row, { one: obj(Of) }),
		read: method(obj(Of), obj({ setup: opt(AgentSetup) })),
		put: method(obj({ ...Of, setup: AgentSetup, generation: num() })),
		change: method(
			obj({
				...Of,
				mode: opt(str()),
				generation: opt(num()),
				balance: opt(Balance),
				bridge: opt(BridgeMode),
				size: opt(obj({ model: str(), size: num() })),
			}),
			nul(),
		),
		remove: method(obj(Of)),
	},
});

const AgentsV1 = acpPlugin.table("agents", {
	version: 1,
	columns: { thing: CodingAgentId, setup: json(AgentSetupV1, { version: 1 }) },
	key: ["thing"],
});

const Agents = evolveTable(AgentsV1, (t) =>
	t.json("setup", json(AgentSetup, { version: 2, migrate: (old) => old as AgentSetup })),
);

export const AgentModels = acpPlugin.local("agent-models", { version: 1, params: Of, members: { rows: ModelRows } });

export function serveAgentStore(host: FacetHost<PiRoamPrincipal>): void {
	host.serve(AgentStore, (_params, self) => {
		const agents = self.table(Agents);
		const file = configFile(self, PermissionsFile);
		const check = (generation: number) => {
			if (!file.current(generation)) throw staleConfig(PermissionsFile.name);
		};
		return {
			rows: self.queries(
				agents,
				{ map: (row) => row, reads: ["thing", "setup"] },
				{ one: ({ thing }: { thing: CodingAgentId }) => query(Agents).where((row) => eq(row.thing, thing)) },
			),
			read: ({ thing }, ctx) =>
				self.tx(async (tx) => {
					const setup = (await tx.get(agents, { thing }))?.setup;
					return setup === undefined ? {} : { setup };
				}, ctx),
			put: ({ generation, ...row }, ctx) =>
				self.tx(async (tx) => {
					const previous = (await tx.get(agents, { thing: row.thing }))?.setup;
					tx.check(() => check(generation));
					if (!previous) tx.put(agents, row);
					else {
						const sizes = new Map(previous.models.map(({ value, size }) => [value, size]));
						const models = row.setup.models.map((model) => {
							const size = sizes.get(model.value);
							return size === undefined ? model : { ...model, size };
						});
						const mode = refreshedMode(previous, row.setup);
						tx.put(agents, {
							thing: row.thing,
							setup: { ...row.setup, models, mode, balance: previous.balance, bridge: previous.bridge },
						});
					}
					return null;
				}, ctx),
			change: ({ thing, mode, balance, bridge, size, generation }, ctx) =>
				self.tx(async (tx) => {
					const setup = (await tx.get(agents, { thing }))?.setup;
					if (setup === undefined) return null;
					if (generation !== undefined) tx.check(() => check(generation));
					if (size !== undefined && setup.models.some((one) => one.value === size.model && one.size === size.size))
						return null;
					const models =
						size === undefined
							? setup.models
							: setup.models.map((model) =>
									model.value === size.model ? { ...model, size: size.size } : model,
								);
					tx.put(agents, {
						thing,
						setup: {
							...setup,
							models,
							mode: mode ?? setup.mode,
							bridge: bridge ?? setup.bridge,
							balance: balance ?? setup.balance,
						},
					});
					return null;
				}, ctx),
			remove: ({ thing }, ctx) =>
				self.tx(async (tx) => {
					tx.delete(agents, { thing });
					return null;
				}, ctx),
		};
	});
	host.serve(AgentModels, ({ thing }, self) => {
		const row = self.liveQuery(self.get(AgentStore, {}).rows.one, { thing }, { first: 1 });
		return {
			rows: modelRows(
				self,
				self.derive([row], ([{ rows }]) => (rows[0] === undefined ? [] : modelsOf(rows[0].setup).map(modelInfo))),
			),
		};
	});
}
