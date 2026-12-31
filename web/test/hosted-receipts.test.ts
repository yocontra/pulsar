import { expect, test } from "bun:test";

test("a hosted request keeps the receipts another tab saved", async () => {
	const orig = globalThis.localStorage;
	const saved = new Map<string, string>();
	globalThis.localStorage = {
		getItem: (k: string) => saved.get(k) ?? null,
		setItem: (k: string, v: string) => void saved.set(k, v),
		removeItem: (k: string) => void saved.delete(k),
	} as unknown as Storage;
	try {
		const { rememberHostedRequest } = await import(
			"../src/features/hosted/HostedReceipts.tsx"
		);
		const source = (nonce: string) => ({
			machine: "m",
			name: "M",
			provider: "codex" as const,
			nonce,
		});
		const key = "pulsar:hosted-requests";
		const read = () =>
			(
				JSON.parse(saved.get(key) ?? "[]") as {
					nonce: string;
					receipt: { state: string };
				}[]
			)
				.map((e) => `${e.nonce} ${e.receipt.state}`)
				.sort();
		rememberHostedRequest(source("mine"), { state: "unknown" });
		// The other tab adds a request, and learns that this one was accepted.
		const at = Date.now();
		saved.set(
			key,
			JSON.stringify([
				{ ...source("other"), at, receipt: { state: "unknown" } },
				{ ...source("mine"), at, receipt: { state: "accepted", id: "t" } },
			]),
		);
		rememberHostedRequest(source("next"), { state: "unknown" });
		expect(read()).toEqual(["mine accepted", "next unknown", "other unknown"]);
		rememberHostedRequest(source("mine"), { state: "unknown" });
		expect(read()).toContain("mine accepted");
	} finally {
		globalThis.localStorage = orig;
	}
});
