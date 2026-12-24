import { connect, type Socket } from "node:net";
import { homedir } from "node:os";
import { join } from "node:path";
import { exec } from "./exec.ts";
import { frame, handshake } from "./harnesses/codex-rpc.ts";

/** An iTerm2 session that runs an agent outside tmux. */
export interface ItermRef {
	session: string;
	pid: number;
	tty: string;
}

/** A reason that the person can act on. */
export class ItermError extends Error {}

export interface ItermHost {
	/** Null when the process does not run in iTerm2. */
	find(pid: number): Promise<ItermRef | null>;
	/** The end of the session as terminal output. Null when the agent left it. */
	capture(ref: ItermRef, cols: number): Promise<string | null>;
	/** False when the agent does not take input from that session anymore. */
	send(ref: ItermRef, data: string): Promise<boolean>;
}

const REQUEST_MS = 10_000;
const COOKIE_MS = 20_000;
const IDLE_MS = 60_000;
const HISTORY_LINES = 120;
const HOPS = 20;

// --- Protocol buffers: only the fields that Pulsar uses (iTerm2 api.proto).

type Field = [no: number, value: string | number | boolean | Uint8Array];

function varint(n: number): number[] {
	const out: number[] = [];
	let v = n;
	while (v > 127) {
		out.push((v % 128) | 128);
		v = Math.floor(v / 128);
	}
	out.push(v);
	return out;
}

export function encode(fields: Field[]): Buffer {
	const parts: Buffer[] = [];
	for (const [no, value] of fields) {
		if (typeof value === "number" || typeof value === "boolean") {
			parts.push(Buffer.from([...varint(no * 8), ...varint(Number(value))]));
			continue;
		}
		const data = Buffer.from(value as Uint8Array);
		parts.push(
			Buffer.from([...varint(no * 8 + 2), ...varint(data.length)]),
			data,
		);
	}
	return Buffer.concat(parts);
}

type Decoded = Map<number, (number | Buffer)[]>;

export function decode(buf: Buffer): Decoded {
	const out: Decoded = new Map();
	let at = 0;
	const next = () => {
		let v = 0;
		for (let mul = 1; ; mul *= 128) {
			if (at >= buf.length) throw new Error("iTerm2 sent a short message");
			const b = buf[at++]!;
			v += (b & 127) * mul;
			if (b < 128) return v;
		}
	};
	while (at < buf.length) {
		const key = next();
		let value: number | Buffer;
		if (key % 8 === 0) value = next();
		else {
			const size = key % 8 === 2 ? next() : key % 8 === 1 ? 8 : 4;
			if (at + size > buf.length)
				throw new Error("iTerm2 sent a short message");
			value = buf.subarray(at, at + size);
			at += size;
		}
		const no = Math.floor(key / 8);
		const list = out.get(no);
		if (list) list.push(value);
		else out.set(no, [value]);
	}
	return out;
}

const num = (m: Decoded, no: number, dflt = 0) => {
	const v = m.get(no)?.at(-1);
	return typeof v === "number" ? v : dflt;
};
const bufs = (m: Decoded, no: number) =>
	(m.get(no) ?? []).filter((v): v is Buffer => typeof v !== "number");
const str = (m: Decoded, no: number) =>
	bufs(m, no).at(-1)?.toString("utf8") ?? "";

// --- Screen

const RULE = /([─━═╌┄-])\1{7,}/u;

function color(style: Decoded, base: 30 | 40): string {
	const at = base === 30 ? 1 : 5;
	const rgb = bufs(style, at + 2)[0];
	if (rgb) {
		const c = decode(rgb);
		return `;${base + 8};2;${num(c, 1)};${num(c, 2)};${num(c, 3)}`;
	}
	return style.has(at) ? `;${base + 8};5;${num(style, at)}` : "";
}

function sgr(style: Decoded): string {
	const flag = (no: number, code: number) => (num(style, no) ? `;${code}` : "");
	return `\x1b[0${flag(9, 1)}${flag(10, 2)}${flag(11, 3)}${flag(13, 4)}${flag(16, 7)}${flag(15, 8)}${flag(14, 9)}${color(style, 30)}${color(style, 40)}m`;
}

interface Cell {
	text: string;
	style: string;
}

