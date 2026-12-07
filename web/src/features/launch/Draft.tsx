import {
	ArrowUpIcon,
	FolderGitIcon,
	FolderIcon,
	GitBranchIcon,
	Loader2Icon,
	RotateCcwIcon,
	TerminalIcon,
} from "lucide-react";
import { useEffect, useId, useMemo, useRef, useState } from "react";
import { api } from "../../api/client.ts";
import type {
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
import { hello } from "../../lib/store.ts";
import {
	conversation,
	loadHandoff,
	recordHandoff,
	saveHandoff,
} from "../handoff/model.ts";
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
	const run = useLaunchAttempt(
		JSON.stringify([
			"new",
			params.machine,
			params.project,
			params.cwd,
			...(params.handoff ? [params.handoff] : []),
		]),
	);
	const [initial] = useState(run.attempt);
	const [machine, setMachine] = useState(
		initial?.machine || params.machine || h?.machine || "",
	);
	const [machines, setMachines] = useState<string[]>([]);
	const [opts, setOpts] = useState<LaunchOptions | null>(null);
	const [optsError, setOptsError] = useState<string | null>(null);
	const [cwd, setCwd] = useState<string | null>(
		initial?.params.cwd || params.cwd || null,
	);
	const [extraPaths, setExtraPaths] = useState<string[]>([]);
	const [harness, setHarness] = useState<LaunchHarness | null>(
		initial?.params.harness ?? null,
	);
	const [settings, setSettings] = useState<LaunchSettings>({
		model: initial?.params.model,
		effort: initial?.params.effort,
	});
	const settingsId = useId();
	const [shared, setShared] = useState(initial?.params.shared === true);
	const [workspace, setWorkspace] = useState<"current" | "worktree">(
		initial?.params.workspace ?? "current",
	);
	const [refs, setRefs] = useState<LaunchRefs | null>(null);
	const [refsLoading, setRefsLoading] = useState(false);
	const [refsError, setRefsError] = useState<string | null>(null);
	const [base, setBase] = useState<string | null>(initial?.params.base ?? null);
	const [hasText, setHasText] = useState(
		!!(initial?.params.prompt ?? handoff?.body),
	);
	const ta = useRef<HTMLTextAreaElement>(null);
	const { launch, error, setError } = run;
	const elapsed = useElapsed(launch ? launch.startedAt : null);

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
				setHarness((cur) => {
					if (cur && o.harnesses.some((x) => x.id === cur && x.installed))
						return cur;
					return o.harnesses.find((x) => x.installed)?.id ?? cur ?? "claude";
				});
				setCwd((cur) => {
					if (cur) return cur;
					if (params.project) {
						const p =
							o.projects.find((x) => x.name === params.project) ??
							o.projects.find((x) => baseName(x.path) === params.project);
						if (p) return p.path;
					}
					return o.projects[0]?.path ?? null;
				});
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
					setBase((b) =>
						b && r.branches.some((x) => x.name === b)
							? b
							: (r.current ?? r.branches[0]?.name ?? null),
					);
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
		return [...names].map((m) => ({
			value: m,
			label: m,
			...(m === h?.machine ? { sub: "This machine" } : {}),
		}));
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

	/** Why Send can't go now, or null. */
	const why: string | null = optsError
		? optsError
		: !opts
			? `Loading ${machine}…`
			: !cwd
				? "Choose a project to start"
				: !harness
					? "Choose a harness"
					: workspace === "worktree" && refsLoading
						? "Preparing worktree"
						: workspace === "worktree" && refsError
							? refsError
							: workspace === "worktree" && refs && !refs.root
								? "That folder isn't a git repo. Use Current checkout."
								: workspace === "worktree" && !base
									? "Choose a base branch before creating a worktree."
									: null;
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
			...(workspace === "worktree" && base ? { base } : {}),
			...(text.trim() ? { prompt: text } : {}),
			...(settingsOptions && settings.model?.trim()
				? { model: settings.model.trim() }
				: {}),
			...(settingsOptions && settings.effort?.trim()
				? { effort: settings.effort.trim() }
				: {}),
		};
		await run.run(machine, p);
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

	const hero = (
		<h1 className="ld-headline">
			<span className="ld-word">Start an agent in</span>{" "}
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
				onChange={setCwd}
				testId="launch-project"
				extra={(q, close, setQuery) =>
					looksLikePath(q) ? (
						<button
							type="button"
							className="lp-extra"
							onClick={() => {
								setExtraPaths((x) => [q, ...x]);
								setCwd(q);
								close();
							}}
						>
							Use {q}
						</button>
					) : (
						<button
							type="button"
							className="lp-extra"
							onClick={() => setQuery("~/")}
						>
							Add path…
						</button>
					)
				}
			/>{" "}
			<span className="ld-word">on</span>{" "}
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
					setMachine(m);
					setSettings({});
					setCwd(null);
					setExtraPaths([]);
					setRefs(null);
					setBase(null);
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
					if (v === harness) return;
					setHarness(v as LaunchHarness);
					setSettings({});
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
				onChange={(v) => setWorkspace(v as "current" | "worktree")}
				testId="launch-workspace"
			/>
			{hello.value?.features.includes("session-sharing") && (
				<label>
					<input
						type="checkbox"
						checked={shared}
						onChange={(e) => setShared(e.target.checked)}
					/>{" "}
					Share session
				</label>
			)}
			{shared && (
				<p>
					Everyone admitted by this server can read the full history, direct
					this agent, and approve actions with its host access.
				</p>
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
					onChange={setBase}
					testId="launch-base"
				/>
			)}
		</>
	);

	const sendButton = busy ? (
		<span className="ld-progress" role="status">
			<Loader2Icon className="animate-spin" aria-hidden="true" />
			<span className="ld-progress-text">
				{launch ? stepText(launch) : "Starting…"}
			</span>
			{launch && <span className="ld-timer">{elapsed}s</span>}
		</span>
	) : (
		<span className="ld-send-wrap" title={draftWhy ?? undefined}>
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
		<div className="ld-timeline" aria-live="polite">
			{launch.step === "terminal" && !launch.reconnecting ? (
				<div className="ld-terminal">
					<AgentStatus
						state="needs-you"
						needsReason="terminal"
						variant="soft"
					/>
					<p>
						{launch.detail?.replace(/^Waiting in the terminal:\s*/i, "") ??
							"A dialog"}{" "}
						is open in the new terminal on {launch.machine}. Answer it there;
						your message goes out after that.
					</p>
					{launch.session && (
						<p className="ld-attach">
							<TerminalIcon aria-hidden="true" />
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
			className={`ld${mobile ? " ld-phone" : ""}`}
			data-testid="launch-draft"
		>
			<div className="ld-body">
				<div className="ld-hero">{hero}</div>
				{mobile && <div className="ld-chips">{controls}</div>}
				{settingsOptions && !busy && (
					<details
						className="ld-settings"
						key={JSON.stringify([machine, harness])}
						open={settings.model || settings.effort ? true : undefined}
					>
						<summary>First-turn settings</summary>
						<p className="muted">
							Leave blank for the provider default. The provider checks your
							choices before it receives the first message.
						</p>
						{(["model", "effort"] as const).map((kind) => (
							<label key={kind}>
								{kind === "model" ? "Model ID" : "Reasoning effort"}
								<input
									type="text"
									maxLength={128}
									autoCapitalize="none"
									autoComplete="off"
									spellCheck={false}
									value={settings[kind] ?? ""}
									placeholder="Provider default"
									list={`${settingsId}-${kind}`}
									onChange={(e) =>
										setSettings({ ...settings, [kind]: e.currentTarget.value })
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
					<p className="ld-attach">
						<TerminalIcon aria-hidden="true" />
						<code>tmux attach -t {launch.session}</code>
					</p>
				)}
				{error && (
					<p className="ld-error" role="alert">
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
								className="link"
								onClick={() => setError("")}
							>
								<RotateCcwIcon aria-hidden="true" /> Try again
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
							defaultValue={initial?.params.prompt ?? handoff?.body}
							aria-label="First message"
							disabled={busy}
							onChange={(e) => {
								const body = e.currentTarget.value;
								setHasText(!!body.trim());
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
						<div className="handoff-links">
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
					<p className="ld-why" data-testid="launch-why">
						{draftWhy}
					</p>
				)}
			</div>
		</div>
	);
}

export const Draft = observer(DraftImpl);
