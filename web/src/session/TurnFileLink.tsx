import { ArrowUpRightIcon } from "lucide-react";
import { fileRoute } from "../lib/file-links.ts";
import { pageFor } from "../lib/registry.tsx";
import { navigate } from "../lib/router.ts";

export function TurnFileLink({
	agentId,
	path,
}: {
	agentId: string;
	path: string;
}) {
	const r = fileRoute(agentId, path);
	if (path.startsWith("/") || path.startsWith("~/") || !pageFor(r)) return null;
	return (
		<button
			type="button"
			className="ds-turnchg-open"
			aria-label={`Open ${path}`}
			title="Open file"
			onClick={() => navigate(r)}
		>
			<ArrowUpRightIcon aria-hidden="true" />
		</button>
	);
}
