import { randomUUID } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { connect, type Socket } from "node:net";
import { readFrames, writeFrame } from "../rpc.ts";
import { type IpcServerHandle, listenIpcServer } from "./shared.ts";

export const PI_ACP_STEERING = "PULSAR_PI_ACP_STEERING";

type FinalOutcome = "injected" | "idle" | "uncertain";
type Outcome = FinalOutcome | "retained";
interface HostContext {
	isIdle?(): boolean;
	readonly signal?: AbortSignal;
	sessionManager?: { getSessionId?(): string | undefined };
}
interface Host {
	on(
		event: string,
		handler: (event: unknown, ctx?: HostContext) => unknown,
	): void;
	sendMessage(
		message: { customType: string; content: string; display: boolean },
		options: { deliverAs: "steer"; triggerTurn: true },
	): unknown;
}

/** A private socket owned by one managed bridge. It never registers a second agent. */
export class PiAcpSteering {
	private socket?: Socket;
	private hostSession?: string;
	private session?: string;
	private pending?: (outcome: Outcome) => void;
	private readonly token = randomUUID();
	private ipc?: IpcServerHandle;
	onChange = () => {};

	private readonly path: string;

	constructor(path: string) {
		this.path = path;
	}

	async listen() {
		this.ipc = await listenIpcServer(
			this.path,
			(socket) => {
				if (this.socket) return socket.destroy();
				readFrames(socket, (frame) => {
					if (
						"event" in frame &&
						frame.event === "hello" &&
						socket !== this.socket
					) {
						const hello = frame.data as
							| { token?: string; session?: string }
							| undefined;
						if (
							hello?.token !== this.token ||
							typeof hello.session !== "string" ||
							!hello.session ||
							(this.session && this.session !== hello.session)
						)
							return socket.destroy();
						this.socket = socket;
						this.hostSession = hello.session;
						socket.setTimeout(0);
						this.onChange();
					} else if (
						socket === this.socket &&
						"id" in frame &&
						frame.id === 1 &&
						"result" in frame
					) {
						const result = frame.result;
						this.pending?.(
							result === "injected" ||
								result === "idle" ||
								result === "retained"
								? result
								: "uncertain",
						);
					}
				});
			},
			{
				maxConnections: 1,
				timeoutMs: 1000,
				onClose: (socket) => {
					if (this.socket !== socket) return;
					this.socket = undefined;
					this.hostSession = undefined;
					this.pending?.("uncertain");
					this.onChange();
				},
			},
		);
	}

	async own(pid: number) {
		await writeFile(
			`${this.path}.owner`,
			JSON.stringify({ pid, token: this.token }),
			{ mode: 0o600, flag: "wx" },
		);
	}

	bind(session: string) {
		this.session = session;
		if (this.hostSession && this.hostSession !== session)
			this.socket?.destroy();
	}

	get ready() {
		return !!this.socket && !!this.session && this.session === this.hostSession;
	}

	get canSubmit() {
		return this.ready && !this.pending;
	}

	steer(
		text: string,
		afterRetention: (outcome: FinalOutcome) => void,
	): Promise<Outcome> {
		const socket = this.socket;
		if (!this.ready || !socket) return Promise.resolve("idle");
		if (this.pending) return Promise.resolve("uncertain");
		return new Promise((resolve) => {
			let retained = false;
			this.pending = (outcome) => {
				if (outcome === "retained") {
					retained = true;
					resolve(outcome);
					return;
				}
				this.pending = undefined;
				if (retained) afterRetention(outcome);
				else resolve(outcome);
			};
			writeFrame(socket, {
				id: 1,
				method: "steer",
				params: { session: this.session, text },
			});
		});
	}

	/** The ACP turn can settle before Pi's event arrives on the private socket. */
	turnSettled() {
		this.pending?.("retained");
	}

	close() {
		this.pending?.("uncertain");
		void this.ipc?.close();
	}
}

/** Returns false for a Pi process independently started inside a managed tool. */
export async function bindPiAcpHost(
	host: Host,
	path: string,
	initial: HostContext | undefined,
): Promise<boolean> {
	let owner: { pid?: number; token?: string };
	try {
		owner = JSON.parse(await readFile(`${path}.owner`, "utf8"));
	} catch {
		return false;
	}
	if (owner?.pid !== process.ppid || typeof owner.token !== "string")
		return false;
	const session = initial?.sessionManager?.getSessionId?.();
	if (!session || !initial?.isIdle) return true;
	const socket = connect(path);
	let ctx = initial;
	let pending: string | undefined;
	let running = false;
	const answer = (result: Outcome) => {
		if (result !== "retained") pending = undefined;
		writeFrame(socket, { id: 1, result });
	};
	host.on("agent_start", (_event, value) => {
		if (value?.sessionManager?.getSessionId?.() !== session) return;
		ctx = value;
		running = true;
	});
	host.on("message_start", (event, value) => {
		if (
			pending === undefined ||
			value?.sessionManager?.getSessionId?.() !== session
		)
			return;
		const message = (
			event as {
				message?: { role?: string; customType?: string; content?: string };
			}
		)?.message;
		if (
			message?.role === "custom" &&
			message.customType === "pulsar" &&
			message.content === pending
		)
			answer("injected");
	});
	host.on("agent_end", (_event, value) => {
		if (value?.sessionManager?.getSessionId?.() !== session) return;
		running = false;
		if (pending !== undefined) answer("retained");
	});
	host.on("session_shutdown", () => socket.destroy());
	socket.on("error", () => {});
	socket.on("connect", () =>
		writeFrame(socket, {
			event: "hello",
			data: { token: owner.token, session },
		}),
	);
	readFrames(socket, (frame) => {
		if (
			!("method" in frame) ||
			frame.method !== "steer" ||
			frame.id !== 1 ||
			pending !== undefined
		)
			return socket.destroy();
		const request = frame.params as
			| { session?: string; text?: string }
			| undefined;
		if (request?.session !== session || typeof request.text !== "string")
			return socket.destroy();
		try {
			if (
				!running ||
				ctx?.sessionManager?.getSessionId?.() !== session ||
				ctx.isIdle?.() !== false ||
				ctx.signal?.aborted !== false
			)
				return answer("idle");
		} catch {
			return answer("idle");
		}
		pending = request.text;
		try {
			// Pi checks the custom-message queue synchronously. Its user-message
			// path awaits input handlers and can instead start a new run afterward.
			host.sendMessage(
				{ customType: "pulsar", content: request.text, display: true },
				{ deliverAs: "steer", triggerTurn: true },
			);
		} catch {
			answer("uncertain");
		}
	});
	return true;
}
