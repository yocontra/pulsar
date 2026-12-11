import type { PageProps } from "../../lib/registry.tsx";
import { PageShell } from "../../mobile/ui/PageShell.tsx";
import { Draft } from "./Draft.tsx";

export default function DraftPhone({ params }: PageProps) {
	return (
		<PageShell
			title="New agent"
			route={{ view: "page", name: "new", params }}
			large={false}
			scrollY={false}
			className="ld-phone-content"
		>
			<Draft key={JSON.stringify(params)} params={params} mobile />
		</PageShell>
	);
}
