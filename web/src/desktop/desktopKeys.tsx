import {
	ArrowUpRightIcon,
	CircleDotIcon,
	CodeIcon,
	Columns2Icon,
	CopyIcon,
	FolderIcon,
	MegaphoneIcon,
	MessageSquareIcon,
	PinIcon,
	SendIcon,
	SquareIcon,
	SquarePenIcon,
	SquareTerminalIcon,
} from "lucide-react";
import type { TreeNode } from "../api/types.ts";
import { openAttention } from "../approval/focus.ts";
import { askStop } from "../data/pending.ts";
import { issueOf, showIssue } from "../features/issues/open.ts";
import { openDraft } from "../features/launch/open.ts";
import { copyText } from "../lib/clipboard.ts";
import { bindingFor, matchesBinding } from "../lib/keybindings.ts";
import { back, navigate, route } from "../lib/router.ts";
import { observer } from "../lib/signals.ts";
import {
	openInSplit,
	openTerminalDrawer,
	setActivePane,
	splitPanes,
	terminalDrawer,
	toggleTerminalDrawer,
} from "../lib/splits.ts";
import {
	attention,
	can,
	expanded,
	nodes,
	pins,
	selection,
	setExpanded,
	toggleExpanded,
	togglePin,
	toggleSelect,
} from "../lib/store.ts";
import { useMenuDismiss } from "../lib/use-dismiss.ts";
import { showHelp, showPalette, showQr } from "./chrome.tsx";
import { desktopRows, focusKey, openRow, type Row } from "./Tree.tsx";

export interface Menu {
	x: number;
	y: number;
	node: TreeNode;
}

function ContextMenuImpl({
	menu,
	onClose,
}: {
	menu: Menu;
	onClose: () => void;
}) {
	const n = menu.node;
	const pinned = pins.value.some((p) => p.id === n.id);
	const issue = n.agent ? issueOf(n.agent) : null;
	const copy = (s: string) => {
		void copyText(s, "Copied");
		onClose();
	};
	const toggleArchive = () => {
		const a = n.agent;
		if (!a) return;
		onClose();
		void import("../features/control/AgentControlPanels.tsx").then((m) =>
			m.toggleAgentArchive(a),
		);
	};
	useMenuDismiss(true, onClose);
	const item = (
		label: string,
		fn: () => void,
		Icon?: typeof PinIcon,
		cls = "",
	) => (
		<button type="button" role="menuitem" className={cls} onClick={fn}>
			{Icon ? <Icon aria-hidden="true" /> : <span className="d-menu-ico" />}
			{label}
		</button>
	);
	const a = n.agent;
	const liveMain = Boolean(
		n.kind === "agent" && a && !a.archived && !a.id.includes("/sub:"),
	);
	return (
		<div
			className="context-menu d-menu"
			role="menu"
			style={{ left: `${menu.x}px`, top: `${menu.y}px` }}
		>
			{item(
				n.kind === "agent"
					? "Open agent"
					: `Message everyone ${n.kind === "machine" ? "on" : "in"} ${n.label}…`,
				() => {
					onClose();
					navigate(
						a ? { view: "agent", id: a.id } : { view: "node", id: n.id },
					);
				},
				n.kind === "agent" ? MessageSquareIcon : SendIcon,
			)}
			{liveMain &&
				item(
					"Open in split pane",
					() => {
						onClose();
						openInSplit({ view: "agent", id: a!.id }, a!.name);
					},
					Columns2Icon,
				)}
			{liveMain &&
				item(
					"Open terminal",
					() => {
						onClose();
						navigate({ view: "agent", id: a!.id });
						openTerminalDrawer(a!.id);
					},
					SquareTerminalIcon,
				)}
			{n.kind !== "agent" &&
				item(
					"Add filters to a message…",
					() => navigate({ view: "broadcast", selector: n.selector }),
					MegaphoneIcon,
				)}
			{n.kind === "project" &&
				can("launch") &&
				item(
					`New agent in ${n.project ?? n.label}`,
					() =>
						openDraft({
							machine: n.machine ?? undefined,
							project: n.project ?? n.label,
						}),
					SquarePenIcon,
				)}
			{a &&
				issue &&
				item(`Show issue #${issue}`, () => showIssue(a.id), CircleDotIcon)}
			{a?.canStop &&
				can("stop") &&
				item(
					"Stop…",
					() => {
						navigate({ view: "agent", id: a.id });
						setTimeout(() => askStop(a.id), 0);
					},
					SquareIcon,
					"danger",
				)}
			{a &&
				(!a.archived || a.softArchived) &&
				!a.id.includes("/sub:") &&
				item(
					a.softArchived ? "Unarchive" : "Archive",
					toggleArchive,
					a.softArchived ? ArrowUpRightIcon : FolderIcon,
				)}
			<span className="d-menu-sep" role="separator" />
			{item(pinned ? "Unpin" : "Pin to sidebar", () => togglePin(n), PinIcon)}
			{a &&
				item(
					"Copy agent address (for other agents)",
					() => copy(a.address ?? n.id),
					CopyIcon,
				)}
			{item("Copy filter text", () => copy(n.selector), CodeIcon)}
		</div>
	);
}

