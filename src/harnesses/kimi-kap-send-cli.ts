import { connect } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readFrames, writeFrame } from "../rpc.ts";

export const KAP_TICKET = /^([a-zA-Z0-9]{6})\.([a-f0-9]{32})$/;
export const KAP_STAGED =
	/^Pulsar (?:Send|Read|Reply) pending: ([a-f0-9]{32})$/;

export function kapSendSocket(instance: string) {
	return process.platform === "win32"
		? `\\\\.\\pipe\\pulsar-kap-${instance}`
		: join(tmpdir(), `pks-${instance}`, "send");
}

export function stageKapSend(
	ticket: string,
	to: string,
	body: string,
	priority?: string,
	expectReply?: boolean,
): Promise<string> {
	return stageKapCommand(ticket, { to, body, priority, expectReply });
}

export function stageKapReply(ticket: string, messageId: string, body: string) {
	return stageKapCommand(ticket, { kind: "reply", messageId, body });
}

export const KAP_READ_CURSOR = /^[a-zA-Z0-9._+@:/-]{1,512}(?:~[0-9]{1,8})?$/;

export function stageKapRead(
	ticket: string,
	kind: "list" | "inbox",
	after?: string,
) {
	return stageKapCommand(ticket, { kind, after });
}

async function stageKapCommand(
	ticket: string,
	params: Record<string, string | boolean | undefined>,
): Promise<string> {
	const instance = KAP_TICKET.exec(ticket)?.[1];
	if (!instance) throw new Error("Invalid Kimi send ticket");
	return new Promise((resolve, reject) => {
		const socket = connect(kapSendSocket(instance));
		socket.setTimeout(2500, () =>
			socket.destroy(new Error("Kimi send preparation timed out")),
		);
		socket.on("error", reject);
		socket.once("close", () =>
			reject(new Error("Kimi send ticket is unavailable")),
		);
		socket.once("connect", () =>
			writeFrame(socket, {
				id: 1,
				method: "prepare",
				params: { ticket, ...params },
			}),
		);
		readFrames(socket, (frame) => {
			if (!("id" in frame) || frame.id !== 1) return;
			if (
				"result" in frame &&
				typeof frame.result === "string" &&
				KAP_STAGED.test(frame.result)
			)
				resolve(frame.result);
			else reject(new Error("Kimi send ticket or destination is unavailable"));
			socket.end();
		});
	});
}
