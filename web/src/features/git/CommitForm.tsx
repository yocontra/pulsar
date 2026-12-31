import { GitBranchIcon, SparklesIcon, TriangleAlertIcon } from "lucide-react";
import { useEffect, useId, useMemo, useRef, useState } from "react";
import { post } from "../../api/client.ts";
import type {
	AgentRow,
	ChangedFile,
	GitStatus,
	GitSuggestResult,
} from "../../api/types.ts";
import { useChanges } from "../../changes/data.ts";
import { ErrorState } from "../../ds/index.ts";
import { ContentSkeleton } from "../../ds/ui/ContentSkeleton.tsx";
import { branchFrom, draftMessage } from "./model.ts";
import { GitStat, MOBILE_FOOT_CLS } from "./PrCard.tsx";
import type { CommitChoice } from "./run.ts";

const LETTER: Record<ChangedFile["status"], string> = {
	modified: "M",
	added: "A",
	deleted: "D",
	renamed: "R",
	copied: "C",
	typechange: "T",
	conflicted: "!",
	untracked: "?",
};
const STATUS_WORD: Record<ChangedFile["status"], string> = {
	modified: "Modified",
	added: "Added",
	deleted: "Deleted",
	renamed: "Renamed",
	copied: "Copied",
	typechange: "Type changed",
	conflicted: "Conflicted",
	untracked: "Untracked",
};
const LETTER_CLS: Record<ChangedFile["status"], string> = {
	added: "text-(--ds-success-text)",
	untracked: "text-(--ds-success-text)",
	deleted: "text-(--ds-danger-text)",
	conflicted: "text-(--ds-danger-text)",
	modified: "text-(--ds-busy-text)",
	renamed: "text-(--ds-busy-text)",
	copied: "text-(--ds-busy-text)",
	typechange: "text-(--ds-busy-text)",
};
const FILE_ROW_CLS =
	"g-file-row flex items-center gap-2 min-w-0 min-h-[26px] px-1.5 rounded-md hover:bg-accent";

function FileCells({ f, on }: { f: ChangedFile; on: boolean }) {
	const slash = f.path.lastIndexOf("/");
	return (
		<>
			<span
				className={`w-3.5 flex-none font-mono text-[length:var(--ds-text-caption)] font-bold text-center ${LETTER_CLS[f.status]}`}
				role="img"
				aria-label={STATUS_WORD[f.status]}
				title={STATUS_WORD[f.status]}
			>
				{LETTER[f.status]}
			</span>
			<span
				className={`g-path flex-1 min-w-0 ds-ellipsis font-mono text-[length:var(--ds-text-caption)]${on ? "" : " text-muted-foreground line-through"}`}
				title={f.path}
			>
				{slash >= 0 && (
					<span className="text-[var(--ds-text-3)]">
						{f.path.slice(0, slash + 1)}
					</span>
				)}
				{f.path.slice(slash + 1)}
			</span>
			{on ? (
				<span className="g-stat">
					{f.added != null && <span className="g-add">+{f.added}</span>}
					{f.removed != null && <span className="g-del">−{f.removed}</span>}
				</span>
			) : (
				<span className="flex-none text-[length:var(--ds-text-caption)] text-[var(--ds-text-3)]">
					Excluded
				</span>
			)}
		</>
	);
}

function SelectAll({
	all,
	some,
	onChange,
}: {
	all: boolean;
	some: boolean;
	onChange: (on: boolean) => void;
}) {
	const ref = useRef<HTMLInputElement>(null);
	useEffect(() => {
		if (ref.current) ref.current.indeterminate = some && !all;
	}, [all, some]);
	return (
		<input
			ref={ref}
			type="checkbox"
			aria-label="Select all files"
			checked={all}
			onChange={(e) => onChange(e.currentTarget.checked)}
		/>
	);
}

