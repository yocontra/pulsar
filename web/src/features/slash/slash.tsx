import {
	CheckIcon,
	ChevronDownIcon,
	SquareSlashIcon,
	TerminalIcon,
} from "lucide-react";
import { type ReactNode, useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { api } from "../../api/client.ts";
import type {
	AgentModes,
	AgentRow,
	CommandCatalog,
	CommandEntry,
} from "../../api/types.ts";
import {
	ComposerListbox,
	useComposerAutocomplete,
} from "../../lib/composer-autocomplete.tsx";
import { setInputValue } from "../../lib/composer-draft.ts";
import { useComposerAction } from "../../lib/composer-menu.tsx";
import type { ComposerSlotProps } from "../../lib/registry.tsx";
import { observer } from "../../lib/signals.ts";
import {
	commandLine,
	composerCommandAgent,
	insertText,
	needsTerminal,
	rankCommands,
	slashToken,
} from "../../lib/slash.ts";
import { usePopoverDismiss } from "../../lib/use-dismiss.ts";
import {
	catalogFor,
	chooseMode,
	modeSummary,
	noteRecent,
	recentFor,
	switchMode,
	toggleYolo,
} from "./data.ts";
import "./slash.css";

const agentOf = (p: ComposerSlotProps): AgentRow | null =>
	p.target.kind === "agent" ? p.target.agent : null;

const SOURCE: Record<CommandEntry["source"], string> = {
	builtin: "built-in",
	project: "project",
	user: "user",
	plugin: "plugin",
	agent: "agent",
};

function Badge({ c }: { c: CommandEntry }) {
	return (
		<span
			className={`flex-none px-1.5 rounded-[4px] text-[11px] leading-[18px] ${
				c.source === "plugin"
					? "bg-[var(--ds-accent-soft)] text-[var(--ds-accent-text)]"
					: "bg-muted text-muted-foreground"
			}`}
		>
			{c.skill
				? c.source === "builtin"
					? "skill"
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
	const [error, setError] = useState<string | null>(null);
	useEffect(() => {
		if (!agentId || !want) return;
		let live = true;
		catalogFor(agentId, capabilities).then(
			(c) => {
				if (!live) return;
				setCat(c);
				setError(null);
			},
			(e: unknown) => live && setError((e as Error).message),
		);
		return () => {
			live = false;
		};
	}, [agentId, capabilities, want]);
	return { cat: cat?.agentId === agentId ? cat : null, error };
}

const MENU_ID = "composer-slash";

function SlashMenuImpl(p: ComposerSlotProps) {
	const agent = composerCommandAgent(p.target, p.viaParent);
	const [text, setText] = useState("");
	const { cat, error } = useCatalog(agent, text.startsWith("/"));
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
					<select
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
					</select>
				) : (
					<span>
						{asText
							? "Sends as a message."
							: cat && !cat.runnable
								? `Can't run commands here: ${cat.reason ?? "unsupported"}`
								: `Runs ${line.split(" ")[0]} in ${agent.name}'s session (Prove Human).`}
					</span>
				)}
				<button
					type="button"
					className="link"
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
				<p className="m-0 p-2 text-[var(--ds-warning-text,var(--ds-text-2))] text-[12px]">
					{cat.reason ?? "Pulsar can't run commands for this agent."}
				</p>
			)}
			{error ? (
				<p className="m-0 p-2 text-muted-foreground text-[12px]">{error}</p>
			) : !cat ? (
				<p className="m-0 p-2 text-muted-foreground text-[12px]" role="status">
					Loading commands…
				</p>
			) : !items.length ? (
				<p className="m-0 p-2 text-muted-foreground text-[12px]">
					No matching commands.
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
						<span className="flex-none font-mono font-medium">/{c.name}</span>
						{c.args && (
							<span className="flex-none text-[var(--ds-text-3)] font-mono">
								{c.args}
							</span>
						)}
						<span className="flex-1 text-[var(--ds-text-3)] ds-ellipsis">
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

function SlashButtonImpl(p: ComposerSlotProps) {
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
						setInputValue(ta, insertText(c), 0, ta.value.length, {
							focus: true,
						});
					}}
				/>
			)}
		</>
	);
}
export const SlashButton = observer((p: ComposerSlotProps) =>
	p.compact ? <SlashButtonImpl {...p} /> : null,
);

