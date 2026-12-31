import { afterEach, describe, expect, test } from "bun:test";
import { userInfo } from "node:os";
// @ts-expect-error: a plain browser script without types.
import { setup as setupArtifacts } from "../src/plugins/builtin/artifacts/web/extension.js";
// @ts-expect-error: a plain browser script without types.
import { setup as setupPorts } from "../src/plugins/builtin/ports/web/extension.js";
// @ts-expect-error: a plain browser script without types.
import { setup as setupSsh } from "../src/plugins/builtin/ssh/web/extension.js";
import { startDaemon, until } from "./helpers.ts";

/** The few DOM parts that the built-in plugin pages use. */
class FakeElement {
	style: Record<string, string> = {};
	children: FakeElement[] = [];
	parent: FakeElement | null = null;
	value = "";
	src = "";
	checked = false;
	posted: Array<{ widgetId: string; state: unknown }> = [];
	contentWindow = {
		postMessage: (m: { widgetId: string; state: unknown }) =>
			this.posted.push(m),
	};
	private own = "";
	private readonly listeners = new Map<string, Array<(e: unknown) => void>>();
	readonly tag: string;
	constructor(tag: string) {
		this.tag = tag;
	}
	set textContent(v: string) {
		this.own = v;
		this.children = [];
	}
	get textContent(): string {
		return this.own + this.children.map((c) => c.textContent).join("");
	}
	append(...els: FakeElement[]) {
		for (const el of els) el.parent = this;
		this.children.push(...els);
	}
	remove() {
		if (this.parent)
			this.parent.children = this.parent.children.filter((c) => c !== this);
	}
	attributes: Record<string, string> = {};
	setAttribute(name: string, value: string) {
		this.attributes[name] = value;
	}
	appendChild(el: FakeElement) {
		this.append(el);
	}
	replaceChildren(...els: FakeElement[]) {
		this.textContent = "";
		this.append(...els);
	}
	reset() {
		for (const input of this.all("input")) input.value = "";
	}
	addEventListener(type: string, fn: (e: unknown) => void) {
		this.listeners.set(type, [...(this.listeners.get(type) ?? []), fn]);
	}
	fire(type: string, event: unknown = { preventDefault() {} }) {
		for (const fn of this.listeners.get(type) ?? []) fn(event);
	}
	all(tag: string): FakeElement[] {
		return this.children.flatMap((c) => [
			...(c.tag === tag ? [c] : []),
			...c.all(tag),
		]);
	}
	button(text: string): FakeElement {
		const found = this.all("button").find((b) =>
			b.textContent.startsWith(text),
		);
		if (!found) throw new Error(`no button ${text} in: ${this.textContent}`);
		return found;
	}
}

const cleanups: Array<() => unknown> = [];
afterEach(async () => {
	for (const c of cleanups.splice(0).reverse()) await c();
});

type Listener = (event: string, data: unknown) => void;

