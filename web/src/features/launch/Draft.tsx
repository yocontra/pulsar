import {
	ArrowUpIcon,
	CircleDotIcon,
	FolderGitIcon,
	FolderIcon,
	GitBranchIcon,
	Loader2Icon,
	RotateCcwIcon,
	TerminalIcon,
} from "lucide-react";
import { useEffect, useId, useMemo, useReducer, useRef, useState } from "react";
import { api, request } from "../../api/client.ts";
import type {
	AgentProfile,
	ForgeIssueItem,
	ForgeProvider,
	LaunchHarness,
	LaunchOptions,
	LaunchParams,
	LaunchRefs,
	LaunchSettings,
} from "../../api/types.ts";
import {
	PromptInput,
	PromptInputBody,
	PromptInputFooter,
	PromptInputSubmit,
	PromptInputTextarea,
	PromptInputTools,
} from "../../components/ai-elements/prompt-input.tsx";
import { HarnessGlyph } from "../../components/ui/agent-avatar.tsx";
import { Kbd } from "../../components/ui/kbd.tsx";
import { AgentStatus } from "../../components/ui/status.tsx";
import { hrefFor, navigate } from "../../lib/router.ts";
import { observer } from "../../lib/signals.ts";
import {
	readJsonStorage,
	removeStorage,
	writeJsonStorage,
} from "../../lib/storage.ts";
import { hello } from "../../lib/store.ts";
import {
	conversation,
	loadHandoff,
	recordHandoff,
	saveHandoff,
} from "../handoff/model.ts";
import { consumeDraftSeed } from "./open.ts";
import { Picker, type PickerOption } from "./Picker.tsx";
import {
	HARNESS_LABEL,
	launchError,
	launchOptions,
	launchRefs,
	newNonce,
	stepText,
	useLaunchAttempt,
} from "./state.ts";
import "./launch.css";

/**
 * A new agent, as a draft in the session view (no wizard): the headline
 * picks the project and machine, the composer's controls the harness and
 * workspace (current checkout or a new worktree from a base branch), and
 * Send starts it with the first message. While it starts, the steps show
 * in place; once it is up, its real session replaces the draft.
 */

/** Short `~` form of a path on that machine. */
function tilde(path: string, home: string | undefined) {
	return home && (path === home || path.startsWith(`${home}/`))
		? `~${path.slice(home.length)}`
		: path;
}

const looksLikePath = (q: string) =>
	q.startsWith("/") || q === "~" || q.startsWith("~/");

const baseName = (p: string) => p.replace(/\/+$/, "").split("/").pop() || p;

/** Seconds since `since`, ticking. */
function useElapsed(since: number | null) {
	const [now, setNow] = useState(Date.now());
	useEffect(() => {
		if (since === null) return;
		const t = setInterval(() => setNow(Date.now()), 1000);
		return () => clearInterval(t);
	}, [since]);
	return since === null ? 0 : Math.max(0, Math.round((now - since) / 1000));
}

export interface DraftParams {
	machine?: string;
	project?: string;
	cwd?: string;
	handoff?: string;
	seed?: string;
}

interface SavedDraft {
	machine?: string;
	cwd?: string | null;
	harness?: LaunchHarness | null;
	workspace?: "current" | "worktree";
	base?: string | null;
	copyEnv?: boolean;
	shared?: boolean;
	profile?: string | null;
	settings?: LaunchSettings;
	prompt?: string;
}

const session = () => globalThis.sessionStorage;

