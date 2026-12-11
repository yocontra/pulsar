import {
	Columns2Icon,
	LayoutGridIcon,
	Maximize2Icon,
	Minimize2Icon,
	PlusIcon,
	Rows2Icon,
	XIcon,
} from "lucide-react";
import { Fragment, type ReactNode, useRef } from "react";
import "./splits.css";
import type { Route } from "../../lib/router.ts";
import { observer } from "../../lib/signals.ts";
import {
	activePaneId,
	addSplitPane,
	closeSplitPane,
	exitSplit,
	MAX_PANES,
	MIN_PANE_PCT,
	maximizedPaneId,
	resetSplitSizes,
	type SplitPane,
	setActivePane,
	setSplitLayout,
	setSplitSizes,
	splitLayout,
	splitPanes,
	splitSizes,
	toggleMaximizePane,
} from "../../lib/splits.ts";
import { findAgent } from "../../lib/store.ts";

function paneTitle(pane: SplitPane): string {
	if (pane.title) return pane.title;
	const r = pane.route;
	switch (r.view) {
		case "home":
			return "Flight Deck";
		case "needs":
			return "Needs You";
		case "agent":
		case "approval":
		case "changes":
			return findAgent(r.id)?.name ?? r.id;
		case "subagent":
			return r.id.split("/sub:")[1] ?? r.id;
		case "node":
			return r.id;
		case "ids":
			return `${r.ids.length} agents`;
		case "page":
			return r.name.replace(/-/g, " ");
		default:
			return "Pulsar";
	}
}

interface ResizerProps {
	orientation: "vertical" | "horizontal";
	label: string;
	value: number;
	onResize: (deltaPct: number, save: boolean) => void;
	onReset: () => void;
	containerRef: React.RefObject<HTMLDivElement | null>;
}

function SplitResizer({
	orientation,
	label,
	value,
	onResize,
	onReset,
	containerRef,
}: ResizerProps) {
	const drag = useRef<{
		startPos: number;
		sizePx: number;
		lastDelta: number;
		frame: number;
	} | null>(null);

	const finish = (e: React.PointerEvent<HTMLDivElement>) => {
		const d = drag.current;
		if (!d) return;
		cancelAnimationFrame(d.frame);
		drag.current = null;
		document.documentElement.classList.remove("d-resizing", "d-resizing-row");
		if (e.currentTarget.hasPointerCapture(e.pointerId))
			e.currentTarget.releasePointerCapture(e.pointerId);
		onResize(d.lastDelta, true);
	};

	return (
		<div
			className={`d-split-resizer is-${orientation}`}
			role="separator"
			aria-orientation={orientation}
			aria-label={label}
			aria-valuemin={MIN_PANE_PCT}
			aria-valuemax={100 - MIN_PANE_PCT}
			aria-valuenow={Math.round(value)}
			tabIndex={0}
			title="Drag to resize panes. Double-click to reset."
			onPointerDown={(e) => {
				if (e.button !== 0) return;
				const box = containerRef.current?.getBoundingClientRect();
				const sizePx =
					orientation === "vertical"
						? (box?.width ?? 800)
						: (box?.height ?? 600);
				if (sizePx <= 0) return;
				e.preventDefault();
				e.currentTarget.setPointerCapture(e.pointerId);
				drag.current = {
					startPos: orientation === "vertical" ? e.clientX : e.clientY,
					sizePx,
					lastDelta: 0,
					frame: 0,
				};
				document.documentElement.classList.add(
					orientation === "vertical" ? "d-resizing" : "d-resizing-row",
				);
			}}
			onPointerMove={(e) => {
				const d = drag.current;
				if (!d) return;
				const pos = orientation === "vertical" ? e.clientX : e.clientY;
				const deltaPct = ((pos - d.startPos) / d.sizePx) * 100;
				const diff = deltaPct - d.lastDelta;
				d.lastDelta = deltaPct;
				cancelAnimationFrame(d.frame);
				d.frame = requestAnimationFrame(() => onResize(diff, false));
			}}
			onPointerUp={finish}
			onPointerCancel={finish}
			onDoubleClick={onReset}
			onKeyDown={(e) => {
				const neg =
					orientation === "vertical"
						? e.key === "ArrowLeft"
						: e.key === "ArrowUp";
				const pos =
					orientation === "vertical"
						? e.key === "ArrowRight"
						: e.key === "ArrowDown";
				if (!neg && !pos) return;
				e.preventDefault();
				onResize(pos ? 4 : -4, true);
			}}
		/>
	);
}

