import { useEffect, useState } from "react";
import { launchable } from "../../../../src/harnesses/catalog.ts";
import { ApiError, api, ProveCancelled, request } from "../../api/client.ts";
import type {
	LaunchHarness,
	LaunchOptions,
	LaunchParams,
	LaunchRefs,
	LaunchState,
} from "../../api/types.ts";
import { live } from "../../data/runtime.ts";
import { signal } from "../../lib/signals.ts";
import { hello } from "../../lib/store.ts";

/**
 * The launch feature's data: what a machine offers (folders, harnesses),
 * a repo's branches, and the launches this tab started, kept current from
 * the `launch` events (and `GET /launches/:id` after a reconnect).
 */

const enc = encodeURIComponent;

/** The machine as the routes name it: this one, or another by name. */
export const isLocal = (machine: string) => {
	const h = hello.peek();
	if (!machine || !h) return true;
	const m = machine.toLowerCase();
	return (
		machine === h.machineId ||
		m === h.machine.toLowerCase() ||
		m.split(".")[0] === h.machine.toLowerCase()
	);
};

/**
 * The machine as the routes name it: this one by id (the daemon also takes
 * its name), another by name. `local` stands in before hello arrives.
 */
const machineKey = (machine: string) =>
	isLocal(machine)
		? hello.peek()?.machineId || hello.peek()?.machine || "local"
		: machine;

const optionsCache = new Map<
	string,
	{ at: number; p: Promise<LaunchOptions> }
>();

/** Folders and harnesses a machine offers (cached for a minute). */
export function launchOptions(machine: string): Promise<LaunchOptions> {
	const key = machineKey(machine);
	const hit = optionsCache.get(key);
	if (hit && Date.now() - hit.at < 60_000) return hit.p;
	const p = request<LaunchOptions>(`/machines/${enc(key)}/projects`);
	optionsCache.set(key, { at: Date.now(), p });
	p.catch(() => optionsCache.delete(key));
	return p;
}

export function launchRefs(machine: string, cwd: string): Promise<LaunchRefs> {
	return request<LaunchRefs>(
		`/machines/${enc(machineKey(machine))}/refs?cwd=${enc(cwd)}`,
	);
}

/** Launches this tab knows, by id. */
export const launches = signal<Map<string, LaunchState>>(new Map());

function put(s: LaunchState) {
	const prev = launches.peek().get(s.id);
	if (prev && prev.updatedAt > s.updatedAt) return;
	const m = new Map(launches.peek());
	m.set(s.id, s);
	launches.value = m;
}

let listening = false;
function listen() {
	if (listening) return;
	listening = true;
	live.on("launch", put);
	// After a reconnect, what was missed: read the open launches again.
	live.subscribeState(() => {
		if (live.state !== "open") return;
		for (const s of launches.peek().values())
			if (s.step !== "done" && s.step !== "failed")
				void request<LaunchState>(`/launches/${enc(s.id)}`)
					.then(put)
					.catch(() => {});
	});
}

/** A fresh id for one press of Send (a repeat starts nothing new). */
export function newNonce(): string {
	const b = new Uint8Array(12);
	crypto.getRandomValues(b);
	return Array.from(b, (x) => x.toString(16).padStart(2, "0")).join("");
}

/**
 * Starts an agent: Prove Human here, or that machine's own passkey check
 * (api.acting). `params` go out exactly as signed.
 */
async function startLaunch(
	machine: string,
	params: LaunchParams,
	onSend: () => void,
): Promise<LaunchState> {
	listen();
	const remote = !!machine && (!hello.peek() || !isLocal(machine));
	const target = remote ? { machine } : {};
	const s = await api.actPost<LaunchState>(
		"agents.launch",
		target,
		"/agents/launch",
		params as unknown as Record<string, unknown>,
		{
			body: { ...(remote ? { machine } : {}), params },
			beforeSend: onSend,
		},
	);
	put(s);
	return s;
}

interface LaunchAttempt {
	machine: string;
	params: LaunchParams;
	at: number;
	id?: string;
}

const attemptKey = (key: string) => `pulsar:launch:${key}`;

function savedAttempt(key: string): LaunchAttempt | null {
	try {
		const raw = sessionStorage.getItem(attemptKey(key));
		const saved = raw ? (JSON.parse(raw) as LaunchAttempt) : null;
		return saved?.params.nonce && Date.now() - saved.at < 7 * 24 * 60 * 60_000
			? saved
			: null;
	} catch {
		return null;
	}
}

