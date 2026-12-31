import { randomBytes, timingSafeEqual } from "node:crypto";
import { once } from "node:events";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { type Binding, callTool, listTools, startScript } from "./bridge-tools.ts";
import { SCRIPT_TOOL, type HandoffResult } from "../acp/handoff.ts";
import { isRecord } from "../acp/values.ts";

export type Bridge = {
	readonly server: { type: "http"; name: string; url: string; headers: { name: string; value: string }[] };
	activate(binding: Binding): () => void;
	close(): void;
};

const HOST = "127.0.0.1";
const REQUEST_BYTES = 1024 * 1024;
const SCRIPT_RESPONSE_BYTES = 16 * 1024 * 1024;
const HOLD_MS = 150_000;
const BEAT_MS = 10_000;
const RESPONSE_BYTES = 256 * 1024;
const VERSIONS = ["2025-11-25", "2025-06-18", "2025-03-26"];
const NAME = "orbit";
type Id = number | string;
type Turn = {
	binding: Binding;
	requests: Map<Id, AbortController>;
	running: { script: number; executor: number };
	deactivate(): void;
};

function validId(id: unknown): id is Id {
	return typeof id === "string" ? id.length <= 256 : Number.isSafeInteger(id);
}

// JSON.parse also accepts numbers that overflow to Infinity. Keep nested wire input small
// enough for the native schema validator and for copying into the task's durable record.
function safe(value: unknown, depth = 0): boolean {
	if (depth > 32) return false;
	if (typeof value === "number") return Number.isFinite(value);
	if (typeof value !== "object" || value === null) return true;
	return Object.entries(value).every(([key, member]) => key !== "__proto__" && safe(member, depth + 1));
}

function failure(id: Id | null, code: number, message: string) {
	return { jsonrpc: "2.0", id, error: { code, message } };
}

type Message = { id: Id | null; jsonrpc: string; result?: unknown; error?: object };

function bounded(message: Message, max: number): string {
	const body = JSON.stringify(message);
	return Buffer.byteLength(body) > max
		? JSON.stringify(
				failure(message.id, -32001, "Response too large. The call may have completed: do not run it again."),
			)
		: body;
}

function json(res: ServerResponse, message: Message, status = 200): void {
	const body = bounded(message, RESPONSE_BYTES);
	res.writeHead(status, { "Content-Type": "application/json" }).end(body);
}

async function stream(res: ServerResponse, token: unknown, work: Promise<string>): Promise<void> {
	const send = (body: string) => res.write(`data: ${body}\n\n`);
	let progress = 0;
	const beat = setInterval(() => {
		res.write(": waiting\n\n");
		if (validId(token))
			send(
				JSON.stringify({
					jsonrpc: "2.0",
					method: "notifications/progress",
					params: { progressToken: token, progress: ++progress },
				}),
			);
	}, BEAT_MS);
	try {
		res.writeHead(200, { "Content-Type": "text/event-stream" });
		res.write(": open\n\n");
		send(await work);
		res.end();
	} finally {
		clearInterval(beat);
	}
}

const STILL_RUNNING =
	"Pi is still running this, for example because it waits for the person. Do not run it again or repeat its actions. Finish your turn now, saying briefly what is pending: Pi sends you the result as soon as it is there.";
const ONE_KIND: HandoffResult = {
	isError: true,
	content: [
		{ type: "text", text: "Not started. Scripts and Executor calls cannot overlap: wait for the other to finish." },
	],
};
const LOST: HandoffResult = {
	isError: true,
	content: [{ type: "text", text: "Pi stopped this call. Check its outcome with the person before repeating it." }],
};

type Held = {
	readonly work: Promise<HandoffResult | undefined>;
	readonly none: Message;
	readonly max: number;
	readonly left: (late: boolean) => void;
};

