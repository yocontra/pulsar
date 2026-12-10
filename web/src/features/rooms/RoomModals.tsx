import { type FormEvent, useState } from "react";
import { api, errorText } from "../../api/client.ts";
import type { AgentRow, RoomKind } from "../../api/types.ts";
import { AgentAvatar, harnessName } from "../../ds/index.ts";
import { slugify } from "../../lib/format.ts";
import { showToast } from "../../lib/store.ts";
import type { ModalMode } from "./useRooms.ts";

export function RoomModalBody({
	mode,
	agents,
	onClose,
	onCreated,
	mobile = false,
}: {
	mode: ModalMode;
	agents: AgentRow[];
	onClose: () => void;
	onCreated: (slug: string) => void;
	mobile?: boolean;
}) {
	const [title, setTitle] = useState("");
	const [slug, setSlug] = useState("");
	const [slugEdited, setSlugEdited] = useState(false);
	const [kind, setKind] = useState<RoomKind>("swarm");
	const [goal, setGoal] = useState("");
	const [selectedIds, setSelectedIds] = useState<string[]>([]);
	const [topic, setTopic] = useState("");
	const [question, setQuestion] = useState("");
	const [targetAgentId, setTargetAgentId] = useState("");
	const [advisorId, setAdvisorId] = useState("");
	const [submitting, setSubmitting] = useState(false);
	const [error, setError] = useState<string | null>(null);

	function toggleSelected(id: string) {
		setSelectedIds((prev) =>
			prev.includes(id) ? prev.filter((x) => x !== id) : [...prev, id],
		);
	}

	async function onSubmit(e: FormEvent) {
		e.preventDefault();
		if (submitting) return;
		setSubmitting(true);
		setError(null);
		try {
			if (mode === "create") {
				const finalSlug = (
					slugEdited ? slug : slug || slugify(title, { allowUnderscore: true })
				).trim();
				if (!finalSlug) {
					setError("Room slug or title is required.");
					setSubmitting(false);
					return;
				}
				const res = await api.createRoom({
					slug: finalSlug,
					...(title.trim() ? { title: title.trim() } : {}),
					...(goal.trim() ? { goal: goal.trim() } : {}),
					kind,
					...(selectedIds.length
						? { members: selectedIds.map((id) => `agent:${id}`) }
						: {}),
				});
				showToast(`Created room:${res.room.slug}`);
				onCreated(res.room.slug);
				return;
			}
			if (mode === "committee") {
				if (!topic.trim()) {
					setError("Debate topic is required.");
					setSubmitting(false);
					return;
				}
				const res = await api.startCommittee({
					topic: topic.trim(),
					...(title.trim() ? { title: title.trim() } : {}),
					...(selectedIds.length
						? { agentIds: selectedIds.map((id) => `agent:${id}`) }
						: {}),
				});
				showToast(`Started committee room:${res.room.slug}`);
				onCreated(res.room.slug);
				return;
			}
			if (!question.trim()) {
				setError("Advisor question is required.");
				setSubmitting(false);
				return;
			}
			const res = await api.startAdvisor({
				question: question.trim(),
				...(targetAgentId ? { targetAgentId: `agent:${targetAgentId}` } : {}),
				...(advisorId ? { advisorId: `agent:${advisorId}` } : {}),
				...(title.trim() ? { title: title.trim() } : {}),
			});
			showToast(`Opened advisor room:${res.room.slug}`);
			onCreated(res.room.slug);
		} catch (err) {
			setError(errorText(err, "Request failed."));
		} finally {
			setSubmitting(false);
		}
	}

	return (
		<form
			className={`ctrl-form${mobile ? " ctrl-mobile" : ""}`}
			onSubmit={(e) => void onSubmit(e)}
		>
			{mode === "create" && (
				<>
					<div className="ctrl-field-row">
						<label className="ctrl-field">
							<span className="ctrl-label">Title</span>
							<input
								type="text"
								className="ctrl-input"
								placeholder="Auth Migration Swarm"
								value={title}
								onChange={(e) => {
									const v = e.currentTarget.value;
									setTitle(v);
									if (!slugEdited)
										setSlug(slugify(v, { allowUnderscore: true }));
								}}
							/>
						</label>
						<label className="ctrl-field">
							<span className="ctrl-label">Slug</span>
							<input
								type="text"
								className="ctrl-input is-mono"
								placeholder="auth-migration"
								value={slug}
								onChange={(e) => {
									setSlugEdited(true);
									setSlug(e.currentTarget.value);
								}}
								autoCapitalize="none"
								spellCheck={false}
							/>
						</label>
					</div>
					<label className="ctrl-field">
						<span className="ctrl-label">Kind</span>
						<select
							className="ctrl-select"
							value={kind}
							onChange={(e) => setKind(e.currentTarget.value as RoomKind)}
						>
							<option value="swarm">Swarm Board (mention-woken)</option>
							<option value="committee">Committee (read-only debate)</option>
							<option value="room">Bus Room (shared chat)</option>
						</select>
					</label>
					<label className="ctrl-field">
						<span className="ctrl-label">Shared goal (optional)</span>
						<textarea
							className="ctrl-textarea"
							placeholder="What outcome should this room coordinate?"
							value={goal}
							onChange={(e) => setGoal(e.currentTarget.value)}
						/>
					</label>
					{agents.length > 0 && (
						<div className="ctrl-field">
							<span className="ctrl-label">Initial members (optional)</span>
							<div className="rooms-modal-picks">
								{agents.slice(0, 12).map((a) => {
									const on = selectedIds.includes(a.id);
									return (
										<button
											key={a.id}
											type="button"
											className={`rooms-pick-chip${on ? " is-selected" : ""}`}
											aria-pressed={on}
											title={`${on ? "Deselect" : "Select"} ${a.name}`}
											onClick={() => toggleSelected(a.id)}
										>
											<AgentAvatar harness={a.harness} size="xs" />
											<span>{a.name}</span>
										</button>
									);
								})}
							</div>
						</div>
					)}
				</>
			)}

			{mode === "committee" && (
				<>
					<p className="ctrl-muted">
						Convene a read-only debate across contrasting harnesses. Members
						analyze tradeoffs without editing files.
					</p>
					<label className="ctrl-field">
						<span className="ctrl-label">Debate topic</span>
						<textarea
							className="ctrl-textarea"
							placeholder="Should we migrate session state to SQLite WAL or keep append-only logs?"
							value={topic}
							onChange={(e) => setTopic(e.currentTarget.value)}
							required
						/>
					</label>
					<label className="ctrl-field">
						<span className="ctrl-label">Room title (optional)</span>
						<input
							type="text"
							className="ctrl-input"
							placeholder="Committee: Storage Engine"
							value={title}
							onChange={(e) => setTitle(e.currentTarget.value)}
						/>
					</label>
					{agents.length > 0 && (
						<div className="ctrl-field">
							<span className="ctrl-label">
								Panel agents (leave empty to auto-pick contrasting harnesses)
							</span>
							<div className="rooms-modal-picks">
								{agents.slice(0, 12).map((a) => {
									const on = selectedIds.includes(a.id);
									return (
										<button
											key={a.id}
											type="button"
											className={`rooms-pick-chip${on ? " is-selected" : ""}`}
											aria-pressed={on}
											title={`${on ? "Remove" : "Include"} ${a.name} (${harnessName(a.harness)})`}
											onClick={() => toggleSelected(a.id)}
										>
											<AgentAvatar harness={a.harness} size="xs" />
											<span>
												{a.name} · {harnessName(a.harness)}
											</span>
										</button>
									);
								})}
							</div>
						</div>
					)}
				</>
			)}

			{mode === "advisor" && (
				<>
					<p className="ctrl-muted">
						Ask a contrasting harness advisor for a fast, read-only second
						opinion.
					</p>
					<label className="ctrl-field">
						<span className="ctrl-label">Question</span>
						<textarea
							className="ctrl-textarea"
							placeholder="Check this PR plan for concurrency hazards or missing rollback edges."
							value={question}
							onChange={(e) => setQuestion(e.currentTarget.value)}
							required
						/>
					</label>
					<div className="ctrl-field-row">
						<label className="ctrl-field">
							<span className="ctrl-label">Subject session (optional)</span>
							<select
								className="ctrl-select"
								value={targetAgentId}
								onChange={(e) => setTargetAgentId(e.currentTarget.value)}
							>
								<option value="">None</option>
								{agents.map((a) => (
									<option key={a.id} value={a.id}>
										{a.name} ({harnessName(a.harness)})
									</option>
								))}
							</select>
						</label>
						<label className="ctrl-field">
							<span className="ctrl-label">Advisor agent (optional)</span>
							<select
								className="ctrl-select"
								value={advisorId}
								onChange={(e) => setAdvisorId(e.currentTarget.value)}
							>
								<option value="">Auto-pick contrasting harness</option>
								{agents.map((a) => (
									<option key={a.id} value={a.id}>
										{a.name} ({harnessName(a.harness)})
									</option>
								))}
							</select>
						</label>
					</div>
				</>
			)}

			{error && (
				<p className="ctrl-alert" role="alert">
					{error}
				</p>
			)}

			<div className="ctrl-actions">
				<button
					type="button"
					className="ctrl-btn"
					title="Cancel"
					disabled={submitting}
					onClick={onClose}
				>
					Cancel
				</button>
				<button
					type="submit"
					className="ctrl-btn is-primary"
					title="Submit"
					disabled={submitting}
				>
					{submitting
						? "Starting…"
						: mode === "create"
							? "Create room"
							: mode === "committee"
								? "Start committee"
								: "Ask advisor"}
				</button>
			</div>
		</form>
	);
}

export function modalTitle(mode: ModalMode): string {
	switch (mode) {
		case "create":
			return "New Room or Swarm Board";
		case "committee":
			return "Start Committee Debate";
		case "advisor":
			return "Ask Read-Only Advisor";
	}
}
