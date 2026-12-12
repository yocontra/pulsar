import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { codexThreadLoaded } from "../src/harnesses/codex-ident.ts";
import { codexControlSocket } from "../src/harnesses/codex-rpc.ts";
import { FakeCodex } from "./codex-fake.ts";

const id = "00000000-0000-4000-8000-0000000000a1";
let server: FakeCodex, directory: string, previousHome: string | undefined;

beforeEach(async () => {
	directory = await mkdtemp(join(tmpdir(), "pulsar-codex-loaded-"));
	previousHome = process.env.CODEX_HOME;
	process.env.CODEX_HOME = directory;
	await mkdir(dirname(codexControlSocket()), { recursive: true });
	server = new FakeCodex(codexControlSocket());
	await server.listen();
});
afterEach(async () => {
	await server.close().catch(() => {});
	if (previousHome === undefined) delete process.env.CODEX_HOME;
	else process.env.CODEX_HOME = previousHome;
	await rm(directory, { recursive: true, force: true });
});

const reads = (status: string | null, threadId = id) =>
	server.handlers.set("thread/read", () => ({
		thread: { id: threadId, status: status ? { type: status } : undefined },
	}));

test("an app-server thread counts as held until Codex unloads it", async () => {
	const seen: Array<boolean | null> = [];
	for (const status of ["active", "idle", "notLoaded"]) {
		reads(status);
		seen.push(await codexThreadLoaded(id));
	}
	reads("active", "00000000-0000-4000-8000-0000000000b2");
	seen.push(await codexThreadLoaded(id));
	reads(null);
	seen.push(await codexThreadLoaded(id));
	seen.push(await codexThreadLoaded("not-a-thread"));
	await server.close();
	await rm(codexControlSocket(), { force: true });
	seen.push(await codexThreadLoaded(id));
	expect(seen).toEqual([true, true, false, null, null, null, null]);
});
