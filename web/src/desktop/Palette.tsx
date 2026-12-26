import {
	ChevronRightIcon,
	FolderIcon,
	HashIcon,
	KeyboardIcon,
	LaptopIcon,
	MegaphoneIcon,
	SearchIcon,
	SettingsIcon,
	SmartphoneIcon,
} from "lucide-react";
import { type ReactNode, useEffect, useId, useRef, useState } from "react";
import { api } from "../api/client.ts";
import type { SearchResponse } from "../api/types.ts";
import { openAttention } from "../approval/focus.ts";
import { requestDetail } from "../approval/requestText.ts";
import { observer } from "../base/signals.ts";
import { AgentStatus, Kbd } from "../ds/index.ts";
import { Layer } from "../ds/Layer.tsx";
import { Btn } from "../ds/ui/kit.tsx";
import { searchable } from "../features/search/api.ts";
import { SavedCoverage } from "../features/search/SavedCoverage.tsx";
import { plural } from "../lib/format.ts";
import {
	matchingCommands,
	type PaletteResult,
	type PaletteSearch,
	paletteProviders,
} from "../lib/registry.tsx";
import { navigate } from "../lib/router.ts";
import { attention, can, recent } from "../lib/store.ts";
import { AgentEmblem } from "../mobile/AgentEmblem.tsx";
import { moodOf } from "../mobile/emblem.ts";
import { showHelp, showQr, showSettings } from "./chrome.tsx";
import { needsLine } from "./TreeDesktop.tsx";

const PAL_NOTE = "px-4 py-7 text-[var(--d-fg-2)] text-center text-[13px]";

const agentTrail = (a: {
	state: Parameters<typeof AgentStatus>[0]["state"];
	stateSince?: number;
	needsYou?: { reason?: string } | null;
	sessionFrom?: string;
}) => (
	<AgentStatus
		state={a.state}
		since={a.stateSince}
		needsReason={a.needsYou?.reason}
		lastSession={a.sessionFrom === "folder"}
		variant={a.state === "needs-you" ? "soft" : "plain"}
	/>
);

type Item = {
	key: string;
	group: string;
	label: string;
	sub?: ReactNode;
	icon: ReactNode;
	trail?: ReactNode;
	go: () => void;
};

// "mbp-b, dev-vm-02 and 10 more": at most two names in the sentence.
const someNames = (names: string[]) =>
	names.length <= 2
		? names.join(" and ")
		: `${names.slice(0, 2).join(", ")} and ${names.length - 2} more`;

const ICO = "w-6 h-[18px] text-[var(--d-fg-2)] flex-none stroke-[1.75]";

