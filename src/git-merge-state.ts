/** How far the merge of one branch is. */
export type MergeState =
	| { step: "checked" }
	/** No pull request takes the branch. Look for a GitLab merge request. */
	| { step: "no-pr" }
	| { step: "merging"; via: "gh"; prNumber: number }
	| { step: "merging"; via: "glab"; prNumber: number | null }
	| { step: "merging"; via: "local" }
	| { step: "merged"; via: "gh"; prNumber: number }
	| { step: "merged"; via: "glab"; prNumber: number | null }
	/** `switched`: this checkout is now on the target branch. */
	| { step: "merged"; via: "local"; switched: boolean };

export type MergeEvent =
	| { type: "no-pr" }
	| { type: "pr-open"; prNumber: number }
	| { type: "pr-draft" }
	/** `hasHead`: the merged pull request contains every local commit. */
	| { type: "pr-merged"; prNumber: number; hasHead: boolean }
	| { type: "pr-closed" }
	| { type: "mr-found"; prNumber: number | null }
	| { type: "no-mr" }
	| { type: "remote-merged" }
	| { type: "local-merged"; switched: boolean };

/** The next state, or null when the event is not allowed. */
export function mergeTransition(
	state: MergeState,
	event: MergeEvent,
): MergeState | null {
	switch (state.step) {
		case "checked":
			switch (event.type) {
				case "pr-open":
					return { step: "merging", via: "gh", prNumber: event.prNumber };
				case "pr-merged":
					// An earlier try merged it and then failed to clean up.
					if (event.hasHead)
						return { step: "merged", via: "gh", prNumber: event.prNumber };
					return { step: "no-pr" };
				case "pr-closed":
				case "no-pr":
					return { step: "no-pr" };
				case "pr-draft":
				case "mr-found":
				case "no-mr":
				case "remote-merged":
				case "local-merged":
					return null;
			}
			break;
		case "no-pr":
			if (event.type === "mr-found")
				return { step: "merging", via: "glab", prNumber: event.prNumber };
			if (event.type === "no-mr") return { step: "merging", via: "local" };
			return null;
		case "merging":
			if (state.via === "local")
				return event.type === "local-merged"
					? { step: "merged", via: "local", switched: event.switched }
					: null;
			return event.type === "remote-merged"
				? { ...state, step: "merged" }
				: null;
		case "merged":
			return null;
	}
}
