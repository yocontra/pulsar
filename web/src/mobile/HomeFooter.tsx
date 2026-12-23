import { observer } from "../base/signals.ts";
import { ArchivedMobileSection } from "../features/control/ArchivedMobileSection.tsx";
import { num } from "../lib/format.ts";
import { branches, filter, nodes } from "../lib/store.ts";

export default observer(function HomeFooter() {
	return (
		<>
			<ArchivedMobileSection />
			{!filter.value.trim() && <PoolFooter />}
		</>
	);
});

function PoolFooterImpl() {
	const top = branches.get("");
	const agents = (top?.ids ?? []).reduce(
		(n, id) => n + (nodes.get(id)?.rollup?.agents ?? 0),
		0,
	);
	if (!top?.total) return null;
	const m = top.total;
	const shown = top.ids.length >= m;
	return (
		<p className="p-pool-foot" data-testid="pool-footer">
			{shown && agents
				? `${num(agents)} ${agents === 1 ? "agent" : "agents"} on `
				: ""}
			{num(m)} {m === 1 ? "machine" : "machines"}
		</p>
	);
}
const PoolFooter = observer(PoolFooterImpl);
