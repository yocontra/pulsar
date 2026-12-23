import type { ComponentType } from "react";
import { useEffect, useRef } from "react";
import type { TreeNode } from "../api/types.ts";
import { EmptyState } from "../components/ui/empty-state.tsx";
import { observer } from "../lib/signals.ts";
import {
	expanded,
	filter,
	loadMore,
	nodes,
	noteInteraction,
	treeVersion,
} from "../lib/store.ts";
import { useVirtualizer } from "../lib/virtual.ts";
import {
	desktopRows,
	focusKey,
	noMatch,
	type Row,
	revealStep,
	revealWant,
} from "../shell/treeRows.ts";
import { showPalette } from "./chrome.tsx";

export * from "../shell/treeRows.ts";

export interface RowViewProps {
	row: Row;
	focused: boolean;
	onContext?: (e: React.MouseEvent, n: TreeNode) => void;
}

interface TreeProps {
	rowView: ComponentType<RowViewProps>;
	onContext?: (e: React.MouseEvent, n: TreeNode) => void;
}

export const D_H = {
	section: 40,
	sectionFirst: 26,
	node: 32,
	agent: 50,
	attn: 50,
	row: 32,
	sub: 44,
};

function desktopHeight(r: Row, i: number) {
	switch (r.t) {
		case "section":
			return i === 0 ? D_H.sectionFirst : D_H.section;
		case "attn":
			return D_H.attn;
		case "node":
			return nodes.get(r.id)?.kind === "agent" ? D_H.agent : D_H.node;
		case "sub":
			return D_H.sub;
		default:
			return D_H.row;
	}
}
function TreeImpl({ onContext, rowView: RowView }: TreeProps) {
	const rows = desktopRows.value;
	const scrollRef = useRef<HTMLDivElement>(null);
	const v = useVirtualizer({
		count: rows.length,
		getScrollElement: () => scrollRef.current,
		estimateSize: (i) => {
			const r = rows[i];
			return r ? desktopHeight(r, i) : D_H.row;
		},
		overscan: 12,
		getItemKey: (i) => rows[i]?.key ?? i,
	});
	const items = v.getVirtualItems();

	const lastIdx = items[items.length - 1]?.index ?? -1;
	useEffect(() => {
		for (const it of items) {
			const r = rows[it.index];
			if (r?.t === "more" && r.branch === "" && !r.loading) void loadMore("");
		}
	}, [lastIdx, rows.length]);

	const fk = focusKey.value;
	useEffect(() => {
		if (!fk) return;
		const i = rows.findIndex((r) => r.key === fk);
		if (i >= 0) v.scrollToIndex(i, { align: "auto" });
	}, [fk]);

	// Show the open agent's row once per request. Keyboard focus stays put.
	const want = revealWant.value;
	const version = treeVersion.value;
	const open = expanded.value;
	useEffect(() => {
		if (!want) return;
		const step = revealStep(want);
		if (step === "wait") return;
		if (step !== "stop") {
			const i = rows.findIndex((r) => r.key === step);
			if (i < 0) return;
			v.scrollToIndex(i, { align: "auto" });
		}
		revealWant.value = null;
	}, [want, version, open, rows]);

	const tree = (
		<div className="tree-inner" style={{ height: `${v.getTotalSize()}px` }}>
			{items.map((it) => {
				const row = rows[it.index];
				if (!row) return null;
				return (
					<div
						key={it.key}
						className="vrow"
						data-index={it.index}
						style={{
							transform: `translateY(${it.start}px)`,
							height: `${it.size}px`,
						}}
					>
						<RowView row={row} focused={fk === row.key} onContext={onContext} />
					</div>
				);
			})}
		</div>
	);
	return (
		<div
			className="tree tree-desktop"
			ref={scrollRef}
			onScroll={noteInteraction}
			onTouchStart={noteInteraction}
			role="tree"
			aria-label="Machines"
		>
			{tree}
			{noMatch(rows, filter.value) && (
				<div className="d-tree-empty">
					<EmptyState
						text={`No machine, project or agent matches “${filter.value}”.`}
						action={{
							label: "Clear filter",
							onClick: () =>
								document
									.querySelector<HTMLButtonElement>(
										'.d-filter button[aria-label="Clear filter"]',
									)
									?.click(),
						}}
					/>
					<button
						type="button"
						className="ds-btn is-sm"
						onClick={() => {
							showPalette.value = true;
						}}
					>
						Search everywhere
					</button>
				</div>
			)}
		</div>
	);
}

export const Tree = observer(TreeImpl);
