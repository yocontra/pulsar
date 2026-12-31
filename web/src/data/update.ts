import { proveAsk } from "../api/prove-state.ts";
import { keepDrafts, openComposers } from "../lib/composer-draft.ts";
import { inFlight } from "../lib/inflight.ts";
import { dismissToast, toast } from "../lib/toast.ts";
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
	if (hidden) return true;
	return a.dialog || a.focusedField || a.dictating || a.typedAgo < TYPING_MS;
}

export type Decision = "none" | "stage" | "wait" | "toast";

export function decide(p: {
	own: string | null | undefined;
	served: string | null | undefined;
	tried: string | null | undefined;
	busy: boolean;
}): Decision {
	if (!p.own || !p.served || p.own === p.served) return "none";
	if (p.tried === p.served) return "toast";
	return p.busy ? "wait" : "stage";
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

declare global {
	interface Window {
		__pulsarUnsaved?: () => boolean;
	}
}
// For public/boot.js, which reloads the page by itself.
if (typeof window !== "undefined")
	window.__pulsarUnsaved = () => activity().unsaved;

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
	if (!reg || typeof caches === "undefined") return true;
	// install creates the cache first and writes "/" only after all chunks.
	// A suspended iOS app must not navigate into a half-installed shell.
	const deadline = Date.now() + 15000;
	void reg.update().catch(() => {});
	do {
		if (
			await caches
				.match("/", { cacheName: `pulsar-shell-${build}` })
				.catch(() => undefined)
		)
			return true;
		await wait(250);
	} while (Date.now() < deadline && !document.hidden);
	return false;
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
	if (applying || document.hidden) return;
	applying = true;
	try {
		// Stage the shell without replacing a document someone may be reading.
		if (!tapped) {
			const ready = await fetchBuild(build);
			applying = false;
			if (document.hidden) return;
			if (!ready) {
				setTimeout(recheck, RETRY_MS);
				return;
			}
			offer(build);
			return;
		}
		// The tap used the offer up: if it cannot reload now, offer again.
		shownFor = null;
		const current = activity();
		if (
			current.inFlight ||
			current.files ||
			current.dictating ||
			current.unsaved
		) {
			applying = false;
			return void toast("Finish pending work before reloading.");
		}
		await bypassShell();
		if (document.hidden) {
			applying = false;
			return;
		}
		// Save after the download so typing during installation survives.
		if (!keepDrafts()) {
			applying = false;
			return void toast("Copy unsaved drafts before reloading.");
		}
		sessionStorage.setItem(TRIED, build);
		location.reload();
	} catch {
		applying = false;
		offer(build);
	}
}

let recheck: () => void = () => {};
let shownFor: string | null = null;

function offer(build: string) {
	if (shownFor === build) return;
	shownFor = build;
	void toast("Pulsar updated", {
		id: "pulsar-update",
		duration: 8000,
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
	// Load the notification UI while the currently running build is still served.
	void import("../lib/ToasterHost.tsx").catch(() => {});

	const check = () => {
		const build = served();
		if (applying || !build || document.hidden) return;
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
		if ((d === "stage" || d === "wait") && shownFor !== build)
			return void apply(build, false);
		offer(build);
	};
	document.addEventListener("input", () => (lastInput = Date.now()), true);
	recheck = check;
	document.addEventListener("visibilitychange", check);
	addEventListener("pageshow", check);
	addEventListener("hashchange", check);
	check();
	return check;
}
