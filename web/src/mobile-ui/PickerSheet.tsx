import type { ReactNode } from "react";
import { SheetShell } from "./SheetShell.tsx";

/**
 * The phone form of a picker: a sheet with a grabber and a 44 pt close
 * control. The search field stays above the list and does not take focus,
 * so the keyboard opens only when the user taps it.
 */
export default function PickerSheet({
	open,
	label,
	onClose,
	search,
	children,
}: {
	open: boolean;
	label: string;
	onClose: () => void;
	search?: ReactNode;
	children: ReactNode;
}) {
	return (
		<SheetShell
			open={open}
			onClose={onClose}
			title={label}
			detents={[0, 0.6, 1]}
			initial={0.6}
			grabber
			scrollBody
			className="lp-sheet"
			toolbar={search ? <div className="lp-page">{search}</div> : undefined}
		>
			<div className="lp-page">{children}</div>
		</SheetShell>
	);
}
