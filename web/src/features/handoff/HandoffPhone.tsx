import type { PageProps } from "../../lib/registry.tsx";
import { PageShell } from "../../mobile/ui/PageShell.tsx";
import { HandoffReviewView } from "./Handoff.tsx";

export default function HandoffPhone(props: PageProps) {
	return (
		<PageShell
			title="Hand off"
			route={{ view: "page", name: "handoff", params: props.params }}
		>
			<HandoffReviewView {...props} />
		</PageShell>
	);
}
