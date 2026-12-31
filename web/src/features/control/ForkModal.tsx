import { BookmarkIcon, GitForkIcon, XIcon } from "lucide-react";
import { useEffect, useId, useState } from "react";
import { launchable } from "../../../../src/harness-catalog/catalog.ts";
import { ProveCancelled } from "../../api/client.ts";
import type { AgentRow } from "../../api/types.ts";
import { apiErrorText, Select } from "../../ds/index.ts";
import { harnessName } from "../../ds/ui/agent-avatar.tsx";
import { Btn } from "../../ds/ui/kit.tsx";
import { navigate } from "../../lib/router.ts";
import { refreshAll, showToast } from "../../lib/store.ts";
import { controlApi } from "./api.ts";
import { BusyButton, CTRL_FIELD_ROW, SwitchRow } from "./shared.tsx";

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
	const harnessId = useId();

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
				// Without `base` the server takes the branch of the agent, and it
				// refuses a branch when there is no new worktree.
				...(!useWorktree
					? { base: "" }
					: branch.trim()
						? { branch: branch.trim() }
						: {}),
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
			setError(apiErrorText(err, "fork the agent"));
		} finally {
			setSubmitting(false);
		}
	}

	return (
		<form
			className={`ds-stack gap-3${mobile ? " ctrl-mobile" : ""}`}
			onSubmit={(e) => void onSubmit(e)}
		>
			<p className="ds-muted m-0">
				Start a new session from <strong>{agent.name}</strong> with its own
				workspace or branch.
			</p>
			{forkRef && (
				<div className="flex items-center gap-2 px-3 py-2 rounded-[var(--ds-radius-md)] bg-[var(--ds-primary-soft)] border border-border text-foreground text-[length:var(--ds-text-secondary)] min-w-0 [&_code]:font-mono [&_code]:font-semibold">
					<BookmarkIcon className="size-3.5 flex-none" aria-hidden="true" />
					<span className="min-w-0 [overflow-wrap:anywhere]">
						From checkpoint <code>{forkRef}</code>
					</span>
					<Btn
						cls="ctrl-ref-clear ml-auto inline-flex items-center justify-center min-w-[28px] min-h-[28px] p-0 border-0 rounded-[var(--ds-radius-sm)] bg-transparent text-[var(--ds-text-2)] cursor-pointer hover:bg-accent hover:text-foreground"
						aria-label="Clear checkpoint reference"
						title="Clear checkpoint reference"
						onClick={() => setForkRef("")}
					>
						<XIcon className="size-3" aria-hidden="true" />
					</Btn>
				</div>
			)}
			<div className={CTRL_FIELD_ROW}>
				<label className="ds-field">
					Agent name
					<input
						type="text"
						className="ds-input"
						value={name}
						onChange={(e) => setName(e.currentTarget.value)}
						placeholder={`${agent.name}-fork`}
						maxLength={80}
					/>
				</label>
				<label className="ds-field" htmlFor={harnessId}>
					Harness
					<Select
						id={harnessId}
						wrapClassName="w-full"
						value={harness}
						onChange={(e) => setHarness(e.currentTarget.value)}
					>
						{launchable.map((h) => (
							<option key={h.id} value={h.id}>
								{harnessName(h.id)}
							</option>
						))}
						{!launchable.some((h) => h.id === harness) && (
							<option value={harness}>{harnessName(harness)}</option>
						)}
					</Select>
				</label>
			</div>
			{(forkRef || worktree) && (
				<label className="ds-field">
					Branch (optional)
					<input
						type="text"
						className="ds-input font-mono text-[length:var(--ds-text-code)]"
						value={branch}
						onChange={(e) => setBranch(e.currentTarget.value)}
						placeholder="Auto-named worktree branch"
						autoCapitalize="none"
						spellCheck={false}
					/>
				</label>
			)}
			<SwitchRow
				title="Create new worktree"
				sub="Isolate file changes in a sibling git worktree"
				checked={forkRef ? true : worktree}
				disabled={Boolean(forkRef)}
				onChange={setWorktree}
			/>
			{(forkRef || worktree) && (
				<SwitchRow
					title="Copy .env files"
					sub="Bring local environment files into the new worktree"
					checked={copyEnv}
					onChange={setCopyEnv}
				/>
			)}
			<label className="ds-field">
				Initial prompt (optional)
				<textarea
					className="ds-input min-h-[76px] resize-y"
					value={prompt}
					onChange={(e) => setPrompt(e.currentTarget.value)}
					placeholder="What should the forked agent focus on?"
				/>
			</label>
			{error && (
				<p className="ds-alert" role="alert">
					{error}
				</p>
			)}
			<div className="ds-row justify-end flex-wrap pt-1">
				<Btn cls="ds-btn" disabled={submitting} onClick={onClose}>
					Cancel
				</Btn>
				<BusyButton
					type="submit"
					className="ds-btn is-primary"
					busy={submitting}
					busyLabel="Forking…"
					icon={<GitForkIcon className="size-3.5" aria-hidden="true" />}
					label="Fork agent"
				/>
			</div>
		</form>
	);
}