const Palette = observer(function Palette({
	onClose,
}: {
	onClose: () => void;
}) {
	const [q, setQ] = useState("");
	const [res, setRes] = useState<SearchResponse | null>();
	const [found, setFound] = useState<Record<string, PaletteSearch | null>>({});
	const [selected, setSelected] = useState<string>();
	const [attempt, retry] = useState(0);
	const [archive, setArchive] = useState<
		"loading" | "error" | Exclude<PaletteSearch, PaletteResult[]>
	>();
	const archiveRequest = useRef<AbortController | null>(null);
	const [loadingMore, setLoadingMore] = useState(false);
	const [moreFailed, setMoreFailed] = useState(false);
	const searchArchive = (older = false) => {
		if (archive === "loading" || loadingMore) return;
		const previous = older && typeof archive === "object" ? archive : undefined;
		const ctrl = new AbortController();
		archiveRequest.current = ctrl;
		if (previous) {
			setLoadingMore(true);
			setMoreFailed(false);
		} else setArchive("loading");
		void import("../features/search/palette.tsx")
			.then(({ messageResults }) =>
				messageResults(q, ctrl.signal, true, previous?.nextCursor),
			)
			.then((data) => {
				if (ctrl.signal.aborted) return;
				const items = new Map(
					[...(previous?.items ?? []), ...data.items].map((item) => [
						item.key,
						item,
					]),
				);
				setArchive({ ...data, items: [...items.values()] });
			})
			.catch(() => {
				if (ctrl.signal.aborted) return;
				if (previous) setMoreFailed(true);
				else setArchive("error");
			})
			.finally(() => {
				if (!ctrl.signal.aborted) setLoadingMore(false);
			});
	};
	useEffect(() => () => archiveRequest.current?.abort(), []);
	const input = useRef<HTMLInputElement>(null);
	const list = useRef<HTMLDivElement>(null);
	const listId = useId();
	const providers = paletteProviders.list();
	const reset = () => {
		setRes(undefined);
		setFound({});
		setSelected(undefined);
	};
	useEffect(() => {
		if (!q.trim()) return;
		const ctrl = new AbortController();
		const t = setTimeout(() => {
			api
				.search(q, ctrl.signal)
				.then((data) => {
					if (!ctrl.signal.aborted) setRes(data);
				})
				.catch(() => {
					if (!ctrl.signal.aborted) setRes(null);
				});
			for (const p of providers) {
				const finish = (data: PaletteSearch | null) => {
					if (!ctrl.signal.aborted) setFound((f) => ({ ...f, [p.id]: data }));
				};
				p.search(q, ctrl.signal)
					.then(finish)
					.catch(() => finish(null));
			}
		}, 150);
		return () => {
			clearTimeout(t);
			ctrl.abort();
		};
	}, [q, attempt, providers]);

	const done = (fn: () => void) => () => {
		onClose();
		fn();
	};
	const items: Item[] = [];
	if (!q.trim()) {
		for (const i of attention.value.slice(0, 3))
			items.push({
				key: `att-${i.id}`,
				group: "Inbox",
				label: i.agent.name,
				sub: [needsLine(i), requestDetail(i)].filter(Boolean).join(" · "),
				icon: (
					<AgentEmblem
						id={i.agent.id}
						mood="waiting"
						size="sm"
						className="cw-emblem--xs"
					/>
				),
				trail: agentTrail(i.agent),
				go: done(() => void openAttention(i)),
			});
		for (const a of recent.value.slice(0, 4))
			items.push({
				key: `rec-${a.id}`,
				group: "Recent",
				label: a.name,
				sub: [a.machine, a.activity].filter(Boolean).join(" · "),
				icon: (
					<AgentEmblem
						id={a.id}
						mood={moodOf(a)}
						size="sm"
						className="cw-emblem--xs"
					/>
				),
				trail: agentTrail(a),
				go: done(() => navigate({ view: "agent", id: a.id })),
			});
		const actions: [string, ReactNode, ReactNode, () => void][] = [
			[
				"Message agents",
				<MegaphoneIcon key="i" className={ICO} />,
				<Kbd key="k" keys={["mod", "shift", "B"]} />,
				done(() => navigate({ view: "broadcast", selector: "*" })),
			],
			[
				"Open on phone",
				<SmartphoneIcon key="i" className={ICO} />,
				null,
				done(() => (showQr.value = true)),
			],
			[
				"Settings",
				<SettingsIcon key="i" className={ICO} />,
				null,
				done(() => (showSettings.value = true)),
			],
			[
				"Keyboard shortcuts",
				<KeyboardIcon key="i" className={ICO} />,
				<Kbd key="k" keys={["?"]} />,
				done(() => (showHelp.value = true)),
			],
		];
		for (const [label, icon, trail, go] of actions)
			items.push({
				key: `act-${label}`,
				group: "Actions",
				label,
				icon,
				trail,
				go,
			});
	}
	const commandItems: Item[] = matchingCommands(q).map((c) => ({
		key: `cmd-${c.id}`,
		group: c.group ?? "Actions",
		label: c.label,
		icon: c.icon ?? <ChevronRightIcon className={ICO} />,
		trail: c.keys ? <Kbd keys={c.keys} /> : undefined,
		go: done(c.run),
	}));
	if (!q.trim()) items.push(...commandItems);
	if (q.trim() && res) {
		for (const a of res.agents)
			items.push({
				key: a.id,
				group: "Agents and conversations",
				label: a.conversationTitle || a.name,
				sub: [
					a.conversationTitle && a.conversationTitle !== a.name
						? a.name
						: undefined,
					a.machine,
					a.activity ?? a.branch,
				]
					.filter(Boolean)
					.join(" · "),
				icon: (
					<AgentEmblem
						id={a.id}
						mood={moodOf(a)}
						size="sm"
						className="cw-emblem--xs"
					/>
				),
				trail: agentTrail(a),
				go: done(() => navigate({ view: "agent", id: a.id })),
			});
		for (const m of res.machines)
			items.push({
				key: m.id,
				group: "Machines",
				label: m.name,
				sub: plural(m.agents, "agent"),
				icon: <LaptopIcon className={ICO} />,
				go: done(() => navigate({ view: "node", id: m.id })),
			});
		for (const p of res.projects)
			items.push({
				key: p.id,
				group: "Projects",
				label: p.name,
				sub: `${plural(p.agents, "agent")} on ${plural(p.machines, "machine")}`,
				icon: <FolderIcon className={ICO} />,
				go: done(() =>
					navigate({ view: "broadcast", selector: `project=${p.name}` }),
				),
			});
		for (const t of res.tags)
			items.push({
				key: `tag:${t.tag}`,
				group: "Tags",
				label: t.tag,
				sub: plural(t.count, "agent"),
				icon: <HashIcon className={ICO} />,
				go: done(() => navigate({ view: "broadcast", selector: t.term })),
			});
	}
	if (q.trim()) {
		items.push(...commandItems);
		for (const p of providers) {
			const result = found[p.id];
			for (const r of Array.isArray(result) ? result : (result?.items ?? []))
				items.push({
					key: `${p.id}:${r.key}`,
					group: p.group,
					label: r.label,
					sub: r.sub,
					icon: r.icon ?? <SearchIcon className={ICO} />,
					trail: r.trail,
					go: done(r.run),
				});
		}
		if (typeof archive === "object")
			for (const r of archive.items)
				items.push({
					...r,
					key: `archive:${r.key}`,
					group: "In saved messages",
					icon: r.icon ?? <SearchIcon className={ICO} />,
					go: done(r.run),
				});
		// Saved-message search is a row in the list: the arrow keys reach it.
		const savedSearch = can("search") && can("search-saved") && searchable(q);
		const again = () => input.current?.focus();
		if (savedSearch && (archive === undefined || archive === "error"))
			items.push({
				key: "saved-search",
				group: "Saved messages",
				label:
					archive === "error"
						? "Try the saved message search again"
						: `Search saved messages for “${q.trim()}”`,
				icon: <SearchIcon className={ICO} />,
				go: () => {
					searchArchive();
					again();
				},
			});
		else if (savedSearch && typeof archive === "object" && archive.nextCursor)
			items.push({
				key: "saved-search-older",
				group: "Saved messages",
				label: loadingMore
					? "Searching older saved messages…"
					: moreFailed
						? "Try the search of older saved messages again"
						: "Search older saved messages",
				icon: <SearchIcon className={ICO} />,
				go: () => {
					searchArchive(true);
					again();
				},
			});
	}
	const results = items.filter((it) => !it.key.startsWith("saved-search"));
	const sel = Math.max(
		0,
		items.findIndex((it) => it.key === selected),
	);
	const active = items[sel];
	const loading =
		q.trim() && (res === undefined || providers.some((p) => !(p.id in found)));
	const failed = res === null || Object.values(found).includes(null);
	const partial = [
		...new Set(
			Object.values(found).flatMap((r) =>
				r && !Array.isArray(r) ? (r.missing ?? []) : [],
			),
		),
	];

	useEffect(() => {
		list.current
			?.querySelector(`[data-idx="${sel}"]`)
			?.scrollIntoView({ block: "nearest" });
	}, [sel]);

	const onKey = (e: React.KeyboardEvent) => {
		if (e.key === "ArrowDown") {
			e.preventDefault();
			setSelected(items[Math.min(items.length - 1, sel + 1)]?.key);
		} else if (e.key === "ArrowUp") {
			e.preventDefault();
			setSelected(items[Math.max(0, sel - 1)]?.key);
		} else if (e.key === "Enter" && !e.nativeEvent.isComposing) {
			e.preventDefault();
			items[sel]?.go();
		}
	};

	let lastGroup = "";
	return (
		<Layer
			title="Search"
			hideTitle
			onClose={onClose}
			placement="top"
			className="w-[min(640px,calc(100vw-48px-var(--sal,0px)-var(--sar,0px)))]"
			initialFocus={(e) => {
				e.preventDefault();
				input.current?.focus();
			}}
		>
			<div className="d-pal-input flex items-center gap-3 h-14 pr-14 pl-[18px] border-b border-[var(--d-line)] flex-none [&_input]:flex-1 [&_input]:min-w-0 [&_input]:h-full [&_input]:border-0 [&_input]:outline-none [&_input]:bg-transparent [&_input]:text-[var(--d-fg)] [&_input]:text-base [&_input]:placeholder:text-[var(--d-fg-3)]">
				<SearchIcon
					className="size-[18px] text-[var(--d-fg-3)] flex-none"
					aria-hidden="true"
				/>
				<input
					ref={input}
					value={q}
					placeholder="Search agents, conversations, messages…"
					role="combobox"
					aria-expanded="true"
					aria-controls={listId}
					aria-autocomplete="list"
					aria-activedescendant={active ? `${listId}-${sel}` : undefined}
					aria-label="Search"
					autoComplete="off"
					spellCheck={false}
					onChange={(e) => {
						setQ((e.target as HTMLInputElement).value);
						archiveRequest.current?.abort();
						setLoadingMore(false);
						setMoreFailed(false);
						setArchive(undefined);
						reset();
					}}
					onKeyDown={onKey}
				/>
			</div>
			<div className="flex-1 min-h-0 overflow-y-auto px-2 pt-1.5 pb-2">
				<div
					className="list-none m-0 p-0 palette-list"
					ref={list}
					id={listId}
					role="listbox"
					aria-label="Results"
				>
					{items.map((it, i) => {
						const head = it.group !== lastGroup;
						lastGroup = it.group;
						return (
							<div key={it.key} role="presentation">
								{head && (
									<div className="d-pal-group px-2.5 pt-2.5 pb-1.5 text-[var(--d-fg-3)] text-[12px] font-semibold">
										{it.group}
									</div>
								)}
								<button
									type="button"
									role="option"
									id={`${listId}-${i}`}
									tabIndex={-1}
									aria-selected={i === sel}
									data-idx={i}
									className={`row relative flex items-center gap-3 w-full h-11 px-3 border-0 rounded-lg bg-transparent text-[var(--d-fg)] text-left !shadow-none !outline-none ${i === sel ? "focused !bg-[var(--ds-surface-selected)] before:content-[''] before:absolute before:left-0 before:inset-y-2 before:w-[2.5px] before:rounded-[2px] before:bg-[var(--d-focus)]" : ""}`}
									onClick={it.go}
									onMouseMove={() => i !== sel && setSelected(it.key)}
								>
									{it.icon}
									<span className="flex items-baseline gap-2.5 min-w-0 flex-1">
										<span className="font-medium ds-ellipsis flex-none max-w-[60%]">
											{it.label}
										</span>
										{it.sub && (
											<span className="text-[var(--d-fg-3)] text-[13px] ds-ellipsis">
												{it.sub}
											</span>
										)}
									</span>
									{it.trail && (
										<span className="flex-none flex items-center gap-1">
											{it.trail}
										</span>
									)}
								</button>
							</div>
						);
					})}
				</div>
				{loading ? (
					<div className={PAL_NOTE} role="status">
						Searching…
					</div>
				) : (
					<>
						{q.trim() && results.length === 0 && (
							<div className={PAL_NOTE} role="status">
								No matches for “{q.trim()}”.
							</div>
						)}
						{(failed || partial.length > 0) && (
							<div
								className="d-pal-note"
								role="status"
								title={partial.length > 2 ? partial.join(", ") : undefined}
							>
								<span>
									{failed
										? "Some results did not load."
										: `${plural(partial.length, "machine")} did not answer: ${someNames(partial)}.`}
								</span>
								<Btn
									cls="ds-btn is-sm"
									onClick={() => {
										reset();
										retry((n) => n + 1);
										input.current?.focus();
									}}
								>
									Try again
								</Btn>
							</div>
						)}
					</>
				)}
				{archive === "loading" ? (
					<div className="d-pal-note" role="status">
						Searching saved messages…
					</div>
				) : typeof archive === "object" ? (
					<>
						{!archive.items.length && !archive.nextCursor && (
							<div className="d-pal-note" role="status">
								{archive.limited
									? "No matches in the conversations searched."
									: "No saved messages match."}
							</div>
						)}
						{(archive.savedCoverage || archive.limited) && (
							<div className="d-pal-note">
								<SavedCoverage coverage={archive.savedCoverage} />
							</div>
						)}
					</>
				) : null}
			</div>
			<footer className="d-pal-foot" aria-hidden="true">
				<span>
					<Kbd keys={["up", "down"]} /> Move
				</span>
				<span>
					<Kbd keys={["enter"]} /> Open
				</span>
				<span className="ml-auto">
					<Kbd keys={["esc"]} /> Close
				</span>
			</footer>
		</Layer>
	);
});

export default Palette;
