import { EyeIcon, UsersIcon } from "lucide-react";
import { useState } from "react";
import { api, errorText } from "../../api/client.ts";
import type { AgentRow } from "../../api/types.ts";
import { navigate } from "../../lib/router.ts";
import { can, showToast } from "../../lib/store.ts";
import "../control/control.css";
import "./rooms.css";

export function RoomConsultStrip({
	agent,
	mobile,
	onClose,
}: {
	agent: AgentRow;
	mobile?: boolean;
	onClose: () => void;
}) {
	const [mode, setMode] = useState<"advisor" | "committee" | null>(null);
	const [text, setText] = useState("");
	const [submitting, setSubmitting] = useState(false);
	const [error, setError] = useState<string | null>(null);

	if (!can("rooms")) return null;

	async function onSubmit(e: React.FormEvent) {
		e.preventDefault();
		if (!mode || submitting) return;
		const prompt = text.trim();
		if (!prompt) {
			setError(
				mode === "advisor"
					? "Advisor question is required."
					: "Committee topic is required.",
			);
			return;
		}
		setSubmitting(true);
		setError(null);
		try {
			const res =
				mode === "advisor"
					? await api.startAdvisor({
							question: prompt,
							targetAgentId: agent.id,
						})
					: await api.startCommittee({
							topic: `${prompt} (context: ${agent.name})`,
						});
			showToast(
				mode === "advisor"
					? `Opened advisor room:${res.room.slug}`
					: `Started committee room:${res.room.slug}`,
			);
			onClose();
			navigate({ view: "page", name: "rooms", arg: res.room.slug });
		} catch (err) {
			setError(errorText(err, "Could not start room."));
		} finally {
			setSubmitting(false);
		}
	}

	return (
		<div
			className={`mt-4 pt-3 border-t border-[var(--ds-hairline)] ds-stack gap-2${mobile ? " ctrl-mobile" : ""}`}
		>
			<div className="ds-row justify-between flex-wrap">
				<span className="font-medium text-[var(--ds-text-2)] text-[length:var(--ds-text-secondary)]">
					Second opinion &amp; debate
				</span>
				<div className="ds-row flex-wrap">
					<button
						type="button"
						className={`ds-btn is-sm${mode === "advisor" ? " is-primary" : ""}`}
						title="Ask a contrasting harness advisor for a read-only second opinion"
						onClick={() => {
							setError(null);
							setMode((m) => (m === "advisor" ? null : "advisor"));
						}}
					>
						<EyeIcon className="size-3.5" aria-hidden="true" />
						<span>Ask Read-Only Advisor</span>
					</button>
					<button
						type="button"
						className={`ds-btn is-sm${mode === "committee" ? " is-primary" : ""}`}
						title="Start a read-only multi-harness committee debate"
						onClick={() => {
							setError(null);
							setMode((m) => (m === "committee" ? null : "committee"));
						}}
					>
						<UsersIcon className="size-3.5" aria-hidden="true" />
						<span>Start Committee Debate</span>
					</button>
				</div>
			</div>
			{mode && (
				<form className="ds-stack gap-3" onSubmit={(e) => void onSubmit(e)}>
					<textarea
						className="ds-input min-h-[76px] resize-y"
						aria-label={
							mode === "advisor" ? "Advisor question" : "Committee topic"
						}
						placeholder={
							mode === "advisor"
								? `Ask a contrasting harness to review ${agent.name}'s work…`
								: `Debate a technical decision around ${agent.name}…`
						}
						value={text}
						onChange={(e) => setText(e.currentTarget.value)}
						disabled={submitting}
					/>
					{error && (
						<p className="ds-alert" role="alert">
							{error}
						</p>
					)}
					<div className="ds-row justify-end flex-wrap pt-1">
						<button
							type="button"
							className="ds-btn is-sm"
							title="Cancel"
							disabled={submitting}
							onClick={() => setMode(null)}
						>
							Cancel
						</button>
						<button
							type="submit"
							className="ds-btn is-sm is-primary"
							title={
								mode === "advisor"
									? "Open read-only advisor room"
									: "Open committee debate room"
							}
							disabled={submitting || !text.trim()}
						>
							{submitting
								? "Opening…"
								: mode === "advisor"
									? "Ask advisor"
									: "Start committee"}
						</button>
					</div>
				</form>
			)}
		</div>
	);
}