/** Mounts a plugin page the way the app does: paths go to the app origin as they are. */
async function mountPage(
	setup: (web: never) => unknown,
	stub: (path: string) => unknown = () => undefined,
) {
	const d = await startDaemon({ http: { port: 0 } });
	cleanups.push(async () => {
		await d.daemon.stop();
		d.cleanup();
	});
	d.daemon.service.poolMembers.setOwner(userInfo().username);
	await until(() => d.daemon.appStatus().state === "serving");
	const status = d.daemon.appStatus();
	if (status.state !== "serving") throw new Error("not serving");
	const origin = new URL(status.url).origin;
	const requests: string[] = [];
	let gate: Promise<void> | null = null;
	const request = async (path: string, init: RequestInit = {}) => {
		requests.push(`${init.method ?? "GET"} ${path} ${init.body ?? ""}`);
		const stubbed = stub(path);
		if (stubbed) return Response.json(stubbed);
		const headers = new Headers(init.headers);
		headers.set("X-Pulsar", "1");
		if (init.body) headers.set("Content-Type", "application/json");
		const res = await fetch(`${origin}${path}`, { ...init, headers });
		if (gate) await gate;
		return res;
	};
	const json = async (path: string, init?: RequestInit) => {
		const res = await request(path, init);
		if (!res.ok) throw new Error(`HTTP ${res.status}`);
		return res.json();
	};

	const windowEvents = new FakeElement("window");
	const globals = globalThis as Record<string, unknown>;
	const before = { document: globals.document, window: globals.window };
	globals.document = {
		createElement: (tag: string) => new FakeElement(tag),
		createTextNode: (text: string) => {
			const el = new FakeElement("#text");
			el.textContent = text;
			return el;
		},
	};
	globals.window = {
		addEventListener: windowEvents.addEventListener.bind(windowEvents),
		removeEventListener: () => {},
	};
	const listeners: Listener[] = [];
	let page: { mount(el: FakeElement): () => void } | undefined;
	const register = (p: typeof page) => {
		page = p;
		return () => {};
	};
	setup({
		api: { fetch: request, json },
		events: {
			subscribePlugin: (_id: string, fn: Listener) => {
				listeners.push(fn);
				return () => {};
			},
		},
		views: { register },
		settings: { register },
	} as never);
	const root = new FakeElement("root");
	const unmount = page!.mount(root);
	cleanups.push(() => {
		unmount();
		Object.assign(globals, before);
	});
	return {
		root,
		json,
		requests,
		emit: (event: string, data: unknown) => {
			for (const fn of listeners) fn(event, data);
		},
		message: (iframe: FakeElement, data: unknown) =>
			windowEvents.fire("message", { source: iframe.contentWindow, data }),
		holdResponses: () => {
			const hold = Promise.withResolvers<void>();
			gate = hold.promise;
			return () => {
				gate = null;
				hold.resolve();
			};
		},
	};
}

const post = (body: unknown) => ({
	method: "POST",
	body: JSON.stringify(body),
});

