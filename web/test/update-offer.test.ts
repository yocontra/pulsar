import { afterAll, expect, mock, test } from "bun:test";

type Shown = { text: string; action?: { label: string; onClick: () => void } };
const shown: Shown[] = [];
const realToast = { ...(await import("../src/lib/toast.ts")) };
mock.module("../src/lib/toast.ts", () => ({
	...realToast,
	toast: async (text: string, opts?: Pick<Shown, "action">) => {
		shown.push({ text, action: opts?.action });
	},
	dismissToast: async () => {},
}));
mock.module("../src/lib/ToasterHost.tsx", () => ({}));

const g = globalThis as Record<string, unknown>;
const names = ["document", "HTMLTextAreaElement", "addEventListener"];
const before = names.map((name) => [name, g[name]] as const);
class TextArea {
	value = "";
}
const field = new TextArea();
g.HTMLTextAreaElement = TextArea;
g.addEventListener = () => {};
g.document = {
	hidden: false,
	activeElement: null,
	addEventListener: () => {},
	querySelector: (q: string) =>
		q.startsWith("meta") ? { getAttribute: () => "own-build" } : null,
	querySelectorAll: (q: string) => (q.startsWith("textarea") ? [field] : []),
};
afterAll(() => {
	for (const [name, value] of before) g[name] = value;
});

const tick = () => new Promise((ok) => setTimeout(ok, 5));

test("the reload offer returns after unsaved text blocked it", async () => {
	const { startUpdates } = await import("../src/data/update.ts");
	const check = startUpdates(() => "new-build");
	await tick();
	expect(shown.map((t) => t.text)).toEqual(["Pulsar updated"]);
	check();
	await tick();
	expect(shown).toHaveLength(1);

	field.value = "not saved";
	shown[0]!.action!.onClick();
	await tick();
	expect(shown.at(-1)!.text).toBe("Finish pending work before reloading.");
	field.value = "";
	check();
	await tick();
	expect(shown.map((t) => t.text)).toEqual([
		"Pulsar updated",
		"Finish pending work before reloading.",
		"Pulsar updated",
	]);
});
