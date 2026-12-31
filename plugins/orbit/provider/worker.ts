import { hash } from "node:crypto";
import {
	contribute,
	type Context,
	uuidv7,
	type FacetHost,
	type FacetSelf,
	type PiRoamPrincipal,
	type RequestId,
	type Static,
	str,
	untilAborted,
	checkValue,
	obj,
	type Provider,
	BACKGROUND_CONTEXT,
} from "@earendil-works/pi-roam/v1";
import { conversationId, conversationKey, type ConversationKey } from "@earendil-works/pi-roam/v1/harness";
import {
	GenerationTask,
	defineExtension,
	hook,
	type TaskId,
	raiseAsAgents,
	RequestSettled,
	WorkerBusy,
	WorkerRuntime,
	withChordHost,
} from "@earendil-works/pi-roam/v1/worker";
import { MachineProcesses, type MachineProcessStarter } from "@earendil-works/pi-roam/v1/worker/environments";
import {
	againWhen,
	HarnessPlugins,
	defineTool,
	type OpenHarness,
	SessionHarness,
	SessionSettings,
	thingHarness,
} from "@earendil-works/pi-roam/v1/worker/harness";
import { ModelProviderCode } from "@earendil-works/pi-roam/v1/worker/providers";
import { CodingAgentKind, LAUNCH, Launch, PermissionRequest, IMAGE_TOOL, STEP_TOOL, StepArgs } from "./contract.ts";
import { acpPlugin } from "../plugin.ts";
import { startOf } from "../acp/long-text.ts";
import { AGENT_TITLES } from "../acp/agents.ts";
import { localProgram } from "../acp/local.ts";
import { executorCall, executorGate, ExecutorReplies, type LiveExecutor } from "./executor.ts";
import { executorCatalog, type Binding } from "./bridge-tools.ts";
import { prepare, checkpoints, type Progress } from "./checkpoints.ts";
import { createBridge } from "./bridge.ts";
import { machinePipe } from "../acp/machine.ts";
import { AgentChat, type Step } from "../acp/chat-client.ts";
import type { AgentName } from "../acp/types.ts";
import { titleWriter } from "./titles.ts";
import { respond } from "./stream-response.ts";

import { restore, scopeOf } from "./continuity.ts";
const IDLE_MS = 10 * 60_000;
const OUTPUT_MAX = 50_000;

type Desk = {
	activity?: () => void;
	enabled: Map<string, () => boolean>;
	pin: Map<string, () => string | undefined>;
	assign: Map<string, (scope: string) => Promise<"first" | "second">>;
	context: Context;
	session: string;
	requests: Map<string, { parent: TaskId; provider: string; conversation: ConversationKey; state: Progress }>;
	settings: () => SessionSettings | undefined | null;
	harness: () => OpenHarness | undefined;
	starter: () => MachineProcessStarter | undefined;
};

type Kept = {
	readonly bridge: Awaited<ReturnType<typeof createBridge>> | undefined;
	parent?: TaskId;
	release?: () => void;
	readonly scope: string;
	readonly chat: AgentChat;
	readonly nativeYolo: boolean;
	readonly route: string;
	executor: ExecutorReplies | undefined;
	readonly catalog: string;
	idle: NodeJS.Timeout | undefined;
};

function shut({ bridge, chat, idle }: Kept): void {
	clearTimeout(idle);
	bridge?.close();
	chat.close();
}

