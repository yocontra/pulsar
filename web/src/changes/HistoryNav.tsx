import { useContext } from "react";
import { navigate } from "../lib/router.ts";
import { ChangesCursor } from "./data.ts";

export function HistoryNav({ id, next }: { id: string; next?: string | null }) {
	const cursor = useContext(ChangesCursor);
	if (!cursor && !next) return null;
	return (
		<nav
			className="cv-history flex flex-wrap gap-2 px-3 py-2"
			aria-label="Recorded edit history"
		>
			{cursor && (
				<button
					type="button"
					className="ds-btn is-sm"
					onClick={() => navigate({ view: "changes", id })}
				>
					Latest edits
				</button>
			)}
			{next && next !== cursor && (
				<button
					type="button"
					className="ds-btn is-sm"
					onClick={() => navigate({ view: "changes", id, cursor: next })}
				>
					Earlier edits
				</button>
			)}
		</nav>
	);
}