/** Keep one operation's exact request while delivery or its result is uncertain. */
export function useLaunchAttempt(key: string) {
	const [attempt, setAttempt] = useState(() => savedAttempt(key));
	const [id, setId] = useState<string | null>(null);
	const [busy, setBusy] = useState(false);
	const [missing, setMissing] = useState(false);
	const [error, setError] = useState("");
	const launch = id ? launches.value.get(id) : undefined;

	function remember(value: LaunchAttempt | null) {
		setAttempt(value);
		setMissing(false);
		try {
			if (value) sessionStorage.setItem(attemptKey(key), JSON.stringify(value));
			else sessionStorage.removeItem(attemptKey(key));
		} catch {}
	}

	async function check(value = attempt) {
		if (!value) return;
		listen();
		setBusy(true);
		setError("");
		try {
			const q = new URLSearchParams({ nonce: value.params.nonce });
			if (value.machine) q.set("machine", value.machine);
			const found = await request<{ launch: LaunchState | null }>(
				`/launches/receipt?${q}`,
			)
				.then(({ launch }) => launch)
				.catch((e: unknown) => {
					// Older homes can look up a known launch by id only.
					if (
						value.id &&
						e instanceof ApiError &&
						(e.code === "unsupported" || e.status === 404)
					)
						return request<LaunchState>(`/launches/${enc(value.id)}`);
					throw e;
				});
			setMissing(!found);
			if (found) {
				put(found);
				setId(found.id);
				remember({ ...value, id: found.id });
			} else setError("The home machine has no receipt for this request yet.");
		} catch (e) {
			setError(launchError(e, value.machine));
		} finally {
			setBusy(false);
		}
	}

	async function run(machine: string, params: LaunchParams) {
		const value = {
			machine,
			params,
			at: attempt?.params.nonce === params.nonce ? attempt.at : Date.now(),
		};
		let posted = false;
		setId(null);
		setError("");
		setBusy(true);
		try {
			const result = await startLaunch(machine, params, () => {
				posted = true;
				remember(value);
			});
			remember({ ...value, id: result.id });
			setId(result.id);
			return true;
		} catch (e) {
			const definite =
				e instanceof ApiError &&
				[
					"bad_request",
					"conflict",
					"forbidden",
					"not_found",
					"unsupported",
				].includes(e.code ?? "");
			const cancelled =
				e instanceof ProveCancelled ||
				(!posted && e instanceof Error && e.name === "NotAllowedError");
			if (!posted) setId(id);
			if (posted && (cancelled || definite)) remember(null);
			if (!cancelled) setError(launchError(e, machine));
			return false;
		} finally {
			setBusy(false);
		}
	}

	// A saved request is a receipt lookup. Opening a page never submits work.
	useEffect(() => {
		if (attempt) void check(attempt);
	}, []);

	function clear() {
		setId(null);
		remember(null);
	}
	return { attempt, launch, busy, missing, error, setError, run, check, clear };
}

/** Plain words for an error from the launch routes. */
export function launchError(e: unknown, machine: string): string {
	if (e instanceof ApiError) {
		if (e.kind === "offline")
			return "The connection was lost. Check the request status when you reconnect.";
		if (e.code === "unsupported" || e.status === 404 || e.status === 501)
			return e.code === "not_found"
				? e.message
				: `Pulsar on ${machine} can't start agents. Update it there.`;
		if (e.code === "unreachable")
			return `${machine} can't be reached right now.`;
		return e.message;
	}
	return (e as Error)?.message || "Something went wrong.";
}

export const HARNESS_LABEL = Object.fromEntries(
	launchable.map((h) => [h.id, h.label]),
) as Record<LaunchHarness, string>;

/** What a launch is doing, in a few words. */
export function stepText(s: LaunchState): string {
	const h = HARNESS_LABEL[s.harness];
	if (s.reconnecting) return `Reconnecting to ${s.machine}…`;
	switch (s.step) {
		case "worktree":
			return "Setting up worktree…";
		case "starting":
			return s.detail ?? `Starting ${h}…`;
		case "waiting":
			return s.detail ?? `Waiting for ${h}…`;
		case "terminal":
			return "Waiting in the terminal";
		case "sending":
			return "Sending your message…";
		case "done":
			return "Started";
		case "failed":
			return s.error ?? "Couldn't start the agent";
	}
}