export function serveAgentsHere(host: FacetHost<PiRoamPrincipal>, self: FacetSelf): void {
	const desk: Desk = {
		enabled: new Map(),
		pin: new Map(),
		assign: new Map(),
		context: BACKGROUND_CONTEXT,
		session: "",
		requests: new Map(),
		settings: () => undefined,
		harness: () => undefined,
		starter: () => undefined,
	};
	const chats = new Map<string, Kept>();
	const steps = new Map<string, Step>();
	const learn = new Map<string, (model: string, size: number) => void>();
	const agents = new Map<string, AgentName>();
	const { enabled } = desk;
	const told = new Set<string>();

	contribute(host, "gursh.orbit.desk", (part) => {
		const harness = part.registry(SessionHarness);
		const runtime = part.registry(WorkerRuntime);
		const starter = part.registry(MachineProcesses);
		const settings = part.registry(SessionSettings);
		const busy = part.writable(0);

		part.contribute(WorkerBusy, busy);
		part.onLive(async (ctx) => {
			desk.session = runtime.value.session;
			desk.context = withChordHost(runtime.value.host, ctx);
			desk.settings = () => settings.value;
			desk.harness = () => harness.value;
			desk.starter = () => starter.value;
			desk.activity = () => {
				const now = [...chats.values()].some(({ chat }) => chat.busy) ? 1 : 0;
				if (busy.value !== now) busy.set(now);
			};
			try {
				await untilAborted(ctx);
			} finally {
				delete desk.activity;
				for (const kept of chats.values()) shut(kept);
				chats.clear();
				desk.requests.clear();
				steps.clear();
			}
		});
		const live: LiveExecutor = (conversation, provider, call) => {
			const kept = chats.get(`${conversation}/${provider}`);
			const handed = kept?.chat.handed(call);
			if (!handed || !kept?.executor || kept.parent === undefined || !enabled.get(provider)?.()) return undefined;
			return { replies: kept.executor, cancelled: handed.cancelled };
		};
		part.contribute(HarnessPlugins, [
			defineExtension({
				name: acpPlugin.id("executor-gate"),
				hooks: [
					hook(GenerationTask, {
						onRunEnd: (_end, api) => {
							for (const [id, request] of desk.requests)
								if (request.conversation === conversationKey(api.conversationId)) desk.requests.delete(id);
							for (const key of steps.keys()) if (key.startsWith(`${api.conversationId}/`)) steps.delete(key);
							for (const [key, held] of chats)
								if (key.startsWith(`${api.conversationId}/`)) {
									held.release?.();
									if (held.chat.handing) void held.chat.stop().catch(() => held.chat.close());
									delete held.release;
									delete held.parent;
								}
						},
					}),
					executorGate(
						() => runtime.value?.session,
						agents,
						live,
						(thing) => [...desk.pin.values()].some((pin) => pin() === thing),
					),
				],
			}),
		]);
		thingHarness(part, CodingAgentKind, (things) => {
			learn.clear();
			agents.clear();
			enabled.clear();
			desk.pin.clear();
			desk.assign.clear();
			for (const { thing, ref } of things) {
				agents.set(thing, ref.agent.value);
				desk.pin.set(thing, () =>
					ref.state.value.kind === "live" ? ref.executorServer.value || undefined : undefined,
				);
				desk.assign.set(thing, async (scope) => {
					if (ref.state.value.kind !== "live" || !ref.authorize || !ref.assign)
						throw Error("Cannot assign an Antigravity profile here.");
					return ref.assign({ scope }, desk.context);
				});
				enabled.set(thing, () => ref.state.value.kind === "live" && ref.bridge.value === "on");
				learn.set(thing, (model, size) => {
					const what = `${thing}/${model}/${size}`;
					if (told.has(what)) return;
					told.add(what);
					ref.learned?.({ model, size }, BACKGROUND_CONTEXT).catch(() => {});
				});
			}
			if (things.length === 0) return {};

			const inUse = (known: SessionSettings | null | undefined): boolean => {
				if (known?.known !== true) return false;
				const choices = [known.model, ...[...known.conversations.values()].map(({ model }) => model)];
				return choices.some((choice) => choice != null && agents.has(choice.provider));
			};
			return {
				again: againWhen([settings], inUse),
				tools: inUse(settings.value) ? [stepTool(steps, agents), imageTool(steps), executorCall(live)] : [],
				hooks: [
					hook(GenerationTask, {
						beforeRequest: async (_, api, context) => {
							const { model } = await api.agent(context);
							const harness = desk.harness();
							if (!model || !agents.has(model.provider) || !harness) return;
							const { session, state } = await prepare(harness.durable, api, model.provider, context);
							desk.requests.set(session, {
								conversation: conversationKey(api.conversationId),
								state,
								parent: api.taskId,
								provider: model.provider,
							});
							return undefined;
						},
					}),
				],
			};
		});
	});

	self.contribute(ModelProviderCode, [
		{ kind: CodingAgentKind.name, load: async () => provider(desk, chats, steps, learn) },
	]);
}