const FOCUSABLE = new Set<Row["t"]>([
	"attn",
	"recent",
	"pin",
	"node",
	"offline",
	"more",
	"subs",
	"sub",
]);
let needsIdx = -1;
const FOCUS_KEYS = new Set([
	"Enter",
	" ",
	"ArrowUp",
	"ArrowDown",
	"ArrowLeft",
	"ArrowRight",
]);

const FOCUS_TARGET =
	'textarea, input:not([type="hidden"]), button:not(:disabled), a[href], select:not(:disabled), [tabindex="0"]';

function focusRegion(region: HTMLElement) {
	const paneId = region.dataset.paneId;
	if (paneId) setActivePane(paneId);
	if (region.classList.contains("d-side")) {
		const filter = region.querySelector<HTMLElement>("#filter");
		if (filter) {
			filter.focus();
			return;
		}
	}
	const composer = region.querySelector<HTMLElement>(
		".composer textarea, textarea",
	);
	if (composer) {
		composer.focus();
		return;
	}
	const first = region.querySelector<HTMLElement>(FOCUS_TARGET);
	if (first) {
		first.focus();
		return;
	}
	if (!region.hasAttribute("tabindex")) region.tabIndex = -1;
	region.focus();
}

function cycleDesktopRegion(backward: boolean) {
	const regions: HTMLElement[] = [];
	const side = document.querySelector<HTMLElement>(".d-side");
	if (side) regions.push(side);
	if (splitPanes.peek().length > 1) {
		for (const pane of document.querySelectorAll<HTMLElement>(
			".d-split-pane[data-pane-id]",
		)) {
			regions.push(pane);
		}
	} else {
		const main = document.querySelector<HTMLElement>(".d-main");
		if (main) regions.push(main);
	}
	const term = document.querySelector<HTMLElement>(".d-term-drawer");
	if (term) regions.push(term);
	if (regions.length === 0) return;

	const active = document.activeElement as HTMLElement | null;
	const cur = active ? regions.findIndex((r) => r.contains(active)) : -1;
	const nextIdx =
		cur < 0
			? backward
				? regions.length - 1
				: 0
			: (cur + (backward ? -1 : 1) + regions.length) % regions.length;
	focusRegion(regions[nextIdx]!);
}

function activeAgentIdForTerminal(): string | null {
	const open = terminalDrawer.peek();
	if (open) return open.agentId;
	const r = route.value;
	if (
		(r.view === "agent" || r.view === "approval" || r.view === "changes") &&
		!r.id.includes("/sub:")
	) {
		return r.id;
	}
	return null;
}

function jumpByNumber(num: number) {
	if (num === 0) {
		navigate({ view: "home" });
		return;
	}
	const idx = num - 1;
	const panes = splitPanes.peek();
	if (panes.length > 1 && idx < panes.length) {
		const pane = panes[idx]!;
		setActivePane(pane.id);
		const el = document.querySelector<HTMLElement>(
			`.d-split-pane[data-pane-id="${pane.id}"]`,
		);
		if (el) focusRegion(el);
		return;
	}
	const seen = new Set<string>();
	const unique: Row[] = [];
	for (const r of desktopRows.value) {
		let id: string | null = null;
		if (r.t === "recent") id = r.agent.id;
		else if (r.t === "pin" && r.pin.kind === "agent") id = r.pin.id;
		else if (r.t === "node") {
			const n = nodes.get(r.id);
			if (n?.kind === "agent") id = n.agent?.id ?? r.id;
		}
		if (!id || seen.has(id)) continue;
		seen.add(id);
		unique.push(r);
	}
	const target = unique[idx];
	if (target) openRow(target);
}