export function CommitForm({
	agent,
	status,
	mobile,
	onCommit,
	onCancel,
}: {
	agent: AgentRow;
	status: GitStatus;
	mobile: boolean;
	onCommit: (c: CommitChoice) => void;
	onCancel: () => void;
}) {
	const changesQuery = useChanges(agent.id, "worktree");
	const changes = changesQuery.data;
	const files = changes?.available ? changes.files : [];
	const total = changes?.truncated ? changes.total : files.length;
	const [excluded, setExcluded] = useState<Set<string>>(() => new Set());
	const [editing, setEditing] = useState(false);
	const [message, setMessage] = useState("");
	const detached = !status.branch;
	const [branchMode, setBranchMode] = useState(detached);
	const [branch, setBranch] = useState("");
	const [askDefault, setAskDefault] = useState(false);
	const [suggesting, setSuggesting] = useState(false);
	const [suggestSource, setSuggestSource] = useState<
		"llm" | "heuristic" | null
	>(null);
	const draftInput = useRef("");
	const branchInput = useRef<HTMLInputElement>(null);

	const chosen = useMemo(
		() => files.filter((f) => !excluded.has(f.path)),
		[files, excluded],
	);
	draftInput.current = JSON.stringify([
		agent.id,
		message,
		chosen.map((f) => f.path),
	]);
	const added = chosen.reduce((n, f) => n + (f.added ?? 0), 0);
	const removed = chosen.reduce((n, f) => n + (f.removed ?? 0), 0);
	const missing = !chosen.length
		? "Pick at least one file."
		: !message.trim()
			? "Write a commit message."
			: null;
	const why =
		missing ?? (branchMode && !branch.trim() ? "Name the new branch." : null);
	const whyId = useId();
	const choice = (over: Partial<CommitChoice> = {}): CommitChoice => ({
		files: chosen.map((f) => f.path),
		message: message.trim(),
		...over,
	});

	async function suggestMessage() {
		if (!chosen.length || suggesting) return;
		const input = draftInput.current;
		setSuggesting(true);
		setSuggestSource(null);
		try {
			const res = await post<GitSuggestResult>(
				`/agents/${encodeURIComponent(agent.id)}/git/suggest`,
				{ kind: "commit", files: chosen.map((f) => f.path) },
			);
			if (draftInput.current !== input) return;
			setMessage(res.message || draftMessage(chosen));
			setSuggestSource(res.source);
		} catch {
			if (draftInput.current !== input) return;
			setMessage(draftMessage(chosen));
			setSuggestSource("heuristic");
		} finally {
			setSuggesting(false);
		}
	}

	const commitHere = () =>
		!missing
			? status.onDefault
				? setAskDefault(true)
				: onCommit(choice())
			: undefined;
	const commitNew = () => {
		if (missing) return;
		if (!branchMode) {
			setBranchMode(true);
			setBranch(branchFrom(message, agent.name));
			return void setTimeout(() => branchInput.current?.select(), 0);
		}
		if (branch.trim()) onCommit(choice({ newBranch: branch.trim() }));
	};
	const btn = (kind: "primary" | "plain" | "ghost") =>
		mobile
			? kind === "primary"
				? "m-btn"
				: kind === "plain"
					? "m-btn tinted"
					: "m-btn gray"
			: kind === "primary"
				? "ds-btn is-primary"
				: kind === "plain"
					? "ds-btn"
					: "ds-btn is-ghost";
	const toggle = (path: string, on: boolean) =>
		setExcluded((s) => {
			const n = new Set(s);
			if (on) n.delete(path);
			else n.add(path);
			return n;
		});

	const rootCls = `g-commit grid gap-2.5 min-w-0 text-[length:var(--ds-text-secondary)]${mobile ? " mobile" : ""}`;
	const footCls = mobile ? MOBILE_FOOT_CLS : "d-pop-foot";
	if (askDefault)
		return (
			<div className={rootCls}>
				<div
					className="flex gap-2.5 p-3 rounded-[var(--ds-radius-md)] bg-[var(--ds-surface-2)] text-[var(--ds-text)]"
					role="alert"
				>
					<TriangleAlertIcon
						className="size-[18px] flex-none text-[var(--ds-text-2)]"
						aria-hidden="true"
					/>
					<div className="min-w-0 [overflow-wrap:anywhere]">
						<strong>Run on the default branch?</strong>
						<p className="mt-1 mb-0 text-[var(--ds-text-2)]">
							This commits straight to {status.branch}. A new branch keeps it
							apart until a PR.
						</p>
					</div>
				</div>
				<div className={footCls}>
					<button
						type="button"
						className={btn("ghost")}
						onClick={() => setAskDefault(false)}
					>
						Back
					</button>
					<button
						type="button"
						className={btn("plain")}
						onClick={() => {
							setAskDefault(false);
							commitNew();
						}}
					>
						Commit on new branch
					</button>
					<button
						type="button"
						className={btn("primary")}
						onClick={() => onCommit(choice({ confirmDefault: true }))}
					>
						Commit to {status.branch}
					</button>
				</div>
			</div>
		);

	return (
		<div className={rootCls}>
			<div className="flex flex-wrap items-center gap-2 min-w-0 px-2.5 py-2 rounded-[var(--ds-radius-md)] bg-[var(--ds-surface-2)]">
				<GitBranchIcon
					className="size-[15px] flex-none text-[var(--ds-text-3)]"
					aria-hidden="true"
				/>
				<span
					className="g-branch flex-1 min-w-0 font-mono text-[length:var(--ds-text-footnote)] ds-ellipsis"
					title={detached ? undefined : (status.branch ?? undefined)}
				>
					{detached ? "Detached HEAD" : status.branch}
				</span>
				{status.onDefault && (
					<span className="ds-pill g-chip warn flex-none">Default branch</span>
				)}
				{detached && (
					<span className="ds-pill g-chip warn flex-none">
						Commit on a new branch
					</span>
				)}
			</div>
			{branchMode && (
				<label className="ds-field">
					<span>New branch</span>
					<input
						ref={branchInput}
						className={mobile ? "g-input" : "d-input font-mono"}
						value={branch}
						placeholder="pulsar/my-change"
						onChange={(e) => setBranch(e.currentTarget.value)}
						autoCapitalize="off"
						autoCorrect="off"
						spellCheck={false}
					/>
				</label>
			)}
			<div className="flex items-center gap-2">
				{editing && (
					<SelectAll
						all={excluded.size === 0}
						some={chosen.length > 0}
						onChange={(on) =>
							setExcluded(on ? new Set() : new Set(files.map((f) => f.path)))
						}
					/>
				)}
				<span className="g-files-title flex-1 min-w-0 font-semibold text-[length:var(--ds-text-caption)] text-(--ds-text-2)">
					{chosen.length === total
						? `${total} ${total === 1 ? "file" : "files"}`
						: `${chosen.length} of ${total} files`}
				</span>
				<GitStat added={added} removed={removed} />
				<button
					type="button"
					className={mobile ? "g-link" : "ds-btn is-ghost is-sm"}
					aria-pressed={editing}
					onClick={() => setEditing((e) => !e)}
				>
					{editing ? "Done" : "Edit"}
				</button>
			</div>
			{total > files.length && (
				<p className="m-0 text-[length:var(--ds-text-caption)] text-[var(--ds-text-2)]">
					Too many changes to list. Only the files in this list are committed.
				</p>
			)}
			<ul
				className="g-files h-[176px] m-0 p-1 overflow-y-auto list-none border border-border rounded-[var(--ds-radius-md)] bg-muted"
				aria-label="Files"
			>
				{!changes && changesQuery.isError && (
					<li>
						<ErrorState
							inline
							what="load the changed files"
							error={changesQuery.error}
							onRetry={() => changesQuery.refetch()}
						/>
					</li>
				)}
				{changes && !files.length && (
					<li className="px-1.5 py-2 text-[var(--ds-text-3)]">
						{changes.available
							? "No changed files."
							: "The changed files are not available."}
					</li>
				)}
				{!changes && !changesQuery.isError && (
					<li>
						<ContentSkeleton
							label="Loading files"
							layout="rows"
							rowClass={FILE_ROW_CLS}
						/>
					</li>
				)}
				{files.map((f) => {
					const on = !excluded.has(f.path);
					return (
						<li key={f.path} className={`g-file${on ? "" : " excluded"}`}>
							{editing ? (
								<label className={FILE_ROW_CLS}>
									<input
										type="checkbox"
										checked={on}
										aria-label={f.path}
										onChange={(e) => toggle(f.path, e.currentTarget.checked)}
									/>
									<FileCells f={f} on={on} />
								</label>
							) : (
								<div className={FILE_ROW_CLS}>
									<FileCells f={f} on={on} />
								</div>
							)}
						</li>
					);
				})}
			</ul>
			<div className="flex flex-wrap items-center gap-x-2 min-w-0">
				<label
					className="flex-1 font-semibold text-[length:var(--ds-text-caption)] text-(--ds-text-2)"
					htmlFor={`g-msg-${mobile ? "m" : "d"}`}
				>
					Commit message
				</label>
				{suggestSource === "llm" && (
					<span
						className="ds-pill g-chip"
						title="Drafted by your selected harness"
					>
						AI
					</span>
				)}
				<button
					type="button"
					className={mobile ? "g-link" : "ds-btn is-ghost is-sm"}
					disabled={!chosen.length || suggesting}
					onClick={() => void suggestMessage()}
				>
					<SparklesIcon aria-hidden="true" />
					{suggesting ? "Drafting…" : "Draft from changes"}
				</button>
			</div>
			<textarea
				id={`g-msg-${mobile ? "m" : "d"}`}
				className={mobile ? "g-textarea" : "d-input g-textarea"}
				placeholder="Describe your changes…"
				value={message}
				rows={mobile ? 4 : 5}
				onChange={(e) => {
					setSuggestSource(null);
					setMessage(e.currentTarget.value);
				}}
				onKeyDown={(e) => {
					if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) {
						e.preventDefault();
						if (branchMode) commitNew();
						else commitHere();
					}
				}}
			/>
			<div className={footCls}>
				<button type="button" className={btn("ghost")} onClick={onCancel}>
					Cancel
				</button>
				<button
					type="button"
					className={btn(branchMode ? "primary" : "plain")}
					disabled={!!missing || (branchMode && !branch.trim())}
					aria-describedby={why ? whyId : undefined}
					onClick={commitNew}
				>
					Commit on new branch
				</button>
				{!branchMode && (
					<button
						type="button"
						className={btn("primary")}
						disabled={!!missing}
						aria-describedby={why ? whyId : undefined}
						onClick={commitHere}
					>
						Commit
					</button>
				)}
			</div>
			{why && (
				<p
					id={whyId}
					className={`m-0 text-[length:var(--ds-text-caption)] text-[var(--ds-text-3)] ${mobile ? "text-center" : "text-right"}`}
				>
					{why}
				</p>
			)}
		</div>
	);
}
