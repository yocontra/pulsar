import { type ReactNode, useState } from "react";
import { observer } from "../base/signals.ts";
import { SegmentedControl } from "../ds/index.ts";
import { lazy, PageWait } from "../lib/lazy.tsx";
import { route } from "../lib/router.ts";
import { attention, attentionRead, can } from "../lib/store.ts";

const Feed = lazy<object>(
	() =>
		import("../features/catch-up/CatchUp.tsx").then((m) => ({
			default: m.Feed,
		})),
	PageWait,
);
type Section = "requests" | "updates";
export const InboxSections = observer(function InboxSections({
	children,
	mobile = false,
}: {
	children: ReactNode;
	mobile?: boolean;
}) {
	const [section, setSection] = useState<Section | undefined>(() => {
		const r = route.peek();
		return r.view === "needs" ? r.section : undefined;
	});
	const count = attention.value.length;
	if (!can("catch-up")) return <>{children}</>;
	const current =
		section ??
		(count || attentionRead.value !== "success" ? "requests" : "updates");
	return (
		<>
			<div className={mobile ? "px-4 mb-4 min-w-0" : "mb-4 max-w-sm min-w-0"}>
				<SegmentedControl<Section>
					label="Inbox sections"
					kind="tabs"
					full
					value={current}
					options={[
						{ value: "requests", label: "Requests", count },
						{ value: "updates", label: "Updates" },
					]}
					onChange={setSection}
				/>
			</div>
			{current === "updates" ? (
				<div
					className={
						mobile
							? "p-needs-updates min-w-0"
							: "d-inbox-feed min-w-0 [&_.catch-up]:!px-0 [&_.catch-up]:!pt-0"
					}
				>
					<Feed />
				</div>
			) : (
				children
			)}
		</>
	);
});
