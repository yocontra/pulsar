import { afterEach, expect, test } from "bun:test";
import { startDaemon, until } from "../../test/helpers.ts";
import { setSessionToken } from "../src/api/client.ts";
import { webFetch } from "../src/settings/PluginsSettings.tsx";

const realFetch = globalThis.fetch;
const cleanups: Array<() => unknown> = [];
afterEach(async () => {
	globalThis.fetch = realFetch;
	setSessionToken(null);
	for (const c of cleanups.splice(0).reverse()) await c();
});

test("a proved session can change the plugins of a running daemon", async () => {
	const d = await startDaemon({
		http: { port: 0 },
		plugins: { disableBuiltins: ["ssh", "ports", "artifacts"] },
	});
	cleanups.push(d.cleanup, () => d.daemon.stop());
	await until(() => d.daemon.appStatus().state === "serving");
	const st = d.daemon.appStatus();
	if (st.state !== "serving") throw new Error("expected serving");
	const base = st.url.replace(/\/+$/, "");
	globalThis.fetch = ((path: string, init?: RequestInit) =>
		realFetch(`${base}${path}`, init)) as typeof fetch;

	const reset = () =>
		webFetch<{ rootUi: string | null }>("/manage/ui", {
			method: "POST",
			body: JSON.stringify({ root: null }),
		});
	await expect(reset()).rejects.toThrow("verified owner session required");

	const hello = (await (
		await realFetch(`${base}/api/v1/hello`, { headers: { "X-Pulsar": "1" } })
	).json()) as { you: { login: string } };
	setSessionToken(
		d.daemon.service.userSessions.issue(hello.you.login, "test", {
			node: "localhost",
			nodeId: "dev",
			pulsarNode: false,
		}).token,
	);
	expect((await reset()).rootUi).toBeNull();
	expect(
		(await webFetch<{ plugins: unknown[] }>("/manage/list")).plugins.length,
	).toBeGreaterThan(0);
});