async function hold(id: Id, { work, none, max, left }: Held, signal: AbortSignal, holdMs: number) {
	let timer: NodeJS.Timeout | undefined;
	const late = new Promise<"late">((resolve) => {
		timer = setTimeout(() => resolve("late"), holdMs);
	});
	const ended = new Promise<"ended">((resolve) => {
		signal.addEventListener("abort", () => resolve("ended"), { once: true });
		if (signal.aborted) resolve("ended");
	});
	try {
		const result = await Promise.race([work, late, ended]);
		if (result === "late" || result === "ended") left(result === "late");
		if (result === "ended") return JSON.stringify(failure(id, -32800, "Cancelled"));
		if (!result) return JSON.stringify(none);
		const said = result === "late" ? { content: [{ type: "text", text: STILL_RUNNING }] } : result;
		return bounded({ jsonrpc: "2.0", id, result: said }, max);
	} catch {
		return JSON.stringify(failure(id, -32603, "Pi tool failure"));
	} finally {
		clearTimeout(timer);
	}
}

async function rpc(turn: Turn, data: unknown, res: ServerResponse, holdMs: number): Promise<void> {
	if (!isRecord(data) || data.jsonrpc !== "2.0" || typeof data.method !== "string" || !safe(data)) {
		return json(res, failure(null, -32600, "Invalid request"), 400);
	}
	const { method, id, params = {} } = data;
	if (id === undefined) {
		// A notification cannot invoke a tool, even if the method and arguments are valid.
		if (method === "notifications/cancelled" && isRecord(params) && validId(params.requestId)) {
			turn.requests.get(params.requestId)?.abort();
		}
		res.writeHead(202).end();
		return;
	}
	if (!validId(id) || turn.requests.has(id)) return json(res, failure(null, -32600, "Invalid request id"), 400);
	const unavailable = failure(id, -32602, "Invalid parameters or unavailable tool");
	const invalid = () => json(res, unavailable);
	if (!isRecord(params)) return invalid();
	if (turn.requests.size >= 8) return json(res, failure(id, -32000, "Bridge busy"), 429);

	const controller = new AbortController();
	const cancel = () => controller.abort();
	res.once("close", cancel);
	turn.requests.set(id, controller);
	const signal = AbortSignal.any([turn.binding.signal, controller.signal]);
	const binding = { ...turn.binding, signal };
	try {
		let result: unknown;
		switch (method) {
			case "initialize": {
				const version = params.protocolVersion;
				if (typeof version !== "string") return invalid();
				result = {
					protocolVersion: VERSIONS.includes(version) ? version : VERSIONS[0],
					capabilities: { tools: {} },
					serverInfo: { name: NAME, version: "1" },
				};
				break;
			}
			case "ping":
				result = {};
				break;
			case "tools/list":
				result = { tools: await listTools(binding) };
				break;
			case "tools/call": {
				const { name, arguments: args = {} } = params;
				if (typeof name !== "string" || !isRecord(args)) return invalid();
				const meta = isRecord(params._meta) ? params._meta : {};
				const { running } = turn;
				const kind = name === SCRIPT_TOOL ? "script" : "executor";
				if (running[kind === "script" ? "executor" : "script"]) {
					result = ONE_KIND;
					break;
				}
				let held: Held;
				if (kind === "script") {
					const origin = meta["claudecode/toolUseId"];
					const call = await startScript(binding, args, typeof origin === "string" ? origin : undefined);
					if (!call) return invalid();
					const none = failure(id, -32800, "Cancelled");
					const left = (late: boolean) => call.release(!late);
					held = { work: call.result, none, max: SCRIPT_RESPONSE_BYTES, left };
				} else {
					const work = callTool(binding, name, args);
					const left = (late: boolean) => {
						const outcome = work.then(
							(result) => result ?? LOST,
							() => LOST,
						);
						if (late) binding.defer?.(`${name} ${JSON.stringify(args)}`, outcome);
					};
					held = { work, none: unavailable, max: RESPONSE_BYTES, left };
				}
				running[kind]++;
				const over = () => {
					running[kind]--;
				};
				held.work.then(over, over);
				const until = kind === "script" ? controller.signal : signal;
				return await stream(res, meta.progressToken, hold(id, held, until, holdMs));
			}
			default:
				return json(res, failure(id, -32601, "Method not found"));
		}
		signal.throwIfAborted();
		json(res, { jsonrpc: "2.0", id, result });
	} catch {
		if (res.destroyed || res.headersSent) return;
		json(res, signal.aborted ? failure(id, -32800, "Cancelled") : failure(id, -32603, "Pi tool failure"));
	} finally {
		res.off("close", cancel);
		turn.requests.delete(id);
	}
}

