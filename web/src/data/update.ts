import { keepDrafts, openComposers } from "../lib/composer-draft.ts";
import { inFlight } from "../lib/inflight.ts";
import { dismissToast, toast } from "../lib/toast.ts";
import { proveAsk } from "../prove/state.ts";
import { sendsPending } from "./pending.ts";

export interface Activity {
	typedAgo: number;
	focusedField: boolean;
	unsaved: boolean;
	files: boolean;
	dialog: boolean;
	inFlight: boolean;
	dictating: boolean;
}

export const TYPING_MS = 4000;
export const RETRY_MS = 5000;

export function isBusy(a: Activity, hidden: boolean): boolean {
	if (a.unsaved || a.files || a.inFlight) return true;
	if (hidden) return false;
	return a.dialog || a.focusedField || a.dictating || a.typedAgo < TYPING_MS;
}

export type Decision = "none" | "reload" | "wait" | "toast";

export function decide(p: {
	own: string | null | undefined;
	served: string | null | undefined;
	tried: string | null | undefined;
	busy: boolean;
}): Decision {
	if (!p.own || !p.served || p.own === p.served) return "none";
	if (p.tried === p.served) return "toast";
	return p.busy ? "wait" : "reload";
}

const TRIED = "pulsar:update-tried";
const DIALOGS = [
	'[role="dialog"]',
	'[role="alertdialog"]',
	'[aria-modal="true"]',
	'[role="menu"]',
	"dialog[open]",
	".d-pop",
	".d-menu",
	"ion-modal.show-modal",
].join(",");
const TEXT_INPUT = /^(text|search|email|url|tel|password|number)$/;

let lastInput = Number.NEGATIVE_INFINITY;

function activity(): Activity {
	const composers = new Set<Element>();
	let files = false;
	for (const c of openComposers.values()) {
		const f = c.field();
		if (f) composers.add(f);
		if (c.draft.files.peek().length) files = true;
	}
	const el = document.activeElement;
	const focusedField =
		!!el &&
		!composers.has(el) &&
		(el instanceof HTMLTextAreaElement ||
			(el instanceof HTMLInputElement && TEXT_INPUT.test(el.type)) ||
			(el instanceof HTMLElement && el.isContentEditable));
	let unsaved = false;
	for (const f of document.querySelectorAll<HTMLElement>(
		'textarea, [contenteditable="true"], [contenteditable=""]',
	)) {
		if (composers.has(f)) continue;
		const v = f instanceof HTMLTextAreaElement ? f.value : f.textContent;
		if (v?.trim()) {
			unsaved = true;
			break;
		}
	}
	const dialog = [...document.querySelectorAll(DIALOGS)].some(
		(e) => e.getClientRects().length > 0,
	);
	return {
		typedAgo: Date.now() - lastInput,
		focusedField,
		unsaved,
		files,
		dialog,
		inFlight: inFlight.peek() > 0 || proveAsk.peek() !== null || sendsPending(),
		dictating: !!document.querySelector('.mic-btn[aria-pressed="true"]'),
	};
}

function tried(served: string): string | null {
	try {
		return sessionStorage.getItem(TRIED);
	} catch {
		return served;
	}
}

const wait = (ms: number) => new Promise((ok) => setTimeout(ok, ms));

async function fetchBuild(build: string) {
	const reg = await navigator.serviceWorker
		?.getRegistration()
		.catch(() => undefined);
	if (!reg || typeof caches === "undefined") return;
	const ready = (async () => {
		await reg.update().catch(() => {});
		while (!(await caches.has(`pulsar-shell-${build}`).catch(() => true)))
			await wait(250);
	})();
	await Promise.race([ready, wait(8000)]);
}

async function bypassShell() {
	const sw = navigator.serviceWorker?.controller;
	if (!sw) return;
	const channel = new MessageChannel();
	const answered = new Promise((ok) => {
		channel.port1.onmessage = ok;
	});
	sw.postMessage({ type: "bypass" }, [channel.port2]);
	await Promise.race([answered, wait(500)]);
}

let applying = false;

async function apply(build: string, tapped: boolean) {
	if (applying) return;
	let kept = false;
	try {
		sessionStorage.setItem(TRIED, build);
		kept = keepDrafts();
	} catch {}
	if (!kept && !tapped) return offer(build);
	applying = true;
	await fetchBuild(build);
	if (tapped) await bypassShell();
	location.reload();
}

let shownFor: string | null = null;

function offer(build: string) {
	if (shownFor === build) return;
	shownFor = build;
	void toast("Pulsar updated", {
		id: "pulsar-update",
		duration: Number.POSITIVE_INFINITY,
		action: { label: "Reload", onClick: () => void apply(build, true) },
	});
}

let started = false;

export function startUpdates(served: () => string | null | undefined) {
	const own = document
		.querySelector('meta[name="pulsar-build"]')
		?.getAttribute("content");
	if (started || !own) return () => {};
	started = true;
	let timer: ReturnType<typeof setTimeout> | undefined;
	const check = () => {
		clearTimeout(timer);
		const build = served();
		if (applying || !build) return;
		const d = decide({
			own,
			served: build,
			tried: tried(build),
			busy: isBusy(activity(), document.hidden),
		});
		if (d === "none") {
			if (shownFor) void dismissToast("pulsar-update");
			shownFor = null;
			return;
		}
		if (d === "reload") return void apply(build, false);
		offer(build);
		if (d === "wait") timer = setTimeout(check, RETRY_MS);
	};
	document.addEventListener("input", () => (lastInput = Date.now()), true);
	document.addEventListener("visibilitychange", check);
	addEventListener("hashchange", check);
	check();
	return check;
}
