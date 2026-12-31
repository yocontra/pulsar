import "./window-shim.ts";
import { afterAll, expect, spyOn, test } from "bun:test";

const g = globalThis as Record<string, unknown>;
const before = g.sessionStorage;
g.sessionStorage = { getItem: () => null, setItem() {}, removeItem() {} };
const { api } = await import("../src/api/client.ts");
const { ComposerDraft } = await import("../src/lib/composer-draft.ts");
const { attachFiles } = await import("../src/features/composer/attach.tsx");
afterAll(() => {
	g.sessionStorage = before;
});

test("a file removed while it is prepared asks for no upload", async () => {
	const asked: unknown[] = [];
	const post = spyOn(api, "actPost").mockImplementation((async (
		...args: unknown[]
	) => {
		asked.push(args[3]);
		throw new Error("no upload here");
	}) as never);
	const draft = ComposerDraft.open("attach", null);
	const one = attachFiles(draft, "claude:1", [new File(["a"], "one.txt")]);
	draft.remove(draft.files.value[0]!.key);
	await one;
	expect(asked).toEqual([]);

	const both = attachFiles(draft, "claude:1", [
		new File(["a"], "one.txt"),
		new File(["b"], "two.txt"),
	]);
	draft.remove(draft.files.value[0]!.key);
	await both;
	expect(asked).toMatchObject([{ files: [{ name: "two.txt" }] }]);
	expect(draft.files.value).toMatchObject([
		{ name: "two.txt", state: "failed" },
	]);
	post.mockRestore();
});