function IssuePicker({
	cwd,
	provider,
	onProvider,
	onPick,
}: {
	cwd: string | null;
	provider: ForgeProvider | "all";
	onProvider: (p: ForgeProvider | "all") => void;
	onPick: (item: ForgeIssueItem) => void;
}) {
	const [issues, setIssues] = useState<ForgeIssueItem[]>([]);
	const [loading, setLoading] = useState(false);

	useEffect(() => {
		const ac = new AbortController();
		setLoading(true);
		const qs = new URLSearchParams({ provider });
		if (cwd) qs.set("cwd", cwd);
		request<{ items: ForgeIssueItem[] }>(`/forges/issues?${qs.toString()}`, {
			signal: ac.signal,
		})
			.then((res) => {
				if (!ac.signal.aborted) setIssues(res.items);
			})
			.catch(() => {
				if (!ac.signal.aborted) setIssues([]);
			})
			.finally(() => {
				if (!ac.signal.aborted) setLoading(false);
			});
		return () => ac.abort();
	}, [provider, cwd]);

	return (
		<div
			className="ds-card w-[min(560px,100%)] mt-1 mx-auto px-3 py-2.5 grid gap-2"
			role="region"
			aria-label="Start from issue"
		>
			<div
				className="ld-issue-filters flex items-center flex-wrap gap-1.5"
				role="group"
				aria-label="Forge"
			>
				{(
					[
						["all", "All"],
						["github", "GitHub"],
						["gitlab", "GitLab"],
						["linear", "Linear"],
						["jira", "Jira"],
					] as const
				).map(([p, label]) => (
					<button
						key={p}
						type="button"
						className={`inline-flex items-center justify-center h-[26px] px-2.5 border rounded-full text-[12px] leading-none cursor-pointer ${provider === p ? "bg-[var(--ds-accent)] border-[var(--ds-accent)] text-[var(--ds-accent-ink)]" : "border-[var(--ds-border)] bg-[var(--ds-surface-2)] text-[var(--ds-text-2)]"}`}
						aria-pressed={provider === p}
						onClick={() => onProvider(p)}
					>
						{label}
					</button>
				))}
			</div>
			{loading || issues.length === 0 ? (
				<p className="m-0 ds-muted text-[12.5px]">
					{loading
						? "Loading issues…"
						: "No open issues found for this workspace."}
				</p>
			) : (
				<ul className="list-none m-0 p-0 max-h-[200px] overflow-y-auto grid gap-1">
					{issues.map((item) => (
						<li key={item.id}>
							<button
								type="button"
								className="ld-issue-row w-full grid grid-cols-[58px_72px_minmax(0,1fr)] items-center gap-2 px-2 py-1.5 border-0 rounded-lg bg-transparent text-[var(--ds-text)] text-[12.5px] text-left cursor-pointer hover:bg-[var(--ds-surface-hover)]"
								onClick={() => onPick(item)}
							>
								<span className="ds-pill justify-center uppercase text-[10px] font-semibold">
									{item.provider}
								</span>
								<span className="font-mono text-[11.5px] ds-num text-[var(--ds-accent-text)] ds-ellipsis">
									{item.key}
								</span>
								<span className="ld-issue-title ds-ellipsis min-w-0">
									{item.title}
								</span>
							</button>
						</li>
					))}
				</ul>
			)}
		</div>
	);
}

interface DraftForm {
	machine: string;
	cwd: string | null;
	extraPaths: string[];
	harness: LaunchHarness | null;
	workspace: "current" | "worktree";
	base: string | null;
	copyEnv: boolean;
	shared: boolean;
	profileId: string | null;
	settings: LaunchSettings;
}

type DraftAction =
	| { type: "patch"; patch: Partial<DraftForm> }
	| { type: "machine"; machine: string }
	| { type: "opts"; opts: LaunchOptions; project?: string }
	| { type: "refs"; refs: LaunchRefs }
	| { type: "profile"; profile: AgentProfile | null };

function draftReducer(state: DraftForm, action: DraftAction): DraftForm {
	switch (action.type) {
		case "patch":
			return { ...state, ...action.patch };
		case "machine":
			return {
				...state,
				machine: action.machine,
				settings: {},
				cwd: null,
				extraPaths: [],
				base: null,
			};
		case "opts": {
			const { opts, project } = action;
			const harness =
				state.harness &&
				opts.harnesses.some((x) => x.id === state.harness && x.installed)
					? state.harness
					: (opts.harnesses.find((x) => x.installed)?.id ??
						state.harness ??
						"claude");
			let cwd = state.cwd;
			if (!cwd) {
				const found = project
					? (opts.projects.find((x) => x.name === project) ??
						opts.projects.find((x) => baseName(x.path) === project))
					: undefined;
				cwd = found?.path ?? opts.projects[0]?.path ?? null;
			}
			return { ...state, harness, cwd };
		}
		case "refs": {
			const { refs } = action;
			const base =
				state.base && refs.branches.some((x) => x.name === state.base)
					? state.base
					: (refs.current ?? refs.branches[0]?.name ?? null);
			return { ...state, base };
		}
		case "profile": {
			const p = action.profile;
			if (!p) return { ...state, profileId: null };
			return {
				...state,
				profileId: p.id,
				...(p.harness ? { harness: p.harness as LaunchHarness } : {}),
				workspace: p.worktree ? "worktree" : "current",
				copyEnv: p.copyEnv,
				settings: {
					...(p.model ? { model: p.model } : {}),
					...(p.effort ? { effort: p.effort } : {}),
				},
			};
		}
	}
}

