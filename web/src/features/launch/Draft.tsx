import {
	CircleDotIcon,
	FolderGitIcon,
	FolderIcon,
	GitBranchIcon,
	Loader2Icon,
	RotateCcwIcon,
	TerminalIcon,
} from "lucide-react";
import {
	lazy,
	Suspense,
	useEffect,
	useId,
	useMemo,
	useReducer,
	useRef,
	useState,
} from "react";
import { canConvert } from "../../../../src/convert/harnesses.ts";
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
import { observer } from "../../base/signals.ts";
import {
	readJsonStorage,
	removeStorage,
	writeJsonStorage,
} from "../../base/storage.ts";
import {
	PromptInput,
	PromptInputBody,
	PromptInputFooter,
	PromptInputTextarea,
	PromptInputTools,
} from "../../components/ai-elements/prompt-input.tsx";
import { EmptyState, Select, Switch } from "../../ds/index.ts";
import { HarnessGlyph, harnessName } from "../../ds/ui/agent-avatar.tsx";
import { ContentSkeleton } from "../../ds/ui/ContentSkeleton.tsx";
import { Kbd } from "../../ds/ui/kbd.tsx";
import { AgentStatus } from "../../ds/ui/status.tsx";
import { addAgentDraftText } from "../../lib/composer-draft.ts";
import { consumeDraftSeed } from "../../lib/draft-seed.ts";
import { hrefFor, navigate } from "../../lib/router.ts";
import { can, hello, recent } from "../../lib/store.ts";
import {
	conversation,
	loadHandoff,
	saveHandoff,
} from "../../session/handoff.ts";
import { handoffBody, noteOf } from "../handoff/message.ts";
import { ModeSwitch } from "./ModeSwitch.tsx";
import { Picker, type PickerOption } from "./Picker.tsx";
import {
	HARNESS_LABEL,
	launchError,
	launchOptions,
	launchRefs,
	leastBusyMachine,
	newNonce,
	stepText,
	useLaunchAttempt,
} from "./state.ts";

const tilde = (path: string, home?: string) =>
	home && (path === home || path.startsWith(`${home}/`))
		? `~${path.slice(home.length)}`
		: path;
const looksLikePath = (q: string) =>
	q.startsWith("/") || q === "~" || q.startsWith("~/");
const baseName = (p: string) => p.replace(/\/+$/, "").split("/").pop() || p;
const session = () => globalThis.sessionStorage;
const FORGES = [
	["all", "All sources"],
	["github", "GitHub"],
	["gitlab", "GitLab"],
	["linear", "Linear"],
	["jira", "Jira"],
] as const;
const EXTRA_CLS =
	"lp-extra block w-full text-left mt-1 px-2 py-1.5 border-0 border-t border-(--ds-hairline) bg-transparent text-(--ds-text-2) [font:inherit] text-(length:--ds-text-secondary) cursor-pointer rounded-b-sm ds-ellipsis hover:bg-accent";

function useElapsed(since: number | null) {
	const [now, setNow] = useState(Date.now());
	useEffect(() => {
		if (since === null) return;
		const t = setInterval(() => setNow(Date.now()), 1000);
		return () => clearInterval(t);
	}, [since]);
	return since === null ? 0 : Math.max(0, Math.round((now - since) / 1000));
}

function useLiveEffect(
	fn: (isLive: () => boolean, signal: AbortSignal) => void,
	deps: readonly unknown[],
) {
	useEffect(() => {
		const ac = new AbortController();
		fn(() => !ac.signal.aborted, ac.signal);
		return () => ac.abort();
	}, deps);
}

export interface DraftParams {
	sensitive?: string;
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

	useLiveEffect(
		(live, signal) => {
			setLoading(true);
			const qs = new URLSearchParams({ provider });
			if (cwd) qs.set("cwd", cwd);
			request<{ items: ForgeIssueItem[] }>(`/forges/issues?${qs.toString()}`, {
				signal,
			})
				.then((res) => live() && setIssues(res.items))
				.catch(() => live() && setIssues([]))
				.finally(() => live() && setLoading(false));
		},
		[provider, cwd],
	);

