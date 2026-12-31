import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer, type Server, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { codexRpc } from "../src/harnesses/codex-rpc.ts";

const cleanups: (() => void)[] = [];
afterEach(() => {
	for (const fn of cleanups.splice(0).reverse()) fn();
});

async function codexSocket(onConnection: (sock: Socket) => void) {
	const dir = mkdtempSync(join(tmpdir(), "pulsar-codex-rpc-"));
	const path =
		process.platform === "win32"
			? `\\\\.\\pipe\\pulsar-codex-rpc-${process.pid}-${Date.now()}`
			: join(dir, "s.sock");
	const open = new Set<Socket>();
	const server: Server = createServer((sock) => {
		open.add(sock);
		sock.on("error", () => {});
		onConnection(sock);
	});
	cleanups.push(() => {
		for (const s of open) s.destroy();
		server.close();
		rmSync(dir, { recursive: true, force: true });
	});
	await new Promise<void>((resolve) => server.listen(path, resolve));
	return path;
}

const settled = (p: Promise<unknown>) =>
	Promise.race([
		p.then(
			() => "resolved",
			(e: Error) => e.message,
		),
		new Promise((r) => setTimeout(() => r("hung"), 2000)),
	]);

test("a call fails when Codex closes the connection before the upgrade", async () => {
	const socket = await codexSocket((s) => s.once("data", () => s.end()));
	expect(await settled(codexRpc([["x", {}]], { socket }))).toBe(
		"codex app-server closed",
	);
});

test("a call fails when Codex refuses the upgrade", async () => {
	const socket = await codexSocket((s) =>
		s.once("data", () => s.write("HTTP/1.1 503 Busy\r\n\r\n")),
	);
	expect(await settled(codexRpc([["x", {}]], { socket }))).toBe(
		"codex app-server refused: HTTP/1.1 503 Busy",
	);
});

test("a call fails when Codex never answers the upgrade", async () => {
	const socket = await codexSocket(() => {});
	expect(await settled(codexRpc([["x", {}]], { socket, timeoutMs: 100 }))).toBe(
		"codex app-server timed out",
	);
});

/** Reads the masked text frames that a client sends, and answers each request. */
function serve(sock: Socket, answer: (id: number, method: string) => void) {
	let buf = Buffer.alloc(0);
	let open = false;
	sock.on("data", (chunk) => {
		buf = Buffer.concat([buf, chunk]);
		if (!open) {
			const end = buf.indexOf("\r\n\r\n");
			if (end < 0) return;
			buf = buf.subarray(end + 4);
			open = true;
			sock.write("HTTP/1.1 101 Switching Protocols\r\n\r\n");
		}
		while (buf.length >= 6) {
			const long = (buf[1]! & 0x7f) === 126;
			const off = long ? 4 : 2;
			const size = long ? buf.readUInt16BE(2) : buf[1]! & 0x7f;
			if (buf.length < off + 4 + size) return;
			const mask = buf.subarray(off, off + 4);
			const body = Buffer.from(buf.subarray(off + 4, off + 4 + size));
			for (let i = 0; i < size; i++) body[i] = body[i]! ^ mask[i % 4]!;
			buf = buf.subarray(off + 4 + size);
			const msg = JSON.parse(body.toString());
			if (msg.id !== undefined) answer(msg.id, msg.method);
		}
	});
}
const reply = (sock: Socket, id: number) => {
	const body = Buffer.from(JSON.stringify({ id, result: { id } }));
	sock.write(Buffer.concat([Buffer.from([0x81, body.length]), body]));
};

test("a slow call that times out does not fail another call on the connection", async () => {
	let connections = 0;
	const socket = await codexSocket((sock) => {
		connections++;
		serve(sock, (id, method) => {
			if (method === "slow") return;
			setTimeout(() => reply(sock, id), method === "steer" ? 400 : 0);
		});
	});
	await codexRpc([["warm", {}]], { socket });
	const steer = codexRpc([["steer", {}]], { socket });
	const slow = codexRpc([["slow", {}]], { socket, timeoutMs: 100 });
	expect(await settled(slow)).toBe("codex app-server timed out");
	// The connection can be dead, so a new call gets a new one.
	expect(await settled(codexRpc([["next", {}]], { socket }))).toBe("resolved");
	expect(connections).toBe(2);
	expect(await settled(steer)).toBe("resolved");
});

test("a connection that timed out closes when its last call ends", async () => {
	let closed = false;
	const socket = await codexSocket((sock) => {
		sock.on("close", () => {
			closed = true;
		});
		serve(sock, (id, method) => {
			if (method !== "slow") reply(sock, id);
		});
	});
	const slow = codexRpc([["slow", {}]], { socket, timeoutMs: 100 });
	expect(await settled(slow)).toBe("codex app-server timed out");
	await new Promise((r) => setTimeout(r, 100));
	expect(closed).toBe(true);
});