function DraftImpl({
	params,
	mobile,
}: {
	params: DraftParams;
	mobile: boolean;
}) {
	const h = hello.value;
	const [handoff] = useState(() => loadHandoff(params.handoff));
	const [seed] = useState(() => consumeDraftSeed(params.seed));
	const draftKey = JSON.stringify([
		"new",
		params.machine,
		params.project,
		params.cwd,
		...(params.handoff ? [params.handoff] : []),
		...(params.seed ? [params.seed] : []),
	]);
	const draftStorageKey = `pulsar:draft:${draftKey}`;
	const run = useLaunchAttempt(draftKey);
	const [initial] = useState(run.attempt);
	const [savedDraft] = useState(() =>
		readJsonStorage<SavedDraft | null>(draftStorageKey, null, session()),
	);
	const [form, dispatch] = useReducer(draftReducer, {
		machine:
			initial?.machine ||
			savedDraft?.machine ||
			params.machine ||
			h?.machine ||
			"",
		cwd: initial?.params.cwd || savedDraft?.cwd || params.cwd || null,
		extraPaths: [],
		harness: initial?.params.harness ?? savedDraft?.harness ?? null,
		workspace:
			initial?.params.workspace ??
			seed?.workspace ??
			savedDraft?.workspace ??
			"current",
		base: initial?.params.base ?? savedDraft?.base ?? null,
		copyEnv: initial?.params.copyEnv ?? savedDraft?.copyEnv ?? true,
		shared: initial?.params.shared ?? savedDraft?.shared ?? false,
		profileId: initial?.params.profile ?? savedDraft?.profile ?? null,
		settings: {
			model: initial?.params.model ?? savedDraft?.settings?.model,
			effort: initial?.params.effort ?? savedDraft?.settings?.effort,
		},
	});
	const {
		machine,
		cwd,
		extraPaths,
		harness,
		workspace,
		base,
		copyEnv,
		shared,
		profileId,
		settings,
	} = form;
	const patch = (p: Partial<DraftForm>) =>
		dispatch({ type: "patch", patch: p });
	const [machines, setMachines] = useState<string[]>([]);
	const [opts, setOpts] = useState<LaunchOptions | null>(null);
	const [optsError, setOptsError] = useState<string | null>(null);
	const settingsId = useId();
	const [issuePickerOpen, setIssuePickerOpen] = useState(false);
	const [issueProvider, setIssueProvider] = useState<ForgeProvider | "all">(
		"all",
	);
	const [issueBranch] = useState<string | null>(seed?.branch ?? null);
	const [envFiles, setEnvFiles] = useState<string[] | null>(null);
	const [profiles, setProfiles] = useState<AgentProfile[]>([]);
	const [refs, setRefs] = useState<LaunchRefs | null>(null);
	const [refsLoading, setRefsLoading] = useState(false);
	const [refsError, setRefsError] = useState<string | null>(null);
	const initialPrompt =
		initial?.params.prompt ??
		seed?.prompt ??
		savedDraft?.prompt ??
		handoff?.body ??
		"";
	const promptRef = useRef(initialPrompt);
	const [hasText, setHasText] = useState(!!initialPrompt.trim());
	const ta = useRef<HTMLTextAreaElement>(null);
	const { launch, error, setError } = run;
	const elapsed = useElapsed(launch ? launch.startedAt : null);

	// Persist unsaved draft fields across viewport resizes/remounts.
	const persistDraft = () => {
		if (run.attempt) return;
		writeJsonStorage(
			draftStorageKey,
			{
				machine,
				cwd,
				harness,
				workspace,
				base,
				copyEnv,
				shared,
				profile: profileId,
				settings,
				prompt: promptRef.current,
			},
			session(),
		);
	};

	useEffect(() => {
		persistDraft();
	}, [form]);

	// Load saved role-based launch profiles.
	useEffect(() => {
		const ac = new AbortController();
		request<{ items: AgentProfile[] }>("/profiles", { signal: ac.signal })
			.then((res) => {
				if (!ac.signal.aborted) setProfiles(res.items);
			})
			.catch(() => {});
		return () => ac.abort();
	}, []);

	// Detect `.env*` files when creating a worktree.
	useEffect(() => {
		if (workspace !== "worktree" || !cwd) {
			setEnvFiles(null);
			return;
		}
		const ac = new AbortController();
		const mParam =
			machine && machine !== "auto"
				? `&machine=${encodeURIComponent(machine)}`
				: "";
		request<{ envFiles: string[] }>(
			`/launch/env-files?cwd=${encodeURIComponent(cwd)}${mParam}`,
			{ signal: ac.signal },
		)
			.then((res) => {
				if (!ac.signal.aborted) setEnvFiles(res.envFiles);
			})
			.catch(() => {
				if (!ac.signal.aborted) setEnvFiles(null);
			});
		return () => ac.abort();
	}, [workspace, cwd, machine]);

	// Older daemons only expose machines through agent facets.
	useEffect(() => {
		if (h?.workers) {
			setMachines(h.workers);
			return;
		}
		let live = true;
		api
			.facets({ selector: "*", facet: "machine", top: 100 })
			.then((f) => live && setMachines(f.values.map((v) => v.value)))
			.catch(() => {});
		return () => {
			live = false;
		};
	}, [h?.workers]);

	// What the machine offers; a project from the link picks its folder.
	useEffect(() => {
		let live = true;
		setOpts(null);
		setOptsError(null);
		launchOptions(machine).then(
			(o) => {
				if (!live) return;
				setOpts(o);
				dispatch({ type: "opts", opts: o, project: params.project });
			},
			(e: unknown) => live && setOptsError(launchError(e, machine)),
		);
		return () => {
			live = false;
		};
	}, [machine]);

	// Branches, once a worktree is wanted.
	useEffect(() => {
		if (workspace !== "worktree" || !cwd) return;
		let live = true;
		setRefs(null);
		setRefsError(null);
		setRefsLoading(true);
		launchRefs(machine, cwd)
			.then(
				(r) => {
					if (!live) return;
					setRefs(r);
					dispatch({ type: "refs", refs: r });
				},
				(e: unknown) => live && setRefsError(launchError(e, machine)),
			)
			.finally(() => live && setRefsLoading(false));
		return () => {
			live = false;
		};
	}, [workspace, cwd, machine]);

	// A completed launch replaces the draft with its session.
	useEffect(() => {
		if (!launch) return;
		if (launch.step === "done" && launch.agentId) {
			if (handoff && launch.sent)
				recordHandoff({
					source: handoff.source,
					event: handoff.event,
					destination: launch.agentId,
				});
			run.clear();
			removeStorage(draftStorageKey, session());
			navigate({ view: "agent", id: launch.agentId }, { replace: true });
		} else if (launch.step === "failed") {
			if (!launch.uncertain && !launch.nativeFallback) run.clear();
			setError(launch.error ?? "Couldn't start the agent");
		}
	}, [launch?.step]);

	const home = opts?.home;
	const projectOptions: PickerOption[] = useMemo(() => {
		const list = [...(opts?.projects ?? [])].map((p) => ({
			value: p.path,
			label: p.name,
			sub: tilde(p.path, home),
			badge: machine,
		}));
		for (const p of extraPaths)
			if (!list.some((x) => x.value === p))
				list.unshift({
					value: p,
					label: baseName(p),
					sub: tilde(p, home),
					badge: machine,
				});
		return list;
	}, [opts, extraPaths, machine, home]);

	const machineOptions: PickerOption[] = useMemo(() => {
		const names = new Set([h?.machine ?? "", ...machines, machine]);
		names.delete("");
		names.delete("auto");
		return [
			{
				value: "auto",
				label: "Auto (least loaded)",
				sub: "Pick least loaded machine",
			},
			...[...names].map((m) => ({
				value: m,
				label: m,
				...(m === h?.machine ? { sub: "This machine" } : {}),
			})),
		];
	}, [machines, machine, h?.machine]);

	const harnessOptions: PickerOption[] = (opts?.harnesses ?? []).map((x) => ({
		value: x.id,
		label: x.label,
		icon: <HarnessGlyph harness={x.id} size={14} />,
		// Marked only once that machine's login shell answered.
		...(x.mode
			? { sub: x.mode === "acp" ? "Managed ACP" : "Native terminal" }
			: x.installed || opts?.checked === false
				? {}
				: { sub: `Not found on ${machine}` }),
	}));

	const branchOptions: PickerOption[] = (refs?.branches ?? []).map((b) => ({
		value: b.name,
		label: b.name,
		...(b.remote ? { badge: "remote" } : {}),
		icon: <GitBranchIcon />,
	}));

	const projectName = cwd
		? (projectOptions.find((o) => o.value === cwd)?.label ?? baseName(cwd))
		: null;

	const why =
		optsError ??
		(!opts
			? `Loading ${machine}…`
			: !cwd
				? "Choose a project to start"
				: !harness
					? "Choose a harness"
					: workspace !== "worktree"
						? null
						: refsLoading
							? "Preparing worktree"
							: (refsError ??
								(refs && !refs.root
									? "That folder isn't a git repo. Use Current checkout."
									: !base
										? "Choose a base branch before creating a worktree."
										: null)));
	const settingsOptions = opts?.harnesses.find(
		(entry) => entry.id === harness,
	)?.settings;
	const busy = run.busy || (!!launch && launch.step !== "failed");
	const awaitingReceipt = !!run.attempt && (!launch || !!launch.uncertain);
	const draftWhy =
		params.handoff && !handoff
			? "This handoff draft is no longer available in this tab."
			: handoff && !hasText
				? "Review the handoff before starting."
				: why;
	const changedWorkspace =
		handoff &&
		(opts?.machineId !== handoff.sourceMachine ||
			cwd !== handoff.sourceCwd ||
			workspace === "worktree");

	const selectedProfile = profileId
		? (profiles.find((p) => p.id === profileId) ?? null)
		: null;

	const applyProfileSelection = (profile: AgentProfile | null) =>
		dispatch({ type: "profile", profile });

	async function submit(text: string) {
		if (
			draftWhy ||
			busy ||
			awaitingReceipt ||
			!cwd ||
			!harness ||
			(handoff && !text.trim())
		)
			return;
		const p: LaunchParams = {
			nonce: newNonce(),
			...(shared && { shared: true }),
			cwd,
			harness,
			workspace,
			...(workspace === "worktree" && issueBranch
				? { branch: issueBranch }
				: {}),
			...(workspace === "worktree" && base ? { base } : {}),
			...(workspace === "worktree" ? { copyEnv } : {}),
			...(profileId ? { profile: profileId } : {}),
			...(text.trim() ? { prompt: text } : {}),
			...(settingsOptions && settings.model?.trim()
				? { model: settings.model.trim() }
				: {}),
			...(settingsOptions && settings.effort?.trim()
				? { effort: settings.effort.trim() }
				: {}),
		};
		const ok = await run.run(machine, p);
		if (ok) removeStorage(draftStorageKey, session());
	}

	async function useNative() {
		if (!launch?.nativeFallback || !run.attempt || busy) return;
		const prompt = ta.current?.value ?? run.attempt.params.prompt ?? "";
		await run.run(run.attempt.machine, {
			nonce: newNonce(),
			cwd: launch.cwd,
			harness: launch.harness,
			workspace: "current",
			native: true,
			...(shared && { shared: true }),
			...(prompt.trim() && { prompt }),
		});
	}

	const extraClass =
		"lp-extra block w-full text-left mt-1 px-2 py-1.5 border-0 border-t border-(--ds-hairline) bg-transparent text-(--ds-text-2) font-inherit text-(length:--ds-text-secondary) cursor-pointer rounded-b-sm ds-ellipsis hover:bg-accent";

	const hero = (
		<h1 className="ld-headline m-0 text-2xl sm:text-[30px] leading-[1.35] font-normal tracking-(--ds-tracking-title) text-foreground">
			<span className="text-(--ds-text-2)">Start an agent in</span>{" "}
			<Picker
				label="Project"
				variant="hero"
				mobile={mobile}
				value={cwd}
				display={projectName ?? "Choose a project"}
				options={projectOptions}
				search="Search projects..."
				empty="No matching projects."
				loading={opts || optsError ? null : "Loading projects…"}
				onChange={(cwd) => patch({ cwd })}
				testId="launch-project"
				extra={(q, close, setQuery) =>
					looksLikePath(q) ? (
						<button
							type="button"
							className={extraClass}
							onClick={() => {
								patch({ extraPaths: [q, ...extraPaths], cwd: q });
								close();
							}}
						>
							Use {q}
						</button>
					) : (
						<button
							type="button"
							className={extraClass}
							onClick={() => setQuery("~/")}
						>
							Add path…
						</button>
					)
				}
			/>{" "}
			<span className="text-(--ds-text-2)">on</span>{" "}
			<Picker
				label="Machine"
				variant="hero"
				mobile={mobile}
				value={machine}
				options={machineOptions}
				search="Search machines..."
				empty="No matching machines."
				onChange={(m) => {
					if (m === machine) return;
					setRefs(null);
					dispatch({ type: "machine", machine: m });
				}}
				testId="launch-machine"
			/>
		</h1>
	);

	const controls = (
		<>
			<Picker
				label="Harness"
				mobile={mobile}
				value={harness}
				options={harnessOptions}
				search="Search harnesses..."
				loading={opts ? null : "Loading…"}
				icon={
					harness ? <HarnessGlyph harness={harness} size={14} /> : undefined
				}
				display={harness ? HARNESS_LABEL[harness] : "Harness"}
				onChange={(v) => {
					if (v !== harness)
						patch({ harness: v as LaunchHarness, settings: {} });
				}}
				testId="launch-harness"
			/>
			<Picker
				label="Workspace"
				mobile={mobile}
				value={workspace}
				icon={workspace === "worktree" ? <FolderGitIcon /> : <FolderIcon />}
				options={[
					{ value: "current", label: "Current checkout", icon: <FolderIcon /> },
					{ value: "worktree", label: "New worktree", icon: <FolderGitIcon /> },
				]}
				onChange={(v) => patch({ workspace: v as "current" | "worktree" })}
				testId="launch-workspace"
			/>
			{hello.value?.features.includes("session-sharing") && (
				<label className="lp-chip">
					<input
						type="checkbox"
						checked={shared}
						onChange={(e) => patch({ shared: e.target.checked })}
					/>{" "}
					Share session
				</label>
			)}
			{workspace === "worktree" && (
				<Picker
					label="Base branch"
					mobile={mobile}
					value={base}
					icon={<GitBranchIcon />}
					display={base ?? "Base branch"}
					options={branchOptions}
					search="Search branches..."
					empty={
						refs && !refs.root ? "Not a git repo." : "No branches available"
					}
					loading={refsLoading ? "Loading branches…" : null}
					onChange={(b) => patch({ base: b })}
					testId="launch-base"
				/>
			)}
			{workspace === "worktree" && (
				<label className="lp-chip">
					<input
						type="checkbox"
						checked={copyEnv}
						onChange={(e) => patch({ copyEnv: e.target.checked })}
					/>{" "}
					Copy .env files
				</label>
			)}
			<button
				type="button"
				className="lp-chip"
				aria-expanded={issuePickerOpen}
				onClick={() => setIssuePickerOpen((v) => !v)}
			>
				<CircleDotIcon aria-hidden="true" />
				<span className="ds-ellipsis">From issue…</span>
			</button>
		</>
	);

	const envHint =
		workspace === "worktree" && envFiles !== null ? (
			<p className="m-0 text-center text-xs ds-muted">
				{envFiles.length > 0
					? `${envFiles.length} .env ${envFiles.length === 1 ? "file" : "files"} detected: ${envFiles.join(", ")}`
					: "No .env files found"}
			</p>
		) : null;

	const shareWarning = shared ? (
		<p className="m-0 max-w-[560px] text-center text-xs ds-muted">
			Everyone admitted by this server can read the full history, direct this
			agent, and approve actions with its host access.
		</p>
	) : null;

	const profileRow =
		profiles.length > 0 ? (
			<div
				className="ld-chips flex max-w-[760px] flex-wrap items-center justify-center gap-1.5"
				role="group"
				aria-label="Launch profiles"
			>
				{profileId && (
					<button
						type="button"
						className="lp-chip"
						onClick={() => applyProfileSelection(null)}
					>
						Custom / None
					</button>
				)}
				{profiles.map((p) => {
					const active = profileId === p.id;
					return (
						<button
							key={p.id}
							type="button"
							className={`lp-chip${active ? " border-primary! bg-(--ds-primary-soft)! text-primary!" : ""}`}
							aria-pressed={active}
							title={
								[
									p.harness,
									p.worktree ? "worktree" : "current",
									p.tags.join(", "),
								]
									.filter(Boolean)
									.join(" · ") || p.name
							}
							onClick={() => applyProfileSelection(p)}
						>
							<span className="ds-ellipsis">{p.name}</span>
						</button>
					);
				})}
			</div>
		) : null;

	const sendButton = busy ? (
		<span
			className="ld-progress inline-flex items-center gap-1.5 min-h-[32px] text-(--ds-busy-text) text-[12.5px] whitespace-nowrap [&_svg]:size-3.5"
			role="status"
		>
			<Loader2Icon className="animate-spin" aria-hidden="true" />
			<span className="ld-progress-text">
				{launch ? stepText(launch) : "Starting…"}
			</span>
			{launch && (
				<span className="text-[var(--ds-text-3)] ds-num">{elapsed}s</span>
			)}
		</span>
	) : (
		<span className="inline-flex" title={draftWhy ?? undefined}>
			<PromptInputSubmit
				className={`send-btn${mobile ? " m-send" : ""}`}
				aria-label="Start agent"
				disabled={!!draftWhy || awaitingReceipt}
			>
				{mobile ? (
					<ArrowUpIcon className="size-[18px]" strokeWidth={2.6} />
				) : undefined}
			</PromptInputSubmit>
		</span>
	);

	const timeline = launch && launch.step !== "failed" && (
		<div className="max-w-[560px] text-center" aria-live="polite">
			{launch.step === "terminal" && !launch.reconnecting ? (
				<div className="flex flex-col items-center gap-2 px-4 py-3.5 rounded-[var(--ds-radius-lg)] bg-[var(--ds-needs-soft)] text-[var(--ds-text)] text-[length:var(--ds-text-secondary)]">
					<AgentStatus
						state="needs-you"
						needsReason="terminal"
						variant="soft"
					/>
					<p className="m-0">
						{launch.detail?.replace(/^Waiting in the terminal:\s*/i, "") ??
							"A dialog"}{" "}
						is open in the new terminal on {launch.machine}. Answer it there;
						your message goes out after that.
					</p>
					{launch.session && (
						<p className="m-0 inline-flex items-center gap-1.5 text-[var(--ds-text-2)]">
							<TerminalIcon className="size-3.5" aria-hidden="true" />
							<code>tmux attach -t {launch.session}</code>
						</p>
					)}
				</div>
			) : (
				<p className="ld-shimmer">{stepText(launch)}</p>
			)}
		</div>
	);

	return (
		<div
			className={`ds-stack flex-1 min-h-0 h-full${mobile ? " ld-phone" : ""}`}
			data-testid="launch-draft"
		>
			<div className="ld-body flex-1 min-h-0 flex flex-col items-center justify-center gap-[18px] px-4 py-6">
				<div className="max-w-[760px] text-center">{hero}</div>
				{profileRow}
				{selectedProfile && selectedProfile.tags.length > 0 && (
					<p className="m-0 text-center text-xs ds-muted">
						Profile tags: {selectedProfile.tags.join(", ")}
					</p>
				)}
				{mobile && (
					<div className="ld-chips flex flex-wrap justify-center gap-2">
						{controls}
					</div>
				)}
				{issuePickerOpen && (
					<IssuePicker
						cwd={cwd}
						provider={issueProvider}
						onProvider={setIssueProvider}
						onPick={(item) => {
							const text = `Work on ${item.provider.toUpperCase()} ${item.key}: ${item.title}${item.url ? `\n${item.url}` : ""}`;
							patch({ workspace: "worktree" });
							promptRef.current = text;
							if (ta.current) ta.current.value = text;
							setHasText(true);
							setIssuePickerOpen(false);
							persistDraft();
						}}
					/>
				)}
				{envHint}
				{shareWarning}
				{settingsOptions && !busy && (
					<details
						className="text-sm my-3"
						key={JSON.stringify([machine, harness])}
						open={settings.model || settings.effort ? true : undefined}
					>
						<summary className="cursor-pointer">First-turn settings</summary>
						<p className="muted">
							Leave blank for the provider default. The provider checks your
							choices before it receives the first message.
						</p>
						{(["model", "effort"] as const).map((kind) => (
							<label
								key={kind}
								className="ds-field inline-grid my-1.5 mr-3 text-sm text-[var(--ds-text)]"
							>
								{kind === "model" ? "Model ID" : "Reasoning effort"}
								<input
									type="text"
									className="ds-input text-[max(16px,0.875rem)]"
									maxLength={128}
									autoCapitalize="none"
									autoComplete="off"
									spellCheck={false}
									value={settings[kind] ?? ""}
									placeholder="Provider default"
									list={`${settingsId}-${kind}`}
									onChange={(e) =>
										patch({
											settings: { ...settings, [kind]: e.currentTarget.value },
										})
									}
								/>
								<datalist id={`${settingsId}-${kind}`}>
									{settingsOptions[kind]?.map(({ value, label }) => (
										<option key={value} value={value}>
											{label}
										</option>
									))}
								</datalist>
							</label>
						))}
					</details>
				)}

				{timeline}
				{launch?.uncertain && launch.session && (
					<p className="inline-flex items-center gap-1.5 text-[var(--ds-text-2)]">
						<TerminalIcon className="size-3.5" aria-hidden="true" />
						<code>tmux attach -t {launch.session}</code>
					</p>
				)}
				{error && (
					<p
						className="m-0 max-w-[560px] text-center text-[var(--ds-danger-text)] text-[13px]"
						role="alert"
					>
						{error}{" "}
						{launch?.nativeFallback && run.attempt ? (
							<button
								type="button"
								className="link"
								onClick={() => void useNative()}
							>
								Use native terminal on {launch.machine}
							</button>
						) : run.attempt && !launch?.uncertain ? (
							<button
								type="button"
								className="link"
								disabled={run.busy}
								onClick={() => {
									if (run.missing && run.attempt)
										void run.run(run.attempt.machine, run.attempt.params);
									else void run.check();
								}}
							>
								{run.missing ? "Retry same launch" : "Check launch status"}
							</button>
						) : launch?.uncertain ? (
							<>
								{launch.agentId && (
									<button
										type="button"
										className="link"
										onClick={() =>
											navigate({ view: "agent", id: launch.agentId! })
										}
									>
										Open original session
									</button>
								)}{" "}
								<button
									type="button"
									className="link"
									onClick={() => {
										run.clear();
										setError("");
									}}
								>
									Dismiss recovery
								</button>
							</>
						) : (
							<button
								type="button"
								className="link inline-flex items-center gap-1"
								onClick={() => setError("")}
							>
								<RotateCcwIcon className="size-3" aria-hidden="true" /> Try
								again
							</button>
						)}
					</p>
				)}
			</div>
			<div className={`composer ld-composer${mobile ? " m-composer" : ""}`}>
				<PromptInput
					keepTextOnSubmit
					onSubmit={submit}
					className={mobile ? "prompt m-prompt" : "prompt"}
				>
					<PromptInputBody>
						<PromptInputTextarea
							ref={ta}
							className="composer-input"
							placeholder="Ask anything"
							defaultValue={initialPrompt}
							aria-label="First message"
							disabled={busy}
							onChange={(e) => {
								const body = e.currentTarget.value;
								promptRef.current = body;
								setHasText(!!body.trim());
								persistDraft();
								if (handoff && params.handoff) {
									try {
										saveHandoff(params.handoff, { ...handoff, body });
									} catch {
										// The current draft remains editable.
									}
								}
							}}
						/>
					</PromptInputBody>
					{handoff && (
						<div className="flex flex-wrap items-center justify-end gap-x-4 gap-y-2 m-0 px-5 pt-1.5 text-xs text-muted-foreground">
							<a href={hrefFor(conversation(handoff.source, handoff.event))}>
								Open source conversation
							</a>
							{changedWorkspace && (
								<span>
									The new agent works in another folder: it gets the source's
									changes as a patch from inspect_agent.
								</span>
							)}
						</div>
					)}
					{mobile ? (
						sendButton
					) : (
						<PromptInputFooter className="composer-bar">
							<PromptInputTools className="composer-tools">
								{controls}
							</PromptInputTools>
							{!busy && (
								<span className="composer-hint hide-mobile">
									<Kbd keys={["mod", "enter"]} />{" "}
									{hasText ? "Start" : "Start without a message"}
								</span>
							)}
							{sendButton}
						</PromptInputFooter>
					)}
				</PromptInput>
				{draftWhy && !busy && !error && (
					<p className="m-0 px-1 text-xs ds-muted" data-testid="launch-why">
						{draftWhy}
					</p>
				)}
			</div>
		</div>
	);
}

export const Draft = observer(DraftImpl);
