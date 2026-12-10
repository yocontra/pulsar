import type { Hono } from "hono";
import type {
	TerminalMode,
	TerminalOpenParams,
	TerminalSessionInfo,
} from "../../src/http/wire.ts";
import {
	actingBody,
	agentOr404,
	badRequest,
	jsonBody,
	notFound,
	type RequireActing,
} from "./http.ts";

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

export function resetMockTerminals() {
	for (const t of mockTerminals.values()) emitTerminal(t, "close", {});
	mockTerminals.clear();
	mockTermSeq = 0;
}

function terminalOr404(id: string) {
	const term = mockTerminals.get(id);
	if (!term) throw notFound("No such terminal session.");
	return term;
}

const positiveRound = (v: unknown, dflt: number) =>
	typeof v === "number" && Number.isFinite(v) && v > 0 ? Math.round(v) : dflt;

export function mountTerminalRoutes(app: Hono, requireActing: RequireActing) {
	app.post("/agents/:id/terminals", async (c) => {
		const raw = c.req.param("id");
		const a = agentOr404(raw);
		const b = await actingBody<TerminalOpenParams>(
			c.req.raw,
			"terminal.open",
			{ agent: raw },
			requireActing,
			{
				allowEmpty: true,
				params: (p) => ({
					mode: p.mode === "attach" ? "attach" : "shell",
					cols: positiveRound(p.cols, 80),
					rows: positiveRound(p.rows, 24),
				}),
			},
		);
		const mode: TerminalMode = b.mode === "attach" ? "attach" : "shell";
		const cols = positiveRound(b.cols, 80);
		const rows = positiveRound(b.rows, 24);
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
		mockTerminals.set(id, {
			info,
			buffer: `\u001b[32mpulsar\u001b[0m terminal ready (${mode}) — ${a.name}\r\n$ `,
			lineBuf: "",
			lastWasCr: false,
			listeners: new Set(),
		});
		return c.json({ terminal: info });
	});

	app.get("/terminals", (c) =>
		c.json({ items: [...mockTerminals.values()].map((t) => t.info) }),
	);

	app.get("/terminals/:id/stream", (c) => {
		const term = terminalOr404(c.req.param("id"));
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
				const close = () => {
					cleanup();
					try {
						controller.close();
					} catch {}
				};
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
					if (ev === "close") return close();
					send(ev, data);
					if (ev === "exit") close();
				};
				term.listeners.add(listener);
				send("ready", { terminal: term.info, snapshot: term.buffer });
				if (!term.info.alive) {
					send("exit", { exitCode: term.info.exitCode ?? 0 });
					return close();
				}
				ping = setInterval(() => {
					try {
						controller.enqueue(encoder.encode(": keepalive\n\n"));
					} catch {
						cleanup();
					}
				}, 15_000);
			},
			cancel: cleanup,
		});
		c.req.raw.signal.addEventListener("abort", cleanup);
		return new Response(body, {
			headers: {
				"Content-Type": "text/event-stream; charset=utf-8",
				"X-Accel-Buffering": "no",
			},
		});
	});

	app.post("/terminals/:id/input", async (c) => {
		const term = terminalOr404(c.req.param("id"));
		const b = (await jsonBody(c.req.raw).catch(() => ({}))) as {
			data?: unknown;
		};
		if (typeof b.data !== "string") throw badRequest("data: string required");
		let out = "";
		const flushOut = () => {
			if (out) {
				appendTerminalChunk(term, out);
				out = "";
			}
		};
		const exitShell = () => {
			out += "\r\nlogout\r\n";
			flushOut();
			term.info.alive = false;
			term.info.exitCode = 0;
			emitTerminal(term, "exit", { exitCode: 0 });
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
					exitShell();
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
				if (!cmd) out += "\r\n$ ";
				else if (cmd.startsWith("echo ")) out += `\r\n${cmd.slice(5)}\r\n$ `;
				else if (cmd === "pwd")
					out += `\r\n${term.info.cwd ?? "/workspace/repo"}\r\n$ `;
				else if (cmd === "clear") out += "\u001b[2J\u001b[H$ ";
				else if (cmd === "exit") {
					exitShell();
					break;
				} else out += `\r\n${cmd}\r\n$ `;
			} else if (ch >= " " || ch === "\t") {
				term.lineBuf += ch;
				out += ch;
			}
		}
		flushOut();
		return c.json({ ok: true });
	});

	app.post("/terminals/:id/resize", async (c) => {
		const term = terminalOr404(c.req.param("id"));
		const b = (await jsonBody(c.req.raw).catch(() => ({}))) as {
			cols?: unknown;
			rows?: unknown;
		};
		term.info.cols = positiveRound(b.cols, term.info.cols);
		term.info.rows = positiveRound(b.rows, term.info.rows);
		return c.json({ ok: true });
	});

	app.delete("/terminals/:id", (c) => {
		const id = c.req.param("id");
		const term = terminalOr404(id);
		term.info.alive = false;
		emitTerminal(term, "close", {});
		mockTerminals.delete(id);
		return c.json({ ok: true });
	});
}