/** One streamable HTTP endpoint for one local ACP chat. No browser clients, redirects or shared port. */
export async function createBridge({ holdMs = HOLD_MS } = {}): Promise<Bridge> {
	const authorization = Buffer.from(`Bearer ${randomBytes(32).toString("base64url")}`);
	let authority: string;
	let active: Turn | undefined;
	const requests: Turn["requests"] = new Map();
	const running: Turn["running"] = { script: 0, executor: 0 };
	let pinned: Pick<Binding, "durable" | "conversation"> | undefined;
	let closed = false;

	async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
		res.setHeader("Cache-Control", "no-store");
		const reject = (status: number) => {
			res.writeHead(status, { Connection: "close" }).end();
		};
		const headers = req.headersDistinct;
		if (req.socket.remoteAddress !== HOST || headers.origin) return reject(403);
		if (headers.host?.length !== 1 || headers.host[0] !== authority) return reject(403);
		const sent = Buffer.from(headers.authorization?.length === 1 ? headers.authorization[0] : "");
		if (sent.length !== authorization.length || !timingSafeEqual(sent, authorization)) return reject(401);
		if (req.url !== "/mcp") return reject(404);
		if (req.method !== "POST") {
			res.setHeader("Allow", "POST");
			return reject(405);
		}
		const turn = active;
		if (!turn) return reject(403);
		const version = req.headers["mcp-protocol-version"];
		if (version !== undefined && (typeof version !== "string" || !VERSIONS.includes(version))) return reject(400);
		const types = headers["content-type"];
		if (types?.length !== 1 || !/^application\/json(?:\s*;|$)/i.test(types[0]) || headers["content-encoding"]) {
			return reject(415);
		}
		if (Number(req.headers["content-length"]) > REQUEST_BYTES) return reject(413);
		const chunks: Buffer[] = [];
		let size = 0;
		for await (const chunk of req.iterator({ destroyOnReturn: false })) {
			size += chunk.length;
			if (size > REQUEST_BYTES) return reject(413);
			chunks.push(chunk);
		}
		// Never finish a request made under one generation under a later binding.
		if (active !== turn || turn.binding.signal.aborted || res.destroyed) return reject(403);
		let data: unknown;
		try {
			data = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks)));
		} catch {
			return json(res, failure(null, -32700, "Parse error"), 400);
		}
		await rpc(turn, data, res, holdMs);
	}

	const server = createServer(
		{ maxHeaderSize: 8192, headersTimeout: 5_000, requestTimeout: 15_000, connectionsCheckingInterval: 1_000 },
		(req, res) => {
			void handle(req, res).catch(() => res.destroy());
		},
	);
	server.maxConnections = 24;
	server.listen(0, HOST);
	await once(server, "listening");
	server.unref();
	const address = server.address();
	if (!address || typeof address === "string") {
		server.close();
		throw new Error("No loopback address for Orbit.");
	}
	authority = `${HOST}:${address.port}`;

	return {
		server: {
			type: "http",
			name: NAME,
			url: `http://${authority}/mcp`,
			headers: [{ name: "Authorization", value: authorization.toString() }],
		},
		activate(binding) {
			if (closed) throw new Error("The Orbit bridge is closed.");
			active?.deactivate();
			if (pinned && (pinned.durable !== binding.durable || pinned.conversation !== binding.conversation)) {
				throw new Error("An Orbit bridge cannot change conversations.");
			}
			pinned ??= { durable: binding.durable, conversation: binding.conversation };
			const controller = new AbortController();
			const turn: Turn = {
				binding: { ...binding, signal: controller.signal },
				requests,
				running,
				deactivate() {
					if (active !== turn) return;
					active = undefined;
					binding.signal.removeEventListener("abort", turn.deactivate);
					controller.abort();
				},
			};
			active = turn;
			binding.signal.addEventListener("abort", turn.deactivate, { once: true });
			if (binding.signal.aborted) turn.deactivate();
			return turn.deactivate;
		},
		close() {
			if (closed) return;
			closed = true;
			pinned = undefined;
			active?.deactivate();
			server.close();
			server.closeAllConnections();
		},
	};
}
