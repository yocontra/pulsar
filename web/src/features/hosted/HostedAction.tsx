import {
	ArrowUpRightIcon,
	ChevronDownIcon,
	PlusIcon,
	ReplyIcon,
} from "lucide-react";
import { type FormEvent, useState } from "react";
import type {
	HostedProvider,
	HostedWrite,
	HostedWriteReceipt,
} from "../../../../src/hosted/wire.ts";
import { ApiError, api, ProveCancelled } from "../../api/client.ts";
import { hello } from "../../lib/store.ts";
import { rememberHostedRequest } from "./HostedReceipts.tsx";
import { providers, taskUrl } from "./providers.ts";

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
	const [busy, setBusy] = useState(false);
	const [open, setOpen] = useState(false);
	const [selected, setSelected] = useState(
		machines.length === 1 ? (machines[0]?.machineId ?? "") : "",
	);
	const [submission, setSubmission] = useState<{
		machine: string;
		params: HostedWrite;
	} | null>(null);
	const [receipt, setReceipt] = useState<HostedWriteReceipt | null>(null);
	const [error, setError] = useState("");
	const receiptUrl =
		receipt?.state === "accepted" ? taskUrl(receipt.url, provider) : undefined;
	const checking = !!submission && receipt?.state !== "not-found";
	const canSubmit = machines.length > 0;
	if (!canSubmit && !submission && !receipt && !open)
		return unavailable ? (
			<p className="p-[0.55rem] rounded-[0.45rem] text-(--ds-text-2) bg-(--ds-surface-2)">
				{unavailable}
			</p>
		) : null;

	async function submit(event: FormEvent<HTMLFormElement>) {
		event.preventDefault();
		if (busy || receipt?.state === "accepted") return;
		const form = event.currentTarget;
		const fields = new FormData(form);
		const ref = String(fields.get("ref") ?? "").trim();
		const context = String(fields.get("context") ?? "").trim();
		const prompt = String(fields.get("prompt") ?? "").trim();
		if (!submission && !prompt) {
			setError("Enter a task prompt.");
			return;
		}
		const base = { nonce: crypto.randomUUID(), prompt };
		const params: HostedWrite =
			submission?.params ??
			(id
				? { ...base, provider: "cursor", action: "follow-up", id }
				: provider === "codex"
					? { ...base, provider, action: "create", environment: context, ref }
					: provider === "cursor"
						? { ...base, provider, action: "create", repo: context, ref }
						: {
								...base,
								provider,
								action: "create",
								repo: context,
								...(ref ? { ref } : {}),
							});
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
		setBusy(true);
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
							setSubmission({ machine, params });
							setReceipt(null);
							rememberHostedRequest(source, { state: "unknown" });
						}
					},
				},
			);
			setReceipt(result);
			rememberHostedRequest(source, result);
			if (result.state === "rejected") {
				setSubmission(null);
				onRejected?.();
			}
			if (result.state === "accepted") {
				form.reset();
				setSubmission(null);
				onAccepted();
			}
		} catch (e) {
			if (
				!checking &&
				posted &&
				e instanceof ApiError &&
				e.code === "bad_request"
			) {
				setSubmission(null);
				rememberHostedRequest(source, { state: "rejected", status: e.status });
			}
			if (
				e instanceof ProveCancelled ||
				(!posted && e instanceof Error && e.name === "NotAllowedError")
			)
				return;
			setError(
				e instanceof Error ? e.message : "Could not get a task receipt.",
			);
		} finally {
			setBusy(false);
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
			<summary className="hosted-button">
				{id ? (
					<ReplyIcon aria-hidden="true" />
				) : (
					<PlusIcon aria-hidden="true" />
				)}
				{id ? "Follow up" : "New hosted task"}
				<ChevronDownIcon className="hosted-chevron" aria-hidden="true" />
			</summary>
			<form
				className="grid gap-[0.45rem] max-w-[34rem] mt-[0.55rem] p-[0.65rem] border border-(--ds-border) rounded-[0.55rem]"
				onSubmit={(event) => {
					void submit(event);
				}}
			>
				<fieldset
					className="grid gap-[0.45rem] min-w-0 m-0 p-0 border-0"
					disabled={
						busy || !!submission || !canSubmit || receipt?.state === "accepted"
					}
				>
					<label className="grid gap-[0.45rem] font-[550]">
						Run from machine
						<select
							name="machine"
							required
							value={selected}
							onChange={(event) => setSelected(event.target.value)}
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
						</select>
					</label>
					{!id && (
						<>
							<label className="grid gap-[0.45rem] font-[550]">
								{provider === "codex" ? "Environment ID" : "GitHub repository"}
								<input
									name="context"
									placeholder={
										provider === "codex" ? undefined : "owner/repository"
									}
									required
								/>
							</label>
							<label className="grid gap-[0.45rem] font-[550]">
								{provider === "copilot" ? "Branch (optional)" : "Branch"}
								<input name="ref" required={provider !== "copilot"} />
							</label>
						</>
					)}
					<label className="grid gap-[0.45rem] font-[550]">
						Prompt
						<textarea name="prompt" maxLength={30_000} required />
					</label>
				</fieldset>
				{provider === "copilot" && (
					<p className="text-(--ds-text-2) text-(length:--ds-text-secondary)">
						GitHub Copilot can create a draft pull request in this repository.
					</p>
				)}
				{error && (
					<p
						className="m-0 p-[0.55rem] rounded-[0.45rem] text-(--ds-text-2) bg-(--ds-surface-2)"
						data-tone="issue"
						role="status"
					>
						{error}
					</p>
				)}
				{receipt?.state === "not-found" && (
					<p
						className="m-0 p-[0.55rem] rounded-[0.45rem] text-(--ds-text-2) bg-(--ds-surface-2)"
						role="status"
					>
						No receipt exists on the original machine. You can submit again from
						that machine when it is connected.
					</p>
				)}
				{receipt?.state === "unknown" && (
					<p
						className="m-0 p-[0.55rem] rounded-[0.45rem] text-(--ds-text-2) bg-(--ds-surface-2)"
						data-tone="issue"
						role="status"
					>
						The provider may have accepted this request. Check the provider
						before starting another task.
					</p>
				)}
				{receipt?.state === "accepted" && (
					<p
						className="m-0 p-[0.55rem] rounded-[0.45rem] text-(--ds-text-2) bg-(--ds-surface-2)"
						data-tone="ready"
						role="status"
					>
						Task accepted{receipt.id ? ` · ${receipt.id}` : ""}.
					</p>
				)}
				{receiptUrl && (
					<a
						className="hosted-button justify-self-start"
						href={receiptUrl}
						target="_blank"
						rel="noopener noreferrer"
					>
						Open in {providers[provider].name}
						<ArrowUpRightIcon aria-hidden="true" />
					</a>
				)}
				{receipt?.state === "rejected" && (
					<p role="status">
						{id && receipt.status === 409
							? "The provider cannot start another run for this task right now. Your prompt is still here."
							: `The provider rejected this request (HTTP ${receipt.status}).`}
					</p>
				)}
				{receipt?.state !== "accepted" && (
					<button
						type="submit"
						className="hosted-button justify-self-start border-(--ds-accent-text)! text-(--ds-accent-text)!"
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
								? "Check receipt"
								: submission
									? "Submit again on same machine"
									: id
										? "Send follow-up"
										: "Start task"}
					</button>
				)}
				{receipt?.state === "accepted" && (
					<button
						type="button"
						className="hosted-button justify-self-start"
						onClick={() => setReceipt(null)}
					>
						{id ? "Send another follow-up" : "Start another task"}
					</button>
				)}
			</form>
		</details>
	);
}
