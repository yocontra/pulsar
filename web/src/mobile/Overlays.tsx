import { useRef, useState } from "react";
import { observer } from "../base/signals.ts";
import { inFlight } from "../lib/inflight.ts";
import { lazy } from "../lib/lazy.tsx";
import { back, navigate, type Route, stack } from "../lib/router.ts";
import { approvalItem } from "../lib/store.ts";

const Builder = lazy(() => import("../builder/Builder.tsx"));
const ApprovalCard = lazy(() => import("../approval/ApprovalCard.tsx"));
const ScopeView = lazy<{ id: string; mobile: boolean }>(() =>
	import("../shell/ScopeView.tsx").then((m) => ({ default: m.ScopeView })),
);

import { SheetShell } from "../mobile-ui/SheetShell.tsx";
import { isOverlay } from "./stack.tsx";

function overlays(s: Route[]): { route: Route; depth: number }[] {
	const out: { route: Route; depth: number }[] = [];
	for (let i = s.length - 1; i > 0 && isOverlay(s[i]!); i--)
		out.unshift({ route: s[i]!, depth: i });
	return out;
}

export function closeOverlay(r: Route) {
	if (r.view === "approval" && stack.peek().length < 2)
		navigate({ view: "home" }, { replace: true });
	else back({ animated: false });
}

type Entry = { route: Route; depth: number };
const keyOf = (o: Entry) =>
	`${o.depth}:${o.route.view}:${"id" in o.route ? o.route.id : ""}`;

function OverlaysImpl() {
	const list = overlays(stack.value);
	const [closing, setClosing] = useState<Entry[]>([]);
	const prev = useRef(list);
	const dismissed = useRef(new Set<string>());
	const now = new Set(list.map(keyOf));
	const gone = prev.current.filter(
		(o) =>
			!now.has(keyOf(o)) &&
			!dismissed.current.delete(keyOf(o)) &&
			!closing.some((c) => keyOf(c) === keyOf(o)),
	);
	prev.current = list;
	if (gone.length) setClosing((c) => [...c, ...gone]);
	const leaving = [...closing, ...gone].filter((o) => !now.has(keyOf(o)));
	const all = [
		...list.map((o) => ({ ...o, open: true })),
		...leaving.map((o) => ({ ...o, open: false })),
	];
	return (
		<>
			{all.map((o) => (
				<SheetShell
					key={keyOf(o)}
					open={o.open}
					title={labelOf(o.route)}
					head={false}
					{...sheetProps(o.route)}
					canDismiss={canDismiss}
					onClose={() => {}}
					onClosed={() => {
						setClosing((l) => l.filter((x) => keyOf(x) !== keyOf(o)));
						if (o.open) {
							dismissed.current.add(keyOf(o));
							closeOverlay(o.route);
						}
					}}
				>
					<OverlayBody route={o.route} />
				</SheetShell>
			))}
		</>
	);
}

function labelOf(r: Route) {
	if (r.view === "approval") return "Approval";
	if (r.view === "broadcast") return "Message agents";
	return "Message group";
}

const canDismiss = async (_data?: unknown, role?: string) =>
	(role !== "gesture" && role !== "backdrop") || inFlight.peek() === 0;

function sheetProps(r: Route) {
	// One height with the message field in view. At a part height the sheet's
	// end, and the field with it, was below the screen.
	return r.view === "node"
		? {
				detents: [0, 1],
				initial: 1,
				grabber: true,
				className: "p-overlay p-scope-sheet",
			}
		: { card: true, className: "p-overlay" };
}

function ApprovalBodyImpl({ id }: { id: string }) {
	const item = approvalItem(id);
	if (!item) return null;
	return <ApprovalCard item={item} mobile />;
}
const ApprovalBody = observer(ApprovalBodyImpl);

function OverlayBody({ route }: { route: Route }) {
	switch (route.view) {
		case "approval":
			return <ApprovalBody id={route.id} />;
		case "broadcast":
			return <Builder key={route.selector} selector={route.selector} mobile />;
		case "node":
			return <ScopeView id={route.id} mobile />;
		default:
			return null;
	}
}

export default observer(OverlaysImpl);
