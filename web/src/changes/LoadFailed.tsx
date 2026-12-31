import { EmptyState, ErrorState } from "../ds/index.ts";
import { navigate } from "../lib/router.ts";
import type { useChanges } from "./data.ts";

/** A failed load: an expired history link cannot be retried. */
export function LoadFailed({
	id,
	q,
	what,
	replace = false,
}: {
	id: string;
	q: ReturnType<typeof useChanges>;
	what: string;
	replace?: boolean;
}) {
	return q.expired ? (
		<EmptyState
			text="This edit history link has expired."
			action={{
				label: "Show the latest edits",
				onClick: () => navigate({ view: "changes", id }, { replace }),
			}}
		/>
	) : (
		<ErrorState what={what} error={q.error} onRetry={() => q.refetch()} />
	);
}
