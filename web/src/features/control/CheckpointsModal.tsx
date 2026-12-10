import { GitForkIcon, Loader2Icon, PlusIcon, Undo2Icon } from "lucide-react";
import { useEffect, useState } from "react";
import { errorText, ProveCancelled } from "../../api/client.ts";
import type { AgentRow, TurnCheckpoint } from "../../api/types.ts";
import { ago, fullDate } from "../../lib/format.ts";
import { refreshAll, showToast } from "../../lib/store.ts";
import { controlApi } from "./api.ts";

export function CheckpointsBody({
	agent,
	mobile,
	onForkFrom,
}: {
	agent: AgentRow;
	mobile?: boolean;
	onForkFrom: (cpId: string) => void;
}) {
	const [items, setItems] = useState<TurnCheckpoint[] | null>(null);
	const [loading, setLoading] = useState(true);
	const [loadError, setLoadError] = useState<string | null>(null);
	const [label, setLabel] = useState("");
	const [creating, setCreating] = useState(false);
	const [actionError, setActionError] = useState<string | null>(null);
	const [confirmId, setConfirmId] = useState<string | null>(null);
	const [restoringId, setRestoringId] = useState<string | null>(null);

	const load = (signal?: AbortSignal) => {
		setLoading(true);
		setLoadError(null);
		controlApi
			.agentCheckpoints(agent.id, signal)
			.then((res) => {
				if (signal?.aborted) return;
				setItems(res.items);
			})
			.catch((err) => {
				if (signal?.aborted) return;
				setLoadError(errorText(err, "Could not load checkpoints."));
			})
			.finally(() => {
				if (!signal?.aborted) setLoading(false);
			});
	};

	useEffect(() => {
		const ac = new AbortController();
		load(ac.signal);
		return () => ac.abort();
	}, [agent.id]);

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
			load();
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
			load();
			void refreshAll();
		} catch (err) {
			if (err instanceof ProveCancelled) return;
			setActionError(errorText(err, "Could not restore checkpoint."));
		} finally {
			setRestoringId(null);
		}
	}

	return (
		<div className={`ctrl-body${mobile ? " ctrl-mobile" : ""}`}>
			<p className="ctrl-muted">
				Workspace snapshots for{" "}
				<code>{agent.project ?? agent.cwd ?? "session"}</code>. Creating or
				rewinding requires passkey confirmation.
			</p>
			<form className="ctrl-ckpt-create" onSubmit={(e) => void onCreate(e)}>
				<input
					type="text"
					className="ctrl-input"
					aria-label="Checkpoint label"
					placeholder="Checkpoint label (optional)"
					value={label}
					onChange={(e) => setLabel(e.currentTarget.value)}
					maxLength={240}
					disabled={creating}
				/>
				<button
					type="submit"
					className="ctrl-btn is-primary"
					disabled={creating || !agent.cwd}
				>
					{creating ? (
						<>
							<Loader2Icon
								className="size-3.5 animate-spin"
								aria-hidden="true"
							/>
							Saving…
						</>
					) : (
						<>
							<PlusIcon className="size-3.5" aria-hidden="true" />
							Create checkpoint
						</>
					)}
				</button>
			</form>
			{actionError && (
				<p className="ctrl-alert" role="alert">
					{actionError}
				</p>
			)}
			{loading && !items ? (
				<p className="ctrl-muted" role="status">
					Loading checkpoints…
				</p>
			) : loadError ? (
				<div className="ctrl-body">
					<p className="ctrl-alert" role="alert">
						{loadError}
					</p>
					<div className="ctrl-actions">
						<button type="button" className="ctrl-btn" onClick={() => load()}>
							Retry
						</button>
					</div>
				</div>
			) : !items || items.length === 0 ? (
				<p className="ctrl-empty">
					No checkpoints recorded for this session yet.
				</p>
			) : (
				<ul className="ctrl-scripts-list">
					{items.map((cp) => {
						const confirming = confirmId === cp.id;
						const restoring = restoringId === cp.id;
						return (
							<li key={cp.id} className="ctrl-script-card">
								<div className="ctrl-ckpt-top">
									<div className="ctrl-ckpt-meta">
										<code className="ctrl-ckpt-id">{cp.id}</code>
										<span className="ctrl-badge">
											{cp.commitSha.slice(0, 7)}
										</span>
										<span className="ctrl-badge">
											{cp.filesChanged}{" "}
											{cp.filesChanged === 1 ? "file" : "files"}
										</span>
									</div>
									<span
										className="ctrl-ckpt-time"
										title={fullDate(cp.createdAt)}
									>
										{ago(cp.createdAt)}
									</span>
								</div>
								{cp.label && <p className="ctrl-ckpt-label">{cp.label}</p>}
								{confirming ? (
									<div className="ctrl-confirm-box" role="alert">
										<p className="ctrl-confirm-warn">
											A pre-restore backup checkpoint will be saved before
											rewriting files.
										</p>
										<div className="ctrl-actions">
											<button
												type="button"
												className="ctrl-btn is-sm"
												disabled={restoring}
												onClick={() => setConfirmId(null)}
											>
												Cancel
											</button>
											<button
												type="button"
												className="ctrl-btn is-sm is-danger"
												disabled={restoring}
												onClick={() => void onRestore(cp)}
											>
												{restoring ? (
													<>
														<Loader2Icon
															className="size-3.5 animate-spin"
															aria-hidden="true"
														/>
														Rewinding…
													</>
												) : (
													<>
														<Undo2Icon
															className="size-3.5"
															aria-hidden="true"
														/>
														Confirm rewind
													</>
												)}
											</button>
										</div>
									</div>
								) : (
									<div className="ctrl-ckpt-actions">
										<button
											type="button"
											className="ctrl-btn is-sm"
											disabled={!agent.cwd || restoringId !== null}
											onClick={() => setConfirmId(cp.id)}
										>
											<Undo2Icon className="size-3.5" aria-hidden="true" />
											Rewind files
										</button>
										<button
											type="button"
											className="ctrl-btn is-sm"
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
