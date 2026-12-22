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
