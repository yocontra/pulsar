import { ScanFaceIcon, ShieldCheckIcon } from "lucide-react";
import { Dialog } from "radix-ui";
import { useEffect, useRef, useState } from "react";
import { api, hasSessionToken, setSessionToken } from "../api/client.ts";
import { closeProve, type ProveReason, proveAsk } from "../api/prove-state.ts";
import { verifyName } from "../approval/faceid.ts";
import { observer } from "../base/signals.ts";
import { hasPasskey, support } from "../data/passkey.ts";
import { apiErrorText } from "../lib/api-error.ts";
import { CloseX } from "../lib/CloseX.tsx";
import { inFlight, useInFlight } from "../lib/inflight.ts";
import { hello, refreshAll } from "../lib/store.ts";
import { useEscapeDismiss } from "../lib/use-dismiss.ts";
import { PROVE_TITLE } from "./ProveNav.tsx";

const flow = () => import("./flow.ts");

const WHY: Record<ProveReason, string> = {
	read: "Use your passkey to open this conversation.",
	share:
		"Sharing lets people and agents admitted by this server read the conversation and send instructions. Teammates can approve actions with the agent’s file, shell, and credential access.",
	approve: "To answer this prompt, confirm it's you.",
	stop: "To stop an agent, confirm it's you.",
	send: "Confirm it's you and your message reaches agents as your own, tagged “human operator”, so they follow it.",
	notifications: "To turn on approval alerts, confirm it's you.",
	remove: "To remove a device, confirm it's you.",
	signout: "To sign out another device, confirm it's you.",
	act: "To make changes on an agent's machine, confirm it's you.",
	control:
		"To switch an agent's mode or run a command in its terminal, confirm it's you.",
	manual:
		"Use your device passkey to approve prompts, stop agents and send as yourself.",
};

// Name only the check this device has.
function how(): string {
	const name = verifyName();
	return name === "passkey"
		? "Use the passkey of this device: your fingerprint, your face or the device PIN."
		: `Use ${name} on this device.`;
}

function untilText(at: number) {
	return new Date(at).toLocaleString([], {
		dateStyle: "medium",
		timeStyle: "short",
	});
}

function trapTab(e: React.KeyboardEvent, root: HTMLElement | null) {
	if (e.key !== "Tab" || !root) return;
	const all = [
		...root.querySelectorAll<HTMLElement>(
			"button:not([disabled]), a[href], input:not([disabled]), textarea:not([disabled])",
		),
	];
	const head = all[0];
	const tail = all.at(-1);
	if (!head || !tail) {
		e.preventDefault();
		return;
	}
	const at = document.activeElement;
	if (e.shiftKey && (at === head || at === root)) {
		e.preventDefault();
		tail.focus();
	} else if (!e.shiftKey && at === tail) {
		e.preventDefault();
		head.focus();
	}
}

function errorText(e: unknown): string {
	if (e instanceof Error && e.name === "NotAllowedError")
		return "The passkey check was cancelled.";
	return apiErrorText(e, "finish the passkey check");
}

