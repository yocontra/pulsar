import {
	ArrowUpRightIcon,
	ChevronDownIcon,
	PlusIcon,
	ReplyIcon,
} from "lucide-react";
import { type FormEvent, type ReactNode, useId, useState } from "react";
import type {
	HostedProvider,
	HostedWrite,
	HostedWriteReceipt,
} from "../../../../src/hosted/wire.ts";
import { ApiError, api, ProveCancelled } from "../../api/client.ts";
import { apiErrorText, Select } from "../../ds/index.ts";
import { Btn } from "../../ds/ui/kit.tsx";
import { hello } from "../../lib/store.ts";
import { rememberHostedRequest } from "./HostedReceipts.tsx";
import {
	type HostedActionEvent,
	type HostedActionState,
	isBusy,
	isCheck,
	nextHostedAction,
	settled,
	submissionOf,
} from "./hosted-action-state.ts";
import { providers, taskUrl } from "./providers.ts";

export const NOTE_CLS =
	"m-0 p-(--ds-space-2) rounded-[var(--ds-radius-md)] text-(--ds-text-2) bg-(--ds-surface-2)";
const FIELD_CLS =
	"grid grid-cols-[minmax(0,1fr)] gap-(--ds-space-2) min-w-0 font-[550]";

export function HostedNote({
	tone,
	children,
}: {
	tone?: "issue" | "ready";
	children: ReactNode;
}) {
	return (
		<p className={NOTE_CLS} data-tone={tone} role="status">
			{children}
		</p>
	);
}

export function OpenTaskLink({
	href,
	provider,
	cls = "ds-btn",
}: {
	href: string;
	provider: HostedProvider;
	cls?: string;
}) {
	return (
		<a className={cls} href={href} target="_blank" rel="noopener noreferrer">
			Open in {providers[provider].name}
			<ArrowUpRightIcon aria-hidden="true" />
		</a>
	);
}