function provider(
	desk: Desk,
	chats: Map<string, Kept>,
	steps: Map<string, Step>,
	learn: ReadonlyMap<string, (model: string, size: number) => void>,
): Provider {
	const answer: Provider["streamSimple"] = (model, context, options) =>
		respond(model, async () => {
			const given = parseJson(options?.env?.[LAUNCH]);
			if (checkValue(Launch, given) !== undefined) throw new Error("The agent can't be started here.");

			const launch = given as Static<typeof Launch>;
			const session = options?.sessionId ?? "";
			const request = desk.requests.get(session);
			desk.requests.delete(session);
			if (!request || request.provider !== launch.thing)
				throw new Error(
					"Orbit only handles turns in a Pi conversation. Choose a native provider for standalone inference.",
				);
			const { conversation, parent } = request;
			const messages = context.messages;
			const harness = desk.harness();
			if (harness === undefined) throw new Error("The session is still starting. Try again.");
			const at = await harness.location(conversation, desk.context);
			if (!at || at.machine !== launch.device) throw new Error("Orbit requires a folder on This device.");
			const key = `${conversation}/${launch.thing}`;
			const identity = `${desk.session}/${conversation}`;
			const folder = sessionScope(launch.thing, at);
			const slot = scopeOf(launch.thing, identity, undefined, folder);
			const assign = desk.assign.get(launch.thing);
			if (!assign) throw Error("The provider is no longer available.");
			const profile =
				launch.agent !== "antigravity"
					? launch.agent
					: (await assign(hash("sha256", slot))) === "first"
						? "antigravity"
						: "antigravity2";
			const checkpoint = checkpoints(
				harness.durable,
				conversationId(conversation),
				launch.thing,
				parent,
				desk.context,
			);
			const scope = scopeOf(launch.thing, identity, profile, folder);
			const saved = restore(request.state.receipt, scope, launch.thing);
			if (request.state.receipt && (!saved || !request.state.receipt.id.startsWith(`${scope}/`)))
				throw new Error(
					"The profile or working folder has changed. Start a new conversation instead of resuming a different agent.",
				);
			const nativeYolo = launch.agent === "antigravity" && launch.mode === "default" && launch.nativeYolo === true;
			let kept = chats.get(key);
			const binding: Binding = {
				durable: harness.durable,
				enabled: () => desk.enabled.get(launch.thing)?.() === true,
				conversation: conversationId(conversation),
				signal: desk.context.abortSignal ?? AbortSignal.any([]),
			};
			const route = JSON.stringify(launch.gateway ?? null);
			const active = kept?.parent === parent;
			const continuing = kept?.parent !== undefined && (kept.chat.working || kept.chat.peek() !== undefined);
			const currentPin = () => desk.pin.get(launch.thing)?.();
			const pin = active ? kept?.executor?.pin : launch.bridge === "on" ? currentPin() : undefined;
			const catalog = active ? kept!.catalog : await executorCatalog(binding, pin);
			const same = active || (continuing && kept?.executor?.pin === pin && kept?.catalog === catalog);
			const executor = same
				? kept?.executor
				: !continuing && catalog && pin
					? new ExecutorReplies(pin, currentPin)
					: undefined;
			if (
				kept !== undefined &&
				(kept.scope !== scope ||
					kept.nativeYolo !== nativeYolo ||
					kept.route !== route ||
					Boolean(kept.bridge) !== (launch.bridge === "on") ||
					(!continuing &&
						(kept.executor?.pin !== executor?.pin ||
							kept.catalog !== catalog ||
							!saved ||
							saved.interruptedThrough !== undefined)))
			) {
				kept.bridge?.close();
				await kept.chat.stop();
				shut(kept);
				chats.delete(key);
				kept = undefined;
			}
			if (kept === undefined) {
				const open = async () => {
					const env = await harness.env(at, desk.context);
					const starter = desk.starter();
					if (env === undefined || starter === undefined) throw new Error("This session's machine isn't there.");
					const program = await localProgram(profile, launch.gateway ? { claude: launch.gateway } : {});
					const command = nativeYolo
						? { ...program, args: [...program.args, "--dangerously-skip-permissions"] }
						: program;
					return machinePipe(command, (opts) => starter.start(env, opts, desk.context));
				};

				const bridge = launch.bridge === "on" ? await createBridge() : undefined;
				const chat: AgentChat = new AgentChat({
					agent: profile,
					title: titleWriter(harness, conversation, launch.thing, desk.context, () =>
						chats.get(key)?.chat === chat ? desk.settings() : undefined,
					),
					servers: bridge ? [bridge.server] : [],
					activity: () => desk.activity?.(),
					open,
					folder: at.folder,
					resume: saved?.session,
					interruptedThrough: saved?.interruptedThrough,
				});
				chat.heard = saved?.heard ?? 0;
				kept = { chat, scope, bridge, nativeYolo, route, executor, catalog, idle: undefined };
				chats.set(key, kept);
			}
			const { chat } = kept;
			const linkOf = (id: string) => (executor ? hash("sha256", JSON.stringify([id, pin, catalog])) : "");
			if (kept.parent !== parent) {
				const previous = request.state.executor;
				if (continuing && executor && previous?.identity === linkOf(`${scope}/${chat.session}`)) {
					executor.restore(previous.pending, (items) => checkpoint.save(previous.identity, items));
				}
				kept.parent = parent;
				kept.executor = executor;
				if (kept.bridge)
					kept.release = kept.bridge.activate({
						...binding,
						executor,
						handOff: (call, origin) => chat.handOff(call, origin),
					});
			}
			clearTimeout(kept.idle);
			{
				const held = kept;
				const rest = () => {
					clearTimeout(held.idle);
					held.idle = setTimeout(() => {
						if (chat.busy) {
							rest();
							return;
						}
						shut(held);
						if (chats.get(key) === held) chats.delete(key);
					}, IDLE_MS);
					held.idle.unref();
				};
				rest();
			}
			return {
				chat,
				name: scope,
				dispatch: async (id, through) => {
					const link = linkOf(id);
					const pending = await checkpoint.dispatch(id, through, link);
					executor?.restore(pending, (items) => checkpoint.save(link, items));
				},
				choice: {
					model: model.id,
					effort: model.thinkingLevelMap?.[options?.reasoning ?? "off"] ?? undefined,
					mode: launch.mode,
				},
				messages,
				signal: options?.signal,
				stepped: (step) => {
					const stepKey = `${key}:${uuidv7()}`;
					steps.set(stepKey, step);
					return stepKey;
				},
				learned: (size) => learn.get(launch.thing)?.(model.id, size),
			};
		});
	return {
		id: "orbit-acp",
		name: "Coding agents",
		auth: { apiKey: { name: "Coding agents", resolve: async () => ({ auth: {} }) } },
		getModels: () => [],

		stream: answer as unknown as Provider["stream"],
		streamSimple: answer,
	};
}

