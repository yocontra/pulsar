import { ArrowUpRightIcon } from "lucide-react";
import { pageFor } from "../lib/registry.tsx";
import { navigate, type Route } from "../lib/router.ts";

const FILE_PAGE = "file";

export function TurnFileLink({
	agentId,
	path,
}: {
	agentId: string;
	path: string;
}) {
	const r: Route = {
		view: "page",
		name: FILE_PAGE,
		arg: agentId,
		params: { path },
	};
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
