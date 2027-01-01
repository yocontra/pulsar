import { ListItem, Searchbar } from "konsta/react";
import { AlertTriangleIcon } from "lucide-react";
import { useEffect, useRef, useState } from "react";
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
	requiresArgs,
	runsInOneTap,
} from "../../lib/slash.ts";
import { GroupedList } from "../../mobile-ui/GroupedList.tsx";
import { SheetShell } from "../../mobile-ui/SheetShell.tsx";

const SOURCE: Record<CommandEntry["source"], string> = {
	builtin: "Built-in",
	project: "Project",
	user: "User",
	plugin: "Plugin",
	agent: "Agent",
};

function Row({
	c,
	runnable,
	onInsert,
	onRun,
	onConfigure,
}: {
	c: CommandEntry;
	runnable: boolean;
	onInsert: (c: CommandEntry) => void;
	onRun: (c: CommandEntry, line: string) => void;
	onConfigure: (c: CommandEntry) => void;
}) {
	const terminal = needsTerminal(c);
	const direct = runnable && runsInOneTap(c);
	const configurable = runnable && !terminal && !direct;
	return (
		<ListItem
			className={terminal ? "slash-row is-off" : "slash-row"}
			title={
				<button
					type="button"
					className="slash-insert"
					disabled={terminal}
					onClick={() => onInsert(c)}
				>
					/{c.name}
				</button>
			}
			after={
				direct ? (
					<button
						type="button"
						className="slash-run"
						aria-label={`Run /${c.name}`}
						onClick={() => onRun(c, `/${c.name}`)}
					>
						Run
					</button>
				) : configurable ? (
					<button
						type="button"
						className={`slash-run${isDrastic(c) ? " is-danger" : ""}`}
						aria-label={`Configure and run /${c.name}`}
						onClick={() => onConfigure(c)}
					>
						Run…
					</button>
				) : undefined
			}
			subtitle={
				[
					c.skill
						? c.source === "builtin"
							? "Skill"
							: `${SOURCE[c.source]} skill`
						: c.source === "builtin"
							? null
							: SOURCE[c.source],
					c.args,
				]
					.filter(Boolean)
					.join(" · ") || undefined
			}
			text={
				terminal
					? c.terminalOnly
						? "Run this command in the agent’s terminal"
						: "Opens a dialog only the terminal can answer"
					: c.description
			}
		/>
	);
}

