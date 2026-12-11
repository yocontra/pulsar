import type { GitPrReview } from "../../api/types.ts";
import {
	type ReviewTarget,
	reviewTargets,
	useReviewProgress,
	useUnanchoredDrafts,
} from "./progress.ts";

export function ReviewNavigation({
	r,
	current,
	go,
}: {
	r: GitPrReview;
	current: ReviewTarget | null;
	go: (target: ReviewTarget) => void;
}) {
	const progress = useReviewProgress(r);
	const { unresolved, unreviewed } = reviewTargets(r, current, progress.has);
	return (
		<nav className="prv-walk" aria-label="Review progress">
			<button
				type="button"
				className="d-btn sm"
				onClick={() => unresolved && go(unresolved)}
				disabled={!unresolved}
			>
				Next unresolved thread
			</button>
			<button
				type="button"
				className="d-btn sm"
				onClick={() => unreviewed && go(unreviewed)}
				disabled={!unreviewed}
			>
				Next unreviewed file
			</button>
		</nav>
	);
}

export function UnanchoredDrafts({ r }: { r: GitPrReview }) {
	const notes = useUnanchoredDrafts(r);
	if (!notes.length) return null;
	return (
		<details className="prv-note ds-warn">
			<summary>Saved drafts without an anchor ({notes.length})</summary>
			{notes.map((note) => (
				<section className="prv-note ds-warn" key={note.key}>
					<strong>{note.path ?? "Reply to a missing thread"}</strong>
					<p>{note.text}</p>
				</section>
			))}
		</details>
	);
}
