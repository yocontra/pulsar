import {
	CheckIcon,
	ChevronDownIcon,
	SquareSlashIcon,
	TargetIcon,
	TerminalIcon,
} from "lucide-react";
import { type ReactNode, useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { api, ProveCancelled } from "../../api/client.ts";
import type {
	AgentModes,
	AgentRow,
	CommandCatalog,
	CommandEntry,
} from "../../api/types.ts";
import { observer } from "../../base/signals.ts";
import { harnessName } from "../../ds/index.ts";
import { ContentSkeleton } from "../../ds/ui/ContentSkeleton.tsx";
import { Select } from "../../ds/ui/select.tsx";
import { ErrorState } from "../../ds/ui/states.tsx";
import { apiErrorText } from "../../lib/api-error.ts";
import {
	ComposerListbox,
	useComposerAutocomplete,
} from "../../lib/composer-autocomplete.tsx";
import { setInputValue } from "../../lib/composer-draft.ts";
import { useComposerAction } from "../../lib/composer-menu.tsx";
import { shortModel } from "../../lib/format.ts";
import type { ComposerSlotProps } from "../../lib/registry.tsx";
import {
	commandLine,
	composerCommandAgent,
	insertText,
	needsTerminal,
	rankCommands,
	slashToken,
} from "../../lib/slash.ts";
import { showToast } from "../../lib/store.ts";
import { usePopoverDismiss } from "../../lib/use-dismiss.ts";
import { Picker } from "../launch/Picker.tsx";
import {
	catalogFor,
	chooseMode,
	modeControls,
	modeOptionLabel,
	modeSummary,
	noteRecent,
	recentFor,
	switchMode,
	toggleYolo,
	workModes,
	YOLO_EFFECT,
} from "./data.ts";
import "./slash.css";

const agentOf = (p: ComposerSlotProps): AgentRow | null =>
	p.target.kind === "agent" ? p.target.agent : null;

const SOURCE: Record<CommandEntry["source"], string> = {
	builtin: "Built-in",
	project: "Project",
	user: "User",
	plugin: "Plugin",
	agent: "Agent",
};

// A tag marks the exception: a built-in command has none.
function Badge({ c }: { c: CommandEntry }) {
	if (c.source === "builtin" && !c.skill) return null;
	return (
		<span
			className={`slash-item-tag flex-none px-1.5 rounded-[4px] text-[length:var(--ds-text-caption)] leading-[var(--ds-text-caption-lh)] ${
				c.source === "plugin"
					? "bg-[var(--ds-peer-soft)] text-[var(--ds-peer-text)]"
					: "bg-muted text-muted-foreground"
			}`}
		>
			{c.skill
				? c.source === "builtin"
					? "Skill"
					: `${SOURCE[c.source]} skill`
				: SOURCE[c.source]}
		</span>
	);
}

type CommandAgent = Pick<
	AgentRow,
	"id" | "harness" | "model" | "capabilities" | "status"
> & { controlsRevision?: string };

function useCatalog(agent: CommandAgent | null | undefined, want: boolean) {
	const agentId = agent?.id;
	const revision =
		agent?.capabilities?.controlsRevision ?? agent?.controlsRevision;
	const capabilities = `${revision}/${agent?.capabilities?.commands}/${agent?.capabilities?.skills}/${agent?.status}/${agent?.model ?? ""}`;
	const [cat, setCat] = useState<CommandCatalog | null>(null);
	const [error, setError] = useState<{ error: unknown } | null>(null);
	const [attempt, setAttempt] = useState(0);
	useEffect(() => {
		if (!agentId || !want) return;
		let live = true;
		catalogFor(agentId, capabilities).then(
			(c) => {
				if (!live) return;
				setCat(c);
				setError(null);
			},
			(e: unknown) => live && setError({ error: e }),
		);
		return () => {
			live = false;
		};
	}, [agentId, capabilities, want, attempt]);
	return {
		cat: cat?.agentId === agentId ? cat : null,
		error,
		retry: () => {
			setError(null);
			setAttempt((n) => n + 1);
		},
	};
}

const MENU_ID = "composer-slash";

function SlashMenuImpl(p: ComposerSlotProps) {
	const agent = composerCommandAgent(p.target, p.viaParent);
	const [text, setText] = useState("");
	const { cat, error, retry } = useCatalog(agent, text.startsWith("/"));
	const query =
		p.textarea.current &&
		p.textarea.current.selectionStart === p.textarea.current.selectionEnd
			? slashToken(text, p.textarea.current.selectionStart)?.q
			: undefined;
	const items = useMemo(
		() =>
			cat && query !== undefined
				? rankCommands(cat.commands, query, recentFor(cat.harness))
				: [],
		[cat, query],
	);

	const { open, active, setActive, listRef, pick } = useComposerAutocomplete<
		{ q: string; end: number },
		CommandEntry
	>({
		textarea: p.textarea,
		enabled: Boolean(agent),
		menuId: MENU_ID,
		detect: (ta) =>
			ta.selectionStart === ta.selectionEnd
				? slashToken(ta.value, ta.selectionStart)
				: null,
		tokenChanged: (t, dismissed) => t?.q !== dismissed,
		tokenEqual: (a, b) => a.q === b.q && a.end === b.end,
		dismissKey: (t) => t.q,
		items,
		allowShiftEnter: false,
		runCheckOnMount: true,
		onTextChange: setText,
		onPick: (c, o, ta) => {
			if (needsTerminal(c)) return { keepOpen: true };
			setInputValue(
				ta,
				insertText(c),
				0,
				o.end + (ta.value[o.end] === " " ? 1 : 0),
				{ focus: true },
			);
			return { dismiss: c.name };
		},
		deps: [agent?.id],
	});

	useEffect(() => setActive(0), [open?.q, setActive]);

	if (!agent) return null;

	if (!open) {
		const line = commandLine(text);
		if (!line || p.draft.files.value.length) return null;
		const asText = p.draft.asText.value;
		const name = line.split(" ")[0]!;
		const command = cat?.commands.find((c) => c.name === name.slice(1));
		const choices = !asText && cat?.runnable && command?.argumentChoices;
		return (
			<div className="slash-note" data-testid="slash-note">
				<TerminalIcon aria-hidden="true" />
				{choices && choices.length > 0 ? (
					<Select
						aria-label={`Argument for ${name}`}
						value={line.slice(name.length).trim()}
						onChange={(event) => {
							const ta = p.textarea.current;
							if (ta)
								setInputValue(
									ta,
									`${name} ${event.currentTarget.value}`,
									0,
									ta.value.length,
									{ focus: true },
								);
						}}
					>
						<option value="">Choose an option</option>
						{choices.map((choice) => (
							<option key={choice.value} value={choice.value}>
								{choice.label}
								{command?.currentArgument === choice.value && " (current)"}
							</option>
						))}
					</Select>
				) : (
					<span>
						{asText
							? "Sends as a message."
							: cat && !cat.runnable
								? (cat.reason ??
									"This agent does not take commands from Pulsar.")
								: `Runs ${line.split(" ")[0]} in ${agent.name}'s session.`}
					</span>
				)}
				<button
					type="button"
					className="link slash-note-action"
					onMouseDown={(e) => e.preventDefault()}
					onClick={() => {
						p.draft.asText.value = !asText;
					}}
				>
					{asText ? "Run as command" : "Send as text"}
				</button>
			</div>
		);
	}

	return (
		<ComposerListbox
			textarea={p.textarea}
			className="slash-menu"
			menuId={MENU_ID}
			ariaLabel="Commands"
			testId="slash-menu"
			listRef={listRef}
		>
			{cat && !cat.runnable && (
				<p className="m-0 p-2 text-[var(--ds-caution-text)] text-[length:var(--ds-text-caption)] [overflow-wrap:anywhere]">
					{cat.reason ?? "Pulsar can't run commands for this agent."}
				</p>
			)}
			{error ? (
				// biome-ignore lint/a11y/noStaticElementInteractions: keeps the focus in the message field, so the menu stays open; the button inside takes the click.
				<div onMouseDown={(e) => e.preventDefault()}>
					<ErrorState
						inline
						what="load commands"
						error={error.error}
						onRetry={retry}
					/>
				</div>
			) : !cat ? (
				<ContentSkeleton
					layout="rows"
					rowClass="flex items-center gap-2 px-3 py-2"
					label="Loading commands"
				/>
			) : !items.length ? (
				<p className="m-0 p-2 text-muted-foreground text-[length:var(--ds-text-caption)]">
					{query ? "No matching commands." : "No commands for this agent."}
				</p>
			) : (
				items.map((c, i) => (
					<div
						key={c.name}
						id={`${MENU_ID}-${i}`}
						role="option"
						tabIndex={-1}
						aria-selected={i === active}
						aria-disabled={needsTerminal(c) || undefined}
						className="slash-item"
						onMouseDown={(e) => {
							e.preventDefault();
							pick(c);
						}}
						onMouseEnter={() => setActive(i)}
					>
						<span className="slash-item-head">
							<span className="font-mono font-medium">/{c.name}</span>
							{c.args && (
								<span className="text-[var(--ds-text-3)] font-mono">
									{" "}
									{c.args}
								</span>
							)}
						</span>
						<span className="slash-item-desc">
							{needsTerminal(c)
								? c.terminalOnly
									? "Run this command in the agent’s terminal"
									: "Opens a dialog only the terminal can answer"
								: c.description}
						</span>
						<Badge c={c} />
					</div>
				))
			)}
		</ComposerListbox>
	);
}
export const SlashMenu = observer(SlashMenuImpl);

function SlashButtonPhone(p: ComposerSlotProps) {
	const agent = composerCommandAgent(p.target, p.viaParent);
	const [open, setOpen] = useState(false);
	const [mounted, setMounted] = useState(false);
	useComposerAction(
		agent
			? {
					id: "slash.commands",
					label: "Skills & Commands",
					icon: <SquareSlashIcon className="size-5" aria-hidden="true" />,
					order: 0,
					run: () => {
						setMounted(true);
						setOpen(true);
					},
				}
			: null,
	);
	if (!agent) return null;
	return (
		<>
			{mounted && (
				<CommandSheet
					agent={agent}
					agentName={agent.name}
					busy={p.busy}
					open={open}
					onClose={() => setOpen(false)}
					onClosed={() => setMounted(false)}
					onRun={p.runCommand}
					onInsert={(c) => {
						const ta = p.textarea.current;
						setOpen(false);
						if (!ta) return;
						noteRecent(agent.harness, c.name);
						p.draft.asText.value = false;
						// The command replaces a typed command, and keeps the rest.
						const end = slashToken(ta.value, 1)?.end ?? 0;
						setInputValue(
							ta,
							insertText(c),
							0,
							end && ta.value[end] === " " ? end + 1 : end,
							{ focus: true },
						);
					}}
				/>
			)}
		</>
	);
}

function CommandsChipDesktop(p: ComposerSlotProps) {
	const agent = composerCommandAgent(p.target, p.viaParent);
	const [open, setOpen] = useState(false);
	const [Palette, setPalette] = useState<typeof import("./palette.tsx") | null>(
		null,
	);
	const triggerRef = useRef<HTMLButtonElement>(null);
	const { cat, error, retry } = useCatalog(agent, open);
	useEffect(() => {
		if (!agent) return;
		setOpen(false);
	}, [agent?.id]);
	useEffect(() => {
		if (!open || Palette) return;
		void import("./palette.tsx").then(setPalette);
	}, [open, Palette]);
	if (!agent) return null;
	const rootEl = p.textarea.current?.closest<HTMLElement>(".composer") ?? null;
	const recent = cat ? recentFor(cat.harness) : [];
	return (
		<>
			<button
				ref={triggerRef}
				type="button"
				className="composer-chip commands-chip"
				data-testid="commands-chip"
				aria-haspopup="dialog"
				aria-expanded={open}
				title={`${harnessName(agent.harness)} commands (or type /)`}
				onClick={() => setOpen((v) => !v)}
			>
				<SquareSlashIcon aria-hidden="true" />
				<span>Commands</span>
			</button>
			{Palette && (
				<Palette.CommandPalette
					open={open}
					busy={p.busy}
					agentName={agent.name}
					harness={agent.harness}
					triggerRef={triggerRef}
					rootEl={rootEl}
					cat={cat}
					error={error}
					recent={recent}
					onRetry={retry}
					onClose={() => setOpen(false)}
					onRun={(c, line) => {
						setOpen(false);
						noteRecent(cat?.harness ?? agent.harness, c.name);
						p.runCommand(line);
					}}
					onInsert={(c) => {
						const ta = p.textarea.current;
						setOpen(false);
						if (!ta) return;
						noteRecent(cat?.harness ?? agent.harness, c.name);
						p.draft.asText.value = false;
						const end = slashToken(ta.value, 1)?.end ?? 0;
						setInputValue(
							ta,
							insertText(c),
							0,
							end && ta.value[end] === " " ? end + 1 : end,
							{ focus: true },
						);
					}}
				/>
			)}
		</>
	);
}

export const SlashButton = observer((p: ComposerSlotProps) =>
	p.compact ? <SlashButtonPhone {...p} /> : <CommandsChipDesktop {...p} />,
);

function CommandSheet({
	agent,
	agentName,
	busy,
	open,
	onClose,
	onClosed,
	onRun,
	onInsert,
}: {
	agent: CommandAgent;
	agentName: string;
	busy: boolean;
	open: boolean;
	onClose: () => void;
	onClosed: () => void;
	onRun: (line: string) => void;
	onInsert: (c: CommandEntry) => void;
}) {
	const [q, setQ] = useState("");
	const [Sheet, setSheet] = useState<typeof import("./sheet.tsx") | null>(null);
	useEffect(() => {
		void import("./sheet.tsx").then(setSheet);
	}, []);
	const { cat, error, retry } = useCatalog(agent, true);
	if (!Sheet) return null;
	const recent = cat ? recentFor(cat.harness) : [];
	const items = cat ? rankCommands(cat.commands, q, recent) : [];
	return (
		<Sheet.CommandSheetView
			open={open}
			onClose={onClose}
			onClosed={onClosed}
			agentName={agentName}
			busy={busy}
			q={q}
			onQuery={setQ}
			cat={cat}
			error={error}
			onRetry={retry}
			items={items}
			recent={q ? [] : items.filter((c) => recent.includes(c.name))}
			onInsert={onInsert}
			onRun={(c, line) => {
				onClose();
				noteRecent(cat?.harness ?? agent.harness, c.name);
				onRun(line);
			}}
		/>
	);
}

function useModes(agent: AgentRow | null) {
	const agentId = agent?.id;
	const status = agent?.status;
	const supported = agent?.capabilities?.modes;
	const revision = agent?.capabilities?.controlsRevision;
	const yolo = agent?.yolo;
	const [stale, setStale] = useState(false);
	const [m, setM] = useState<AgentModes | null>(null);
	const [tick, setTick] = useState(0);
	useEffect(() => {
		if (!agentId) return;
		let live = true;
		let reading = false;
		const refresh = async () => {
			if (reading || document.hidden) return;
			reading = true;
			try {
				const result = await api.modes(agentId);
				if (live) {
					setM(result);
					setStale(false);
				}
			} catch {
				if (live) setStale(true);
				if (live)
					setM(
						(previous) =>
							previous && {
								...previous,
								live: false,
								policyLive: false,
								canSwitch: false,
								canYolo: false,
								reason: "Session unavailable.",
							},
					);
			} finally {
				reading = false;
			}
		};
		void refresh();
		const timer = window.setInterval(refresh, 5000);
		document.addEventListener("visibilitychange", refresh);
		return () => {
			live = false;
			window.clearInterval(timer);
			document.removeEventListener("visibilitychange", refresh);
		};
	}, [agentId, status, supported, revision, yolo, tick]);
	return {
		stale,
		m: m?.agentId === agentId ? m : null,
		refresh: () => setTick((t) => t + 1),
	};
}

const goalLabels = {
	active: "Active goal",
	paused: "Paused goal",
	blocked: "Goal blocked",
	budget_limited: "Token limit reached",
	usage_limited: "Usage limit reached",
};
function GoalBar({
	goal: g,
	stale,
}: {
	goal: NonNullable<AgentModes["goal"]>;
	stale: boolean;
}) {
	const {
		tokensUsed: used,
		tokenBudget: budget,
		timeUsedSeconds: seconds,
		checks,
	} = g;
	const percent =
		budget && used != null ? Math.floor((100 * used) / budget) : null;
	return (
		<details
			className="session-goal"
			data-active={!stale && g.status === "active"}
		>
			<summary>
				<TargetIcon aria-hidden="true" />
				<strong>{stale ? "Last goal" : goalLabels[g.status]}</strong>
				<span className="truncate">{g.objective}</span>
				{percent != null && budget ? <small>{percent}% tokens</small> : null}
				<ChevronDownIcon aria-hidden="true" />
			</summary>
			<div>
				<p>{g.objective}</p>
				{g.lastCheck && (
					<p className="text-muted-foreground">Last check · {g.lastCheck}</p>
				)}
				{budget && used != null ? (
					<progress
						aria-label="Goal token budget used"
						value={used}
						max={budget}
					/>
				) : null}
				<small>
					{[
						used != null
							? `${used.toLocaleString()}${budget ? ` / ${budget.toLocaleString()}` : ""} tokens`
							: null,
						seconds != null
							? `${Math.floor(seconds / 60)}m ${seconds % 60}s`
							: null,
						checks != null ? `${checks} check${checks === 1 ? "" : "s"}` : null,
					]
						.filter(Boolean)
						.join(" · ")}
				</small>
			</div>
		</details>
	);
}

function ModeChipImpl(p: ComposerSlotProps) {
	const agent = agentOf(p);
	const { m: state, refresh, stale } = useModes(agent);
	const { activity, m } =
		agent && state ? modeControls(agent, state) : { activity: null, m: null };
	const slot = p.textarea.current
		?.closest(".composer")
		?.querySelector(".goal-slot");
	const goal =
		m?.goal && slot ? (
			createPortal(
				<GoalBar
					key={m.agentId + m.goal.objective}
					goal={m.goal}
					stale={stale}
				/>,
				slot,
			)
		) : activity && m ? (
			<span className="text-xs text-muted-foreground" title={m.reason}>
				{activity === "goal" ? "Goal" : "Loop"}
				{!m.live && " (last seen)"}
			</span>
		) : null;
	const [menu, setMenu] = useState(false);
	const [busy, setBusy] = useState(false);
	const box = useRef<HTMLDivElement>(null);
	const pop = useRef<HTMLDivElement>(null);
	usePopoverDismiss(menu, [box, pop], () => setMenu(false));
	if (
		!agent ||
		!m ||
		(!m.modes.length &&
			!m.current &&
			!m.canYolo &&
			!m.yolo &&
			!m.nativeYolo &&
			(!m.permissionPolicy || activity))
	)
		return goal;
	const yolo = !!(m.yolo || m.nativeYolo);
	const { label: summary, detail } = modeSummary(m);
	const label = activity && !yolo ? "Permissions" : summary;
	const title = [
		label,
		detail,
		activity ? null : m.canSwitch ? m.note : m.reason,
	]
		.filter(Boolean)
		.join(" · ");
	const chip = (
		<button
			type="button"
			className={`composer-chip mode-chip${m.live || !m.modes.length ? "" : " is-stale"}${m.current === "plan" ? " is-plan" : ""}${m.nativeYolo || (yolo && m.canYolo) ? " is-yolo" : ""}`}
			aria-haspopup="menu"
			aria-expanded={menu}
			aria-label={label === "Permissions" ? title : `Mode: ${title}`}
			title={title}
			disabled={busy}
			data-testid="mode-chip"
			data-yolo={yolo ? "true" : undefined}
			onClick={() => {
				if (p.compact) void chooseMode(agent).then(refresh);
				else {
					refresh();
					setMenu((x) => !x);
				}
			}}
		>
			<span className="truncate">{label}</span>
			<ChevronDownIcon aria-hidden="true" />
		</button>
	);
	if (p.compact)
		return (
			<>
				{goal}
				{chip}
			</>
		);
	const root = p.textarea.current?.closest<HTMLElement>(".composer");
	const docked = (el: ReactNode) => (root ? createPortal(el, root) : el);
	return (
		<div className="relative composer-opt" ref={box}>
			{goal}
			{label !== "Permissions" && (
				<span className="composer-opt-label" aria-hidden="true">
					Mode
				</span>
			)}
			{chip}
			{menu &&
				docked(
					<div
						ref={pop}
						className="mode-menu"
						role="menu"
						aria-label={activity ? "Permissions" : "Mode"}
						data-testid="mode-menu"
					>
						{detail && (
							<p className="m-0 p-2 text-muted-foreground text-[length:var(--ds-text-caption)]">
								{detail}
							</p>
						)}
						{m.modes.length > 0 && !m.canSwitch && (
							<p className="m-0 p-2 text-[var(--ds-caution-text)] text-[length:var(--ds-text-caption)]">
								{m.reason}
							</p>
						)}
						{m.modes.length > 0 && m.canSwitch && m.note && (
							<p className="m-0 p-2 text-muted-foreground text-[length:var(--ds-text-caption)]">
								{m.note}
							</p>
						)}
						{workModes(m).map((x) => (
							<button
								key={x.id}
								type="button"
								role="menuitemradio"
								aria-checked={x.id === m.current}
								className="mode-item"
								disabled={!m.canSwitch || x.id === m.current}
								onClick={async () => {
									setMenu(false);
									setBusy(true);
									await switchMode(agent, x.id, x.label);
									setBusy(false);
									refresh();
								}}
							>
								<span className="[&_svg]:size-3.5">
									{x.id === m.current && <CheckIcon aria-hidden="true" />}
								</span>
								<span className="mode-label">
									{modeOptionLabel(m, x.label)}
								</span>
								{x.hint && (
									<span className="col-start-2 text-muted-foreground text-[length:var(--ds-text-caption)]">
										{x.hint}
									</span>
								)}
							</button>
						))}
						{(m.canYolo || yolo) && (
							<>
								{m.modes.length > 0 && (
									<div
										className="h-px mx-1.5 my-1 bg-[var(--ds-hairline)]"
										role="separator"
									/>
								)}
								<button
									type="button"
									role="menuitemcheckbox"
									aria-checked={yolo}
									className="mode-item mode-item-yolo"
									data-testid="mode-yolo-toggle"
									onClick={async () => {
										setMenu(false);
										setBusy(true);
										await toggleYolo(agent, !yolo, m.nativeYolo);
										setBusy(false);
										refresh();
									}}
								>
									<span className="[&_svg]:size-3.5">
										{yolo && <CheckIcon aria-hidden="true" />}
									</span>
									<span className="mode-label">YOLO</span>
									<span className="col-start-2 text-muted-foreground text-[length:var(--ds-text-caption)]">
										{yolo ? "Turn off YOLO" : YOLO_EFFECT}
									</span>
								</button>
							</>
						)}
					</div>,
				)}
		</div>
	);
}
function ModelChip({
	agent,
	mobile,
}: {
	agent: CommandAgent;
	mobile: boolean;
}) {
	const [entry, setEntry] = useState<CommandEntry>();
	const [loading, setLoading] = useState(false);
	const [pending, setPending] = useState(false);
	const [error, setError] = useState("");
	const request = useRef<AbortController | null>(null);
	useEffect(() => () => request.current?.abort(), []);
	useEffect(
		() => setEntry((prev) => prev && { ...prev, currentArgument: undefined }),
		[agent.model],
	);
	async function load() {
		request.current?.abort();
		const controller = new AbortController();
		request.current = controller;
		setLoading(true);
		setError("");
		setEntry(undefined);
		try {
			const cat = await api.commands(agent.id, controller.signal);
			if (controller.signal.aborted) return;
			const model = cat.commands.find(
				(c) =>
					c.name === "model" &&
					c.source === "agent" &&
					!c.terminalOnly &&
					c.argumentChoices?.length,
			);
			if (model) setEntry(model);
			if (!cat.runnable || !model)
				setError(
					agent.harness === "claude" &&
						agent.capabilities?.surface === "attached"
						? "Claude Code needs tmux and a session-only model picker."
						: cat.reason || "This session does not offer model changes.",
				);
		} catch {
			if (!controller.signal.aborted)
				setError("Could not load models. Reopen to retry.");
		} finally {
			if (!controller.signal.aborted) setLoading(false);
		}
	}
	const options = entry?.argumentChoices ?? [];
	const selected = entry?.currentArgument ?? agent.model;
	const label = options.find((o) => o.value === selected)?.label;
	const busy = agent.status === "busy";
	async function choose(value: string) {
		if (pending || busy || error || value === selected) return;
		setPending(true);
		try {
			const result = await api.runCommand(agent.id, `/model ${value}`);
			if (result.result !== "ok") {
				showToast(result.detail || "Model change failed.", "warn");
				return;
			}
			setEntry((prev) => prev && { ...prev, currentArgument: value });
			showToast(
				`Model changed to ${options.find((o) => o.value === value)?.label ?? value}`,
			);
		} catch (e) {
			if (!(e instanceof ProveCancelled))
				showToast(apiErrorText(e, "change the model"), "warn");
		} finally {
			setPending(false);
		}
	}
	const why = busy ? "Wait for this turn to finish." : error;
	const picker = (
		<Picker
			label="Model"
			variant="model"
			testId="model-chip"
			mobile={mobile}
			value={selected}
			display={
				pending ? "Switching…" : label || shortModel(agent.model) || "Model"
			}
			search="Search models"
			loading={loading ? "Loading models" : null}
			disabled={pending}
			empty={why || "No matching models."}
			options={options.map((o) => ({
				...o,
				disabled: !!why,
				why,
				keywords: o.value,
			}))}
			extra={
				why && options.length
					? () => <p className="lp-note">{why}</p>
					: undefined
			}
			onOpen={load}
			onChange={choose}
		/>
	);
	return mobile ? (
		picker
	) : (
		<span className="composer-opt">
			<span className="composer-opt-label" aria-hidden="true">
				Model
			</span>
			{picker}
		</span>
	);
}

function SessionChips(p: ComposerSlotProps) {
	const a = composerCommandAgent(p.target, p.viaParent);
	return (
		<>
			<ModeChipImpl {...p} />
			{a &&
				a.status !== "gone" &&
				(("capabilities" in a && a.capabilities?.surface === "managed-acp") ||
					["claude", "opencode", "codex", "pi", "omp"].includes(a.harness)) && (
					<ModelChip key={a.id} agent={a} mobile={p.compact} />
				)}
		</>
	);
}
export const ModeChipDesktop = observer((p: ComposerSlotProps) =>
	p.compact ? null : <SessionChips {...p} />,
);
export const ModeChipPhone = observer((p: ComposerSlotProps) =>
	p.compact ? <SessionChips {...p} /> : null,
);
