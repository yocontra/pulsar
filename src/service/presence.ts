import { randomUUID } from "node:crypto";
import type { PresenceProvider } from "../presence/native.ts";
import { promptText } from "../presence/native.ts";
import { fail, type RpcError } from "../rpc.ts";
import type { Store } from "../store.ts";
import type { Agent } from "../types.ts";
import type { Approvals } from "./approvals.ts";
import { type Caller, principalLabel } from "./caller.ts";
import type { EnrollGate } from "./enroll.ts";
import type { Registry } from "./registry.ts";

export interface PresenceOptions {
	native: PresenceProvider | null;
	/** Last-resort terminal typed-word gate when no native/app prompt is available. */
	terminal?: EnrollGate | null;
	approvals: Approvals;
	registry: Registry;
	store: Store;
	timeoutMs?: number;
	now?: () => number;
}

export interface PresenceAction {
	op: string;
	text: string;
	target: string | null;
	pid?: number;
	command?: string;
}

export interface Confirmed {
	readonly op: string;
	readonly method: string;
}

const PRESENCE_TIMEOUT_MS = 3 * 60_000;
const WINDOW_MS = 60 * 60_000;
const BACKOFF_MS = 15_000;
const MAX_BACKOFF_MS = 30 * 60_000;

type Raced =
	| { granted: boolean; method: string }
	| { none: "timeout" | "unavailable" | "cancelled" };

const proofs = new WeakMap<Confirmed, { used: boolean }>();

/** True once for a `Confirmed` issued by this module for `op`; consumes it. */
export function spendConfirmed(c: unknown, op: string): boolean {
	if (!c || typeof c !== "object") return false;
	const state = proofs.get(c as Confirmed);
	if (!state || state.used || (c as Confirmed).op !== op) return false;
	state.used = true;
	return true;
}

export class Presence {
	private busy = false;
	/** The running check's abort (the daemon stopping takes its prompt down). */
	private active: AbortController | null = null;
	private denials: number[] = [];
	private readonly o: PresenceOptions;
	private readonly now: () => number;

	constructor(o: PresenceOptions) {
		this.o = o;
		this.now = o.now ?? Date.now;
	}

	stop() {
		this.active?.abort();
	}

	get native(): PresenceProvider | null {
		return this.o.native;
	}

	/** Who asked, as the prompt names them (from the daemon's registry, never the request). */
	private requester(caller: Caller): { agent: Agent; label: string } {
		const p = caller.principal;
		if (p.kind === "agent") {
			const agent = this.o.registry.get(p.agentId);
			if (!agent) fail("not_registered", "unknown agent");
			const label = promptText(`agent ${agent.name} (${agent.harness})`, 80);
			return { agent, label };
		}
		if (p.kind === "terminal")
			return { agent: this.o.registry.operator(), label: "a terminal" };
		fail("forbidden", "this check is for commands run on this machine");
	}

	private recentDenials(): number[] {
		const now = this.now();
		this.denials = this.denials.filter((t) => now - t < WINDOW_MS);
		return this.denials;
	}

	/** Wait before the next check: none after the first denial, then 15 s, 30 s, 60 s… */
	private backoffMs(): number {
		const recent = this.recentDenials();
		const last = recent.at(-1);
		if (last === undefined || recent.length < 2) return 0;
		const wait = Math.min(
			BACKOFF_MS * 2 ** (recent.length - 2),
			MAX_BACKOFF_MS,
		);
		return Math.max(0, last + wait - this.now());
	}

	private audit(
		caller: Caller,
		op: string,
		target: string | null,
		detail: unknown,
		ok = true,
	) {
		this.o.store.audit({
			at: this.now(),
			principal: principalLabel(caller.principal),
			op,
			target,
			detail: JSON.stringify(detail),
			ok,
		});
	}

	private unavailable(
		text: string,
		caller: Caller,
		nativeState: "not here" | "couldn't be shown" | null,
		terminalRefusal?: string,
	): string {
		const native = this.o.native;
		const prompt = native
			? `the ${native.method} prompt ${nativeState === "couldn't be shown" ? "couldn't be shown" : "isn't available here"} (no GUI login session, e.g. over SSH, or no sensor or password set)`
			: `this machine has no system prompt Pulsar can show (${process.platform === "linux" ? "Linux needs Pulsar's polkit action, see docs/presence.md" : "none on this platform, or PULSAR_NATIVE_PRESENCE=off"})`;
		const app =
			"the app can't ask either (it is off on this machine, or this machine has no passkey yet)";
		const word =
			caller.principal.kind === "agent"
				? "and an agent's request never falls back to a typed word"
				: terminalRefusal
					? `and the last resort, a word typed at your terminal, isn't possible: ${terminalRefusal}`
					: "and the last resort, a word typed at your terminal, needs a real terminal";
		return [
			`Pulsar can't ask you to confirm "${text}": ${prompt}; ${app}; ${word}.`,
			"To fix it, do one of these:",
			"  - register a passkey for this machine: `pulsar mesh on --prove`, or Prove Human in this machine's app from any of your devices;",
			"  - or run the command yourself in a terminal on this machine (an SSH session works), not from an agent or an editor's terminal: Pulsar then writes a word there for you to type back.",
		].join("\n");
	}

