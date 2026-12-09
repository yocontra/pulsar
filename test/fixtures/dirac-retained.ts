import { existsSync, unlinkSync } from "node:fs";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { createInterface } from "node:readline";

const sessionId = "a95ffd69-7c24-4e72-a594-925712608378";
const nativeId = "123456789-2";
const lines = createInterface({ input: process.stdin });
const send = (frame: object) =>
	process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", ...frame })}\n`);
let original: number | undefined;
let whisper: string | undefined;
for await (const line of lines) {
	const { id, method, params } = JSON.parse(line);
	switch (method) {
		case "initialize":
			send({
				id,
				result: {
					protocolVersion: 1,
					agentInfo: { name: "dirac", version: "0.6.3" },
					agentCapabilities: {
						_meta: {
							"dev.dirac/whisper": true,
							"dev.dirac/steering_status": true,
						},
						sessionCapabilities: { close: {} },
					},
				},
			});
			break;
		case "session/new":
			send({ id, result: { sessionId } });
			break;
		case "dev.dirac/whisper":
			if (original === undefined) throw new Error("No turn to steer");
			whisper = params.text;
			send({ id: original, result: { stopReason: "end_turn" } });
			break;
		case "session/prompt":
			if (!whisper) original = id;
			else {
				// Confirm the retained input while this next prompt still has no output.
				await writeFile(
					join(process.cwd(), "tasks/12345/ui_messages.jsonl"),
					JSON.stringify({
						type: "create",
						message: {
							id: nativeId,
							content: {
								type: "markdown",
								role: "user",
								content: whisper.trim(),
								steering: { status: "queued" },
							},
						},
					}),
				);
				send({
					method: "dev.dirac/steering_status",
					params: { sessionId, status: "sent", steeringMessageId: nativeId },
				});
				const refuse = () =>
					send({ id, error: { code: -32602, message: "Next prompt refused" } });
				process.once("SIGUSR1", refuse);
				const trigger = process.env.DIRAC_REFUSE_FILE;
				if (trigger) {
					const poll = setInterval(() => {
						if (!existsSync(trigger)) return;
						clearInterval(poll);
						try {
							unlinkSync(trigger);
						} catch {}
						refuse();
					}, 25);
					poll.unref();
				}
			}
			break;
		case "session/close":
			send({ id, result: {} });
			break;
	}
}
