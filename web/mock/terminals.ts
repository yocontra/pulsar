import type {
	TerminalMode,
	TerminalOpenParams,
	TerminalSessionInfo,
} from "../../src/http/wire.ts";
import { agentOr404, badRequest, json, jsonBody, notFound } from "./http.ts";

interface MockTerminal {
	info: TerminalSessionInfo;
	buffer: string;
	lineBuf: string;
	lastWasCr: boolean;
	listeners: Set<(event: string, data: unknown) => void>;
}
const mockTerminals = new Map<string, MockTerminal>();
let mockTermSeq = 0;

function emitTerminal(t: MockTerminal, event: string, data: unknown) {
	for (const fn of [...t.listeners]) fn(event, data);
}

function appendTerminalChunk(t: MockTerminal, chunk: string) {
	t.buffer = (t.buffer + chunk).slice(-16384);
	emitTerminal(t, "data", { chunk });
}

export type { MockTerminal };
export { appendTerminalChunk, emitTerminal, mockTerminals };

export function resetMockTerminals() {
	for (const t of mockTerminals.values()) emitTerminal(t, "close", {});
	mockTerminals.clear();
	mockTermSeq = 0;
}

export async function handleTerminalRoutes(ctx: {
	req: Request;
	seg: string[];
	GET: boolean;
	POST: boolean;
	DELETE: boolean;
	requireActing: (
		req: Request,
		op: string,
		target: { agent?: string; machine?: string },
		params: unknown,
		assertion: unknown,
	) => Promise<void>;
}): Promise<Response | null> {
	const { req, seg, GET, POST, DELETE, requireActing } = ctx;
	if (
		POST &&
		seg[0] === "agents" &&
		seg[2] === "terminals" &&
		seg.length === 3
	) {
		const raw = seg[1]!;
		const a = agentOr404(raw);
		const b = (await jsonBody(req).catch(() => ({}))) as TerminalOpenParams & {
			assertion?: unknown;
		};
		const mode: TerminalMode = b.mode === "attach" ? "attach" : "shell";
		const cols =
			typeof b.cols === "number" && Number.isFinite(b.cols) && b.cols > 0
				? Math.round(b.cols)
				: 80;
		const rows =
			typeof b.rows === "number" && Number.isFinite(b.rows) && b.rows > 0
				? Math.round(b.rows)
				: 24;
		await requireActing(
			req,
			"terminal.open",
			{ agent: raw },
			{ mode, cols, rows },
			b.assertion,
		);
		const id = `term_${Date.now().toString(36)}_${++mockTermSeq}`;
		const info: TerminalSessionInfo = {
			id,
			agentId: a.id,
			agentName: a.name,
			machine: a.machine,
			cwd: a.project ? `/workspace/${a.project}` : "/workspace/repo",
			mode,
			tmuxPane: mode === "attach" ? "%1" : null,
			cols,
			rows,
			createdAt: Date.now(),
			alive: true,
			exitCode: null,
		};
		const banner = `\u001b[32mpulsar\u001b[0m terminal ready (${mode}) — ${a.name}\r\n$ `;
		mockTerminals.set(id, {
			info,
			buffer: banner,
			lineBuf: "",
			lastWasCr: false,
			listeners: new Set(),
		});
		return json({ terminal: info });
	}
	if (GET && seg[0] === "terminals" && seg.length === 1) {
		return json({
			items: [...mockTerminals.values()].map((t) => t.info),
		});
	}
	if (
		GET &&
		seg[0] === "terminals" &&
		seg[2] === "stream" &&
		seg.length === 3
	) {
		const term = mockTerminals.get(seg[1]!);
		if (!term) throw notFound("No such terminal session.");
		const encoder = new TextEncoder();
		let ping: ReturnType<typeof setInterval> | undefined;
		let listener: ((event: string, data: unknown) => void) | undefined;
		const cleanup = () => {
			clearInterval(ping);
			if (listener) term.listeners.delete(listener);
			listener = undefined;
		};
		const body = new ReadableStream<Uint8Array>({
			start(controller) {
				const send = (ev: string, data: unknown) => {
					try {
						controller.enqueue(
							encoder.encode(`event: ${ev}\ndata: ${JSON.stringify(data)}\n\n`),
						);
					} catch {
						cleanup();
					}
				};
				listener = (ev, data) => {
					if (ev === "close") {
						cleanup();
						try {
							controller.close();
						} catch {}
						return;
					}
					send(ev, data);
					if (ev === "exit") {
						cleanup();
						try {
							controller.close();
						} catch {}
					}
				};
				term.listeners.add(listener);
				send("ready", { terminal: term.info, snapshot: term.buffer });
				if (!term.info.alive) {
					send("exit", { exitCode: term.info.exitCode ?? 0 });
					cleanup();
					try {
						controller.close();
					} catch {}
					return;
				}
				ping = setInterval(() => {
					try {
						controller.enqueue(encoder.encode(": keepalive\n\n"));
					} catch {
						cleanup();
					}
				}, 15_000);
			},
			cancel() {
				cleanup();
			},
		});
		req.signal.addEventListener("abort", cleanup);
		return new Response(body, {
			headers: {
				"Content-Type": "text/event-stream; charset=utf-8",
				"X-Accel-Buffering": "no",
			},
		});
	}
	if (
		POST &&
		seg[0] === "terminals" &&
		seg[2] === "input" &&
		seg.length === 3
	) {
		const term = mockTerminals.get(seg[1]!);
		if (!term) throw notFound("No such terminal session.");
		const b = (await jsonBody(req).catch(() => ({}))) as { data?: unknown };
		if (typeof b.data !== "string") throw badRequest("data: string required");
		let out = "";
		const flushOut = () => {
			if (out) {
				appendTerminalChunk(term, out);
				out = "";
			}
		};
		for (const ch of b.data) {
			if (!term.info.alive) break;
			if (ch === "\n" && term.lastWasCr) {
				term.lastWasCr = false;
				continue;
			}
			term.lastWasCr = ch === "\r";
			if (ch === "\x03") {
				term.lineBuf = "";
				out += "^C\r\n$ ";
			} else if (ch === "\x04") {
				if (term.lineBuf === "") {
					out += "\r\nlogout\r\n";
					flushOut();
					term.info.alive = false;
					term.info.exitCode = 0;
					emitTerminal(term, "exit", { exitCode: 0 });
					break;
				}
			} else if (ch === "\x0c") {
				out += `\u001b[2J\u001b[H$ ${term.lineBuf}`;
			} else if (ch === "\x7f" || ch === "\b") {
				if (term.lineBuf.length > 0) {
					term.lineBuf = term.lineBuf.slice(0, -1);
					out += "\b\u001b[K";
				}
			} else if (ch === "\r" || ch === "\n") {
				const cmd = term.lineBuf.trim();
				term.lineBuf = "";
				if (!cmd) {
					out += "\r\n$ ";
				} else if (cmd.startsWith("echo ")) {
					out += `\r\n${cmd.slice(5)}\r\n$ `;
				} else if (cmd === "pwd") {
					out += `\r\n${term.info.cwd ?? "/workspace/repo"}\r\n$ `;
				} else if (cmd === "clear") {
					out += "\u001b[2J\u001b[H$ ";
				} else if (cmd === "exit") {
					out += "\r\nlogout\r\n";
					flushOut();
					term.info.alive = false;
					term.info.exitCode = 0;
					emitTerminal(term, "exit", { exitCode: 0 });
					break;
				} else {
					out += `\r\n${cmd}\r\n$ `;
				}
			} else if (ch >= " " || ch === "\t") {
				term.lineBuf += ch;
				out += ch;
			}
		}
		flushOut();
		return json({ ok: true });
	}
	if (
		POST &&
		seg[0] === "terminals" &&
		seg[2] === "resize" &&
		seg.length === 3
	) {
		const term = mockTerminals.get(seg[1]!);
		if (!term) throw notFound("No such terminal session.");
		const b = (await jsonBody(req).catch(() => ({}))) as {
			cols?: unknown;
			rows?: unknown;
		};
		if (typeof b.cols === "number" && Number.isFinite(b.cols) && b.cols > 0)
			term.info.cols = Math.round(b.cols);
		if (typeof b.rows === "number" && Number.isFinite(b.rows) && b.rows > 0)
			term.info.rows = Math.round(b.rows);
		return json({ ok: true });
	}
	if (DELETE && seg[0] === "terminals" && seg.length === 2) {
		const term = mockTerminals.get(seg[1]!);
		if (!term) throw notFound("No such terminal session.");
		term.info.alive = false;
		emitTerminal(term, "close", {});
		mockTerminals.delete(seg[1]!);
		return json({ ok: true });
	}
	return null;
}
