import { FileDiffIcon } from "lucide-react";
import { lazy, Suspense, useCallback, useEffect, useState } from "react";
import { Btn } from "../components/ui/kit.tsx";
import { observer } from "../lib/signals.ts";
import { usePointerResize } from "../lib/use-pointer-resize.ts";
import { canOpenChanges, canShowChanges, useChangesPeek } from "./data.ts";
import {
	changesOpen,
	isToggleKey,
	PANEL_DEFAULT,
	PANEL_MIN,
	PANEL_STEP,
	panelMax,
	panelWidth,
	SHORTCUT_LABEL,
	setChangesOpen,
	setPanelWidth,
} from "./panel-state.ts";
import "./changes.css";

const ChangesPanel = lazy(() => import("./ChangesPanel.tsx"));

function ResizerImpl() {
	const handlers = usePointerResize({
		orientation: "vertical",
		value: panelWidth.value,
		min: PANEL_MIN,
		max: panelMax(),
		step: PANEL_STEP,
		invert: true,
		onChange: (next, commit) => setPanelWidth(next, commit),
		onReset: () => setPanelWidth(PANEL_DEFAULT),
	});
	return (
		<div
			role="separator"
			className="cv-resizer"
			aria-label="Resize changes panel"
			title="Drag to resize. Double-click to reset."
			{...handlers}
		/>
	);
}
const Resizer = observer(ResizerImpl);

export function useChangesPanel(id: string, force: boolean) {
	const peek = useChangesPeek(id).data;
	const available = canOpenChanges(peek);
	const normal = canShowChanges(peek) || force;
	const [manual, setManual] = useState<string | null>(null);
	const open = (normal && changesOpen.value) || (available && manual === id);
	useEffect(() => setManual(null), [id]);
	useEffect(() => {
		if (force) setChangesOpen(true, false);
	}, [force]);
	const setOpen = useCallback(
		(next: boolean) => {
			setManual(!normal && next ? id : null);
			if (normal) setChangesOpen(next);
		},
		[id, normal],
	);
	return { available, open, count: peek?.available ? peek.total : 0, setOpen };
}

function ChangesSplitImpl({
	id,
	open,
	canToggle,
	setOpen,
	file,
	children,
}: {
	id: string;
	open: boolean;
	canToggle: boolean;
	setOpen: (open: boolean) => void;
	file?: string | null;
	children: React.ReactNode;
}) {
	useEffect(() => {
		if (!canToggle) return;
		const onKey = (e: KeyboardEvent) => {
			if (!isToggleKey(e)) return;
			e.preventDefault();
			setOpen(!open);
		};
		addEventListener("keydown", onKey);
		return () => removeEventListener("keydown", onKey);
	}, [canToggle, open, setOpen]);
	return (
		<div
			className={`flex flex-1 min-h-0 min-w-0${open ? " open" : ""}`}
			style={{ "--cv-w": `${panelWidth.value}px` } as React.CSSProperties}
		>
			<div className="ds-stack flex-1 min-h-0">{children}</div>
			{open && (
				<>
					<Resizer />
					<Suspense
						fallback={
							<aside
								className="cv-panel flex-none w-[var(--cv-w,560px)] max-w-[60vw] border-l border-[var(--ds-border)] bg-[var(--ds-bg)]"
								aria-label="Changes"
								aria-busy="true"
							/>
						}
					>
						<ChangesPanel
							id={id}
							file={file ?? null}
							onClose={() => setOpen(false)}
						/>
					</Suspense>
				</>
			)}
		</div>
	);
}
export const ChangesSplit = observer(ChangesSplitImpl);

export function ChangesToggle({
	open,
	count: n,
	setOpen,
}: {
	open: boolean;
	count: number;
	setOpen: (open: boolean) => void;
}) {
	return (
		<Btn
			cls={`d-btn sm cv-toggle${open ? " on" : ""}`}
			aria-pressed={open}
			aria-keyshortcuts="Meta+Backslash Control+Backslash"
			title={`${open ? "Hide" : "Show"} changes (${SHORTCUT_LABEL})`}
			onClick={() => setOpen(!open)}
		>
			<FileDiffIcon aria-hidden="true" />
			<span className="d-btn-label">Changes</span>
			{n > 0 && (
				<>
					<span
						className="min-w-[18px] h-[18px] px-[5px] rounded-[9px] bg-[var(--ds-surface-active)] text-[var(--ds-text)] text-[11.5px] font-semibold leading-[18px] text-center ds-num"
						aria-hidden="true"
					>
						{n}
					</span>
					<span className="ds-sr">
						, {n} changed {n === 1 ? "file" : "files"}
					</span>
				</>
			)}
		</Btn>
	);
}
