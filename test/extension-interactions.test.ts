import { describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import {
	formToQuestions,
	loadFormKit,
	planPrompt,
	type Relay,
	type RelayRequest,
	type RelayResult,
	relayUi,
} from "../src/extension-interactions.ts";

function fakeRelay() {
	const asked: RelayRequest[] = [];
	const locals: string[] = [];
	let answer: (r: RelayResult | null) => void = () => {};
	const relay: Relay = {
		ask: (req) => {
			asked.push(req);
			return new Promise((r) => {
				answer = r;
			});
		},
		local: (ref) => locals.push(ref),
	};
	return { relay, asked, locals, answer: (r: RelayResult | null) => answer(r) };
}

function dialog<T>() {
	let finish: (v: T) => void = () => {};
	let aborted = false;
	const fn = (...args: unknown[]) => {
		const opts = args.find(
			(a) => a && typeof a === "object" && "signal" in (a as object),
		) as { signal?: AbortSignal } | undefined;
		return new Promise<T | undefined>((resolve) => {
			finish = resolve as (v: T) => void;
			opts?.signal?.addEventListener("abort", () => {
				aborted = true;
				resolve(undefined);
			});
		});
	};
	return { fn, finish: (v: T) => finish(v), aborted: () => aborted };
}
const tick = () => new Promise((r) => setTimeout(r, 0));

test("relayUi arbitrates app vs terminal answers, maps session approvals & wraps proxies once", async () => {
	const d1 = dialog<string>();
	const ui1: Record<string, unknown> = { select: d1.fn };
	const f1 = fakeRelay();
	expect(relayUi(ui1, f1.relay)).toBe(true);
	const p1 = (ui1.select as (...a: unknown[]) => Promise<unknown>)(
		"Deploy where?",
		["staging", { label: "prod" }],
		{ timeout: 5000 },
	);
	await tick();
	expect(f1.asked[0]).toMatchObject({
		kind: "select",
		tool: "ui.select",
		timeoutMs: 5000,
		prompt: {
			kind: "select",
			title: "Deploy where?",
			options: [{ label: "staging" }, { label: "prod" }],
		},
	});
	f1.answer({
		decision: "answer",
		answer: { kind: "select", value: "prod" },
		note: null,
	});
	expect([await p1, d1.aborted(), f1.locals]).toEqual(["prod", true, []]);

	const d2 = dialog<boolean>();
	const ui2: Record<string, unknown> = { confirm: d2.fn };
	const f2 = fakeRelay();
	relayUi(ui2, f2.relay);
	const p2 = (ui2.confirm as (...a: unknown[]) => Promise<unknown>)(
		"Sure?",
		"really",
	);
	await tick();
	d2.finish(true);
	expect([await p2, f2.locals]).toEqual([true, [f2.asked[0]!.ref]]);
	f2.answer({
		decision: "answer",
		answer: { kind: "confirm", confirmed: false },
		note: null,
	});
	await tick();
	expect(await p2).toBe(true);

	const d3 = dialog<string>();
	const ui3: Record<string, unknown> = { input: d3.fn };
	const f3 = fakeRelay();
	relayUi(ui3, f3.relay);
	const p3 = (ui3.input as (...a: unknown[]) => Promise<unknown>)(
		"Name",
		"placeholder",
	);
	await tick();
	f3.answer(null);
	await tick();
	expect(d3.aborted()).toBe(false);
	d3.finish("typed");
	expect(await p3).toBe("typed");

	const d4 = dialog<string>();
	const ui4: Record<string, unknown> = { approve: d4.fn };
	const f4 = fakeRelay();
	relayUi(ui4, f4.relay);
	const p4 = (ui4.approve as (...a: unknown[]) => Promise<unknown>)({
		full: "rm -rf build",
		compact: "rm",
		session: "Allow rm for this session",
	});
	await tick();
	expect(f4.asked[0]).toMatchObject({
		kind: "permission",
		input: { command: "rm -rf build" },
		sessionRules: ["Allow rm for this session"],
	});
	f4.answer({ decision: "allow-session", answer: null, note: null });
	expect(await p4).toBe("session");

	const ui5: Record<string, unknown> = { select: async () => "x" };
	expect([relayUi(ui5, f1.relay), relayUi(ui5, f1.relay)]).toEqual([
		true,
		false,
	]);
	const select = ui5.select;
	expect(relayUi(new Proxy(ui5, {}), f1.relay)).toBe(false);
	expect(ui5.select).toBe(select);
});

test("omp planPrompt & formToQuestions schema, answers and empty filter", () => {
	expect(
		planPrompt({
			reviewId: "r",
			planContent: "# Plan",
			planFilePath: "/p.md",
			options: [
				{ id: "execute", label: "Execute" },
				{ id: "compact", label: "Compact and execute", disabled: true },
				{ id: "refine", label: "Refine", disabled: true },
				{ id: "save", label: "Save" },
			],
		}),
	).toEqual({
		kind: "plan",
		plan: "# Plan",
		planFile: "/p.md",
		choices: [
			{ id: "execute", label: "Execute", approves: true },
			{ id: "refine", label: "Refine", approves: false, feedback: true },
		],
	});

	type Kit = Parameters<typeof formToQuestions>[0];
	type Field = ReturnType<Kit["parseHtmlForm"]>["fields"][number];
	const t = (text: string) => [{ text }];
	const FIELDS: Field[] = [
		{
			kind: "choice",
			name: "db",
			multi: false,
			other: false,
			label: t("Database"),
			options: [
				{ value: "pg", label: t(" Postgres "), disabled: false },
				{ value: "mysql", label: t("MySQL"), disabled: true },
				{ value: "sqlite", label: [], disabled: false },
			],
		},
		{
			kind: "choice",
			name: "f",
			multi: true,
			other: true,
			label: t("Features"),
			options: [
				{ value: "a", label: t("Auth"), disabled: false },
				{ value: "b", label: t("Billing"), disabled: false },
			],
		},
		{
			kind: "text",
			name: "token",
			type: "password",
			multiline: false,
			label: t("API token"),
			placeholder: "",
		},
		{
			kind: "text",
			name: "count",
			type: "number",
			multiline: false,
			label: t("How many?"),
			placeholder: "",
		},
		{
			kind: "text",
			name: "notes",
			type: "text",
			multiline: true,
			label: [],
			placeholder: "",
		},
		{
			kind: "text",
			name: "",
			type: "text",
			multiline: false,
			label: t("unnamed: dropped"),
			placeholder: "",
		},
	];
	const kit: Kit = {
		parseHtmlForm: (html) => {
			expect(html).toBe("<form>…</form>");
			return { fields: FIELDS };
		},
		fieldQuestions: () =>
			new Map<unknown, string>([[FIELDS[0], "Which database?"]]),
	};
	const form = formToQuestions(kit, "<form>…</form>")!;
	expect(form.prompt).toEqual({
		kind: "question",
		questions: [
			{
				id: "db",
				question: "Which database?",
				multiSelect: false,
				options: [{ label: "Postgres" }, { label: "sqlite" }],
				allowOther: false,
			},
			{
				id: "f",
				question: "Features",
				multiSelect: true,
				options: [{ label: "Auth" }, { label: "Billing" }],
				allowOther: true,
			},
			{
				id: "token",
				question: "API token",
				multiSelect: false,
				options: [],
				allowOther: true,
				secret: true,
			},
			{
				id: "count",
				question: "How many?",
				multiSelect: false,
				options: [],
				allowOther: true,
			},
			{
				id: "notes",
				question: "notes",
				multiSelect: false,
				options: [],
				allowOther: true,
				multiline: true,
			},
		],
	});
	expect(
		form.toData({
			kind: "question",
			answers: {
				db: ["Postgres"],
				f: ["Billing", "Typed in"],
				token: ["s3cret"],
				count: [" 42 "],
				notes: ["line"],
			},
		}),
	).toEqual({
		db: "pg",
		f: ["b", "Typed in"],
		token: "s3cret",
		count: 42,
		notes: "line",
	});
	expect(
		form.toData({
			kind: "question",
			answers: { db: ["sqlite"], count: ["many"] },
		}),
	).toEqual({ db: "sqlite", f: [], token: "", count: "many", notes: "" });
	expect(
		formToQuestions(
			{
				parseHtmlForm: () => ({ fields: [FIELDS[5]!] }),
				fieldQuestions: () => new Map(),
			},
			"<form>…</form>",
		),
	).toBeNull();
});

const OMP = join(
	homedir(),
	".bun/install/global/node_modules/@oh-my-pi/pi-coding-agent/dist/cli.js",
);
describe.skipIf(!existsSync(OMP))("omp ask form (installed omp)", () => {
	test("HTML form parses questions and coerces answers", async () => {
		const kit = await loadFormKit(OMP);
		expect(kit).not.toBeNull();
		const form = formToQuestions(
			kit!,
			`<form><p>Which database?</p><label><input type="radio" name="db" value="pg"> Postgres</label><label><input type="radio" name="db" value="sqlite"> SQLite</label><p>Features</p><label><input type="checkbox" name="f" value="a"> Auth</label><label><input type="checkbox" name="f" value="b"> Billing</label><label>Notes <textarea name="notes"></textarea></label></form>`,
		)!;
		expect(form.prompt.kind).toBe("question");
		if (form.prompt.kind !== "question") return;
		const [db, f, notes] = form.prompt.questions;
		expect(db).toMatchObject({ id: "db", multiSelect: false });
		expect(db!.options.map((o) => o.label)).toEqual(["Postgres", "SQLite"]);
		expect(f).toMatchObject({ id: "f", multiSelect: true });
		expect(notes).toMatchObject({ id: "notes", options: [], multiline: true });
		expect(
			form.toData({
				kind: "question",
				answers: { db: ["SQLite"], f: ["Auth", "Billing"], notes: ["ok"] },
			}),
		).toEqual({ db: "sqlite", f: ["a", "b"], notes: "ok" });
	});
});