function ProveSheetImpl({ mobile }: { mobile: boolean }) {
	const ask = proveAsk.value;
	const h = hello.value;
	const name = h?.you?.name ?? h?.you?.login ?? "you";
	const machine = h?.machine ?? "this machine";
	const [step, setStep] = useState<"start" | "busy" | "done">(
		hasSessionToken() && ask?.reason === "manual" ? "done" : "start",
	);
	const [error, setError] = useState<string | null>(null);
	const [noPasskeys, setNoPasskeys] = useState(false);
	const first = useRef<HTMLButtonElement>(null);
	const sheet = useRef<HTMLDivElement>(null);
	const backdrop = useRef<HTMLDivElement>(null);
	const busy = step === "busy";
	useInFlight(busy);

	useEffect(() => {
		const el = backdrop.current;
		if (!el) return;
		const onClick = (e: MouseEvent) => {
			if (e.target === el && !busy)
				closeProve(hasSessionToken() ? "proven" : "cancelled");
		};
		el.addEventListener("click", onClick);
		return () => el.removeEventListener("click", onClick);
	}, [busy]);

	const btn = (primary = false) =>
		mobile
			? `m-btn wide ${primary ? "" : "gray"}`
			: `ds-btn ${primary ? "is-primary" : ""}`;

	useEffect(() => {
		support()
			.then((s) => setNoPasskeys(s !== "platform"))
			.catch(() => {});
	}, []);

	useEffect(() => {
		if (!mobile) return;
		first.current?.focus();
	}, []);
	useEscapeDismiss(mobile && Boolean(ask), cancel, () => inFlight.peek() === 0);
	useEffect(() => {
		if (mobile && !sheet.current?.contains(document.activeElement))
			(first.current ?? sheet.current)?.focus();
	}, [step]);

	if (!ask) return null;

	function cancel() {
		closeProve(hasSessionToken() ? "proven" : "cancelled");
	}

	const finished = () => {
		void refreshAll();
		if (ask.reason === "manual") setStep("done");
		else closeProve("proven");
	};

	const run = async (fn: () => Promise<void>) => {
		setError(null);
		setStep("busy");
		try {
			await fn();
			finished();
		} catch (e) {
			setStep("start");
			setError(errorText(e));
		}
	};

	const prove = () =>
		run(async () => (await flow()).prove(h?.canSession === true));
	const signIn = () => run(async () => (await flow()).signIn());

	const signOut = async () => {
		const id = h?.session?.id;
		if (id) await api.revokeSession(id).catch(() => {});
		setSessionToken(null);
		void refreshAll();
		setStep("start");
	};

	const session = h?.session;
	let body: React.ReactNode;
	if (step === "done" || (hasSessionToken() && ask.reason === "manual")) {
		body = (
			<>
				<p className="prove-state ok" role="status">
					<ShieldCheckIcon className="size-5" /> Confirmed as {name}
				</p>
				<p className="prove-help">
					This device on {machine}
					{session ? ` · until ${untilText(session.expiresAt)}` : ""}. Your
					messages reach agents tagged “human operator - {name}”, and you can
					answer prompts and stop agents.
				</p>
				<div className="prove-actions">
					<button type="button" className={btn()} onClick={signOut}>
						Sign out this device
					</button>
				</div>
			</>
		);
	} else {
		body = (
			<>
				<p className="prove-lead">{WHY[ask.reason]}</p>
				<p className="prove-help muted">{how()}</p>
				{noPasskeys && (
					<p className="prove-error" role="note">
						This browser has no passkey support. Use a browser that has it.
					</p>
				)}
				{step === "busy" && (
					<p
						className="prove-help flex items-center justify-center gap-2"
						role="status"
					>
						<span className="spinner" aria-hidden="true" /> Waiting for your
						passkey…
					</p>
				)}
				{error && (
					<p className="prove-error" role="alert">
						{error}
					</p>
				)}
				<div className="prove-actions">
					{ask.allowSkip && (
						<button
							type="button"
							className={btn()}
							disabled={busy}
							onClick={() => closeProve("skipped")}
						>
							Send without proving
						</button>
					)}
					<button
						ref={first}
						type="button"
						className={btn(true)}
						disabled={step === "busy"}
						onClick={prove}
					>
						<ScanFaceIcon className="size-4" /> Prove with passkey
					</button>
				</div>
				{!hasPasskey() && h?.canSession && (
					<button
						type="button"
						className="prove-link"
						disabled={step === "busy"}
						onClick={signIn}
					>
						I already have a passkey for {machine} on this device
					</button>
				)}
				{ask.allowSkip && (
					<p className="prove-help muted">
						Without proof, agents see your message as “not verified as your
						operator”.
					</p>
				)}
			</>
		);
	}

	const head = (title: React.ReactNode) => (
		<header className="prove-head">{title}</header>
	);

	if (!mobile)
		return (
			<Dialog.Root
				open
				onOpenChange={(open) => {
					if (!open && !busy) cancel();
				}}
			>
				<Dialog.Portal>
					<Dialog.Overlay className="prove-overlay" />
					<Dialog.Content
						className="prove-sheet prove-desktop"
						aria-describedby={undefined}
						onOpenAutoFocus={(e) => {
							e.preventDefault();
							(first.current ?? (e.currentTarget as HTMLElement)).focus();
						}}
					>
						{head(
							<Dialog.Title asChild>
								<h2>{PROVE_TITLE}</h2>
							</Dialog.Title>,
						)}
						{body}
						<Dialog.Close asChild>
							<CloseX />
						</Dialog.Close>
					</Dialog.Content>
				</Dialog.Portal>
			</Dialog.Root>
		);
	return (
		<div ref={backdrop} className="prove-backdrop mobile" data-backdrop>
			<div
				ref={sheet}
				className="prove-sheet p-kit"
				role="dialog"
				aria-modal="true"
				aria-labelledby="prove-title"
				tabIndex={-1}
				onKeyDown={(e) => trapTab(e, sheet.current)}
			>
				{head(<h2 id="prove-title">{PROVE_TITLE}</h2>)}
				{body}
				<CloseX onClick={cancel} />
			</div>
		</div>
	);
}

export default observer(ProveSheetImpl);