/** One iTerm2 line as cells. A cell can hold no text (after a wide sign). */
function cellsOf(line: Decoded): Cell[] {
	const points = [...str(line, 1)];
	const cells: Cell[] = [];
	let at = 0;
	const take = (n: number) => {
		cells.push({ text: points.slice(at, at + n).join(""), style: "" });
		at += n;
	};
	for (const raw of bufs(line, 2)) {
		const run = decode(raw);
		const n = num(run, 1, 1);
		for (let i = num(run, 2, 1); i > 0 && cells.length < 2000; i--) take(n);
	}
	while (at < points.length) take(1);
	let i = 0;
	for (const raw of bufs(line, 4)) {
		const style = decode(raw);
		const code = sgr(style);
		for (let n = num(style, 22, 1); n > 0 && i < cells.length; n--)
			cells[i++]!.style = code;
	}
	return cells;
}

/**
 * A full-width rule wraps to many rows on a narrow phone. Shorten the longest
 * run, so the row fits.
 */
function fitRule(cells: Cell[], cols: number): Cell[] {
	if (cells.length <= cols) return cells;
	const text = cells.map((c) => (c.text.length === 1 ? c.text : " ")).join("");
	const m = RULE.exec(text);
	if (!m) return cells;
	const cut = Math.min(cells.length - cols, m[0].length - 3);
	return [...cells.slice(0, m.index), ...cells.slice(m.index + cut)];
}

export function renderBuffer(response: Buffer, cols: number): string {
	const r = decode(response);
	const lines = bufs(r, 3).map((raw) => decode(raw));
	const cursor = bufs(r, 4)[0];
	const range = bufs(r, 6)[0];
	const first = range
		? num(decode(bufs(decode(bufs(decode(range), 1)[0]!), 1)[0]!), 2)
		: 0;
	const at = cursor ? decode(cursor) : null;
	const cursorLine = at ? num(at, 2) - first : -1;
	let out = "";
	let last = 0;
	const rows = lines.map((line, i) => {
		let cells = cellsOf(line);
		if (i === cursorLine && at) {
			const x = num(at, 1);
			while (cells.length <= x) cells.push({ text: " ", style: "" });
			cells[x] = {
				text: cells[x]!.text || " ",
				style: `${cells[x]!.style || "\x1b[0m"}\x1b[7m`,
			};
		}
		const soft = num(line, 3, 1) === 2;
		if (!soft) {
			let end = cells.length;
			while (
				end > 0 &&
				!cells[end - 1]!.text.trim() &&
				!cells[end - 1]!.style.endsWith("\x1b[7m")
			)
				end--;
			cells = fitRule(cells.slice(0, end), cols);
		}
		if (cells.length) last = i;
		return { cells, soft };
	});
	for (const [i, { cells, soft }] of rows.slice(0, last + 1).entries()) {
		let style = "";
		for (const c of cells) {
			if (c.style !== style) {
				out += c.style || "\x1b[0m";
				style = c.style;
			}
			// A control character in a cell must not reach the phone's screen.
			out += c.text.replace(/\p{Cc}/gu, " ");
		}
		if (style) out += "\x1b[0m";
		if (!soft && i < last) out += "\r\n";
	}
	return out;
}

// --- Connection

export const itermSocketPath = () =>
	join(
		homedir(),
		"Library",
		"Application Support",
		"iTerm2",
		"private",
		"socket",
	);

async function cookieAndKey(): Promise<[string, string]> {
	const r = await exec(
		"/usr/bin/osascript",
		[
			"-e",
			'tell application id "com.googlecode.iterm2" to request cookie and key for app named "Pulsar"',
		],
		{ timeoutMs: COOKIE_MS, lane: "user" },
	);
	const [cookie, key] = r.stdout.trim().split(" ");
	if (r.ok && cookie && key) return [cookie, key];
	throw new ItermError(
		/-1743|not authori[sz]ed/i.test(r.stderr ?? "")
			? "Allow Pulsar (node) to control iTerm2 on that Mac: System Settings, Privacy & Security, Automation. Then retry."
			: "iTerm2 did not answer. That Mac can show a question to allow access to iTerm2. Allow it once, then retry.",
	);
}