function clampPair(a: number, b: number, delta: number): [number, number] {
	const sum = a + b;
	const min = MIN_PANE_PCT;
	const max = Math.max(min, sum - min);
	const nextA = Math.min(max, Math.max(min, a + delta));
	return [Math.round(nextA * 10) / 10, Math.round((sum - nextA) * 10) / 10];
}

function SplitWorkspaceImpl({
	renderPane,
}: {
	renderPane: (r: Route) => ReactNode;
}) {
	const panes = splitPanes.value;
	const activeId = activePaneId.value;
	const layout = splitLayout.value;
	const sizes = splitSizes.value;
	const maxId = maximizedPaneId.value;
	const gridRef = useRef<HTMLDivElement>(null);
	const topRowRef = useRef<HTMLDivElement>(null);
	const botRowRef = useRef<HTMLDivElement>(null);

	const maxPane = maxId ? panes.find((p) => p.id === maxId) : undefined;

	const renderPaneBox = (pane: SplitPane, flexValue: number) => {
		const isActive = pane.id === activeId;
		const isMax = maxPane?.id === pane.id;
		const title = paneTitle(pane);
		return (
			<section
				key={pane.id}
				className={`d-split-pane relative flex flex-col min-w-0 min-h-0 overflow-hidden bg-[var(--ds-bg)]${isActive ? " is-active" : ""}`}
				data-pane-id={pane.id}
				aria-current={isActive ? "true" : undefined}
				style={{ flex: `${flexValue} 1 0%` }}
				onPointerDownCapture={() => setActivePane(pane.id)}
				onFocusCapture={() => setActivePane(pane.id)}
			>
				<div className="d-pane-bar flex items-center gap-1.5 h-8 pl-2.5 pr-2 border-b border-[var(--ds-border)] bg-[var(--ds-surface-2)] flex-none min-w-0">
					<span
						className="d-pane-dot size-[7px] rounded-full bg-[var(--ds-text-4)] flex-none"
						aria-hidden="true"
					/>
					<span
						className="text-[length:var(--ds-text-caption)] font-semibold text-[var(--ds-text)] ds-ellipsis min-w-0"
						title={title}
					>
						{title}
					</span>
					<span className="spacer" />
					<button
						type="button"
						className="d-btn ghost sm icon"
						aria-label={isMax ? "Restore pane" : "Maximize pane"}
						title={isMax ? "Restore pane" : "Maximize pane"}
						onClick={() => toggleMaximizePane(pane.id)}
					>
						{isMax ? (
							<Minimize2Icon aria-hidden="true" />
						) : (
							<Maximize2Icon aria-hidden="true" />
						)}
					</button>
					<button
						type="button"
						className="d-btn ghost sm icon"
						aria-label="Close pane"
						title="Close pane"
						onClick={() => closeSplitPane(pane.id)}
					>
						<XIcon aria-hidden="true" />
					</button>
				</div>
				<div className="ds-stack flex-1 min-h-0 overflow-hidden">
					{renderPane(pane.route)}
				</div>
			</section>
		);
	};

	const resizeLinear = (idx: number, delta: number, save: boolean) => {
		const cur = splitSizes.peek().slice();
		const [na, nb] = clampPair(cur[idx] ?? 50, cur[idx + 1] ?? 50, delta);
		cur[idx] = na;
		cur[idx + 1] = nb;
		setSplitSizes(cur, save);
	};

	const resizeGridRow = (delta: number, save: boolean) => {
		const cur = splitSizes.peek().slice();
		const topSum = (cur[0] ?? 25) + (cur[1] ?? 25);
		const botSum =
			cur.length === 4 ? (cur[2] ?? 25) + (cur[3] ?? 25) : (cur[2] ?? 50);
		const [nextTop, nextBot] = clampPair(topSum, botSum, delta);
		const topRatio = topSum > 0 ? (cur[0] ?? 25) / topSum : 0.5;
		cur[0] = Math.round(nextTop * topRatio * 10) / 10;
		cur[1] = Math.round((nextTop - cur[0]) * 10) / 10;
		if (cur.length === 4) {
			const botRatio = botSum > 0 ? (cur[2] ?? 25) / botSum : 0.5;
			cur[2] = Math.round(nextBot * botRatio * 10) / 10;
			cur[3] = Math.round((nextBot - cur[2]) * 10) / 10;
		} else {
			cur[2] = nextBot;
		}
		setSplitSizes(cur, save);
	};

	const resizeGridCol = (
		row: "top" | "bottom",
		delta: number,
		save: boolean,
	) => {
		const cur = splitSizes.peek().slice();
		if (row === "top") {
			const topSum = (cur[0] ?? 25) + (cur[1] ?? 25);
			const [a] = clampPair(
				topSum > 0 ? ((cur[0] ?? 25) / topSum) * 100 : 50,
				topSum > 0 ? ((cur[1] ?? 25) / topSum) * 100 : 50,
				delta,
			);
			cur[0] = Math.round(((topSum * a) / 100) * 10) / 10;
			cur[1] = Math.round((topSum - cur[0]) * 10) / 10;
		} else if (cur.length === 4) {
			const botSum = (cur[2] ?? 25) + (cur[3] ?? 25);
			const [a] = clampPair(
				botSum > 0 ? ((cur[2] ?? 25) / botSum) * 100 : 50,
				botSum > 0 ? ((cur[3] ?? 25) / botSum) * 100 : 50,
				delta,
			);
			cur[2] = Math.round(((botSum * a) / 100) * 10) / 10;
			cur[3] = Math.round((botSum - cur[2]) * 10) / 10;
		}
		setSplitSizes(cur, save);
	};

	return (
		<div className="ds-stack flex-1 min-h-0 overflow-hidden">
			<div
				className="d-split-bar flex items-center gap-[var(--ds-space-2)] py-1.5 px-2.5 border-b border-[var(--ds-border)] bg-[var(--ds-surface-2)] flex-none min-w-0 overflow-x-auto"
				role="toolbar"
				aria-label="Split workspace"
			>
				<div
					className="inline-flex items-center gap-0.5 p-0.5 rounded-[var(--ds-radius-md)] bg-[var(--ds-bg-sunken)] border border-[var(--ds-border)] flex-none"
					role="group"
					aria-label="Split layout"
				>
					<button
						type="button"
						className={`d-btn ghost sm${layout === "horizontal" ? " is-active" : ""}`}
						aria-pressed={layout === "horizontal"}
						title="Side by side layout"
						onClick={() => setSplitLayout("horizontal")}
					>
						<Columns2Icon aria-hidden="true" />
						<span>Side by side</span>
					</button>
					<button
						type="button"
						className={`d-btn ghost sm${layout === "vertical" ? " is-active" : ""}`}
						aria-pressed={layout === "vertical"}
						title="Stacked layout"
						onClick={() => setSplitLayout("vertical")}
					>
						<Rows2Icon aria-hidden="true" />
						<span>Stacked</span>
					</button>
					<button
						type="button"
						className={`d-btn ghost sm${layout === "grid" ? " is-active" : ""}`}
						aria-pressed={layout === "grid"}
						title="Grid layout"
						onClick={() => setSplitLayout("grid")}
					>
						<LayoutGridIcon aria-hidden="true" />
						<span>Grid</span>
					</button>
				</div>
				<span className="text-[length:var(--ds-text-caption)] text-[var(--ds-text-3)] ds-num whitespace-nowrap flex-none">
					{panes.length}/{MAX_PANES} panes
				</span>
				<span className="spacer" />
				<button
					type="button"
					className="d-btn sm"
					disabled={panes.length >= MAX_PANES}
					title={
						panes.length >= MAX_PANES ? "Maximum 4 panes" : "Add split pane"
					}
					onClick={() => addSplitPane()}
				>
					<PlusIcon aria-hidden="true" />
					<span>Add pane</span>
				</button>
				<button
					type="button"
					className="d-btn ghost sm"
					title="Exit split view"
					onClick={exitSplit}
				>
					<XIcon aria-hidden="true" />
					<span>Exit split</span>
				</button>
			</div>
			{maxPane ? (
				<div className="d-split-grid is-single">
					{renderPaneBox(maxPane, 100)}
				</div>
			) : layout === "grid" && panes.length >= 3 ? (
				<div className="d-split-grid is-vertical" ref={gridRef}>
					<div
						className="d-split-row flex flex-row flex-1 min-w-0 min-h-0 overflow-hidden"
						ref={topRowRef}
						style={{ flex: `${(sizes[0] ?? 25) + (sizes[1] ?? 25)} 1 0%` }}
					>
						{renderPaneBox(panes[0]!, sizes[0] ?? 25)}
						<SplitResizer
							orientation="vertical"
							label="Resize top split panes"
							value={
								((sizes[0] ?? 25) /
									Math.max(1, (sizes[0] ?? 25) + (sizes[1] ?? 25))) *
								100
							}
							containerRef={topRowRef}
							onResize={(d, s) => resizeGridCol("top", d, s)}
							onReset={resetSplitSizes}
						/>
						{renderPaneBox(panes[1]!, sizes[1] ?? 25)}
					</div>
					<SplitResizer
						orientation="horizontal"
						label="Resize split rows"
						value={(sizes[0] ?? 25) + (sizes[1] ?? 25)}
						containerRef={gridRef}
						onResize={resizeGridRow}
						onReset={resetSplitSizes}
					/>
					<div
						className="d-split-row flex flex-row flex-1 min-w-0 min-h-0 overflow-hidden"
						ref={botRowRef}
						style={{
							flex: `${panes.length === 4 ? (sizes[2] ?? 25) + (sizes[3] ?? 25) : (sizes[2] ?? 50)} 1 0%`,
						}}
					>
						{panes.length === 4 ? (
							<>
								{renderPaneBox(panes[2]!, sizes[2] ?? 25)}
								<SplitResizer
									orientation="vertical"
									label="Resize bottom split panes"
									value={
										((sizes[2] ?? 25) /
											Math.max(1, (sizes[2] ?? 25) + (sizes[3] ?? 25))) *
										100
									}
									containerRef={botRowRef}
									onResize={(d, s) => resizeGridCol("bottom", d, s)}
									onReset={resetSplitSizes}
								/>
								{renderPaneBox(panes[3]!, sizes[3] ?? 25)}
							</>
						) : (
							renderPaneBox(panes[2]!, 100)
						)}
					</div>
				</div>
			) : (
				<div
					className={`d-split-grid ${layout === "vertical" ? "is-vertical" : "is-horizontal"}`}
					ref={gridRef}
				>
					{panes.map((pane, idx) => (
						<Fragment key={pane.id}>
							{renderPaneBox(pane, sizes[idx] ?? 50)}
							{idx < panes.length - 1 && (
								<SplitResizer
									orientation={
										layout === "vertical" ? "horizontal" : "vertical"
									}
									label={`Resize pane ${idx + 1} and ${idx + 2}`}
									value={sizes[idx] ?? 50}
									containerRef={gridRef}
									onResize={(d, s) => resizeLinear(idx, d, s)}
									onReset={resetSplitSizes}
								/>
							)}
						</Fragment>
					))}
				</div>
			)}
		</div>
	);
}

export default observer(SplitWorkspaceImpl);