	return (
		<div
			className="ds-card w-[min(560px,100%)] mt-1 mx-auto px-3 py-2.5 grid gap-2"
			role="region"
			aria-label="Start from issue"
		>
			<Select
				aria-label="Issue source"
				value={provider}
				onChange={(e) =>
					onProvider(e.currentTarget.value as ForgeProvider | "all")
				}
				options={FORGES.map(([value, label]) => ({ value, label }))}
			/>
			{loading ? (
				<ContentSkeleton
					layout="rows"
					rowClass="flex items-center gap-2 p-1"
					label="Loading issues"
				/>
			) : issues.length === 0 ? (
				<EmptyState text="No open issues found for this workspace." />
			) : (
				<ul className="list-none m-0 p-0 max-h-[200px] overflow-y-auto grid gap-1">
					{issues.map((item) => (
						<li key={item.id} className="min-w-0">
							<button
								type="button"
								className="ld-issue-row w-full min-w-0 flex items-center gap-2 min-h-(--ds-hit) px-2 py-1.5 border-0 rounded-lg bg-transparent text-(--ds-text) text-(length:--ds-text-secondary) text-left cursor-pointer hover:bg-(--ds-surface-hover)"
								onClick={() => onPick(item)}
							>
								<span className="ds-pill flex-none text-(length:--ds-text-caption)">
									{FORGES.find(([p]) => p === item.provider)?.[1] ??
										item.provider}
								</span>
								<span className="flex-none max-w-[35%] font-mono ds-num text-(--ds-text-2) ds-ellipsis">
									{item.key}
								</span>
								<span className="ld-issue-title ds-ellipsis flex-1 min-w-0">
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
			return {
				...state,
				base:
					state.base && refs.branches.some((x) => x.name === state.base)
						? state.base
						: (refs.current ?? refs.branches[0]?.name ?? null),
			};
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

function TmuxNote({
	sessionName,
	className = "",
}: {
	sessionName: string;
	className?: string;
}) {
	return (
		<p
			className={`inline-flex items-center gap-1.5 text-[var(--ds-text-2)] ${className}`}
		>
			<TerminalIcon className="size-3.5 flex-none" aria-hidden="true" />
			<span className="min-w-0 [overflow-wrap:anywhere]">
				To check in a terminal on that machine, run{" "}
				<code>tmux attach -t {sessionName}</code>
			</span>
		</p>
	);
}

const Sensitive = lazy(() => import("./Sensitive.tsx"));
function DraftImpl({
	params,
	mobile,
}: {
	params: DraftParams;
	mobile: boolean;
}) {
	const h = hello.value;
	const [sensitive, setSensitive] = useState(params.sensitive === "1");
	const [handoff] = useState(() => loadHandoff(params.handoff));
	const [brief, setBrief] = useState(false);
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
	const whyId = useId();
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
		(handoff && initial?.params.prompt
			? noteOf(initial.params.prompt, handoff.technical)
			: initial?.params.prompt) ??
		seed?.prompt ??
		savedDraft?.prompt ??
		handoff?.note ??
		"";
	const promptRef = useRef(initialPrompt);
	// Text that came back from the Sensitive screen stays out of storage
	// until the operator edits it here.
	const heldRef = useRef(false);
	const [hasText, setHasText] = useState(!!initialPrompt.trim());
	const ta = useRef<HTMLTextAreaElement>(null);
	const issueText = useRef("");
	const { launch, error, setError } = run;
	const elapsed = useElapsed(launch ? launch.startedAt : null);

	const setBody = (body: string) => {
		promptRef.current = body;
		setHasText(!!body.trim());
		persistDraft();
		if (handoff && params.handoff) {
			try {
				saveHandoff(params.handoff, { ...handoff, note: body });
			} catch {}
		}
	};
	const persistDraft = () => {
		if (!run.attempt && !sensitive)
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
					prompt: heldRef.current ? "" : promptRef.current,
				},
				session(),
			);
	};

	useEffect(persistDraft, [form, sensitive]);

	useLiveEffect(
		(live, signal) =>
			void request<{ items: AgentProfile[] }>("/profiles", { signal })
				.then((r) => live() && setProfiles(r.items))
				.catch(() => {}),
		[],
	);

	useLiveEffect(
		(live, signal) => {
			if (workspace !== "worktree" || !cwd) return setEnvFiles(null);
			const mParam =
				machine && machine !== "auto"
					? `&machine=${encodeURIComponent(machine)}`
					: "";
			request<{ envFiles: string[] }>(
				`/launch/env-files?cwd=${encodeURIComponent(cwd)}${mParam}`,
				{ signal },
			)
				.then((r) => live() && setEnvFiles(r.envFiles))
				.catch(() => live() && setEnvFiles(null));
		},
		[workspace, cwd, machine],
	);

	useLiveEffect(
		(live) => {
			if (h?.workers) return setMachines(h.workers);
			api
				.facets({ selector: "*", facet: "machine", top: 100 })
				.then((f) => live() && setMachines(f.values.map((v) => v.value)))
				.catch(() => {});
		},
		[h?.workers],
	);

	useLiveEffect(
		(live) => {
			setOpts(null);
			setOptsError(null);
			if (machine === "auto") {
				leastBusyMachine().then(
					(m) => live() && dispatch({ type: "machine", machine: m }),
					(e: unknown) => live() && setOptsError(launchError(e, machine)),
				);
				return;
			}
			launchOptions(machine).then(
				(o) => {
					if (!live()) return;
					setOpts(o);
					dispatch({ type: "opts", opts: o, project: params.project });
				},
				(e: unknown) => live() && setOptsError(launchError(e, machine)),
			);
		},
		[machine],
	);

	useLiveEffect(
		(live) => {
			if (workspace !== "worktree" || !cwd) return;
			setRefs(null);
			setRefsError(null);
			setRefsLoading(true);
			launchRefs(machine, cwd)
				.then(
					(r) => {
						if (!live()) return;
						setRefs(r);
						dispatch({ type: "refs", refs: r });
					},
					(e: unknown) => live() && setRefsError(launchError(e, machine)),
				)
				.finally(() => live() && setRefsLoading(false));
		},
		[workspace, cwd, machine],
	);

	useEffect(() => {
		if (!launch) return;
		if (launch.step === "done" && launch.agentId) {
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
		label: HARNESS_LABEL[x.id] ?? x.label,
		icon: <HarnessGlyph harness={x.id} size={14} />,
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
									? "Use Current checkout for folders outside Git."
									: !base
										? "Choose a base branch before creating a worktree."
										: null)));
	const settingsOptions = opts?.harnesses.find(
		(entry) => entry.id === harness,
	)?.settings;
	const busy = run.busy || (!!launch && launch.step !== "failed");
	const awaitingReceipt = !!run.attempt && (!launch || !!launch.uncertain);
	// The source's own session file is on its machine.
	const sameMachine =
		!!handoff &&
		!handoff.source.includes("/sub:") &&
		opts?.machineId === handoff.sourceMachine;
	const converts =
		!brief &&
		sameMachine &&
		canConvert(handoff.sourceHarness) &&
		!!opts?.harnesses.find((entry) => entry.id === harness)?.converts;
	const lineage = sameMachine
		? { parentAgentId: handoff.source, lineageKind: "handoff" as const }
		: {};
	const draftWhy =
		params.handoff && !handoff
			? "This handoff draft is no longer available in this tab."
			: (why ??
				(hasText || handoff ? null : "Write a first message to start."));
	const changedWorkspace =
		handoff &&
		(opts?.machineId !== handoff.sourceMachine ||
			cwd !== handoff.sourceCwd ||
			workspace === "worktree");
	const selectedProfile = profileId
		? (profiles.find((p) => p.id === profileId) ?? null)
		: null;

	const destinations =
		hasText &&
		!shared &&
		!params.handoff &&
		!sensitive &&
		!busy &&
		!run.attempt &&
		can("send") &&
		cwd &&
		opts
			? recent.value.filter(
					(a) =>
						!a.archived &&
						a.state !== "offline" &&
						a.sessionFrom !== "folder" &&
						a.machineId === opts.machineId &&
						a.cwd === cwd &&
						!a.id.includes("/sub:"),
				)
			: [];
	async function submit(text: string) {
		if (draftWhy || busy || awaitingReceipt || !cwd || !harness) return;
		const prompt =
			handoff && !converts ? handoffBody(handoff.technical, text) : text;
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
			...(prompt.trim() ? { prompt } : {}),
			...lineage,
			...(converts ? { convert: true as const } : {}),
			...(settingsOptions && settings.model?.trim()
				? { model: settings.model.trim() }
				: {}),
			...(settingsOptions && settings.effort?.trim()
				? { effort: settings.effort.trim() }
				: {}),
		};
		// The stored draft stays until the launch is done: it can still fail.
		await run.run(machine, p);
	}

	async function useNative() {
		if (!launch?.nativeFallback || !run.attempt || busy) return;
		const prompt = ta.current?.value ?? promptRef.current;
		await run.run(run.attempt.machine, {
			nonce: newNonce(),
			cwd: launch.cwd,
			harness: launch.harness,
			workspace: "current",
			native: true,
			...(shared && { shared: true }),
			...(handoff
				? { prompt: handoffBody(handoff.technical, prompt), ...lineage }
				: prompt.trim() && { prompt }),
		});
	}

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
				onChange={(v) =>
					v !== harness && patch({ harness: v as LaunchHarness, settings: {} })
				}
				testId="launch-harness"
				rowLabel={mobile}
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
				rowLabel={mobile}
			/>
			{workspace === "worktree" && (
				<>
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
						rowLabel={mobile}
					/>
					<label className="lp-chip ld-toggle">
						<span className="ds-ellipsis">Copy .env files</span>
						<Switch
							checked={copyEnv}
							onChange={(on) => patch({ copyEnv: on })}
						/>
					</label>
				</>
			)}
			{settingsOptions &&
				!busy &&
				(["model", "effort"] as const).map((kind) => {
					const name = kind === "model" ? "Model" : "Effort";
					const list = settingsOptions[kind] ?? [];
					const now = settings[kind]?.trim() ?? "";
					return (
						<Picker
							key={kind}
							label={name}
							mobile={mobile}
							rowLabel={mobile}
							value={now}
							display={
								list.find((o) => o.value === now)?.label ||
								now ||
								(mobile ? "Default" : `Default ${kind}`)
							}
							options={[
								{ value: "", label: "Provider default" },
								...list.map(({ value, label }) => ({ value, label })),
							]}
							search={
								kind === "model"
									? "Search or type a model…"
									: "Search or type an effort…"
							}
							empty="No match. You can use what you typed."
							onChange={(v) => patch({ settings: { ...settings, [kind]: v } })}
							extra={(q, close) =>
								q ? (
									<button
										type="button"
										className={EXTRA_CLS}
										onClick={() => {
											patch({
												settings: { ...settings, [kind]: q.slice(0, 128) },
											});
											close();
										}}
									>
										Use {q}
									</button>
								) : null
							}
							testId={`launch-${kind}`}
						/>
					);
				})}
			{hello.value?.features.includes("session-sharing") && (
				<label
					className="lp-chip ld-toggle"
					title="Everyone admitted by this server can read and direct this agent."
				>
					<span className="ds-ellipsis">Share session</span>
					<Switch checked={shared} onChange={(on) => patch({ shared: on })} />
				</label>
			)}
			<button
				type="button"
				className="lp-chip ld-issue-btn"
				aria-expanded={issuePickerOpen}
				onClick={() => setIssuePickerOpen((v) => !v)}
			>
				<CircleDotIcon aria-hidden="true" />
				<span className="ds-ellipsis">From issue…</span>
			</button>
		</>
	);

	const sendButton = busy ? (
		<span
			className="ld-progress inline-flex items-center gap-1.5 min-w-0 min-h-[32px] text-(--ds-busy-text) text-(length:--ds-text-secondary) [&_svg]:size-3.5 [&_svg]:flex-none"
			role="status"
		>
			<Loader2Icon className="animate-spin" aria-hidden="true" />
			<span className="ld-progress-text ds-ellipsis">
				{launch ? stepText(launch) : "Starting…"}
			</span>
			{launch && (
				<span className="text-[var(--ds-text-3)] ds-num">{elapsed}s</span>
			)}
		</span>
	) : (
		<button
			type="submit"
			className="ds-btn is-primary ld-start"
			disabled={!!draftWhy || awaitingReceipt}
			aria-describedby={draftWhy ? whyId : undefined}
		>
			Start agent
		</button>
	);

	if (sensitive)
		return (
			<Suspense fallback="Opening…">
				<Sensitive
					cwd={cwd ?? ""}
					harness={harness ?? "kiro"}
					draft={promptRef.current}
					back={(text) => {
						heldRef.current = !!text;
						promptRef.current = text;
						setHasText(!!text.trim());
						setSensitive(false);
					}}
				/>
			</Suspense>
		);
	return (
		<div
			className={`ds-stack flex-1 min-h-0 h-full${mobile ? " ld-phone" : ""}`}
			data-testid="launch-draft"
		>
			<div className="ld-body flex-1 min-h-0 flex flex-col items-center justify-center gap-[18px] px-4 py-6 [.ld-phone_&]:px-[16px]">
				{!handoff && !busy && (
					<ModeSwitch
						value="standard"
						onChange={(mode) => {
							if (mode !== "sensitive") return;
							// The draft moves to the sensitive screen in memory only.
							removeStorage(draftStorageKey, session());
							setSensitive(true);
						}}
					/>
				)}
				<div className="ld-target max-w-[760px] text-center">
					<div
						className={`ld-headline m-0 font-normal text-foreground${mobile ? "" : " text-2xl sm:text-[30px] leading-[1.35] tracking-(--ds-tracking-title)"}`}
					>
						<span className="text-(--ds-text-2)">
							{mobile ? "Project" : "Start an agent in"}
						</span>{" "}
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
							extra={(q, close, setQuery) => (
								<button
									type="button"
									className={EXTRA_CLS}
									onClick={() => {
										if (looksLikePath(q)) {
											patch({ extraPaths: [q, ...extraPaths], cwd: q });
											close();
										} else setQuery("~/");
									}}
								>
									{looksLikePath(q) ? `Use ${q}` : "Add path…"}
								</button>
							)}
						/>{" "}
						<span className="text-(--ds-text-2)">
							{mobile ? "Machine" : "on"}
						</span>{" "}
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
					</div>
				</div>
				{profiles.length > 0 && (
					<div
						className="ld-profiles"
						role="group"
						aria-label="Launch profiles"
					>
						{profileId && (
							<button
								type="button"
								className="ds-btn is-sm ld-profile-clear"
								onClick={() => dispatch({ type: "profile", profile: null })}
							>
								Clear profile
							</button>
						)}
						{profiles.map((p) => {
							const active = profileId === p.id;
							return (
								<button
									key={p.id}
									type="button"
									className="ld-profile"
									aria-pressed={active}
									onClick={() => dispatch({ type: "profile", profile: p })}
								>
									{p.harness ? (
										<HarnessGlyph harness={p.harness} size={20} />
									) : (
										<TerminalIcon aria-hidden="true" />
									)}
									<span>
										<strong>{p.name}</strong>
										<small>
											{[
												p.harness && harnessName(p.harness),
												p.model,
												p.worktree ? "New worktree" : "Current checkout",
											]
												.filter(Boolean)
												.join(" · ")}
										</small>
									</span>
								</button>
							);
						})}
					</div>
				)}
				{selectedProfile && selectedProfile.tags.length > 0 && (
					<p className="ld-note">
						Profile tags: {selectedProfile.tags.join(", ")}
					</p>
				)}
				{mobile && (
					<div className="ld-chips" role="group" aria-label="Options">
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
							const typed = promptRef.current;
							const body =
								typed.trim() && typed !== issueText.current
									? `${text}\n\n${typed}`
									: text;
							issueText.current = text;
							patch({ workspace: "worktree" });
							if (ta.current) ta.current.value = body;
							setIssuePickerOpen(false);
							setBody(body);
						}}
					/>
				)}
				{workspace === "worktree" && envFiles !== null && (
					<p className="ld-note">
						{envFiles.length > 0
							? `${envFiles.length} .env ${envFiles.length === 1 ? "file" : "files"} detected: ${envFiles.join(", ")}`
							: "No .env files found"}
					</p>
				)}
				{shared && (
					<p className="ld-note">
						Everyone admitted by this server can read the full history, direct
						this agent, and approve actions with its host access.
					</p>
				)}
				{launch && launch.step !== "failed" && (
					<div className="max-w-[560px] text-center" aria-live="polite">
						{launch.step === "terminal" && !launch.reconnecting ? (
							<div className="flex flex-col items-center gap-2 px-4 py-3.5 rounded-[var(--ds-radius-lg)] bg-[var(--ds-needs-soft)] text-[var(--ds-text)] text-[length:var(--ds-text-secondary)]">
								<AgentStatus
									state="needs-you"
									needsReason="terminal"
									variant="soft"
								/>
								<p className="m-0">
									{launch.detail?.replace(
										/^Waiting in the terminal:\s*/i,
										"",
									) ?? "A dialog"}{" "}
									is open in the new terminal on {launch.machine}. Answer it
									there; your message goes out after that.
								</p>
								{launch.session && (
									<TmuxNote sessionName={launch.session} className="m-0" />
								)}
							</div>
						) : (
							<p className="ld-shimmer">{stepText(launch)}</p>
						)}
					</div>
				)}
				{launch?.uncertain && launch.session && (
					<TmuxNote sessionName={launch.session} />
				)}
				{error && (
					<p className="ld-error" role="alert">
						{error}{" "}
						{converts && !run.attempt && !launch?.uncertain && (
							<>
								<button
									type="button"
									className="link"
									onClick={() => {
										setBrief(true);
										setError("");
									}}
								>
									Give instructions instead
								</button>{" "}
							</>
						)}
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
								onClick={() =>
									run.missing && run.attempt
										? void run.run(run.attempt.machine, run.attempt.params)
										: void run.check()
								}
							>
								{run.missing ? "Try again" : "Check if it started"}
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
									Dismiss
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
							placeholder={
								handoff
									? "Add a message (optional)"
									: "First message for the agent"
							}
							defaultValue={promptRef.current}
							aria-label="First message"
							disabled={busy}
							onChange={(e) => {
								heldRef.current = false;
								setBody(e.currentTarget.value);
							}}
						/>
					</PromptInputBody>
					{handoff && (
						<div className="flex flex-wrap items-center justify-end gap-x-4 gap-y-2 m-0 px-5 pt-1.5 text-xs text-muted-foreground">
							{harness && opts && (
								<span data-testid="handoff-mode">
									{converts
										? `${HARNESS_LABEL[harness]} continues the full conversation.`
										: `${HARNESS_LABEL[harness]} gets instructions to read the conversation. Pulsar cannot convert it here.`}
								</span>
							)}
							<a href={hrefFor(conversation(handoff.source, handoff.event))}>
								Open source conversation
							</a>
							{changedWorkspace && (
								<span>
									{converts
										? "The new agent works in another folder. Changes that are not committed stay in the source folder."
										: "The new agent works in another folder: it gets the source's changes as a patch."}
								</span>
							)}
						</div>
					)}
					{mobile ? (
						<span className="ld-start-row">{sendButton}</span>
					) : (
						<PromptInputFooter className="composer-bar">
							<PromptInputTools className="composer-tools">
								{controls}
							</PromptInputTools>
							{!busy && hasText && (
								<span className="composer-hint hide-mobile">
									<Kbd keys={["mod", "enter"]} />
								</span>
							)}
							{sendButton}
						</PromptInputFooter>
					)}
				</PromptInput>
				{destinations.length > 0 && (
					<div className="ld-continue">
						<span className="flex-none" aria-hidden="true">
							Continue in
						</span>
						<Select
							value=""
							aria-label="Continue in an existing conversation"
							wrapClassName="min-w-0"
							onChange={(e) => {
								const dest = destinations.find(
									(a) => a.id === e.currentTarget.value,
								);
								const text = ta.current?.value;
								if (!dest || !text?.trim()) return;
								const failure = addAgentDraftText(dest.id, text);
								if (failure) {
									setError(failure);
									return;
								}
								if (ta.current) ta.current.value = "";
								promptRef.current = "";
								setHasText(false);
								persistDraft();
								navigate({ view: "agent", id: dest.id });
							}}
						>
							<option disabled value="">
								Existing conversation…
							</option>
							{destinations.map((a) => (
								<option key={a.id} value={a.id}>
									{a.name}
									{a.branch ? ` · ${a.branch}` : ""}
								</option>
							))}
						</Select>
					</div>
				)}
				{draftWhy && !busy && !error && (
					<p className="ld-why" id={whyId} data-testid="launch-why">
						{draftWhy}
					</p>
				)}
			</div>
		</div>
	);
}

export const Draft = observer(DraftImpl);