export class ItermClient {
	private readonly sock: Socket;
	private buf: Buffer = Buffer.alloc(0);
	private parts: Buffer[] = [];
	private upgraded = false;
	private nextId = 1;
	private readonly pending = new Map<
		number,
		{ resolve: (m: Decoded) => void; reject: (e: Error) => void }
	>();
	private idle: NodeJS.Timeout | null = null;
	private opened!: { resolve: () => void; reject: (e: Error) => void };
	readonly ready: Promise<void>;
	closed = false;

	constructor(path: string, cookie: string, key: string) {
		this.ready = new Promise((resolve, reject) => {
			this.opened = { resolve, reject };
		});
		this.ready.catch(() => {});
		this.sock = connect(path);
		this.sock.on("error", (e: NodeJS.ErrnoException) =>
			this.close(
				e.code === "ENOENT" || e.code === "ECONNREFUSED"
					? new ItermError(
							"Turn on the Python API in iTerm2 on that Mac: Settings, General, Magic, Enable Python API. Then retry.",
						)
					: e,
			),
		);
		this.sock.on("close", () => this.close());
		this.sock.on("data", (d) => {
			try {
				this.read(d);
			} catch (e) {
				this.close(e as Error);
			}
		});
		this.sock.write(
			handshake({
				Origin: "ws://localhost/",
				"Sec-WebSocket-Protocol": "api.iterm2.com",
				"x-iterm2-library-version": "python 2.7",
				"x-iterm2-disable-auth-ui": "true",
				"x-iterm2-advisory-name": "Pulsar",
				"x-iterm2-cookie": cookie,
				"x-iterm2-key": key,
			}),
		);
	}

	close(error: Error = new Error("iTerm2 closed the connection")) {
		if (this.closed) return;
		this.closed = true;
		if (this.idle) clearTimeout(this.idle);
		this.opened.reject(error);
		for (const p of this.pending.values()) p.reject(error);
		this.pending.clear();
		this.sock.destroy();
	}

	private read(chunk: Buffer) {
		this.buf = Buffer.concat([this.buf, chunk]);
		if (!this.upgraded) {
			const end = this.buf.indexOf("\r\n\r\n");
			if (end < 0) return;
			const head = this.buf.subarray(0, end).toString();
			if (!/^HTTP\/1\.1 101/.test(head))
				throw new Error(`iTerm2 refused: ${head.split("\r\n")[0]}`);
			this.upgraded = true;
			this.buf = this.buf.subarray(end + 4);
			this.opened.resolve();
		}
		while (this.buf.length >= 2) {
			const op = this.buf[0]! & 15;
			let size = this.buf[1]! & 127;
			let at = 2;
			if (size === 126) {
				if (this.buf.length < 4) return;
				size = this.buf.readUInt16BE(2);
				at = 4;
			} else if (size === 127) {
				if (this.buf.length < 10) return;
				size = Number(this.buf.readBigUInt64BE(2));
				at = 10;
			}
			if (this.buf.length < at + size) return;
			const fin = this.buf[0]! & 128;
			const body = this.buf.subarray(at, at + size);
			this.buf = this.buf.subarray(at + size);
			if (op === 8) throw new Error("iTerm2 closed the connection");
			if (op > 2) continue;
			this.parts.push(body);
			if (!fin) continue;
			const message = decode(Buffer.concat(this.parts));
			this.parts = [];
			const waiting = this.pending.get(num(message, 1));
			this.pending.delete(num(message, 1));
			waiting?.resolve(message);
		}
	}

	/** Sends one request and returns the body of its response. */
	async call(field: number, body: Field[]): Promise<Buffer> {
		await this.ready;
		if (this.closed) throw new Error("iTerm2 closed the connection");
		const id = this.nextId++;
		if (this.idle) clearTimeout(this.idle);
		const timer = setTimeout(
			() => this.close(new Error("iTerm2 timed out")),
			REQUEST_MS,
		);
		try {
			const message = await new Promise<Decoded>((resolve, reject) => {
				this.pending.set(id, { resolve, reject });
				this.sock.write(
					frame(
						encode([
							[1, id],
							[field, encode(body)],
						]),
					),
				);
			});
			if (message.has(2)) throw new Error(`iTerm2: ${str(message, 2)}`);
			return bufs(message, field)[0] ?? Buffer.alloc(0);
		} finally {
			clearTimeout(timer);
			if (!this.closed) {
				this.idle = setTimeout(() => this.close(), IDLE_MS);
				this.idle.unref();
			}
		}
	}
}

