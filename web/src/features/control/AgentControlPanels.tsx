import {
	ArrowUpRightIcon,
	BookmarkIcon,
	CheckIcon,
	ChevronRightIcon,
	EyeIcon,
	GitForkIcon,
	Loader2Icon,
	PlusIcon,
	SquarePenIcon,
	TerminalIcon,
	Undo2Icon,
	UsersIcon,
	XIcon,
} from "lucide-react";
import { useEffect, useState } from "react";
import { launchable } from "../../../../src/harnesses/catalog.ts";
import {
	ApiError,
	api,
	ProveCancelled,
	request,
	withSession,
} from "../../api/client.ts";
import type {
	AgentControlPolicy,
	AgentProfile,
	AgentRow,
	ManageAgentResult,
	RepoScript,
	ScriptRunResult,
	TurnCheckpoint,
} from "../../api/types.ts";
import { Layer } from "../../components/desktop/Layer.tsx";
import { AgentAvatar } from "../../ds/index.ts";
import { ago, fullDate } from "../../lib/format.ts";
import { navigate } from "../../lib/router.ts";
import { observer, signal } from "../../lib/signals.ts";
import { can, filter, hello, refreshAll, showToast } from "../../lib/store.ts";
import { IonItem } from "../../mobile/ionic.ts";
import { SheetShell } from "../../mobile/ui/SheetShell.tsx";

const enc = encodeURIComponent;
const controlApi = {
	listProfiles: (signal?: AbortSignal) =>
		request<{ items: AgentProfile[] }>("/profiles", { signal }),
	saveProfile: (profile: {
		id?: string;
		name: string;
		harness?: string | null;
		model?: string | null;
		effort?: string | null;
		mode?: string | null;
		worktree?: boolean;
		copyEnv?: boolean;
		tags?: string[];
		promptPrefix?: string | null;
		setupCmd?: string | null;
	}) =>
		profile.id
			? request<{ profile: AgentProfile }>(`/profiles/${enc(profile.id)}`, {
					method: "PATCH",
					body: profile,
				})
			: request<{ profile: AgentProfile }>("/profiles", {
					method: "POST",
					body: profile,
				}),
	deleteProfile: (id: string) =>
		request<{ ok: boolean }>(`/profiles/${enc(id)}`, { method: "DELETE" }),
	getControlPolicy: (signal?: AbortSignal) =>
		request<{ policy: AgentControlPolicy }>("/settings/control-policy", {
			signal,
		}),
	setControlPolicy: (policy: AgentControlPolicy) =>
		withSession(
			() =>
				request<{ policy: AgentControlPolicy }>("/settings/control-policy", {
					method: "PUT",
					body: { policy },
				}),
			"control",
		),
	agentScripts: (agentId: string, signal?: AbortSignal) =>
		request<{ scripts: RepoScript[] }>(`/agents/${enc(agentId)}/scripts`, {
			signal,
		}),
	runAgentScript: (agentId: string, scriptId: string) =>
		api.acting<ScriptRunResult>(
			"scripts.run",
			{ agent: agentId },
			{ scriptId },
			(assertion) =>
				request<ScriptRunResult>(`/agents/${enc(agentId)}/scripts/run`, {
					method: "POST",
					body:
						assertion === undefined ? { scriptId } : { scriptId, assertion },
				}),
			"act",
		),
	forkAgent: (
		agentId: string,
		params: {
			worktree?: boolean;
			copyEnv?: boolean;
			branch?: string;
			base?: string;
			harness?: string;
			model?: string;
			effort?: string;
			profile?: string;
			prompt?: string;
			name?: string;
			ref?: string;
		},
	) =>
		api.acting<ManageAgentResult>(
			"agents.fork",
			{ agent: agentId },
			params,
			(assertion) =>
				request<ManageAgentResult>(`/agents/${enc(agentId)}/fork`, {
					method: "POST",
					body: assertion === undefined ? params : { ...params, assertion },
				}),
			"act",
		),
	agentCheckpoints: (agentId: string, signal?: AbortSignal) =>
		request<{ agentId: string; items: TurnCheckpoint[] }>(
			`/agents/${enc(agentId)}/checkpoints`,
			{ signal },
		),
	createCheckpoint: (agentId: string, label?: string) => {
		const params = label?.trim() ? { label: label.trim() } : {};
		return api.acting<ManageAgentResult>(
			"checkpoints.create",
			{ agent: agentId },
			params,
			(assertion) =>
				request<ManageAgentResult>(`/agents/${enc(agentId)}/checkpoints`, {
					method: "POST",
					body: assertion === undefined ? params : { ...params, assertion },
				}),
			"act",
		);
	},
	restoreCheckpoint: (agentId: string, cpId: string) =>
		api.acting<ManageAgentResult>(
			"checkpoints.restore",
			{ agent: agentId },
			{ ref: cpId },
			(assertion) =>
				request<ManageAgentResult>(
					`/agents/${enc(agentId)}/checkpoints/${enc(cpId)}/restore`,
					{
						method: "POST",
						body: assertion === undefined ? {} : { assertion },
					},
				),
			"act",
		),
	archiveAgent: (agentId: string) =>
		api.acting<ManageAgentResult>(
			"agents.archive",
			{ agent: agentId },
			{ unarchive: false },
			(assertion) =>
				request<ManageAgentResult>(`/agents/${enc(agentId)}/archive`, {
					method: "POST",
					body: assertion === undefined ? {} : { assertion },
				}),
			"control",
		),
	unarchiveAgent: (agentId: string) =>
		api.acting<ManageAgentResult>(
			"agents.archive",
			{ agent: agentId },
			{ unarchive: true },
			(assertion) =>
				request<ManageAgentResult>(`/agents/${enc(agentId)}/unarchive`, {
					method: "POST",
					body: assertion === undefined ? {} : { assertion },
				}),
			"control",
		),
};