export function CommandSheetView(p: {
	open: boolean;
	onClose: () => void;
	onClosed: () => void;
	agentName?: string;
	busy?: boolean;
	q: string;
	onQuery: (q: string) => void;
	cat: CommandCatalog | null;
	error: { error: unknown } | null;
	onRetry: () => void;
	items: CommandEntry[];
	recent: CommandEntry[];
	onInsert: (c: CommandEntry) => void;
	onRun: (c: CommandEntry, line: string) => void;
}) {
	const modal = useRef<HTMLIonModalElement>(null);
	const argRef = useRef<HTMLInputElement>(null);
	const runnable = p.cat?.runnable ?? false;
	const batch = 100;
	const [limit, setLimit] = useState(batch);
	const [selected, setSelected] = useState<CommandEntry | null>(null);
	const [argValue, setArgValue] = useState("");

	useEffect(() => {
		if (!p.open) {
			setSelected(null);
			setArgValue("");
		}
	}, [p.open]);

	useEffect(() => {
		if (!selected) return;
		setArgValue(selected.currentArgument ?? "");
		if (!selected.argumentChoices?.length && (selected.args || selected.skill))
			queueMicrotask(() => argRef.current?.focus());
	}, [selected]);

	const visible = p.items.slice(0, limit);
	const parts = partitionCommands(
		visible,
		p.q ? [] : p.recent.map((c) => c.name),
	);
	const groups: Array<[string, CommandEntry[]]> = p.q
		? [["Best matches", visible]]
		: [
				["Recent", parts.recent],
				["Commands", parts.commands],
				["Skills", parts.skills],
				["Terminal only", parts.terminalOnly],
			];
	const runnableCount = p.cat?.runnable
		? p.cat.commands.filter((c) => !needsTerminal(c)).length
		: 0;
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

	const rows = (list: CommandEntry[]) =>
		list.map((c) => (
			<Row
				key={c.name}
				c={c}
				runnable={runnable}
				onInsert={p.onInsert}
				onRun={p.onRun}
				onConfigure={(entry) => setSelected(entry)}
			/>
		));
	return (
		<SheetShell
			open={p.open}
			onClose={p.onClose}
			onClosed={p.onClosed}
			title="Skills & Commands"
			detents={[0, 0.7, 1]}
			initial={0.7}
			scrollBody
			grabber
			modalRef={modal}
			className="slash-modal"
			testId="slash-sheet"
			toolbar={
				<div className="slash-search">
					<Searchbar
						placeholder="Search commands and skills"
						value={p.q}
						onInput={(e: React.FormEvent<HTMLInputElement>) => {
							setLimit(batch);
							p.onQuery(e.currentTarget.value.replace(/^\//, ""));
						}}
						onClear={() => {
							setLimit(batch);
							p.onQuery("");
						}}
						onFocus={() =>
							void modal.current?.setCurrentBreakpoint(1).catch(() => {})
						}
					/>
				</div>
			}
		>
			<div className="slash-sheet">
				{p.cat && (
					<div className="slash-harness-banner">
						<span>{harnessName(p.cat.harness)}</span>
						<span className="text-[var(--ds-text-3)]">
							{p.cat.runnable
								? `${runnableCount} runnable`
								: "Terminal required"}
						</span>
					</div>
				)}
				{selected && (
					<form
						className="slash-runner"
						data-testid="sheet-command-runner"
						onSubmit={(e) => {
							e.preventDefault();
							if (p.busy || missingRequiredArg || invalidLine) return;
							p.onRun(selected, candidateLine);
						}}
					>
						<div className="flex items-center gap-2 min-w-0">
							<strong className="font-mono text-base">/{selected.name}</strong>
							{selected.args && (
								<span className="text-xs font-mono text-[var(--ds-text-3)] truncate">
									{selected.args}
								</span>
							)}
						</div>
						{selected.description && (
							<p className="m-0 text-sm text-[var(--ds-text-2)]">
								{selected.description}
							</p>
						)}
						{isDrastic(selected) && (
							<p className="cmd-runner-warn" role="status">
								<AlertTriangleIcon aria-hidden="true" />
								<span>
									{needsConfirmOnly
										? `Run /${selected.name} in ${p.agentName ?? "this agent"}?`
										: "This command changes or ends the session."}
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
									className="cmd-runner-input min-h-[44px] text-base"
									aria-label={`Arguments for /${selected.name}`}
									placeholder={selected.args || "Optional arguments…"}
									value={argValue}
									onChange={(e) => setArgValue(e.currentTarget.value)}
								/>
							)
						)}
						<div className="flex items-center gap-2">
							<button
								type="submit"
								className={`slash-run min-h-[40px] flex-1${isDrastic(selected) ? " is-danger" : ""}`}
								disabled={p.busy || missingRequiredArg || invalidLine}
							>
								{isDrastic(selected)
									? `Confirm /${selected.name}`
									: `Run /${selected.name}`}
							</button>
							<button
								type="button"
								className="slash-runner-cancel"
								onClick={() => setSelected(null)}
							>
								Cancel
							</button>
						</div>
					</form>
				)}
				{p.cat && !p.cat.runnable && (
					<p
						className="m-0 px-4 py-2 text-[var(--ds-caution-text)] text-[length:var(--ds-text-secondary)] [overflow-wrap:anywhere]"
						role="status"
					>
						{p.cat.reason ?? "Pulsar can't run commands for this agent."}
					</p>
				)}
				{p.error ? (
					<ErrorState
						what="load commands"
						error={p.error.error}
						onRetry={p.onRetry}
					/>
				) : !p.cat ? (
					<ContentSkeleton
						layout="rows"
						rowClass="flex items-center gap-2 px-3 py-2"
						label="Loading commands"
					/>
				) : !p.items.length ? (
					<p className="m-0 px-4 py-2 text-muted-foreground text-[length:var(--ds-text-secondary)]">
						{p.q ? "No matching commands." : "No commands for this agent."}
					</p>
				) : (
					groups.map(
						([title, list]) =>
							list.length > 0 && (
								<GroupedList key={title} title={title} className="slash-list">
									{rows(list)}
								</GroupedList>
							),
					)
				)}
				{!p.error && p.items.length > limit && (
					<button
						type="button"
						className="ds-btn block mx-auto my-2 min-h-[44px]"
						onClick={() => setLimit(limit + batch)}
					>
						Show {Math.min(batch, p.items.length - limit)} more
					</button>
				)}
			</div>
		</SheetShell>
	);
}