export function HostedAction({
	provider,
	machines,
	id,
	onAccepted,
	onRejected,
	unavailable,
}: {
	provider: HostedProvider;
	machines: { machineId: string; name: string }[];
	id?: string;
	onAccepted: () => void;
	onRejected?: () => void;
	unavailable?: string;
}) {
	const machineField = useId();
	const [action, setAction] = useState<HostedActionState>({ kind: "draft" });
	const dispatch = (event: HostedActionEvent) =>
		setAction((state) => nextHostedAction(state, event) ?? state);
	const [open, setOpen] = useState(false);
	const [selected, setSelected] = useState(
		machines.length === 1 ? (machines[0]?.machineId ?? "") : "",
	);
	const [error, setError] = useState("");
	const busy = isBusy(action);
	const checking = isCheck(action);
	const submission = submissionOf(action);
	const shown = settled(action);
	const accepted = shown.kind === "accepted" ? shown.receipt : undefined;
	const rejected = shown.kind === "draft" ? shown.rejected : undefined;
	const receiptUrl = accepted && taskUrl(accepted.url, provider);
	const canSubmit = machines.length > 0;
	if (!canSubmit && shown.kind === "draft" && !rejected && !open)
		return unavailable ? <HostedNote>{unavailable}</HostedNote> : null;

	async function submit(event: FormEvent<HTMLFormElement>) {
		event.preventDefault();
		if (busy || accepted) return;
		const form = event.currentTarget;
		const fields = new FormData(form);
		const ref = String(fields.get("ref") ?? "").trim();
		const context = String(fields.get("context") ?? "").trim();
		const agent = String(fields.get("agent") ?? "").trim();
		const environment = String(fields.get("environment") ?? "").trim();
		const prompt = String(fields.get("prompt") ?? "").trim();
		if (!submission && !prompt) {
			setError("Enter a task prompt.");
			return;
		}
		const base = { nonce: crypto.randomUUID(), prompt };
		const params: HostedWrite =
			submission?.params ??
			(id
				? provider === "cursor" || provider === "claude-managed"
					? { ...base, provider, action: "follow-up", id }
					: (() => {
							throw new Error("Provider does not support follow-up");
						})()
				: provider === "codex"
					? { ...base, provider, action: "create", environment: context, ref }
					: provider === "cursor"
						? { ...base, provider, action: "create", repo: context, ref }
						: provider === "copilot"
							? {
									...base,
									provider,
									action: "create",
									repo: context,
									...(ref ? { ref } : {}),
								}
							: { ...base, provider, action: "create", agent, environment });
		const machine = submission?.machine ?? String(fields.get("machine") ?? "");
		if (
			!machine ||
			(!checking && !machines.some((m) => m.machineId === machine))
		)
			return;
		const intent = checking
			? { action: "receipt" as const, nonce: params.nonce }
			: params;
		const target = machine === hello.peek()?.machineId ? {} : { machine };
		const source = {
			machine,
			name:
				machines.find((entry) => entry.machineId === machine)?.name ?? machine,
			provider,
			nonce: params.nonce,
			taskId: id,
		};
		let posted = false;
		dispatch({ type: "submit" });
		setError("");
		try {
			const result = await api.actPost<HostedWriteReceipt>(
				"hosted.write",
				target,
				"/hosted",
				intent,
				{
					body: { ...target, params: intent },
					beforeSend: () => {
						posted = true;
						if (!checking) {
							dispatch({ type: "posted", submission: { machine, params } });
							rememberHostedRequest(source, { state: "unknown" });
						}
					},
				},
			);
			dispatch({ type: "receipt", receipt: result });
			rememberHostedRequest(source, result);
			if (result.state === "rejected") onRejected?.();
			if (result.state === "accepted") {
				form.reset();
				onAccepted();
			}
		} catch (e) {
			const refused =
				!checking &&
				posted &&
				e instanceof ApiError &&
				e.code === "bad_request";
			const cancelled = e instanceof ProveCancelled;
			dispatch({
				type: refused ? "refused" : cancelled ? "cancelled" : "failed",
			});
			if (refused)
				rememberHostedRequest(source, { state: "rejected", status: e.status });
			else if (cancelled && posted && !checking)
				rememberHostedRequest(source, { state: "not-found" });
			if (
				cancelled ||
				(!posted && e instanceof Error && e.name === "NotAllowedError")
			)
				return;
			setError(
				apiErrorText(e, checking ? "check the task status" : "start the task"),
			);
		}
	}

	return (
		<details
			className="hosted-action"
			onToggle={(event) => {
				const expanded = event.currentTarget.open;
				setOpen(expanded);
				const onlyMachine =
					machines.length === 1 ? machines[0]?.machineId : undefined;
				if (expanded && !selected && onlyMachine) setSelected(onlyMachine);
			}}
		>
			<summary className="ds-btn">
				{id ? (
					<ReplyIcon aria-hidden="true" />
				) : (
					<PlusIcon aria-hidden="true" />
				)}
				{id ? "Follow up" : "New hosted task"}
				<ChevronDownIcon className="hosted-chevron" aria-hidden="true" />
			</summary>
			<form
				className="grid grid-cols-[minmax(0,1fr)] gap-(--ds-space-2) max-w-[34rem] min-w-0 mt-(--ds-space-2) p-(--ds-space-3) border border-(--ds-border) rounded-[var(--ds-radius-md)]"
				onSubmit={(event) => {
					void submit(event);
				}}
			>
				<fieldset
					className="grid gap-(--ds-space-2) min-w-0 m-0 p-0 border-0"
					disabled={action.kind !== "draft" || !canSubmit}
				>
					<label className={FIELD_CLS} htmlFor={machineField}>
						Run from machine
						<Select
							id={machineField}
							name="machine"
							required
							value={selected}
							onChange={(event) => setSelected(event.currentTarget.value)}
						>
							{!machines.some((m) => m.machineId === selected) && (
								<option value={selected} disabled>
									{selected
										? "Previous machine unavailable"
										: "Choose a machine"}
								</option>
							)}
							{machines.map((m) => (
								<option key={m.machineId} value={m.machineId}>
									{m.name}
								</option>
							))}
						</Select>
					</label>
					{!id &&
						(provider === "copilot" ||
							provider === "cursor" ||
							provider === "codex") && (
							<>
								<label className={FIELD_CLS}>
									{provider === "codex"
										? "Codex environment"
										: "GitHub repository"}
									<input
										name="context"
										placeholder={
											provider === "codex"
												? "Paste the ID from Codex settings"
												: "owner/repository"
										}
										required
									/>
								</label>
								<label className={FIELD_CLS}>
									{provider === "copilot" ? "Branch (optional)" : "Branch"}
									<input
										name="ref"
										required={provider === "codex" || provider === "cursor"}
									/>
								</label>
							</>
						)}
					{!id && provider === "claude-managed" && (
						<>
							<label className={FIELD_CLS}>
								Agent ID
								<input name="agent" placeholder="agent_..." required />
							</label>
							<label className={FIELD_CLS}>
								Environment ID
								<input name="environment" placeholder="env_..." required />
							</label>
						</>
					)}
					<label className={FIELD_CLS}>
						Prompt
						<textarea name="prompt" maxLength={30_000} required />
					</label>
				</fieldset>
				{provider === "copilot" && (
					<p className="text-(--ds-text-2) text-(length:--ds-text-secondary)">
						GitHub Copilot can create a draft pull request in this repository.
					</p>
				)}
				{error && <HostedNote tone="issue">{error}</HostedNote>}
				{shown.kind === "missing" && (
					<HostedNote>
						The machine has no record of this request. You can send it again
						from the same machine.
					</HostedNote>
				)}
				{shown.kind === "unknown" && shown.answered && (
					<HostedNote tone="issue">
						Check whether the provider accepted this request before starting
						another run.
					</HostedNote>
				)}
				{accepted && <HostedNote tone="ready">Task accepted.</HostedNote>}
				{receiptUrl && (
					<OpenTaskLink
						href={receiptUrl}
						provider={provider}
						cls="ds-btn justify-self-start"
					/>
				)}
				{rejected && (
					<p role="status">
						{id && rejected.status === 409
							? "Your prompt is saved until the provider can start another run."
							: "The provider rejected this request. Check the fields, then try again."}
					</p>
				)}
				{!accepted && (
					<button
						type="submit"
						className="ds-btn is-primary justify-self-start"
						disabled={
							busy ||
							(!checking &&
								(!canSubmit ||
									(!!submission &&
										!machines.some((m) => m.machineId === submission.machine))))
						}
					>
						{busy
							? checking
								? "Checking…"
								: "Sending…"
							: checking
								? "Check status"
								: submission
									? "Send again from the same machine"
									: id
										? "Send follow-up"
										: "Start task"}
					</button>
				)}
				{accepted && (
					<Btn
						cls="ds-btn justify-self-start"
						onClick={() => dispatch({ type: "again" })}
					>
						{id ? "Send another follow-up" : "Start another task"}
					</Btn>
				)}
			</form>
		</details>
	);
}