	async confirm(caller: Caller, action: PresenceAction): Promise<Confirmed> {
		const { agent, label } = this.requester(caller);
		if (this.busy)
			fail(
				"rate_limited",
				"Another confirmation is waiting. Answer or cancel it first.",
			);
		const wait = this.backoffMs();
		if (wait > 0)
			fail(
				"rate_limited",
				`Too many confirmations ended without a yes. Try again in ${Math.ceil(wait / 1000)} s.`,
			);
		this.busy = true;
		try {
			const ok = await this.check(caller, agent, label, action);
			this.denials = [];
			return ok;
		} catch (e) {
			// Every prompt that ended without a yes counts toward the backoff:
			// a no, a timeout, or the caller hanging up. Otherwise an agent
			// could ask, hang up and ask again without limit.
			const c = (e as RpcError).code;
			if (c === "denied" || c === "timeout" || c === "cancelled")
				this.denials.push(this.now());
			throw e;
		} finally {
			this.busy = false;
		}
	}

	private finish(
		caller: Caller,
		action: PresenceAction,
		text: string,
		outcome: "granted" | "denied" | "timeout" | "cancelled",
		method?: string,
	): Confirmed {
		const granted = outcome === "granted";
		this.audit(
			caller,
			`presence.${outcome}`,
			action.target,
			{ op: action.op, ...(method ? { method } : {}) },
			granted,
		);
		if (outcome === "denied") fail("denied", `Not confirmed: ${text}.`);
		if (outcome === "timeout")
			fail("timeout", `Nobody confirmed "${text}" in time.`);
		if (outcome === "cancelled") fail("cancelled", `"${text}" was cancelled.`);
		const proof: Confirmed = Object.freeze({ op: action.op, method: method! });
		proofs.set(proof, { used: false });
		return proof;
	}

	private beginCheck(
		caller: Caller,
		action: PresenceAction,
		text: string,
		label: string,
		methods: string[],
		timeoutMs: number,
		ticket?: string,
	) {
		this.audit(caller, "presence.request", action.target, {
			op: action.op,
			text,
			requester: label,
			methods,
		});
		caller.emit("presence", {
			action: text,
			requester: label,
			methods,
			timeoutMs,
			...(ticket ? { ticket } : {}),
		});
	}

	private async check(
		caller: Caller,
		agent: Agent,
		label: string,
		action: PresenceAction,
	): Promise<Confirmed> {
		const machine = this.o.registry.machine;
		const text = promptText(action.text, 200);
		const native = this.o.native;
		const nativeOk = native
			? await native.available().catch(() => false)
			: false;
		const appOk = this.o.approvals.canAnswer();
		const methods = [
			...(nativeOk && native ? [native.method] : []),
			...(appOk ? ["the Pulsar app"] : []),
		];
		const canTerminalWord =
			caller.principal.kind === "terminal" && this.o.terminal && action.pid;
		if (methods.length === 0 && canTerminalWord)
			return this.typedWord(caller, label, action, text);
		if (methods.length === 0) {
			this.audit(
				caller,
				"presence.unavailable",
				action.target,
				{ op: action.op, text },
				false,
			);
			fail(
				"presence_unavailable",
				this.unavailable(text, caller, nativeOk ? null : "not here"),
			);
		}
		const timeoutMs = this.o.timeoutMs ?? PRESENCE_TIMEOUT_MS;
		const nonce = randomUUID();
		this.beginCheck(caller, action, text, label, methods, timeoutMs);
		const ac = new AbortController();
		this.active = ac;
		const onClosed = () => ac.abort();
		caller.closed.addEventListener("abort", onClosed, { once: true });
		if (caller.closed.aborted) ac.abort();
		const card = appOk
			? this.o.approvals.presenceCard(caller, agent, {
					title: `Confirm: ${text}`,
					message: `Asked by ${label} on ${machine}. Confirm only if you started this.`,
					input: {
						op: action.op,
						target: action.target,
						text,
						requester: label,
						machine,
						nonce,
					},
					timeoutMs,
				})
			: null;
		let outcome: Raced;
		try {
			outcome = await this.race(native && nativeOk ? native : null, card, {
				reason: `confirm a Pulsar change: ${text} (asked by ${label} on ${machine})`,
				signal: ac.signal,
				timeoutMs,
			});
		} finally {
			caller.closed.removeEventListener("abort", onClosed);
			ac.abort();
			this.active = null;
			try {
				if (card) this.o.approvals.cancelPresence(card.id);
			} catch {}
		}
		if (
			"none" in outcome &&
			outcome.none === "unavailable" &&
			!card &&
			canTerminalWord
		)
			return this.typedWord(caller, label, action, text);
		if ("none" in outcome) {
			if (outcome.none !== "unavailable")
				return this.finish(caller, action, text, outcome.none);
			this.audit(
				caller,
				"presence.unavailable",
				action.target,
				{ op: action.op },
				false,
			);
			fail(
				"presence_unavailable",
				this.unavailable(text, caller, "couldn't be shown"),
			);
		}
		return this.finish(
			caller,
			action,
			text,
			outcome.granted ? "granted" : "denied",
			outcome.method,
		);
	}

