import { BookmarkIcon, GitForkIcon, Loader2Icon, XIcon } from "lucide-react";
import { useEffect, useState } from "react";
import { launchable } from "../../../../src/harnesses/catalog.ts";
import { errorText, ProveCancelled } from "../../api/client.ts";
import type { AgentRow } from "../../api/types.ts";
import { navigate } from "../../lib/router.ts";
import { refreshAll, showToast } from "../../lib/store.ts";
import { controlApi } from "./api.ts";

export function ForkBody({
	agent,
	initialRef,
	mobile,
	onClose,
}: {
	agent: AgentRow;
	initialRef?: string;
	mobile?: boolean;
	onClose: () => void;
}) {
	const [name, setName] = useState(`${agent.name}-fork`);
	const [harness, setHarness] = useState(agent.harness);
	const [branch, setBranch] = useState("");
	const [forkRef, setForkRef] = useState(initialRef ?? "");
	const [worktree, setWorktree] = useState(true);
	const [copyEnv, setCopyEnv] = useState(true);
	const [prompt, setPrompt] = useState("");
	const [submitting, setSubmitting] = useState(false);
	const [error, setError] = useState<string | null>(null);

	useEffect(() => {
		setForkRef(initialRef ?? "");
		if (initialRef) setWorktree(true);
	}, [initialRef]);

	async function onSubmit(e: React.FormEvent) {
		e.preventDefault();
		if (submitting) return;
		setSubmitting(true);
		setError(null);
		const ref = forkRef.trim();
		const useWorktree = ref ? true : worktree;
		try {
			const res = await controlApi.forkAgent(agent.id, {
				...(name.trim() ? { name: name.trim() } : {}),
				...(harness ? { harness } : {}),
				...(branch.trim() ? { branch: branch.trim() } : {}),
				...(ref ? { ref } : {}),
				worktree: useWorktree,
				...(useWorktree ? { copyEnv } : {}),
				...(prompt.trim() ? { prompt: prompt.trim() } : {}),
			});
			showToast(`Forked ${name.trim() || agent.name}`);
			void refreshAll();
			onClose();
			if (res.agentId) navigate({ view: "agent", id: res.agentId });
		} catch (err) {
			if (err instanceof ProveCancelled) return;
			setError(errorText(err, "Could not fork agent."));
		} finally {
			setSubmitting(false);
		}
	}

	return (
		<form
			className={`ctrl-form${mobile ? " ctrl-mobile" : ""}`}
			onSubmit={(e) => void onSubmit(e)}
		>
			<p className="ctrl-muted">
				Start a new session from <strong>{agent.name}</strong> with its own
				workspace or branch.
			</p>
			{forkRef && (
				<div className="ctrl-ref-pill">
					<BookmarkIcon className="size-3.5" aria-hidden="true" />
					<span>
						From checkpoint <code>{forkRef}</code>
					</span>
					<button
						type="button"
						className="ctrl-ref-clear"
						aria-label="Clear checkpoint reference"
						title="Clear checkpoint reference"
						onClick={() => setForkRef("")}
					>
						<XIcon className="size-3" aria-hidden="true" />
					</button>
				</div>
			)}
			<div className="ctrl-field-row">
				<label className="ctrl-field">
					<span className="ctrl-label">Agent name</span>
					<input
						type="text"
						className="ctrl-input"
						value={name}
						onChange={(e) => setName(e.currentTarget.value)}
						placeholder={`${agent.name}-fork`}
						maxLength={80}
					/>
				</label>
				<label className="ctrl-field">
					<span className="ctrl-label">Harness</span>
					<select
						className="ctrl-select"
						value={harness}
						onChange={(e) => setHarness(e.currentTarget.value)}
					>
						{launchable.map((h) => (
							<option key={h.id} value={h.id}>
								{h.label}
							</option>
						))}
						{!launchable.some((h) => h.id === harness) && (
							<option value={harness}>{harness}</option>
						)}
					</select>
				</label>
			</div>
			<label className="ctrl-field">
				<span className="ctrl-label">Branch (optional)</span>
				<input
					type="text"
					className="ctrl-input is-mono"
					value={branch}
					onChange={(e) => setBranch(e.currentTarget.value)}
					placeholder="Auto-named worktree branch"
					autoCapitalize="none"
					spellCheck={false}
				/>
			</label>
			<label className="ctrl-toggle-row">
				<span className="ctrl-toggle-text">
					<span className="ctrl-toggle-title">Create new worktree</span>
					<span className="ctrl-toggle-sub">
						Isolate file changes in a sibling git worktree
					</span>
				</span>
				<input
					type="checkbox"
					role="switch"
					aria-checked={forkRef ? true : worktree}
					className="d-switch"
					checked={forkRef ? true : worktree}
					disabled={Boolean(forkRef)}
					onChange={(e) => setWorktree(e.currentTarget.checked)}
				/>
			</label>
			{(forkRef || worktree) && (
				<label className="ctrl-toggle-row">
					<span className="ctrl-toggle-text">
						<span className="ctrl-toggle-title">Copy .env files</span>
						<span className="ctrl-toggle-sub">
							Bring local environment files into the new worktree
						</span>
					</span>
					<input
						type="checkbox"
						role="switch"
						aria-checked={copyEnv}
						className="d-switch"
						checked={copyEnv}
						onChange={(e) => setCopyEnv(e.currentTarget.checked)}
					/>
				</label>
			)}
			<label className="ctrl-field">
				<span className="ctrl-label">Initial prompt (optional)</span>
				<textarea
					className="ctrl-textarea"
					value={prompt}
					onChange={(e) => setPrompt(e.currentTarget.value)}
					placeholder="What should the forked agent focus on?"
				/>
			</label>
			{error && (
				<p className="ctrl-alert" role="alert">
					{error}
				</p>
			)}
			<div className="ctrl-actions">
				<button
					type="button"
					className="ctrl-btn"
					disabled={submitting}
					onClick={onClose}
				>
					Cancel
				</button>
				<button
					type="submit"
					className="ctrl-btn is-primary"
					disabled={submitting}
				>
					{submitting ? (
						<>
							<Loader2Icon
								className="size-3.5 animate-spin"
								aria-hidden="true"
							/>
							Forking…
						</>
					) : (
						<>
							<GitForkIcon className="size-3.5" aria-hidden="true" />
							Fork agent
						</>
					)}
				</button>
			</div>
		</form>
	);
}
