/**
 * The phone's command sheet (Konsta in a SheetShell): a search field pinned
 * under the header, then grouped lists (Recent, Commands, Skills), or one
 * list by best match while searching. The list is the sheet's one scroller.
 * Tap a row to put `/name ` in the composer; Run sends a command that takes
 * no arguments at once.
 */
import { ListItem, Searchbar } from "konsta/react";
import { useRef, useState } from "react";
import type { CommandCatalog, CommandEntry } from "../../api/types.ts";
import { needsTerminal, runsInOneTap } from "../../lib/slash.ts";
import { GroupedList } from "../../mobile/ui/GroupedList.tsx";
import { SheetShell } from "../../mobile/ui/SheetShell.tsx";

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
}: {
	c: CommandEntry;
	runnable: boolean;
	onInsert: (c: CommandEntry) => void;
	onRun: (c: CommandEntry) => void;
}) {
	const terminal = needsTerminal(c);
	// Nothing to type after it: one tap runs it.
	const direct = runnable && runsInOneTap(c);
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
						onClick={() => onRun(c)}
					>
						Run
					</button>
				) : undefined
			}
			subtitle={`${c.skill ? `${SOURCE[c.source]} skill` : SOURCE[c.source]}${c.args ? ` · ${c.args}` : ""}`}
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
	q: string;
	onQuery: (q: string) => void;
	cat: CommandCatalog | null;
	error: string | null;
	items: CommandEntry[];
	recent: CommandEntry[];
	onInsert: (c: CommandEntry) => void;
	onRun: (c: CommandEntry) => void;
}) {
	const modal = useRef<HTMLIonModalElement>(null);
	const runnable = p.cat?.runnable ?? false;
	const batch = 100;
	const [limit, setLimit] = useState(batch);
	const visible = p.items.slice(0, limit);
	const rest = visible.filter((c) => !p.recent.includes(c));
	// No query: grouped. A query: one list, best match first.
	const groups: Array<[string, CommandEntry[]]> = p.q
		? [["Best matches", visible]]
		: [
				["Recent", p.recent],
				["Commands", rest.filter((c) => !c.skill)],
				["Skills", rest.filter((c) => c.skill)],
			];
	const rows = (list: CommandEntry[]) =>
		list.map((c) => (
			<Row
				key={c.name}
				c={c}
				runnable={runnable}
				onInsert={p.onInsert}
				onRun={p.onRun}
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
						// Typing wants the whole height (the keyboard takes the bottom).
						onFocus={() =>
							void modal.current?.setCurrentBreakpoint(1).catch(() => {})
						}
					/>
				</div>
			}
		>
			<div className="slash-sheet">
				{p.cat && !p.cat.runnable && (
					<p
						className="m-0 px-4 py-2 text-[var(--ds-warning-text,var(--ds-text-2))] text-[15px]"
						role="status"
					>
						{p.cat.reason ?? "Pulsar can't run commands for this agent."}
					</p>
				)}
				{p.error ? (
					<p
						className="m-0 px-4 py-2 text-muted-foreground text-[15px]"
						role="alert"
					>
						{p.error}
					</p>
				) : !p.cat ? (
					<p
						className="m-0 px-4 py-2 text-muted-foreground text-[15px]"
						role="status"
					>
						Loading commands…
					</p>
				) : !p.items.length ? (
					<p className="m-0 px-4 py-2 text-muted-foreground text-[15px]">
						No matching commands.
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
						className="btn block mx-auto my-2 min-h-[44px]"
						onClick={() => setLimit(limit + batch)}
					>
						Show {Math.min(batch, p.items.length - limit)} more
					</button>
				)}
			</div>
		</SheetShell>
	);
}
