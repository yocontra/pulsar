import {
	AlertTriangleIcon,
	ArrowLeftIcon,
	CornerDownLeftIcon,
	PlayIcon,
	SearchIcon,
	TerminalIcon,
} from "lucide-react";
import { type RefObject, useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import type { CommandCatalog, CommandEntry } from "../../api/types.ts";
import { harnessName } from "../../ds/index.ts";
import { ContentSkeleton } from "../../ds/ui/ContentSkeleton.tsx";
import { Select } from "../../ds/ui/select.tsx";
import { ErrorState } from "../../ds/ui/states.tsx";
import {
	commandLine,
	isDrastic,
	needsTerminal,
	partitionCommands,
	rankCommands,
	requiresArgs,
	runsInOneTap,
} from "../../lib/slash.ts";
import { usePopoverDismiss } from "../../lib/use-dismiss.ts";

const SOURCE: Record<CommandEntry["source"], string> = {
	builtin: "Built-in",
	project: "Project",
	user: "User",
	plugin: "Plugin",
	agent: "Agent",
};

type Filter = "all" | "commands" | "skills" | "terminal";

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

function CommandRow({
	c,
	active,
	runnable,
	onHover,
	onActivate,
	onInsert,
}: {
	c: CommandEntry;
	active: boolean;
	runnable: boolean;
	onHover: () => void;
	onActivate: (c: CommandEntry) => void;
	onInsert: (c: CommandEntry) => void;
}) {
	const terminal = needsTerminal(c) || !runnable;
	const oneTap = !terminal && runsInOneTap(c);
	const drastic = !terminal && isDrastic(c);
	return (
		<div
			className={`cmd-row${active ? " is-active" : ""}${terminal ? " is-off" : ""}`}
			role="option"
			tabIndex={-1}
			aria-selected={active}
			aria-disabled={terminal || undefined}
			onMouseEnter={onHover}
		>
			<button
				type="button"
				className="cmd-row-main"
				disabled={terminal}
				onClick={() => onActivate(c)}
			>
				<span className="cmd-row-head">
					<span className="font-mono font-medium">/{c.name}</span>
					{c.args && <span className="cmd-row-args font-mono">{c.args}</span>}
					<Badge c={c} />
				</span>
				<span className="cmd-row-desc">
					{terminal
						? c.terminalOnly
							? "Run in the agent’s terminal (tmux required)"
							: "Opens a dialog only the terminal can answer"
						: c.description}
				</span>
			</button>
			{!terminal && (
				<div className="cmd-row-actions">
					<button
						type="button"
						className="cmd-row-insert"
						aria-label={`Insert /${c.name}`}
						title={`Insert /${c.name} into message`}
						onClick={() => onInsert(c)}
					>
						<CornerDownLeftIcon aria-hidden="true" />
					</button>
					<span
						className={`cmd-row-pill${drastic ? " is-danger" : ""}`}
						aria-hidden="true"
					>
						{oneTap ? <PlayIcon /> : null}
						{oneTap ? "Run" : drastic && !c.args ? "Confirm" : "Configure"}
					</span>
				</div>
			)}
		</div>
	);
}

export function CommandPalette({
	open,
	busy,
	agentName,
	harness,
	triggerRef,
	rootEl,
	cat,
	error,
	recent,
	onRetry,
	onClose,
	onRun,
	onInsert,
}: {
	open: boolean;
	busy: boolean;
	agentName: string;
	harness: string;
	triggerRef: RefObject<HTMLButtonElement | null>;
	rootEl: HTMLElement | null;
	cat: CommandCatalog | null;
	error: { error: unknown } | null;
	recent: string[];
	onRetry: () => void;
	onClose: () => void;
	onRun: (c: CommandEntry, line: string) => void;
	onInsert: (c: CommandEntry) => void;
}) {
	const popRef = useRef<HTMLDivElement>(null);
	const searchRef = useRef<HTMLInputElement>(null);
	const argRef = useRef<HTMLInputElement>(null);
	const [q, setQ] = useState("");
	const [filter, setFilter] = useState<Filter>("all");
	const [selected, setSelected] = useState<CommandEntry | null>(null);
	const [argValue, setArgValue] = useState("");
	const [activeIdx, setActiveIdx] = useState(0);

	usePopoverDismiss(open, [triggerRef, popRef], () => {
		onClose();
		triggerRef.current?.focus();
	});

	useEffect(() => {
		if (!open) {
			setQ("");
			setFilter("all");
			setSelected(null);
			setArgValue("");
			setActiveIdx(0);
			return;
		}
		queueMicrotask(() => searchRef.current?.focus());
	}, [open]);

	useEffect(() => {
		if (!selected) return;
		setArgValue(selected.currentArgument ?? "");
		if (!selected.argumentChoices?.length && (selected.args || selected.skill))
			queueMicrotask(() => argRef.current?.focus());
	}, [selected]);

	const ranked = useMemo(
		() => (cat ? rankCommands(cat.commands, q, recent) : []),
		[cat, q, recent],
	);
	const parts = useMemo(
		() => partitionCommands(ranked, q ? [] : recent),
		[ranked, q, recent],
	);
	const runnableCount = cat?.runnable
		? cat.commands.filter((c) => !needsTerminal(c)).length
		: 0;

	const flatRows = useMemo(() => {
		if (!cat) return [];
		if (q) return ranked;
		switch (filter) {
			case "commands":
				return [...parts.recent.filter((c) => !c.skill), ...parts.commands];
			case "skills":
				return [...parts.recent.filter((c) => c.skill), ...parts.skills];
			case "terminal":
				return parts.terminalOnly;
			default:
				return [...parts.recent, ...parts.commands, ...parts.skills];
		}
	}, [cat, q, filter, ranked, parts]);

	useEffect(() => {
		setActiveIdx(0);
	}, [q, filter, open]);

	if (!open) return null;

	const activate = (c: CommandEntry) => {
		if (!cat?.runnable || needsTerminal(c)) return;
		if (runsInOneTap(c)) {
			onRun(c, `/${c.name}`);
			return;
		}
		setSelected(c);
	};

	const submitSelected = () => {
		if (!selected || busy) return;
		const trimmed = argValue.trim();
		const line = trimmed ? `/${selected.name} ${trimmed}` : `/${selected.name}`;
		if (requiresArgs(selected) && !trimmed) return;
		if (!commandLine(line)) return;
		onRun(selected, line);
	};

	const onKeyDown = (e: React.KeyboardEvent) => {
		if (e.key === "Escape") {
			e.preventDefault();
			e.stopPropagation();
			if (selected) {
				setSelected(null);
				queueMicrotask(() => searchRef.current?.focus());
			} else {
				onClose();
				triggerRef.current?.focus();
			}
			return;
		}
		if (selected) return;
		if (e.key === "ArrowDown") {
			e.preventDefault();
			setActiveIdx((i) => (flatRows.length ? (i + 1) % flatRows.length : 0));
		} else if (e.key === "ArrowUp") {
			e.preventDefault();
			setActiveIdx((i) =>
				flatRows.length ? (i - 1 + flatRows.length) % flatRows.length : 0,
			);
		} else if (
			e.key === "Enter" &&
			flatRows[activeIdx] &&
			document.activeElement === searchRef.current
		) {
			e.preventDefault();
			activate(flatRows[activeIdx]!);
		}
	};

	const label = harnessName(cat?.harness ?? harness);
	const needsConfirmOnly =
		selected &&
		isDrastic(selected) &&
		!selected.args &&
		!selected.argumentChoices?.length;
	const missingRequiredArg = selected
		? requiresArgs(selected) && !argValue.trim()
		: false;
	const candidateLine = selected
		? argValue.trim()
			? `/${selected.name} ${argValue.trim()}`
			: `/${selected.name}`
		: "";
	const invalidLine = Boolean(selected && !commandLine(candidateLine));

	let rowCursor = 0;
	const renderList = (list: CommandEntry[]) =>
		list.map((c) => {
			const idx = rowCursor++;
			return (
				<CommandRow
					key={c.name}
					c={c}
					active={idx === activeIdx}
					runnable={Boolean(cat?.runnable)}
					onHover={() => setActiveIdx(idx)}
					onActivate={activate}
					onInsert={onInsert}
				/>
			);
		});

	const panel = (
		<div
			ref={popRef}
			className="cmd-palette"
			role="dialog"
			aria-label={`${label} commands`}
			data-testid="commands-palette"
			onKeyDown={onKeyDown}
		>
			<div className="cmd-palette-head">
				<span className="cmd-palette-title">{label} commands</span>
				{cat && (
					<span
						className={`cmd-palette-badge${cat.runnable ? "" : " is-warn"}`}
					>
						{cat.runnable ? `${runnableCount} runnable` : "Terminal required"}
					</span>
				)}
			</div>

			{selected ? (
				<form
					className="cmd-runner"
					data-testid="command-runner"
					onSubmit={(e) => {
						e.preventDefault();
						submitSelected();
					}}
				>
					<div className="cmd-runner-top">
						<button
							type="button"
							className="cmd-runner-back"
							aria-label="Back to commands"
							onClick={() => {
								setSelected(null);
								queueMicrotask(() => searchRef.current?.focus());
							}}
						>
							<ArrowLeftIcon aria-hidden="true" />
							Back
						</button>
						<span className="font-mono font-semibold text-sm">
							/{selected.name}
						</span>
						{selected.args && (
							<span className="cmd-row-args font-mono">{selected.args}</span>
						)}
					</div>
					{selected.description && (
						<p className="cmd-runner-desc">{selected.description}</p>
					)}
					{isDrastic(selected) && (
						<p className="cmd-runner-warn" role="status">
							<AlertTriangleIcon aria-hidden="true" />
							<span>
								{needsConfirmOnly
									? `Run /${selected.name} in ${agentName}?`
									: `This command changes or ends ${agentName}’s session.`}
							</span>
						</p>
					)}
					{selected.argumentChoices?.length ? (
						<Select
							aria-label={`Argument for /${selected.name}`}
							value={argValue}
							onChange={(e) => setArgValue(e.currentTarget.value)}
						>
							<option value="">Choose an option</option>
							{selected.argumentChoices.map((choice) => (
								<option key={choice.value} value={choice.value}>
									{choice.label}
									{selected.currentArgument === choice.value && " (current)"}
								</option>
							))}
						</Select>
					) : (
						!needsConfirmOnly && (
							<input
								ref={argRef}
								type="text"
								className="cmd-runner-input"
								aria-label={`Arguments for /${selected.name}`}
								placeholder={selected.args || "Optional arguments…"}
								value={argValue}
								onChange={(e) => setArgValue(e.currentTarget.value)}
							/>
						)
					)}
					<div className="cmd-runner-actions">
						<button
							type="submit"
							className={`cmd-runner-submit${isDrastic(selected) ? " is-danger" : ""}`}
							disabled={busy || missingRequiredArg || invalidLine}
						>
							{isDrastic(selected)
								? `Confirm /${selected.name}`
								: `Run /${selected.name}`}
						</button>
						<button
							type="button"
							className="cmd-runner-secondary"
							onClick={() => onInsert(selected)}
						>
							Insert
						</button>
						<button
							type="button"
							className="cmd-runner-secondary"
							onClick={() => setSelected(null)}
						>
							Cancel
						</button>
					</div>
				</form>
			) : (
				<>
					<div className="cmd-palette-search">
						<SearchIcon aria-hidden="true" />
						<input
							ref={searchRef}
							type="search"
							placeholder="Filter commands and skills…"
							aria-label="Filter commands and skills"
							value={q}
							onChange={(e) => setQ(e.currentTarget.value.replace(/^\//, ""))}
						/>
					</div>

					{cat && !q && (
						<div
							className="cmd-palette-tabs"
							role="tablist"
							aria-label="Command category"
						>
							{(
								[
									["all", "All"],
									["commands", "Commands"],
									["skills", "Skills"],
									...(parts.terminalOnly.length
										? ([
												["terminal", `Terminal (${parts.terminalOnly.length})`],
											] as const)
										: []),
								] as Array<[Filter, string]>
							).map(([id, text]) => (
								<button
									key={id}
									type="button"
									role="tab"
									aria-selected={filter === id}
									className={`cmd-tab${filter === id ? " is-active" : ""}`}
									onClick={() => setFilter(id)}
								>
									{text}
								</button>
							))}
						</div>
					)}

					<div
						className="cmd-palette-body"
						role="listbox"
						aria-label="Commands"
					>
						{cat && !cat.runnable && (
							<p className="cmd-palette-note">
								<TerminalIcon aria-hidden="true" />
								<span>
									{cat.reason ??
										"Start this session in tmux to run commands from Pulsar."}
								</span>
							</p>
						)}
						{error ? (
							<ErrorState
								inline
								what="load commands"
								error={error.error}
								onRetry={onRetry}
							/>
						) : !cat ? (
							<ContentSkeleton
								layout="rows"
								rowClass="flex items-center gap-2 px-3 py-2"
								label="Loading commands"
							/>
						) : !ranked.length ? (
							<p className="m-0 px-3 py-4 text-center text-muted-foreground text-[length:var(--ds-text-caption)]">
								{q ? "No matching commands." : "No commands for this agent."}
							</p>
						) : q ? (
							<div className="cmd-group">
								<div className="cmd-group-title">Best matches</div>
								{renderList(ranked)}
							</div>
						) : filter === "terminal" ? (
							<div className="cmd-group">
								<p className="cmd-palette-hint">
									Start this session in tmux to run terminal-only commands from
									Pulsar.
								</p>
								{renderList(parts.terminalOnly)}
							</div>
						) : filter === "commands" ? (
							<div className="cmd-group">
								{renderList([
									...parts.recent.filter((c) => !c.skill),
									...parts.commands,
								])}
							</div>
						) : filter === "skills" ? (
							<div className="cmd-group">
								{renderList([
									...parts.recent.filter((c) => c.skill),
									...parts.skills,
								])}
							</div>
						) : (
							<>
								{parts.recent.length > 0 && (
									<div className="cmd-group">
										<div className="cmd-group-title">Recent</div>
										{renderList(parts.recent)}
									</div>
								)}
								{parts.commands.length > 0 && (
									<div className="cmd-group">
										<div className="cmd-group-title">Commands</div>
										{renderList(parts.commands)}
									</div>
								)}
								{parts.skills.length > 0 && (
									<div className="cmd-group">
										<div className="cmd-group-title">Skills</div>
										{renderList(parts.skills)}
									</div>
								)}
								{parts.terminalOnly.length > 0 && (
									<details className="cmd-terminal-group">
										<summary>
											Terminal only ({parts.terminalOnly.length})
										</summary>
										<p className="cmd-palette-hint">
											Start this session in tmux to run terminal-only commands
											from Pulsar.
										</p>
										{parts.terminalOnly.map((c) => (
											<CommandRow
												key={c.name}
												c={c}
												active={false}
												runnable={false}
												onHover={() => {}}
												onActivate={() => {}}
												onInsert={() => {}}
											/>
										))}
									</details>
								)}
							</>
						)}
					</div>
				</>
			)}
		</div>
	);

	return rootEl ? createPortal(panel, rootEl) : panel;
}