const GET_BUFFER = 100;
const LIST_SESSIONS = 106;
const SEND_TEXT = 107;
const VARIABLE = 115;

/** All session ids in a list response: SessionSummary.unique_identifier. */
export function sessionIds(response: Buffer): string[] {
	const ids = new Set<string>();
	const summary = (raw: Buffer) => {
		const id = str(decode(raw), 1);
		if (id) ids.add(id);
	};
	const tree = (raw: Buffer) => {
		// SplitTreeNode.links: a link has a session (1) or a child node (2).
		for (const link of bufs(decode(raw), 2)) {
			const l = decode(link);
			for (const s of bufs(l, 1)) summary(s);
			for (const n of bufs(l, 2)) tree(n);
		}
	};
	const list = decode(response);
	for (const w of bufs(list, 1))
		for (const t of bufs(decode(w), 1)) {
			const tab = decode(t);
			for (const root of bufs(tab, 3)) tree(root);
			for (const s of bufs(tab, 6)) summary(s);
		}
	for (const s of bufs(list, 2)) summary(s);
	return [...ids];
}

export interface ItermDeps {
	/** The terminal device that `pid` reads now, or null. */
	tty(pid: number): Promise<string | null>;
	inIterm(pid: number): Promise<boolean>;
	connect(): Promise<Pick<ItermClient, "call" | "closed">>;
}

/** Only a foreground process gets the keys, so `+` must be in its state. */
async function foregroundTty(pid: number): Promise<string | null> {
	const r = await exec("ps", ["-o", "tty=,stat=", "-p", String(pid)], {
		timeoutMs: 5000,
		lane: "user",
	});
	const m = /^\s*(ttys\d+)\s+(\S+)/.exec(r.stdout);
	return r.ok && m?.[2]?.includes("+") ? `/dev/${m[1]}` : null;
}

// Ask for each parent alone. The list of all processes can take many seconds
// on a busy Mac.
async function inIterm(pid: number): Promise<boolean> {
	let p = pid;
	for (let i = 0; p > 1 && i < HOPS; i++) {
		const r = await exec("ps", ["-o", "ppid=,args=", "-p", String(p)], {
			timeoutMs: 5000,
			lane: "user",
		});
		const m = /^\s*(\d+)\s+(.*)/.exec(r.stdout);
		if (!r.ok || !m) return false;
		if (/\/iTerm(2|Server|\.app\b)/.test(m[2]!)) return true;
		p = Number(m[1]);
	}
	return false;
}

const DEPS: ItermDeps = {
	tty: foregroundTty,
	inIterm,
	async connect() {
		const [cookie, key] = await cookieAndKey();
		const client = new ItermClient(itermSocketPath(), cookie, key);
		await client.ready;
		return client;
	},
};

export function itermHost(deps: ItermDeps = DEPS): ItermHost {
	let client: ReturnType<ItermDeps["connect"]> | null = null;
	const call = async (field: number, body: Field[]) => {
		let c = await client?.catch(() => null);
		if (!c || c.closed) {
			client = deps.connect();
			c = await client;
		}
		return c.call(field, body);
	};
	const owns = async (ref: ItermRef) => (await deps.tty(ref.pid)) === ref.tty;
	return {
		async find(pid) {
			if (!(await deps.inIterm(pid))) return null;
			const tty = await deps.tty(pid);
			if (!tty) return null;
			for (const session of sessionIds(await call(LIST_SESSIONS, []))) {
				const r = decode(
					await call(VARIABLE, [
						[1, session],
						[3, "tty"],
					]),
				);
				if (num(r, 1) === 0 && JSON.parse(str(r, 2) || "null") === tty)
					return { session, pid, tty };
			}
			return null;
		},
		async capture(ref, cols) {
			if (!(await owns(ref))) return null;
			const r = await call(GET_BUFFER, [
				[1, ref.session],
				[2, encode([[2, HISTORY_LINES]])],
				[3, true],
			]);
			return num(decode(r), 1) === 0 ? renderBuffer(r, cols) : null;
		},
		async send(ref, data) {
			if (!(await owns(ref))) return false;
			const r = await call(SEND_TEXT, [
				[1, ref.session],
				[2, data],
				[3, true],
			]);
			return num(decode(r), 1) === 0;
		},
	};
}
