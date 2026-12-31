import { useState } from "react";

/** The state of a retry button. The caller's own state shows a new failure. */
export function useRetry(onRetry?: () => unknown) {
	const [busy, setBusy] = useState(false);
	const retry = async () => {
		setBusy(true);
		try {
			await onRetry?.();
		} catch {
		} finally {
			setBusy(false);
		}
	};
	return [busy, retry] as const;
}