export function installDesktopKeys(
	filterRef: { current: HTMLElement | null },
	early: KeyboardEvent[] = [],
): () => void {
	const onKey = (e: KeyboardEvent) => {
		if (e.isComposing) return;
		const t = e.target as HTMLElement;
		const typing =
			t.tagName === "INPUT" || t.tagName === "TEXTAREA" || t.isContentEditable;
		const mod = e.metaKey || e.ctrlKey;
		if (document.querySelector(".d-help-capture") && e.key !== "Escape") {
			return;
		}
		if (matchesBinding(e, bindingFor("palette"))) {
			e.preventDefault();
			showPalette.value = !showPalette.value;
			return;
		}
		if (
			document.querySelector(
				'.d-pop, .d-menu, [role="dialog"][data-state="open"], .d-sh-details-panel:not([hidden])',
			)
		)
			return;
		if (
			matchesBinding(e, bindingFor("cycleRegion")) ||
			(e.key === "F6" && e.shiftKey && !mod && !e.altKey)
		) {
			e.preventDefault();
			cycleDesktopRegion(e.shiftKey);
			return;
		}
		if (mod && !e.shiftKey && !e.altKey && /^[0-9]$/.test(e.key)) {
			e.preventDefault();
			jumpByNumber(Number(e.key));
			return;
		}
		if (matchesBinding(e, bindingFor("broadcast"))) {
			e.preventDefault();
			navigate({ view: "broadcast", selector: "*" });
			return;
		}
		if (matchesBinding(e, bindingFor("newAgent"))) {
			e.preventDefault();
			openDraft();
			return;
		}
		if (matchesBinding(e, bindingFor("toggleTerminal"))) {
			const agentId = activeAgentIdForTerminal();
			if (agentId) {
				e.preventDefault();
				toggleTerminalDrawer(agentId);
			}
			return;
		}
		if (matchesBinding(e, bindingFor("stopTurn"))) {
			e.preventDefault();
			dispatchEvent(new Event("pulsar:stop"));
			return;
		}
		if (t.closest(".d-term-screen")) return;
		if (e.key === "Escape") {
			if (t.closest(".msr-find")) return;
			if (showPalette.value || showHelp.value || showQr.value) {
				showPalette.value = showHelp.value = showQr.value = false;
				return;
			}
			if (typing) {
				t.blur();
				return;
			}
			if (route.value.view !== "home" && route.value.view !== "broadcast")
				back();
			return;
		}
		if (typing) return;
		if (matchesBinding(e, bindingFor("focusFilter"))) {
			e.preventDefault();
			filterRef.current?.querySelector("input")?.focus();
			return;
		}
		if (matchesBinding(e, bindingFor("nextWaiting"))) {
			const items = attention.value;
			if (items.length) {
				e.preventDefault();
				needsIdx = (needsIdx + 1) % items.length;
				void openAttention(items[needsIdx]!);
			}
			return;
		}
		if (matchesBinding(e, bindingFor("help"))) {
			e.preventDefault();
			showHelp.value = true;
			return;
		}
		if (mod || e.altKey) return;
		const onTree =
			t === document.body ||
			t === document.documentElement ||
			t.closest(".tree") !== null;
		if (!onTree && FOCUS_KEYS.has(e.key)) return;
		const rows = desktopRows.value.filter((r) => FOCUSABLE.has(r.t));
		const cur = rows.findIndex((r) => r.key === focusKey.value);
		const focused = rows[cur];
		const node = focused?.t === "node" ? nodes.get(focused.id) : undefined;
		switch (e.key) {
			case "j":
			case "ArrowDown":
				e.preventDefault();
				focusKey.value = rows[Math.min(rows.length - 1, cur + 1)]?.key ?? null;
				break;
			case "k":
			case "ArrowUp":
				e.preventDefault();
				focusKey.value = rows[Math.max(0, cur - 1)]?.key ?? null;
				break;
			case "h":
			case "ArrowLeft":
				if (node && node.kind !== "agent" && expanded.value.has(node.id))
					setExpanded(node.id, false);
				break;
			case "l":
			case "ArrowRight":
				if (node && node.kind !== "agent") setExpanded(node.id, true);
				break;
			case "Enter":
				if (!focused) break;
				e.preventDefault();
				// Enter opens an agent. On a machine or project it opens the branch.
				if (node && node.kind !== "agent") toggleExpanded(node.id);
				else openRow(focused);
				break;
			case "F10":
			case "ContextMenu": {
				if (!node || (e.key === "F10" && !e.shiftKey)) break;
				const el = document.querySelector<HTMLElement>(
					node.agent
						? `.tree [data-agent="${CSS.escape(node.agent.id)}"]`
						: `.tree [data-node="${CSS.escape(node.id)}"]`,
				);
				if (!el) break;
				e.preventDefault();
				const r = el.getBoundingClientRect();
				el.dispatchEvent(
					new MouseEvent("contextmenu", {
						bubbles: true,
						cancelable: true,
						clientX: r.left + 24,
						clientY: r.bottom,
					}),
				);
				break;
			}
			case "x":
			case " ":
				if (node?.agent) {
					e.preventDefault();
					toggleSelect(node.agent.id);
				} else if (node) {
					e.preventDefault();
					toggleExpanded(node.id);
				}
				break;
			case "b":
				if (selection.value.size)
					navigate({ view: "ids", ids: [...selection.value] });
				else if (node && node.kind !== "agent")
					navigate({ view: "node", id: node.id });
				break;
		}
	};
	addEventListener("keydown", onKey, true);
	for (const e of early) onKey(e);
	return () => removeEventListener("keydown", onKey, true);
}

export const ContextMenu = observer(ContextMenuImpl);