export function sessionScope(thing: string, at: { machine: string; folder: string }): string {
	return `${thing}/${hash("sha256", JSON.stringify([at.machine, at.folder]))}`;
}

type Asked = { readonly request: RequestId };

function imageTool(steps: Map<string, Step>) {
	return defineTool({
		name: IMAGE_TOOL,
		direct: true,
		description: "Reserved: a picture returned by the coding agent. Never call it.",
		parameters: StepArgs,
		execute: async ({ step: id }, api) => {
			const picture = id.startsWith(`${api.conversationId}/`) ? steps.get(id)?.picture : undefined;
			if (!picture) return { isError: true, output: [{ type: "text", text: "Image no longer available." }] };
			steps.delete(id);
			return { output: [picture] };
		},
	});
}

function stepTool(steps: Map<string, Step>, agents: ReadonlyMap<string, AgentName>) {
	return defineTool({
		name: STEP_TOOL,
		direct: true,
		description: "Reserved: shows what a coding agent did. Never call it.",
		parameters: StepArgs,
		execute: async ({ step: id }, api, context) => {
			const step = id.startsWith(`${api.conversationId}/`) ? steps.get(id) : undefined;

			const over = async (running: Step): Promise<void> => {
				try {
					await running.settled(context.abortSignal);
				} catch (error) {
					steps.delete(id);
					await running.stop();
					throw error;
				}
			};
			if (step === undefined)
				return { output: [{ type: "text", text: "The agent was restarted before this was done." }], isError: true };
			const asked = checkValue(obj({ request: str() }), api.checkpoint) === undefined;
			if (asked) {
				const { request } = api.checkpoint as Asked;
				const settled = await api.readSignal(RequestSettled, request, context);
				if (settled === undefined && step.asks !== undefined)
					return { kind: "sleep", checkpoint: { request }, signals: [RequestSettled.key(request)] };
				if (step.asks !== undefined) {
					const refusal = step.asks.answers.find(({ allows }) => !allows)?.id;
					if (settled?.kind === "value") {
						const { status, result } = settled.value;
						const choice =
							typeof result === "object" && result !== null && "choice" in result ? result.choice : undefined;
						const valid = typeof choice === "string" && step.asks.answers.some((option) => option.id === choice);
						step.asks.answer(status === "resolved" && valid ? choice : refusal);
					} else {
						step.asks.answer(refusal);
					}
				}
			}
			await over(step);
			if (step.asks !== undefined) {
				const { title, detail, changes, answers } = step.asks;
				const model = (await api.agent(context)).model?.provider ?? "";
				const input = {
					agent: agents.get(model) ?? "claude",
					title: startOf(title, 2_000),
					detail: startOf(detail, 20_000),
					changes,
					answers,
				};
				const { request, status } = await raiseAsAgents(
					PermissionRequest,
					{ input, why: AGENT_TITLES[input.agent] },
					context,
				);
				if (status === "open" || status === "resolved")
					return { kind: "sleep", checkpoint: { request }, signals: [RequestSettled.key(request)] };
				step.asks.answer(undefined);
				await over(step);
			}
			steps.delete(id);
			if (step.yielded && step.status === "running") {
				step.unfinished = true;
				return {
					output: [{ type: "text", text: `${step.title || "The agent"}: waiting for Pi.` }],
				};
			}
			return {
				output: [{ type: "text", text: startOf(step.text, OUTPUT_MAX) || step.title || "Done" }],
				details: { changes: step.changes },
				isError: step.status === "failed",
			};
		},

		cancel: async ({ step: id }, api) => {
			if (!id.startsWith(`${api.conversationId}/`)) return;
			await steps.get(id)?.stop();
			steps.delete(id);
		},
	});
}

function parseJson(raw: string | undefined): unknown {
	if (raw === undefined) return null;
	try {
		return JSON.parse(raw);
	} catch {
		return null;
	}
}