function CommandSheet({
	agent,
	open,
	onClose,
	onClosed,
	onRun,
	onInsert,
}: {
	agent: CommandAgent;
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
	const { cat, error } = useCatalog(agent, true);
	if (!Sheet) return null;
	const recent = cat ? recentFor(cat.harness) : [];
	const items = cat ? rankCommands(cat.commands, q, recent) : [];
	return (
		<Sheet.CommandSheetView
			open={open}
			onClose={onClose}
			onClosed={onClosed}
			q={q}
			onQuery={setQ}
			cat={cat}
			error={error}
			items={items}
			recent={q ? [] : items.filter((c) => recent.includes(c.name))}
			onInsert={onInsert}
			onRun={(c) => {
				onClose();
				noteRecent(cat?.harness ?? agent.harness, c.name);
				onRun(`/${c.name}`);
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
				if (live) setM(result);
			} catch {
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
		m: m?.agentId === agentId ? m : null,
		refresh: () => setTick((t) => t + 1),
	};
}

function ModeChipImpl(p: ComposerSlotProps) {
	const agent = agentOf(p);
	const { m, refresh } = useModes(agent);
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
			!m.permissionPolicy)
	)
		return null;
	const yolo = !!m.yolo;
	const { label, detail } = modeSummary(m);
	const title = [label, detail, m.canSwitch ? m.note : m.reason]
		.filter(Boolean)
		.join(" · ");
	const chip = (
		<button
			type="button"
			className={`mode-chip${m.live || !m.modes.length ? "" : " is-stale"}${m.current === "plan" ? " is-plan" : ""}${m.nativeYolo || (yolo && m.canYolo) ? " is-yolo" : ""}`}
			aria-haspopup="menu"
			aria-expanded={menu}
			aria-label={title}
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
			{label}
			<ChevronDownIcon aria-hidden="true" />
		</button>
	);
	if (p.compact) return <div className="flex px-0.5 pb-1.5">{chip}</div>;
	const root = p.textarea.current?.closest<HTMLElement>(".composer");
	const docked = (el: ReactNode) => (root ? createPortal(el, root) : el);
	return (
		<div className="relative" ref={box}>
			{chip}
			{menu &&
				docked(
					<div
						ref={pop}
						className="mode-menu"
						role="menu"
						aria-label="Mode"
						data-testid="mode-menu"
					>
						{detail && (
							<p className="m-0 p-2 text-muted-foreground text-[12px]">
								{detail}
							</p>
						)}
						{m.modes.length > 0 && !m.canSwitch && (
							<p className="m-0 p-2 text-[var(--ds-warning-text,var(--ds-text-2))] text-[12px]">
								{m.reason}
							</p>
						)}
						{m.modes.length > 0 && m.canSwitch && m.note && (
							<p className="m-0 p-2 text-muted-foreground text-[12px]">
								{m.note}
							</p>
						)}
						{m.modes.map((x) => (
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
								<span className="mode-label">{x.label}</span>
								{x.hint && (
									<span className="col-start-2 text-muted-foreground text-[11px]">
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
										await toggleYolo(agent, !yolo);
										setBusy(false);
										refresh();
									}}
								>
									<span className="[&_svg]:size-3.5">
										{yolo && <CheckIcon aria-hidden="true" />}
									</span>
									<span className="mode-label">Pulsar YOLO</span>
									<span className="col-start-2 text-muted-foreground text-[11px]">
										{yolo
											? m.canYolo
												? "Turn off auto-approval"
												: "Connection unavailable · turn off"
											: "Auto-approve eligible one-time permissions"}
									</span>
								</button>
							</>
						)}
					</div>,
				)}
		</div>
	);
}
export const ModeChipDesktop = observer((p: ComposerSlotProps) =>
	p.compact ? null : <ModeChipImpl {...p} />,
);
export const ModeChipPhone = observer((p: ComposerSlotProps) =>
	p.compact ? <ModeChipImpl {...p} /> : null,
);
