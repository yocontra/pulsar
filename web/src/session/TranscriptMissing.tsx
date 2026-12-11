import { useEffect, useState } from "react";
import { ApiError } from "../api/client.ts";
import { harnessName } from "../components/ui/agent-avatar.tsx";
import type { TranscriptMissing } from "../data/patch.ts";
import { e2eNumber } from "../lib/e2e.ts";
import { TranscriptSkeleton } from "./ConversationView.tsx";

export function ConversationLoadError({
	error,
	machine,
	offlineHint,
	fallback,
	onRetry,
}: {
	error: unknown;
	machine?: string;
	offlineHint?: string;
	fallback: string;
	onRetry: () => void;
}) {
	const offline = error instanceof ApiError && error.code === "unreachable";
	return (
		<div
			className={`ds-banner ${offline ? "warn" : "error"} banner`}
			role={offline ? "status" : "alert"}
		>
			{offline
				? `${machine || "The session machine"} is unreachable.`
				: error instanceof ApiError
					? error.message
					: fallback}{" "}
			{offline && offlineHint && `${offlineHint} `}
			<button type="button" className="link" onClick={onRetry}>
				Retry
			</button>
		</div>
	);
}

export const TRANSCRIPT_WAIT_MS = 6000;

const waitMs = () => e2eNumber("transcriptWaitMs") ?? TRANSCRIPT_WAIT_MS;

export function TranscriptMissingNotice({
	missing,
	harness,
	subject,
	variant,
	onRetry,
}: {
	missing: TranscriptMissing;
	harness: string;
	subject: "agent" | "subagent";
	variant: "desktop" | "phone";
	onRetry: () => void;
}) {
	const pending = missing !== "unsupported";
	const [waited, setWaited] = useState(false);
	useEffect(() => {
		setWaited(false);
		if (!pending) return;
		const t = setTimeout(() => setWaited(true), waitMs());
		return () => clearTimeout(t);
	}, [pending, missing]);

	if (missing === "unsupported")
		return (
			<div
				className="ds-banner banner"
				role="status"
				data-transcript-missing={missing}
			>
				{subject === "agent"
					? "No transcript for this agent. You can still message it; replies show here."
					: "No transcript for this subagent."}
			</div>
		);
	if (!waited) return <TranscriptSkeleton variant={variant} />;
	const name = harnessName(harness);
	const why =
		missing === "no_session"
			? `${name} hasn't started a session for this ${subject} yet.`
			: `${name} hasn't written this ${subject}'s log yet, or Pulsar can't find it.`;
	return (
		<div
			className="ds-banner banner"
			role="status"
			data-transcript-missing={missing}
		>
			No transcript yet. {why} It shows here once it's found.{" "}
			<button type="button" className="link" onClick={onRetry}>
				Retry
			</button>
		</div>
	);
}
