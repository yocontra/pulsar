import type { Hono } from "hono";
import type * as W from "../../src/http/wire.ts";
import {
	act,
	agentOr404,
	badRequest,
	notFound,
	optBody,
	param,
} from "./http.ts";

interface MockTerminal {
	info: W.TerminalSessionInfo;
	buffer: string;
	lineBuf: string;
	lastWasCr: boolean;
	listeners: Set<(event: string, data: unknown) => void>;
}
const mockTerminals = new Map<string, MockTerminal>();
let mockTermSeq = 0;
const emit = (t: MockTerminal, ev: string, data: unknown) => {
	for (const fn of [...t.listeners]) fn(ev, data);
};
export function resetMockTerminals() {
	for (const t of mockTerminals.values()) emit(t, "close", {});
	mockTerminals.clear();
	mockTermSeq = 0;
}
const term404 = (id: string) => {
	const t = mockTerminals.get(id);
	if (!t) throw notFound("No such terminal session.");
	return t;
};
const posInt = (v: unknown, dflt: number) =>
	typeof v === "number" && Number.isFinite(v) && v > 0 ? Math.round(v) : dflt;

export function mountTerminalRoutes(app: Hono) {
	app.post("/agents/:id/terminals", async (c) => {
		const raw = param(c);
		const a = agentOr404(raw);
		const b = await act<W.TerminalOpenParams>(
			c,
			"terminal.open",
			{ agent: raw },
			{
				allowEmpty: true,
				params: (p) => ({
					mode: p.mode === "attach" ? "attach" : "shell",
					cols: posInt(p.cols, 80),
					rows: posInt(p.rows, 24),
				}),
			},
		);
		const mode: W.TerminalMode = b.mode === "attach" ? "attach" : "shell";
		const id = `term_${Date.now().toString(36)}_${++mockTermSeq}`;
		const info: W.TerminalSessionInfo = {
			id,
			agentId: a.id,
			agentName: a.name,
			machine: a.machine,
			cwd: a.project ? `/workspace/${a.project}` : "/workspace/repo",
			mode,
			tmuxPane: mode === "attach" ? "%1" : null,
			cols: posInt(b.cols, 80),
			rows: posInt(b.rows, 24),
			createdAt: Date.now(),
			alive: true,
			exitCode: null,
		};
		mockTerminals.set(id, {
			info,
			buffer: `\u001b[32mpulsar\u001b[0m terminal ready (${mode}) \u2014 ${a.name}\r\n$ `,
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
		const term = term404(param(c));
		const enc = new TextEncoder();
		let ping: ReturnType<typeof setInterval> | undefined;
		let listener: ((ev: string, data: unknown) => void) | undefined;
		const cleanup = () => {
			clearInterval(ping);
			if (listener) term.listeners.delete(listener);
			listener = undefined;
		};
		const body = new ReadableStream<Uint8Array>({
			start(ctl) {
				const close = () => {
					cleanup();
					try {
						ctl.close();
					} catch {}
				};
				const send = (ev: string, data: unknown) => {
					try {
						ctl.enqueue(
							enc.encode(`event: ${ev}\ndata: ${JSON.stringify(data)}\n\n`),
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
						ctl.enqueue(enc.encode(": keepalive\n\n"));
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
		const term = term404(param(c));
		const b = await optBody(c.req.raw);
		if (typeof b.data !== "string") throw badRequest("data: string required");
		let out = "";
		const flush = () => {
			if (!out) return;
			term.buffer = (term.buffer + out).slice(-16384);
			emit(term, "data", { chunk: out });
			out = "";
		};
		const exitShell = () => {
			out += "\r\nlogout\r\n";
			flush();
			term.info.alive = false;
			term.info.exitCode = 0;
			emit(term, "exit", { exitCode: 0 });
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
			} else if (ch === "\x0c") out += `\u001b[2J\u001b[H$ ${term.lineBuf}`;
			else if (ch === "\x7f" || ch === "\b") {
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
		flush();
		return c.json({ ok: true });
	});
	app.post("/terminals/:id/resize", async (c) => {
		const term = term404(param(c));
		const b = await optBody(c.req.raw);
		term.info.cols = posInt(b.cols, term.info.cols);
		term.info.rows = posInt(b.rows, term.info.rows);
		return c.json({ ok: true });
	});
	app.delete("/terminals/:id", (c) => {
		const id = param(c);
		const term = term404(id);
		term.info.alive = false;
		emit(term, "close", {});
		mockTerminals.delete(id);
		return c.json({ ok: true });
	});
}