describe("built-in plugin pages", () => {
	test("the Port Forwards page lists, adds and closes forwards", async () => {
		const page = await mountPage(setupPorts as never);
		await until(() => page.requests.length > 0);
		const [port] = page.root.all("input");
		port!.value = "4321";
		page.root.all("form")[0]!.fire("submit");
		await until(() => page.root.textContent.includes("127.0.0.1:4321"));
		page.root.button("Close").fire("click");
		await until(() => !page.root.textContent.includes("127.0.0.1:4321"));
	});

	test("the Artifacts page lists and opens widgets and docs", async () => {
		const page = await mountPage(setupArtifacts as never);
		const api = "/api/plugins/artifacts";
		await page.json(
			`${api}/widgets`,
			post({ title: "Chart", html: "<p>1</p>" }),
		);
		await page.json(`${api}/docs`, post({ title: "Plan", markdown: "Step" }));
		page.root.button("Widgets").fire("click");
		await until(() => page.root.textContent.includes("Chart (v1)"));
		page.root.button("Docs").fire("click");
		await until(() => page.root.textContent.includes("Plan (0)"));
		page.root.button("Plan").fire("click");
		await until(() => page.root.textContent.includes("Step"));
	});

	test("the Artifacts list shows only the last tab, once", async () => {
		const page = await mountPage(setupArtifacts as never);
		const api = "/api/plugins/artifacts";
		await page.json(
			`${api}/widgets`,
			post({ title: "Chart", html: "<p>1</p>" }),
		);
		await page.json(`${api}/docs`, post({ title: "Plan", markdown: "Step" }));
		const release = page.holdResponses();
		page.root.button("Widgets").fire("click");
		page.root.button("Docs").fire("click");
		page.root.button("Docs").fire("click");
		release();
		await until(() => page.root.textContent.includes("Plan (0)"));
		await Bun.sleep(100);
		expect(page.root.textContent).not.toContain("Chart (v1)");
		expect(page.root.textContent.split("Plan (0)")).toHaveLength(2);
	});

	test("the SSH page keeps the form, its styles, and no old test result", async () => {
		const page = await mountPage(setupSsh as never, (path) =>
			path.endsWith("/test")
				? { ok: true, latencyMs: 1, hostKeyFingerprint: "SHA256:old" }
				: undefined,
		);
		await until(() => page.root.textContent.includes("No SSH hosts"));
		const fill = (values: Record<string, string>) => {
			for (const input of page.root.all("input"))
				input.value = values[input.attributes.name!] ?? "";
		};
		const typed = () => page.root.all("input").map((i) => i.value);
		const submit = () => page.root.all("form")[0]!.fire("submit");

		// The app's CSP refuses style attributes.
		const styled = ["div", "p", "form", "input"].flatMap((t) =>
			page.root.all(t),
		);
		expect(styled.some((e) => "style" in e.attributes)).toBe(false);
		expect(page.root.all("form")[0]!.style.cssText).toContain("display:flex");

		fill({ id: "box", target: "-oProxyCommand=id" });
		submit();
		await until(() => page.root.textContent.includes("Add failed"));
		expect(typed().slice(0, 2)).toEqual(["box", "-oProxyCommand=id"]);

		fill({ id: "box", target: "one.example.com" });
		submit();
		await until(() => page.root.textContent.includes("box (unknown)"));
		expect(typed().join("")).toBe("");
		page.root.button("Test").fire("click");
		await until(() => page.root.textContent.includes("Host key: SHA256:old"));

		fill({ id: "box", target: "two.example.com" });
		submit();
		await until(() => page.root.textContent.includes("two.example.com"));
		expect(page.root.textContent).not.toContain("Host key: SHA256:old");
	});

	test("the Artifacts page keeps each widget and doc apart", async () => {
		const page = await mountPage(setupArtifacts as never);
		const api = "/api/plugins/artifacts";
		for (const title of ["Alpha", "Beta"])
			await page.json(
				`${api}/widgets`,
				post({ title, html: "<p>1</p>", initialState: { from: title } }),
			);
		const { doc } = (await page.json(
			`${api}/docs`,
			post({ title: "Plan", markdown: "Step" }),
		)) as { doc: { id: string } };

		// A state answer for Alpha arrives after the user opened Beta.
		page.root.button("Widgets").fire("click");
		await until(() => page.root.textContent.includes("Beta (v1)"));
		page.root.button("Alpha").fire("click");
		const alpha = page.root.all("iframe")[0]!;
		const alphaId = alpha.src.split("/").at(-2)!;
		const release = page.holdResponses();
		page.message(alpha, {
			type: "pulsar:widget:setState",
			widgetId: alphaId,
			patch: { secret: "alpha" },
		});
		page.root.button("Beta").fire("click");
		const beta = page.root.all("iframe")[0]!;
		release();
		await Bun.sleep(100);
		expect(beta.posted).toEqual([]);

		// The Widgets tab closes the open widget, so the viewer leaves it.
		const betaId = beta.src.split("/").at(-2)!;
		page.root.button("Widgets").fire("click");
		expect(
			page.requests.some(
				(r) =>
					r.startsWith(`POST ${api}/widgets/${betaId}/presence`) &&
					r.includes('"leave"'),
			),
		).toBe(true);

		// A comment on a doc that is no longer open does not replace the widget.
		page.root.button("Docs").fire("click");
		await until(() => page.root.textContent.includes("Plan (0)"));
		page.root.button("Plan").fire("click");
		await until(() => page.root.textContent.includes("Step"));
		page.root.button("Widgets").fire("click");
		await until(() => page.root.textContent.includes("Alpha (v1)"));
		page.root.button("Alpha").fire("click");
		page.emit("doc:comment", { docId: doc.id });
		await Bun.sleep(100);
		expect(page.root.all("iframe")).toHaveLength(1);
	});
});
