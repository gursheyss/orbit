import { createHash } from "node:crypto";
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
	hook,
	type Message,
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
	defineTool,
	type OpenHarness,
	SessionHarness,
	SessionSettings,
	thingHarness,
} from "@earendil-works/pi-roam/v1/worker/harness";
import { ModelProviderCode } from "@earendil-works/pi-roam/v1/worker/providers";
import {
	remoteMode,
	CodingAgentKind,
	LAUNCH,
	Launch,
	PermissionRequest,
	IMAGE_TOOL,
	STEP_TOOL,
	StepArgs,
} from "./contract.ts";
import { startOf } from "../acp/long-text.ts";
import { AGENT_TITLES } from "../acp/agents.ts";
import { localProgram } from "../acp/local.ts";
import { executorGate, ExecutorReplies } from "./executor.ts";
import { executorCatalog, type Binding } from "./bridge-tools.ts";
import { chooseProfile, executorPin } from "./routing.ts";
import { createBridge } from "./bridge.ts";
import { machinePipe } from "../acp/machine.ts";
import { AgentChat, type Step } from "../acp/chat-client.ts";
import type { AgentName } from "../acp/types.ts";
import { titleWriter } from "./titles.ts";
import { respond } from "./stream-response.ts";

import { previous, receiptOf, restore, scopeOf, type Receipt } from "./continuity.ts";
const MARK = `\u0001gursh.orbit:${uuidv7()}:`;

const IDLE_MS = 10 * 60_000;
const OUTPUT_MAX = 50_000;

type Desk = {
	activity?: () => void;
	enabled: Map<string, () => boolean>;
	context: Context;
	session: string;
	requests: Map<
		string,
		{ parent: TaskId; provider: string; conversation: ConversationKey; receipt: Receipt | undefined }
	>;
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
	readonly executor: ExecutorReplies | undefined;
	readonly catalog: string;
	idle: NodeJS.Timeout | undefined;
};

