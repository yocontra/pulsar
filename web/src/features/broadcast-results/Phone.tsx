import type { PageProps } from "../../lib/registry.tsx";
import { PageShell } from "../../mobile/ui/PageShell.tsx";
import { Audience } from "./Results.tsx";
export default function Phone({ arg }: PageProps) {
	return (
		<PageShell
			title="Message results"
			large={false}
			route={{ view: "page", name: "broadcast-results", arg }}
		>
			<Audience key={arg} id={arg} />
		</PageShell>
	);
}
