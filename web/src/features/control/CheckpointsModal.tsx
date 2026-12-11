import { GitForkIcon, PlusIcon, Undo2Icon } from "lucide-react";
import { useState } from "react";
import { errorText, ProveCancelled } from "../../api/client.ts";
import type { AgentRow, TurnCheckpoint } from "../../api/types.ts";
import { ago, fullDate } from "../../lib/format.ts";
import { refreshAll, showToast } from "../../lib/store.ts";
import { controlApi } from "./api.ts";
import { BusyButton, useAsyncLoad } from "./shared.tsx";

export function CheckpointsBody({
	agent,
	mobile,
	onForkFrom,
}: {
	agent: AgentRow;
	mobile?: boolean;
	onForkFrom: (cpId: string) => void;
}) {
	const {
		data,
		loading,
		error: loadError,
		reload,
	} = useAsyncLoad(
		(signal) => controlApi.agentCheckpoints(agent.id, signal),
		[agent.id],
		"Could not load checkpoints.",
	);
	const items = data?.items ?? null;
	const [label, setLabel] = useState("");
	const [creating, setCreating] = useState(false);
	const [actionError, setActionError] = useState<string | null>(null);
	const [confirmId, setConfirmId] = useState<string | null>(null);
	const [restoringId, setRestoringId] = useState<string | null>(null);

	async function onCreate(e: React.FormEvent) {
		e.preventDefault();
		if (creating) return;
		setCreating(true);
		setActionError(null);
		try {
			const res = await controlApi.createCheckpoint(agent.id, label);
			setLabel("");
			showToast(
				res.checkpoint
					? `Saved checkpoint ${res.checkpoint.id}`
					: "Checkpoint saved",
			);
			dispatchEvent(
				new CustomEvent("pulsar:checkpoints-changed", {
					detail: { agentId: agent.id },
				}),
			);
			reload();
		} catch (err) {
			if (err instanceof ProveCancelled) return;
			setActionError(errorText(err, "Could not create checkpoint."));
		} finally {
			setCreating(false);
		}
	}

	async function onRestore(cp: TurnCheckpoint) {
		if (restoringId) return;
		setRestoringId(cp.id);
		setActionError(null);
		try {
			const res = await controlApi.restoreCheckpoint(agent.id, cp.id);
			setConfirmId(null);
			showToast(res.detail ?? `Restored files to ${cp.id}`);
			dispatchEvent(
				new CustomEvent("pulsar:checkpoints-changed", {
					detail: { agentId: agent.id },
				}),
			);
			reload();
			void refreshAll();
		} catch (err) {
			if (err instanceof ProveCancelled) return;
			setActionError(errorText(err, "Could not restore checkpoint."));
		} finally {
			setRestoringId(null);
		}
	}

	return (
		<div className={`ds-stack gap-3${mobile ? " ctrl-mobile" : ""}`}>
			<p className="ds-muted m-0">
				Workspace snapshots for{" "}
				<code>{agent.project ?? agent.cwd ?? "session"}</code>. Creating or
				rewinding requires passkey confirmation.
			</p>
			<form
				className="flex items-center gap-2 min-w-0 max-[480px]:flex-col max-[480px]:items-stretch [&_.ds-input]:flex-1"
				onSubmit={(e) => void onCreate(e)}
			>
				<input
					type="text"
					className="ds-input"
					aria-label="Checkpoint label"
					placeholder="Checkpoint label (optional)"
					value={label}
					onChange={(e) => setLabel(e.currentTarget.value)}
					maxLength={240}
					disabled={creating}
				/>
				<BusyButton
					type="submit"
					className="ds-btn is-primary"
					busy={creating}
					disabled={!agent.cwd}
					busyLabel="Saving…"
					icon={<PlusIcon className="size-3.5" aria-hidden="true" />}
					label="Create checkpoint"
				/>
			</form>
			{actionError && (
				<p className="ds-alert" role="alert">
					{actionError}
				</p>
			)}
			{loading && !items ? (
				<p className="ds-muted m-0" role="status">
					Loading checkpoints…
				</p>
			) : loadError ? (
				<div className="ds-stack gap-3">
					<p className="ds-alert" role="alert">
						{loadError}
					</p>
					<div className="ds-row justify-end flex-wrap pt-1">
						<button type="button" className="ds-btn" onClick={reload}>
							Retry
						</button>
					</div>
				</div>
			) : !items || items.length === 0 ? (
				<p className="ds-empty m-0 border border-dashed border-[var(--ds-border-strong)] rounded-xl">
					No checkpoints recorded for this session yet.
				</p>
			) : (
				<ul className="ds-stack gap-2 m-0 p-0 list-none">
					{items.map((cp) => {
						const confirming = confirmId === cp.id;
						const restoring = restoringId === cp.id;
						return (
							<li
								key={cp.id}
								className="flex flex-col gap-2 p-3 rounded-[var(--ds-radius-lg)] bg-muted border border-border"
							>
								<div className="flex items-center justify-between gap-2 min-w-0">
									<div className="ds-row flex-wrap gap-1.5">
										<code className="font-mono text-[length:var(--ds-text-secondary)] font-semibold text-[var(--ds-text)] [overflow-wrap:anywhere]">
											{cp.id}
										</code>
										<span className="ds-pill font-mono">
											{cp.commitSha.slice(0, 7)}
										</span>
										<span className="ds-pill font-mono">
											{cp.filesChanged}{" "}
											{cp.filesChanged === 1 ? "file" : "files"}
										</span>
									</div>
									<span
										className="ds-muted ds-num whitespace-nowrap"
										title={fullDate(cp.createdAt)}
									>
										{ago(cp.createdAt)}
									</span>
								</div>
								{cp.label && (
									<p className="m-0 text-[length:var(--ds-text-secondary)] text-[var(--ds-text-2)] [overflow-wrap:anywhere]">
										{cp.label}
									</p>
								)}
								{confirming ? (
									<div
										className="ctrl-confirm-box ds-stack gap-2 px-3 py-2 rounded-lg bg-[var(--ds-danger-soft)] border border-[var(--ds-border)]"
										role="alert"
									>
										<p className="m-0 text-[length:var(--ds-text-secondary)] text-[var(--ds-danger-text)]">
											A pre-restore backup checkpoint will be saved before
											rewriting files.
										</p>
										<div className="ds-row justify-end flex-wrap pt-1">
											<button
												type="button"
												className="ds-btn is-sm"
												disabled={restoring}
												onClick={() => setConfirmId(null)}
											>
												Cancel
											</button>
											<BusyButton
												className="ds-btn is-sm is-danger"
												busy={restoring}
												busyLabel="Rewinding…"
												icon={
													<Undo2Icon className="size-3.5" aria-hidden="true" />
												}
												label="Confirm rewind"
												onClick={() => void onRestore(cp)}
											/>
										</div>
									</div>
								) : (
									<div className="ctrl-ckpt-actions ds-row flex-wrap">
										<button
											type="button"
											className="ds-btn is-sm"
											disabled={!agent.cwd || restoringId !== null}
											onClick={() => setConfirmId(cp.id)}
										>
											<Undo2Icon className="size-3.5" aria-hidden="true" />
											Rewind files
										</button>
										<button
											type="button"
											className="ds-btn is-sm"
											disabled={restoringId !== null}
											onClick={() => onForkFrom(cp.id)}
										>
											<GitForkIcon className="size-3.5" aria-hidden="true" />
											Fork from here
										</button>
									</div>
								)}
							</li>
						);
					})}
				</ul>
			)}
		</div>
	);
}