	private words = new Map<string, (word: string) => boolean>();

	private async typedWord(
		caller: Caller,
		label: string,
		action: PresenceAction,
		text: string,
	): Promise<Confirmed> {
		const gate = this.o.terminal as EnrollGate;
		const method = "the word on your terminal";
		let ticket: string;
		try {
			ticket = (
				await gate.start(action.pid as number, text, action.command ?? "pulsar")
			).ticket;
		} catch (e) {
			this.audit(
				caller,
				"presence.unavailable",
				action.target,
				{ op: action.op, text, error: (e as Error).message },
				false,
			);
			fail(
				"presence_unavailable",
				this.unavailable(text, caller, "not here", (e as Error).message),
			);
		}
		const timeoutMs = this.o.timeoutMs ?? PRESENCE_TIMEOUT_MS;
		this.beginCheck(caller, action, text, label, [method], timeoutMs, ticket);
		let tries = 0;
		const outcome = await new Promise<
			"granted" | "denied" | "timeout" | "cancelled"
		>((resolve) => {
			const done = (o: "granted" | "denied" | "timeout" | "cancelled") => {
				clearTimeout(timer);
				caller.closed.removeEventListener("abort", onClosed);
				resolve(o);
			};
			const timer = setTimeout(() => done("timeout"), timeoutMs);
			const onClosed = () => done("cancelled");
			caller.closed.addEventListener("abort", onClosed, { once: true });
			this.words.set(ticket, (word) => {
				let ok = false;
				try {
					ok = gate.confirm(ticket, word);
				} catch (e) {
					if ((e as RpcError).code !== "rate_limited") done("denied");
					throw e;
				}
				if (ok) done("granted");
				else if (++tries >= 3) done("denied");
				return ok;
			});
			if (caller.closed.aborted) done("cancelled");
		}).finally(() => this.words.delete(ticket));
		return this.finish(caller, action, text, outcome, method);
	}

	word(caller: Caller, ticket: string, word: string): { ok: boolean } {
		if (caller.principal.kind !== "terminal")
			fail("forbidden", "the word is typed at a terminal");
		const answer = this.words.get(ticket);
		if (!answer)
			fail("not_found", "no such confirmation; run the command again");
		return { ok: answer(word) };
	}

	private race(
		native: PresenceProvider | null,
		card: {
			id: string;
			result: Promise<{ decision: string; answer: unknown } | null>;
		} | null,
		o: { reason: string; signal: AbortSignal; timeoutMs: number },
	): Promise<Raced> {
		return new Promise<Raced>((done) => {
			// A guard past the card's own expiry, for a prompt that never returns.
			const timer = setTimeout(
				() => done({ none: "timeout" }),
				o.timeoutMs + 1000,
			);
			timer.unref?.();
			const resolve = (r: Raced) => {
				clearTimeout(timer);
				done(r);
			};
			let nativeWon: string | null = null;
			if (card)
				card.result.then((r) => {
					const a = r?.answer as
						| { kind?: string; confirmed?: unknown }
						| null
						| undefined;
					if (r && r.decision === "answer" && a?.kind === "confirm")
						resolve({
							granted: a.confirmed === true,
							// The app: a passkey signature for this card, or (on this
							// machine) the browser's passkey session bound to it.
							method:
								nativeWon ??
								(this.o.approvals.decidedMethod(card.id) === "passkey session"
									? "passkey session"
									: "passkey in the app"),
						});
					else resolve({ none: o.signal.aborted ? "cancelled" : "timeout" });
				});
			if (!native) return;
			native
				.verify(o.reason, { signal: o.signal, timeoutMs: o.timeoutMs })
				.catch(() => "unavailable" as const)
				.then((n) => {
					if (n === "granted" || n === "denied") {
						if (!card)
							return resolve({
								granted: n === "granted",
								method: native.method,
							});
						// Lost the compare-and-set: the card's answer resolves the race.
						if (
							this.o.approvals.endPresence(
								card.id,
								n === "granted",
								native.method,
							)
						)
							nativeWon = native.method;
						return;
					}
					// No answer from the prompt: the card (if any) still decides.
					if (!card)
						resolve({
							none: o.signal.aborted
								? "cancelled"
								: n === "timeout"
									? "timeout"
									: "unavailable",
						});
				});
		});
	}
}