export interface AgentControlPanelsProps {
	agent: AgentRow;
	mode: "scripts" | "fork" | "checkpoints";
	initialForkRef?: string;
	mobile?: boolean;
	onClose: () => void;
}

function errorText(err: unknown, fallback: string): string {
	if (err instanceof ApiError) return err.message;
	if (err instanceof Error && err.message) return err.message;
	return fallback;
}

function ScriptsBody({ agent, mobile }: { agent: AgentRow; mobile?: boolean }) {
	const [scripts, setScripts] = useState<RepoScript[] | null>(null);
	const [loading, setLoading] = useState(true);
	const [loadError, setLoadError] = useState<string | null>(null);
	const [runningId, setRunningId] = useState<string | null>(null);
	const [results, setResults] = useState<Record<string, ScriptRunResult>>({});
	const [runErrors, setRunErrors] = useState<Record<string, string>>({});

	const load = (signal?: AbortSignal) => {
		setLoading(true);
		setLoadError(null);
		controlApi
			.agentScripts(agent.id, signal)
			.then((res) => {
				if (signal?.aborted) return;
				setScripts(res.scripts);
			})
			.catch((err) => {
				if (signal?.aborted) return;
				setLoadError(errorText(err, "Could not load repository scripts."));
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

	async function runScript(script: RepoScript) {
		if (runningId) return;
		setRunningId(script.id);
		setRunErrors((prev) => {
			const next = { ...prev };
			delete next[script.id];
			return next;
		});
		try {
			const res = await controlApi.runAgentScript(agent.id, script.id);
			setResults((prev) => ({ ...prev, [script.id]: res }));
		} catch (err) {
			if (err instanceof ProveCancelled) return;
			setRunErrors((prev) => ({
				...prev,
				[script.id]: errorText(err, "Script execution failed."),
			}));
		} finally {
			setRunningId(null);
		}
	}

	return (
		<div className={`ctrl-body${mobile ? " ctrl-mobile" : ""}`}>
			<p className="ctrl-muted">
				Detected scripts in{" "}
				<code>{agent.project ?? agent.cwd ?? "workspace"}</code>. Running a
				script requires passkey confirmation.
			</p>
			{loading ? (
				<p className="ctrl-muted" role="status">
					Loading scripts…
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
			) : !scripts || scripts.length === 0 ? (
				<p className="ctrl-empty">
					No scripts detected in package.json, Makefile, or justfile.
				</p>
			) : (
				<ul className="ctrl-scripts-list">
					{scripts.map((s) => {
						const running = runningId === s.id;
						const result = results[s.id];
						const runErr = runErrors[s.id];
						return (
							<li key={s.id} className="ctrl-script-card">
								<div className="ctrl-script-top">
									<div className="ctrl-script-info">
										<div className="ctrl-script-title">
											<span>{s.name}</span>
											<span className="ctrl-badge">{s.runner}</span>
											<span className="ctrl-badge">{s.source}</span>
										</div>
									</div>
									<button
										type="button"
										className="ctrl-btn is-primary is-sm"
										disabled={runningId !== null}
										onClick={() => void runScript(s)}
									>
										{running ? (
											<>
												<Loader2Icon
													className="size-3.5 animate-spin"
													aria-hidden="true"
												/>
												Running…
											</>
										) : (
											<>
												<ChevronRightIcon
													className="size-3.5"
													aria-hidden="true"
												/>
												Run
											</>
										)}
									</button>
								</div>
								<pre className="ctrl-cmd">
									<code>{s.command}</code>
								</pre>
								{runErr && (
									<p className="ctrl-alert" role="alert">
										{runErr}
									</p>
								)}
								{result && (
									<div className="ctrl-run-box">
										<div className="ctrl-run-meta">
											<span
												className={`ctrl-badge ${result.ok ? "is-ok" : "is-fail"}`}
											>
												{result.ok ? (
													<CheckIcon className="size-3" aria-hidden="true" />
												) : (
													<XIcon className="size-3" aria-hidden="true" />
												)}
												{result.exitCode === null
													? result.ok
														? "Finished"
														: "Failed"
													: `Exit ${result.exitCode}`}
											</span>
											<span>{result.durationMs}ms</span>
										</div>
										{result.stdout && (
											<pre className="ctrl-output">{result.stdout}</pre>
										)}
										{result.stderr && (
											<pre className="ctrl-output ctrl-output-err">
												{result.stderr}
											</pre>
										)}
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

function CheckpointsBody({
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

function ForkBody({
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

function RoomConsultStrip({
	agent,
	mobile,
	onClose,
}: {
	agent: AgentRow;
	mobile?: boolean;
	onClose: () => void;
}) {
	const [mode, setMode] = useState<"advisor" | "committee" | null>(null);
	const [text, setText] = useState("");
	const [submitting, setSubmitting] = useState(false);
	const [error, setError] = useState<string | null>(null);

	if (!can("rooms")) return null;

	async function onSubmit(e: React.FormEvent) {
		e.preventDefault();
		if (!mode || submitting) return;
		const prompt = text.trim();
		if (!prompt) {
			setError(
				mode === "advisor"
					? "Advisor question is required."
					: "Committee topic is required.",
			);
			return;
		}
		setSubmitting(true);
		setError(null);
		try {
			const res =
				mode === "advisor"
					? await api.startAdvisor({
							question: prompt,
							targetAgentId: agent.id,
						})
					: await api.startCommittee({
							topic: `${prompt} (context: ${agent.name})`,
						});
			showToast(
				mode === "advisor"
					? `Opened advisor room:${res.room.slug}`
					: `Started committee room:${res.room.slug}`,
			);
			onClose();
			navigate({ view: "page", name: "rooms", arg: res.room.slug });
		} catch (err) {
			setError(errorText(err, "Could not start room."));
		} finally {
			setSubmitting(false);
		}
	}

	return (
		<div className={`ctrl-room-strip${mobile ? " ctrl-mobile" : ""}`}>
			<div className="ctrl-room-strip-head">
				<span className="ctrl-label">Second opinion &amp; debate</span>
				<div className="ctrl-room-strip-btns">
					<button
						type="button"
						className={`ctrl-btn is-sm${mode === "advisor" ? " is-primary" : ""}`}
						title="Ask a contrasting harness advisor for a read-only second opinion"
						onClick={() => {
							setError(null);
							setMode((m) => (m === "advisor" ? null : "advisor"));
						}}
					>
						<EyeIcon className="size-3.5" aria-hidden="true" />
						<span>Ask Read-Only Advisor</span>
					</button>
					<button
						type="button"
						className={`ctrl-btn is-sm${mode === "committee" ? " is-primary" : ""}`}
						title="Start a read-only multi-harness committee debate"
						onClick={() => {
							setError(null);
							setMode((m) => (m === "committee" ? null : "committee"));
						}}
					>
						<UsersIcon className="size-3.5" aria-hidden="true" />
						<span>Start Committee Debate</span>
					</button>
				</div>
			</div>
			{mode && (
				<form className="ctrl-form" onSubmit={(e) => void onSubmit(e)}>
					<textarea
						className="ctrl-textarea"
						aria-label={
							mode === "advisor" ? "Advisor question" : "Committee topic"
						}
						placeholder={
							mode === "advisor"
								? `Ask a contrasting harness to review ${agent.name}'s work…`
								: `Debate a technical decision around ${agent.name}…`
						}
						value={text}
						onChange={(e) => setText(e.currentTarget.value)}
						disabled={submitting}
					/>
					{error && (
						<p className="ctrl-alert" role="alert">
							{error}
						</p>
					)}
					<div className="ctrl-actions">
						<button
							type="button"
							className="ctrl-btn is-sm"
							title="Cancel"
							disabled={submitting}
							onClick={() => setMode(null)}
						>
							Cancel
						</button>
						<button
							type="submit"
							className="ctrl-btn is-sm is-primary"
							title={
								mode === "advisor"
									? "Open read-only advisor room"
									: "Open committee debate room"
							}
							disabled={submitting || !text.trim()}
						>
							{submitting
								? "Opening…"
								: mode === "advisor"
									? "Ask advisor"
									: "Start committee"}
						</button>
					</div>
				</form>
			)}
		</div>
	);
}

export default function AgentControlPanels({
	agent,
	mode,
	initialForkRef,
	mobile = false,
	onClose,
}: AgentControlPanelsProps) {
	const [activeMode, setActiveMode] = useState(mode);
	const [forkRef, setForkRef] = useState<string | undefined>(initialForkRef);

	useEffect(() => {
		setActiveMode(mode);
	}, [mode]);

	useEffect(() => {
		setForkRef(initialForkRef);
	}, [initialForkRef]);

	const title =
		activeMode === "scripts"
			? `Scripts · ${agent.name}`
			: activeMode === "checkpoints"
				? `Checkpoints · ${agent.name}`
				: `Fork · ${agent.name}`;
	const body =
		activeMode === "scripts" ? (
			<ScriptsBody agent={agent} mobile={mobile} />
		) : activeMode === "checkpoints" ? (
			<CheckpointsBody
				agent={agent}
				mobile={mobile}
				onForkFrom={(cpId) => {
					setForkRef(cpId);
					setActiveMode("fork");
				}}
			/>
		) : (
			<ForkBody
				agent={agent}
				initialRef={forkRef}
				mobile={mobile}
				onClose={onClose}
			/>
		);

	if (mobile) {
		return (
			<SheetShell
				open
				onClose={onClose}
				title={
					<span className="inline-flex items-center gap-1.5">
						{activeMode === "scripts" ? (
							<TerminalIcon className="size-4" aria-hidden="true" />
						) : activeMode === "checkpoints" ? (
							<BookmarkIcon className="size-4" aria-hidden="true" />
						) : (
							<GitForkIcon className="size-4" aria-hidden="true" />
						)}
						{activeMode === "scripts"
							? "Scripts"
							: activeMode === "checkpoints"
								? "Checkpoints"
								: "Fork Agent"}
					</span>
				}
				detents={[0, 0.78, 1]}
				initial={0.78}
				scrollBody
				testId={`control-${activeMode}-sheet`}
			>
				<div className="ctrl-sheet-pad">
					{body}
					<RoomConsultStrip agent={agent} mobile onClose={onClose} />
				</div>
			</SheetShell>
		);
	}

	return (
		<Layer
			title={title}
			onClose={onClose}
			className="ctrl-layer"
			initialFocus={() => {}}
		>
			<div className="ctrl-scroll">
				{body}
				<RoomConsultStrip agent={agent} onClose={onClose} />
			</div>
		</Layer>
	);
}

/* ------------------------------------------------------------ archived lists */

export async function toggleAgentArchive(a: AgentRow) {
	try {
		if (a.softArchived) {
			await controlApi.unarchiveAgent(a.id);
			showToast(`Unarchived ${a.name}`);
		} else {
			await controlApi.archiveAgent(a.id);
			showToast(`Archived ${a.name}`);
		}
		dispatchEvent(new Event("pulsar:archive-changed"));
		void refreshAll();
	} catch (e) {
		if (!(e instanceof ProveCancelled))
			showToast(
				e instanceof ApiError
					? e.message
					: `Could not ${a.softArchived ? "unarchive" : "archive"} ${a.name}`,
				"warn",
			);
	}
}

const archivedOpen = signal(false);
const archivedItems = signal<AgentRow[]>([]);
let archiveInit = false;
let archiveInFlight = false;
let archiveQueued = false;

async function fetchArchivedAgents() {
	if (!hello.peek()) return;
	if (archiveInFlight) {
		archiveQueued = true;
		return;
	}
	archiveInFlight = true;
	try {
		const res = await api.agents({ archived: "only", limit: 50 });
		archivedItems.value = res.items;
	} catch {
		// Keep existing items on transient failure.
	} finally {
		archiveInFlight = false;
		if (archiveQueued) {
			archiveQueued = false;
			void fetchArchivedAgents();
		}
	}
}

function useArchivedSync() {
	useEffect(() => {
		if (!hello.value) return;
		if (!archiveInit) {
			archiveInit = true;
			void fetchArchivedAgents();
			addEventListener(
				"pulsar:archive-changed",
				() => void fetchArchivedAgents(),
			);
			void import("../../data/runtime.ts").then((r) => {
				r.live.on("ready", () => void fetchArchivedAgents());
			});
		}
	}, [hello.value]);
}

function useFilteredArchived() {
	useArchivedSync();
	const items = archivedItems.value;
	const q = filter.value.trim().toLowerCase();
	return q
		? items.filter((a) =>
				`${a.name} ${a.project ?? ""} ${a.machine} ${a.branch ?? ""}`
					.toLowerCase()
					.includes(q),
			)
		: items;
}

async function unarchiveRow(
	a: AgentRow,
	setBusyId: (id: string | null) => void,
) {
	setBusyId(a.id);
	try {
		await controlApi.unarchiveAgent(a.id);
		archivedItems.value = archivedItems.peek().filter((x) => x.id !== a.id);
		showToast(`Unarchived ${a.name}`);
		dispatchEvent(new Event("pulsar:archive-changed"));
		void fetchArchivedAgents();
		void refreshAll();
	} catch (e) {
		if (!(e instanceof ProveCancelled))
			showToast(
				e instanceof ApiError ? e.message : `Could not unarchive ${a.name}`,
				"warn",
			);
	} finally {
		setBusyId(null);
	}
}

export const ArchivedTreeSection = observer(function ArchivedTreeSection({
	currentId,
}: {
	currentId: string | null;
}) {
	const shown = useFilteredArchived();
	const open = archivedOpen.value;
	const [busyId, setBusyId] = useState<string | null>(null);
	if (shown.length === 0) return null;
	return (
		<div className="mt-2 border-t border-[var(--ds-hairline)] pt-2">
			<button
				type="button"
				className="d-section w-full cursor-pointer border-0 bg-transparent text-left"
				aria-expanded={open}
				onClick={() => {
					const next = !open;
					archivedOpen.value = next;
					if (next) void fetchArchivedAgents();
				}}
			>
				<ChevronRightIcon
					className={`size-3.5 transition-transform ${open ? "rotate-90" : ""}`}
					aria-hidden="true"
				/>
				<span>Archived ({shown.length})</span>
			</button>
			{open && (
				<div className="flex flex-col gap-0.5 pb-2">
					{shown.map((a) => (
						<div
							key={a.id}
							className={`d-row d-two agent${currentId === a.id ? " current" : ""}`}
							style={{ paddingLeft: 10, height: 50 }}
						>
							<button
								type="button"
								className="row-main min-w-0 flex-1"
								onClick={() => navigate({ view: "agent", id: a.id })}
							>
								<AgentAvatar harness={a.harness} size="md" />
								<span className="d-lines min-w-0 flex-1">
									<span className="d-line1">
										<span
											className="d-name"
											title={`${a.name} on ${a.machine}`}
										>
											{a.name}
										</span>
									</span>
									<span className="d-line2">
										{a.project ? `${a.machine} · ${a.project}` : a.machine}
									</span>
								</span>
							</button>
							<button
								type="button"
								className="d-btn sm shrink-0"
								disabled={busyId === a.id}
								aria-label={`Unarchive ${a.name}`}
								onClick={() => !busyId && void unarchiveRow(a, setBusyId)}
							>
								<ArrowUpRightIcon className="size-3.5" aria-hidden="true" />
								<span>{busyId === a.id ? "…" : "Unarchive"}</span>
							</button>
						</div>
					))}
				</div>
			)}
		</div>
	);
});

export const ArchivedMobileSection = observer(function ArchivedMobileSection() {
	const shown = useFilteredArchived();
	const open = archivedOpen.value;
	const [busyId, setBusyId] = useState<string | null>(null);
	if (shown.length === 0) return null;
	return (
		<section className="p-list mt-2" aria-label="Archived agents">
			<div className="p-section" role="presentation">
				<button
					type="button"
					className="flex min-h-[44px] w-full items-center justify-between border-0 bg-transparent p-0 text-left"
					aria-expanded={open}
					onClick={() => {
						const next = !open;
						archivedOpen.value = next;
						if (next) void fetchArchivedAgents();
					}}
				>
					<h2>Archived ({shown.length})</h2>
					<ChevronRightIcon
						className={`p-sa-chev${open ? " is-open" : ""}`}
						aria-hidden="true"
					/>
				</button>
			</div>
			{open &&
				shown.map((a, i) => {
					const gf = i === 0;
					const gl = i === shown.length - 1;
					return (
						<div
							key={a.id}
							className={`p-vrow is-node${gf ? " gf" : ""}${gl ? " gl" : ""}`}
						>
							<div className="p-cell">
								<IonItem
									button
									detail={false}
									lines={gl ? "none" : "inset"}
									data-agent={a.id}
									onClick={() => navigate({ view: "agent", id: a.id })}
								>
									<span className="flex min-w-0 flex-1 items-center gap-2.5 py-1.5">
										<AgentAvatar harness={a.harness} size="list" />
										<span className="flex min-w-0 flex-1 flex-col">
											<span className="truncate font-medium text-[var(--ds-text)]">
												{a.name}
											</span>
											<span className="truncate text-xs text-[var(--ds-text-3)]">
												{a.project ? `${a.machine} · ${a.project}` : a.machine}
											</span>
										</span>
									</span>
									<button
										slot="end"
										type="button"
										className="inline-flex min-h-[36px] shrink-0 items-center gap-1 rounded-full border border-[var(--ds-control-border)] bg-[var(--ds-control)] px-3 text-xs font-medium text-[var(--ds-text)]"
										disabled={busyId === a.id}
										aria-label={`Unarchive ${a.name}`}
										onClick={(e) => {
											e.stopPropagation();
											if (!busyId) void unarchiveRow(a, setBusyId);
										}}
									>
										<ArrowUpRightIcon className="size-3.5" aria-hidden="true" />
										{busyId === a.id ? "…" : "Unarchive"}
									</button>
								</IonItem>
							</div>
						</div>
					);
				})}
		</section>
	);
});

/* ------------------------------------------------------------ control settings */

const POLICIES: {
	value: AgentControlPolicy;
	title: string;
	desc: string;
}[] = [
	{
		value: "confirm",
		title: "Confirm",
		desc: "Confirm — ask you in Needs You before agent control acts",
	},
	{
		value: "auto-owned",
		title: "Auto-owned",
		desc: "Auto-owned — agents control descendants automatically",
	},
	{
		value: "deny",
		title: "Deny",
		desc: "Deny — block agent-to-agent control calls",
	},
];

interface ProfileDraft {
	id?: string;
	name: string;
	harness: string;
	worktree: boolean;
	copyEnv: boolean;
	effort: string;
	tags: string;
	promptPrefix: string;
	setupCmd: string;
}

const emptyDraft = (): ProfileDraft => ({
	name: "",
	harness: "",
	worktree: false,
	copyEnv: true,
	effort: "",
	tags: "",
	promptPrefix: "",
	setupCmd: "",
});

const fromProfile = (p: AgentProfile): ProfileDraft => ({
	id: p.id,
	name: p.name,
	harness: p.harness ?? "",
	worktree: p.worktree,
	copyEnv: p.copyEnv,
	effort: p.effort ?? "",
	tags: p.tags.join(", "),
	promptPrefix: p.promptPrefix ?? "",
	setupCmd: p.setupCmd ?? "",
});

export function ControlSettings({ mobile = false }: { mobile?: boolean }) {
	const [policy, setPolicy] = useState<AgentControlPolicy | null>(null);
	const [draftPolicy, setDraftPolicy] = useState<AgentControlPolicy>("confirm");
	const [savingPolicy, setSavingPolicy] = useState(false);
	const [policyError, setPolicyError] = useState<string | null>(null);

	const [profiles, setProfiles] = useState<AgentProfile[] | null>(null);
	const [profilesError, setProfilesError] = useState<string | null>(null);
	const [editing, setEditing] = useState<ProfileDraft | null>(null);
	const [savingProfile, setSavingProfile] = useState(false);
	const [formError, setFormError] = useState<string | null>(null);
	const [deletingId, setDeletingId] = useState<string | null>(null);

	useEffect(() => {
		const ac = new AbortController();
		controlApi
			.getControlPolicy(ac.signal)
			.then((res) => {
				if (ac.signal.aborted) return;
				setPolicy(res.policy);
				setDraftPolicy(res.policy);
			})
			.catch((e) => {
				if (!ac.signal.aborted)
					setPolicyError(errorText(e, "Could not load control policy."));
			});
		controlApi
			.listProfiles(ac.signal)
			.then((res) => {
				if (!ac.signal.aborted) setProfiles(res.items);
			})
			.catch((e) => {
				if (!ac.signal.aborted)
					setProfilesError(errorText(e, "Could not load profiles."));
			});
		return () => ac.abort();
	}, []);

	async function savePolicy() {
		if (savingPolicy) return;
		setSavingPolicy(true);
		setPolicyError(null);
		try {
			const res = await controlApi.setControlPolicy(draftPolicy);
			setPolicy(res.policy);
			setDraftPolicy(res.policy);
			showToast("Agent control policy updated");
		} catch (e) {
			if (e instanceof ProveCancelled) return;
			setPolicyError(errorText(e, "Could not update control policy."));
		} finally {
			setSavingPolicy(false);
		}
	}

	async function saveProfile(e: React.FormEvent) {
		e.preventDefault();
		if (!editing || savingProfile) return;
		const name = editing.name.trim();
		if (!name) {
			setFormError("Profile name is required.");
			return;
		}
		setSavingProfile(true);
		setFormError(null);
		try {
			const tags = editing.tags
				.split(",")
				.map((t) => t.trim())
				.filter(Boolean);
			const res = await controlApi.saveProfile({
				...(editing.id ? { id: editing.id } : {}),
				name,
				harness: editing.harness.trim() || null,
				worktree: editing.worktree,
				copyEnv: editing.copyEnv,
				effort: editing.effort.trim() || null,
				tags,
				promptPrefix: editing.promptPrefix.trim() || null,
				setupCmd: editing.setupCmd.trim() || null,
			});
			setProfiles((prev) => {
				const list = prev ?? [];
				const idx = list.findIndex((p) => p.id === res.profile.id);
				if (idx >= 0) {
					const next = [...list];
					next[idx] = res.profile;
					return next;
				}
				return [...list, res.profile];
			});
			setEditing(null);
			showToast(`Saved profile "${res.profile.name}"`);
		} catch (err) {
			setFormError(errorText(err, "Could not save profile."));
		} finally {
			setSavingProfile(false);
		}
	}

	async function deleteProfile(p: AgentProfile) {
		if (deletingId) return;
		setDeletingId(p.id);
		setProfilesError(null);
		try {
			await controlApi.deleteProfile(p.id);
			setProfiles((prev) => (prev ?? []).filter((x) => x.id !== p.id));
			if (editing?.id === p.id) setEditing(null);
			showToast(`Deleted profile "${p.name}"`);
		} catch (err) {
			setProfilesError(errorText(err, "Could not delete profile."));
		} finally {
			setDeletingId(null);
		}
	}

	return (
		<div className={`ctrl-settings${mobile ? " ctrl-mobile" : ""}`}>
			<div className="ctrl-body">
				<div className="ctrl-profile-head">
					<div>
						<div className="ctrl-label">Agent control policy</div>
						<p className="ctrl-muted">
							Controls when agents can spawn, fork, stop, or archive other
							agents via <code>manage_agent</code>.
						</p>
					</div>
				</div>
				{policyError && (
					<p className="ctrl-alert" role="alert">
						{policyError}
					</p>
				)}
				<div
					className="ctrl-policy-list"
					role="radiogroup"
					aria-label="Agent control policy"
				>
					{POLICIES.map((opt) => {
						const selected = draftPolicy === opt.value;
						return (
							<label
								key={opt.value}
								className={`ctrl-radio-card${selected ? " is-selected" : ""}`}
							>
								<input
									type="radio"
									name={mobile ? "control-policy-mobile" : "control-policy"}
									value={opt.value}
									checked={selected}
									disabled={policy === null || savingPolicy}
									onChange={() => setDraftPolicy(opt.value)}
								/>
								<span className="ctrl-radio-text">
									<span className="ctrl-radio-title">{opt.title}</span>
									<span className="ctrl-radio-desc">{opt.desc}</span>
								</span>
							</label>
						);
					})}
				</div>
				<div className="ctrl-actions">
					<button
						type="button"
						className="ctrl-btn is-primary"
						disabled={policy === null || savingPolicy || draftPolicy === policy}
						onClick={() => void savePolicy()}
					>
						{savingPolicy ? (
							<>
								<Loader2Icon
									className="size-3.5 animate-spin"
									aria-hidden="true"
								/>
								Saving…
							</>
						) : (
							"Save policy"
						)}
					</button>
				</div>
			</div>

			<div className="ctrl-body">
				<div className="ctrl-profile-head">
					<div>
						<div className="ctrl-label">Agent profiles</div>
						<p className="ctrl-muted">
							Reusable launch presets for harness, worktree, tags, and setup.
						</p>
					</div>
					{!editing && (
						<button
							type="button"
							className="ctrl-btn is-sm"
							onClick={() => {
								setFormError(null);
								setEditing(emptyDraft());
							}}
						>
							<PlusIcon className="size-3.5" aria-hidden="true" />
							New profile
						</button>
					)}
				</div>

				{profilesError && (
					<p className="ctrl-alert" role="alert">
						{profilesError}
					</p>
				)}

				{editing && (
					<form
						className="ctrl-profile-card ctrl-form"
						onSubmit={(e) => void saveProfile(e)}
					>
						<div className="ctrl-field-row">
							<label className="ctrl-field">
								<span className="ctrl-label">Profile name</span>
								<input
									type="text"
									className="ctrl-input"
									value={editing.name}
									onChange={(e) =>
										setEditing({ ...editing, name: e.currentTarget.value })
									}
									placeholder="e.g. Reviewer"
									maxLength={64}
									required
								/>
							</label>
							<label className="ctrl-field">
								<span className="ctrl-label">Harness</span>
								<select
									className="ctrl-select"
									value={editing.harness}
									onChange={(e) =>
										setEditing({ ...editing, harness: e.currentTarget.value })
									}
								>
									<option value="">Default harness</option>
									{launchable.map((h) => (
										<option key={h.id} value={h.id}>
											{h.label}
										</option>
									))}
								</select>
							</label>
						</div>
						<div className="ctrl-field-row">
							<label className="ctrl-field">
								<span className="ctrl-label">Reasoning effort</span>
								<input
									type="text"
									className="ctrl-input"
									value={editing.effort}
									onChange={(e) =>
										setEditing({ ...editing, effort: e.currentTarget.value })
									}
									placeholder="low, medium, high"
									maxLength={32}
								/>
							</label>
							<label className="ctrl-field">
								<span className="ctrl-label">Tags (comma-separated)</span>
								<input
									type="text"
									className="ctrl-input"
									value={editing.tags}
									onChange={(e) =>
										setEditing({ ...editing, tags: e.currentTarget.value })
									}
									placeholder="role:reviewer, focus:tests"
									maxLength={200}
								/>
							</label>
						</div>
						<label className="ctrl-toggle-row">
							<span className="ctrl-toggle-text">
								<span className="ctrl-toggle-title">New worktree</span>
								<span className="ctrl-toggle-sub">
									Isolate sessions using this profile in a fresh git worktree
								</span>
							</span>
							<input
								type="checkbox"
								role="switch"
								aria-checked={editing.worktree}
								className="d-switch"
								checked={editing.worktree}
								onChange={(e) =>
									setEditing({ ...editing, worktree: e.currentTarget.checked })
								}
							/>
						</label>
						<label className="ctrl-toggle-row">
							<span className="ctrl-toggle-text">
								<span className="ctrl-toggle-title">Copy .env files</span>
								<span className="ctrl-toggle-sub">
									Copy detected .env* files when creating a worktree
								</span>
							</span>
							<input
								type="checkbox"
								role="switch"
								aria-checked={editing.copyEnv}
								className="d-switch"
								checked={editing.copyEnv}
								onChange={(e) =>
									setEditing({ ...editing, copyEnv: e.currentTarget.checked })
								}
							/>
						</label>
						<label className="ctrl-field">
							<span className="ctrl-label">Prompt prefix (optional)</span>
							<textarea
								className="ctrl-textarea"
								value={editing.promptPrefix}
								onChange={(e) =>
									setEditing({
										...editing,
										promptPrefix: e.currentTarget.value,
									})
								}
								placeholder="Prepended instructions for every launch with this profile"
							/>
						</label>
						<label className="ctrl-field">
							<span className="ctrl-label">Setup command (optional)</span>
							<input
								type="text"
								className="ctrl-input is-mono"
								value={editing.setupCmd}
								onChange={(e) =>
									setEditing({ ...editing, setupCmd: e.currentTarget.value })
								}
								placeholder="bun install --frozen-lockfile"
								autoCapitalize="none"
								spellCheck={false}
							/>
						</label>
						{formError && (
							<p className="ctrl-alert" role="alert">
								{formError}
							</p>
						)}
						<div className="ctrl-actions">
							<button
								type="button"
								className="ctrl-btn"
								disabled={savingProfile}
								onClick={() => {
									setEditing(null);
									setFormError(null);
								}}
							>
								Cancel
							</button>
							<button
								type="submit"
								className="ctrl-btn is-primary"
								disabled={savingProfile}
							>
								{savingProfile ? "Saving…" : "Save profile"}
							</button>
						</div>
					</form>
				)}

				{profiles === null ? (
					<p className="ctrl-muted" role="status">
						Loading profiles…
					</p>
				) : profiles.length === 0 && !editing ? (
					<p className="ctrl-empty">No saved profiles yet.</p>
				) : (
					profiles.map((p) => (
						<div key={p.id} className="ctrl-profile-card">
							<div className="ctrl-profile-row">
								<div className="ctrl-body">
									<div className="ctrl-radio-title">{p.name}</div>
									<div className="ctrl-profile-meta">
										{p.harness && <span className="ctrl-tag">{p.harness}</span>}
										<span className="ctrl-tag">
											{p.worktree ? "Worktree" : "Current"}
										</span>
										{p.worktree && (
											<span className="ctrl-tag">
												{p.copyEnv ? "Copy .env" : "No .env"}
											</span>
										)}
										{p.effort && (
											<span className="ctrl-tag">effort: {p.effort}</span>
										)}
										{p.tags.map((t) => (
											<span key={t} className="ctrl-tag">
												{t}
											</span>
										))}
									</div>
									{p.setupCmd && (
										<pre className="ctrl-cmd">
											<code>{p.setupCmd}</code>
										</pre>
									)}
									{p.promptPrefix && (
										<p className="ctrl-muted">{p.promptPrefix}</p>
									)}
								</div>
								<div className="ctrl-actions">
									<button
										type="button"
										className="ctrl-btn is-sm"
										aria-label={`Edit profile ${p.name}`}
										onClick={() => {
											setFormError(null);
											setEditing(fromProfile(p));
										}}
									>
										<SquarePenIcon className="size-3.5" aria-hidden="true" />
										Edit
									</button>
									<button
										type="button"
										className="ctrl-btn is-sm is-danger"
										aria-label={`Delete profile ${p.name}`}
										disabled={deletingId === p.id}
										onClick={() => void deleteProfile(p)}
									>
										<XIcon className="size-3.5" aria-hidden="true" />
										{deletingId === p.id ? "Deleting…" : "Delete"}
									</button>
								</div>
							</div>
						</div>
					))
				)}
			</div>
		</div>
	);
}
