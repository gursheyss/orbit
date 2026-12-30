import type { MachineProcess, MachineProcessOptions } from "@earendil-works/pi-roam/v1/worker/environments";
import type { Pipe } from "./chat-client.ts";
import type { Program } from "./programs.ts";

const isolatedLaunch = `
const [keys,file,...args]=process.argv.slice(1);
const env=Object.create(null);
for(const key of JSON.parse(keys)) {
 if(typeof process.env[key] !== 'string') throw new Error('Incomplete Orbit launch environment');
 env[key]=process.env[key];
}
process.execve(file,[file,...args],env);
`;

export function commandOf(program: Program): string[] {
	return [
		process.execPath,
		"--no-warnings",
		"-e",
		isolatedLaunch,
		"--",
		JSON.stringify(Object.keys(program.env)),
		program.file,
		...program.args,
	];
}

export async function machinePipe(
	program: Program,
	start: (options: MachineProcessOptions) => Promise<MachineProcess>,
): Promise<Pipe> {
	let stderr = "";
	let omitted = 0;
	let out: ReadableStreamDefaultController<Uint8Array> | undefined;
	const output = new ReadableStream<Uint8Array>({
		start: (controller) => {
			out = controller;
		},
	});
	const process = await start({
		argv: commandOf(program),
		env: program.env,
		onStdout: (bytes) => {
			try {
				out?.enqueue(new Uint8Array(bytes));
			} catch {}
		},
		onStderr: (bytes) => {
			if (program.env.ANTHROPIC_AUTH_TOKEN) return;
			const all = stderr + Buffer.from(bytes).toString();
			omitted += Math.max(0, all.length - 2000);
			stderr = all.slice(-2000);
		},
	});
	return {
		input: new WritableStream({ write: (bytes) => process.write(bytes) }),
		output,
		stderr: () => (omitted ? `[${omitted} characters omitted] ${stderr}` : stderr),
		ended: process.exited.catch(() => undefined),
		close: () => process.close(),
	};
}
