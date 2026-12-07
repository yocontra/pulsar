import { createInterface } from "node:readline";
import { createInterface as createPrompt } from "node:readline/promises";
import { DaemonClient } from "../client.ts";
import { style } from "../style.ts";
import { PROTOCOL_VERSION } from "../types.ts";
import { VERSION } from "../version.ts";

/** How long setup waits for the passkey before it moves on. */
const WAIT_MS = 5 * 60_000;
const POLL_MS = 2000;

/** The line printed when the step is skipped. */
const PROVE_LATER =
	"You can prove you're human anytime from Prove Human in the app.";

async function ask(question: string): Promise<boolean> {
	const rl = createPrompt({ input: process.stdin, output: process.stdout });
	const answer = (
		await rl.question(`${style.bold(question)} ${style.dim("[Y/n]")} `)
	)
		.trim()
		.toLowerCase();
	rl.close();
	return answer === "" || answer === "y" || answer === "yes";
}

/** Minimal passkey metadata returned by `passkeys.list`. */
export interface PasskeyRow {
	id: string;
	label: string;
	lastUsedAt?: number | null;
}

/** Result when setup detects a passkey registration or sign-in verification. */
export interface PasskeyProof {
	kind: "added" | "verified";
	label: string;
}

/** Snapshot of existing passkey IDs and last-used timestamps before opening Prove Human. */
export function snapshotPasskeys(
	rows: readonly PasskeyRow[],
): Map<string, number | null> {
	return new Map(rows.map((p) => [p.id, p.lastUsedAt ?? null]));
}

/** Finds a passkey registered or verified (updated `lastUsedAt`) since `before`. */
export function findProvenPasskey(
	before: ReadonlyMap<string, number | null>,
	current: readonly PasskeyRow[],
): PasskeyProof | null {
	const added = current.find((p) => !before.has(p.id));
	if (added) return { kind: "added", label: added.label };
	const verified = current.find(
		(p) =>
			before.has(p.id) &&
			typeof p.lastUsedAt === "number" &&
			p.lastUsedAt > (before.get(p.id) ?? 0),
	);
	return verified ? { kind: "verified", label: verified.label } : null;
}

/**
 * The optional last step of `pulsar mesh on` (and of setup when the mesh is on): register a passkey on any device
 * signed in to the tailnet, so approvals and messages from the app are known
 * to be the operator's. Asked only at a terminal (never with --yes, unless
 * --prove asks for it) and only when the app is on.
 */
export async function offerProveHuman(opts: {
	yes: boolean;
	prove: boolean;
}): Promise<boolean> {
	const tty = process.stdin.isTTY && process.stdout.isTTY;
	if (!tty || (opts.yes && !opts.prove)) return false;
	const { appUrlOrReason } = await import("../http/config.ts");
	const r = await appUrlOrReason();
	if ("reason" in r) return false;
	const url = `${r.url.replace(/\/?$/, "/")}#/prove`;
	const client = new DaemonClient();
	try {
		await client.connect(true);
		await client.call("hello", {
			protocol: PROTOCOL_VERSION,
			version: VERSION,
			registration: { role: "cli" },
		});
		const existing = await listPasskeys(client);
		if (!opts.prove && existing.length > 0) return false;
		const { loadState, saveDeclined } = await import("./state.ts");
		// Turned down before: setup doesn't ask again (`--prove` still does).
		if (!opts.prove && loadState()?.declined?.includes("passkey")) return false;
		if (
			!opts.prove &&
			!(await ask(
				`\nSet up a passkey for approvals? ${style.dim("(Face ID, Touch ID, Windows Hello or a PIN proves it's you)")}`,
			))
		) {
			saveDeclined("passkey");
			console.log(style.dim(PROVE_LATER));
			return false;
		}
		const before = snapshotPasskeys(existing);
		const opened = await openUrl(url);
		const { terminalQr } = await import("./mesh.ts");
		console.log(
			`\n${style.dim(opened ? "Opened" : "Open")} ${style.url(url)}\n${style.dim("or scan it on a device in your tailnet:")}\n${await terminalQr(url)}`,
		);
		const proof = await waitForPasskey(() => listPasskeys(client), before);
		console.log(
			proof?.kind === "added"
				? `${style.sym.ok} ${style.ok("Proven:")} passkey '${proof.label}' is set up on this machine.`
				: proof?.kind === "verified"
					? `${style.sym.ok} ${style.ok("Proven:")} passkey '${proof.label}' verified on this machine.`
					: `Skipped. ${PROVE_LATER}`,
		);
		return true;
	} catch (e) {
		console.log(
			`Could not check for a passkey: ${(e as Error).message}. ${PROVE_LATER}`,
		);
		return false;
	} finally {
		client.close();
	}
}

async function listPasskeys(client: DaemonClient): Promise<PasskeyRow[]> {
	const r = await client.call<{ passkeys: PasskeyRow[] }>("passkeys.list");
	return r.passkeys;
}

/** Resolves with the passkey added or verified since `before`, or null on Enter, EOF, or timeout. */
export async function waitForPasskey(
	list: () => Promise<PasskeyRow[]>,
	before: ReadonlyMap<string, number | null>,
	opts?: {
		input?: NodeJS.ReadableStream;
		pollMs?: number;
		waitMs?: number;
		quiet?: boolean;
	},
): Promise<PasskeyProof | null> {
	if (!opts?.quiet)
		console.log("Waiting for the passkey… (press Enter to skip)");
	const rl = createInterface({ input: opts?.input ?? process.stdin });
	const pollMs = opts?.pollMs ?? POLL_MS;
	const until = Date.now() + (opts?.waitMs ?? WAIT_MS);
	let skipped = false;
	let wake: (() => void) | undefined;
	const stop = () => {
		skipped = true;
		wake?.();
	};
	rl.once("line", stop);
	rl.once("close", stop);
	try {
		while (!skipped && Date.now() < until) {
			const proof = findProvenPasskey(before, await list());
			if (proof) return proof;
			const wait = Math.min(pollMs, Math.max(1, until - Date.now()));
			await new Promise<void>((res) => {
				const timer = setTimeout(() => {
					wake = undefined;
					res();
				}, wait);
				wake = () => {
					clearTimeout(timer);
					wake = undefined;
					res();
				};
			});
		}
		return null;
	} finally {
		rl.removeListener("line", stop);
		rl.removeListener("close", stop);
		rl.close();
	}
}

const OPENERS: Partial<Record<NodeJS.Platform, string>> = {
	darwin: "open",
	win32: "explorer",
};

/** Opens `url` in this machine's browser; false when there is none. */
async function openUrl(url: string): Promise<boolean> {
	const { runCommand } = await import("./service.ts");
	const opener = OPENERS[process.platform] ?? "xdg-open";
	return (await runCommand(opener, [url])).ok;
}