export function serveAgentsHere(host: FacetHost<PiRoamPrincipal>, self: FacetSelf): void {
	const desk: Desk = {
		enabled: new Map(),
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
				const now = [...chats.values()].some(({ chat }) => chat.working) ? 1 : 0;
				if (busy.value !== now) busy.set(now);
			};
			try {
				await untilAborted(ctx);
			} finally {
				delete desk.activity;
				for (const { chat, idle, bridge } of chats.values()) {
					bridge?.close();
					clearTimeout(idle);
					chat.close();
				}
				chats.clear();
				desk.requests.clear();
				steps.clear();
			}
		});
		thingHarness(part, CodingAgentKind, (things) => {
			learn.clear();
			agents.clear();
			enabled.clear();
			for (const { thing, ref } of things) {
				agents.set(thing, ref.agent.value);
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
				tools: inUse(settings.value) ? [stepTool(steps, agents), imageTool(steps)] : [],
				hooks: [
					executorGate(agents, (conversation, provider) => {
						const kept = chats.get(`${conversation}/${provider}`);
						return kept?.parent !== undefined && enabled.get(provider)?.() ? kept.executor : undefined;
					}),
					hook(GenerationTask, {
						beforeRequest: async ({ messages }, api, context) => {
							const { model } = await api.agent(context);
							if (model === undefined || !agents.has(model.provider)) return undefined;
							const conversation = conversationKey(api.conversationId);
							const token = `${MARK}${conversation}`;
							const visible = receiptOf(messages, model.provider);
							const receipt =
								chats.has(`${conversation}/${model.provider}`) &&
								visible?.id.startsWith(`${model.provider}/v2:`)
									? visible
									: await previous(api, model.provider, context);
							desk.requests.set(token, { conversation, receipt, parent: api.taskId, provider: model.provider });
							const mark: Message = { role: "user", content: token, timestamp: 0 };
							return { messages: [...messages, mark] };
						},
						onRunEnd: (_end, api) => {
							desk.requests.delete(`${MARK}${api.conversationId}`);
							for (const key of steps.keys()) if (key.startsWith(`${api.conversationId}/`)) steps.delete(key);
							for (const [key, held] of chats)
								if (key.startsWith(`${api.conversationId}/`)) {
									held.release?.();
									delete held.release;
									delete held.parent;
								}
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
			const last = context.messages.at(-1);
			const token =
				last?.role === "user" && last.timestamp === 0 && typeof last.content === "string" ? last.content : "";
			const request = desk.requests.get(token);
			desk.requests.delete(token);
			if (!request || request.provider !== launch.thing)
				throw new Error(
					"Orbit only handles turns in a Pi conversation. Choose a native provider for standalone inference.",
				);
			const { conversation, parent } = request;
			const messages = context.messages.slice(0, -1);
			const harness = desk.harness();
			if (harness === undefined) throw new Error("The session is still starting. Try again.");
			const at = await harness.location(conversation, desk.context);
			if (!at || at.machine !== launch.device) throw new Error("Orbit requires a folder on This device.");
			const key = `${conversation}/${launch.thing}`;
			const identity = `${desk.session}/${conversation}`;
			const slot = scopeOf(launch.thing, identity, undefined, sessionScope(launch.thing, at));
			const profile = launch.agent === "antigravity" ? await chooseProfile(slot, launch.balance) : launch.agent;
			const scope = scopeOf(launch.thing, identity, profile, sessionScope(launch.thing, at));
			const saved = restore(request.receipt, scope, launch.thing);
			if (request.receipt && (!saved || !request.receipt.id.startsWith(`${scope}/`)))
				throw new Error(
					"The profile or working folder has changed. Start a new conversation instead of resuming a different agent.",
				);
			const nativeYolo = launch.agent === "antigravity" && launch.mode === "default" && launch.nativeYolo === true;
			let kept = chats.get(key);
			const binding: Binding = {
				durable: harness.durable,
				enabled: () => desk.enabled.get(launch.thing)?.() === true,
				conversation: conversationId(conversation),
				parent,
				signal: desk.context.abortSignal ?? AbortSignal.any([]),
			};
			const active = kept?.parent === parent && kept?.bridge;
			const pin = active ? kept?.executor?.pin : launch.bridge === "on" ? await executorPin() : undefined;
			const catalog = active ? kept!.catalog : await executorCatalog(binding, pin);
			const executor =
				catalog && pin
					? kept?.scope === scope && kept.executor?.pin === pin && kept.catalog === catalog && saved
						? kept.executor
						: new ExecutorReplies(pin)
					: undefined;

			if (
				kept !== undefined &&
				(kept.scope !== scope ||
					kept.nativeYolo !== nativeYolo ||
					kept.executor?.pin !== executor?.pin ||
					kept.catalog !== catalog ||
					Boolean(kept.bridge) !== (launch.bridge === "on") ||
					(!saved && kept.chat.heard > 0 && !kept.chat.working && !kept.chat.peek()))
			) {
				clearTimeout(kept.idle);
				kept.bridge?.close();
				await kept.chat.stop();
				kept.chat.close();
				chats.delete(key);
				kept = undefined;
			}
			if (kept === undefined) {
				const open = async () => {
					const env = await harness.env(at, desk.context);
					const starter = desk.starter();
					if (env === undefined || starter === undefined) throw new Error("This session's machine isn't there.");
					const program = await localProgram(profile);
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
				kept = { chat, scope, bridge, nativeYolo, executor, catalog, idle: undefined };
				chats.set(key, kept);
			}
			const { chat } = kept;
			if (kept.bridge && kept.parent !== parent) {
				kept.parent = parent;
				kept.executor?.beginTurn();
				kept.release = kept.bridge.activate({ ...binding, executor: kept.executor });
			}
			clearTimeout(kept.idle);
			{
				const held = kept;
				const rest = () => {
					clearTimeout(held.idle);
					held.idle = setTimeout(() => {
						if (chat.working) {
							rest();
							return;
						}
						held.bridge?.close();
						chat.close();
						if (chats.get(key) === held) chats.delete(key);
					}, IDLE_MS);
					held.idle.unref();
				};
				rest();
			}
			return {
				chat,
				name: scope,
				choice: {
					model: model.id,
					effort: model.thinkingLevelMap?.[options?.reasoning ?? "off"] ?? undefined,
					mode: remoteMode(launch.agent, launch.mode),
				},
				messages,
				signal: options?.signal,
				stepped: (step) => {
					const stepKey = `${key}:${uuidv7()}`;
					steps.set(stepKey, step);
					return stepKey;
				},
				plain: false,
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
	return `${thing}/${createHash("sha256")
		.update(JSON.stringify([at.machine, at.folder]))
		.digest("hex")}`;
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
