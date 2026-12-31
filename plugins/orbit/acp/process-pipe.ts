import { type ChildProcess, spawn } from "node:child_process";
import { Readable, Writable } from "node:stream";
import type { Pipe } from "./session.ts";
import { stderrTail } from "./values.ts";

const children = new Set<ChildProcess>();

const groups = process.platform !== "win32";
function terminate(child: ChildProcess, signal: NodeJS.Signals) {
	if (!groups || child.pid === undefined) {
		child.kill(signal);
		return;
	}
	try {
		process.kill(-child.pid, signal);
	} catch {
		if (child.exitCode === null && child.signalCode === null) child.kill(signal);
	}
}
function killRemaining(): void {
	for (const child of children) terminate(child, "SIGKILL");
}

export function pipeTo(
	file: string,
	args: readonly string[],
	at: { readonly cwd: string; readonly env: Record<string, string> },
): Pipe {
	const child = spawn(file, [...args], { ...at, detached: groups, stdio: ["pipe", "pipe", "pipe"] });
	if (!children.size) process.once("exit", killRemaining);
	children.add(child);
	let closing = false;
	let force: NodeJS.Timeout | undefined;
	const stderr = stderrTail(at.env);
	child.stderr.on("data", stderr.add);
	child.stdin.on("error", () => {});
	const ended = new Promise((resolve) => {
		const done = () => {
			clearTimeout(force);
			if (groups && child.pid !== undefined) terminate(child, "SIGKILL");
			children.delete(child);
			if (!children.size) process.off("exit", killRemaining);
			resolve(undefined);
		};
		child.once("exit", done);
		child.once("error", (error) => {
			stderr.failed(error.message);
			if (child.pid === undefined) done();
		});
	});
	const close = () => {
		if (closing || !children.has(child)) return;
		closing = true;
		child.stdin.end();
		terminate(child, "SIGTERM");
		force = setTimeout(() => terminate(child, "SIGKILL"), 3_000).unref();
	};
	child.stdout.once("end", close);
	return {
		input: Writable.toWeb(child.stdin),
		output: Readable.toWeb(child.stdout) as ReadableStream<Uint8Array>,
		stderr: stderr.read,
		ended,
		close,
	};
}
