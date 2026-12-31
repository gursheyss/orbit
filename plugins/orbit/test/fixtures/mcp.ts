export type Connection = { url: string; headers: { name: string; value: string }[] };
export type Answer = {
	result?: {
		tools?: { name: string }[];
		isError?: boolean;
		content?: { text: string }[];
	};
	error?: { code: number };
};
let n = 0;

export async function rpc({ url, headers }: Connection, method: string, params: object = {}): Promise<Answer> {
	const id = `rpc-${++n}`;
	const response = await fetch(url, {
		method: "POST",
		headers: {
			"content-type": "application/json",
			accept: "application/json, text/event-stream",
			...Object.fromEntries(headers.map(({ name, value }) => [name, value])),
		},
		body: JSON.stringify({ jsonrpc: "2.0", id, method, params }),
	});
	return answerOf(response, id);
}

export async function answerOf(response: Response, id: string | number): Promise<Answer> {
	const text = await response.text();
	if (!text) throw new Error(`MCP status ${response.status}`);
	const packets = response.headers.get("content-type")?.includes("event-stream")
		? text.split("\n").flatMap((line) => (line.startsWith("data: ") ? [JSON.parse(line.slice(6))] : []))
		: [JSON.parse(text)];
	return packets.find((packet) => packet.id === id);
}
