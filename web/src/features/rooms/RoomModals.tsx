import { type FormEvent, useState } from "react";
import { api, errorText } from "../../api/client.ts";
import type { AgentRow, RoomKind } from "../../api/types.ts";
import { AgentAvatar, harnessName } from "../../ds/index.ts";
import { slugify } from "../../lib/format.ts";
import { showToast } from "../../lib/store.ts";
import type { ModalMode } from "./useRooms.ts";
import "../control/control.css";
import "./rooms.css";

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
			className={`ds-stack gap-3${mobile ? " ctrl-mobile" : ""}`}
			onSubmit={(e) => void onSubmit(e)}
		>
			{mode === "create" && (
				<>
					<div className="ctrl-field-row">
						<label className="ds-field">
							Title
							<input
								type="text"
								className="ds-input"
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
						<label className="ds-field">
							Slug
							<input
								type="text"
								className="ds-input font-mono text-[length:var(--ds-text-code)]"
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
					<label className="ds-field">
						Kind
						<select
							className="ds-input"
							value={kind}
							onChange={(e) => setKind(e.currentTarget.value as RoomKind)}
						>
							<option value="swarm">Swarm Board (mention-woken)</option>
							<option value="committee">Committee (read-only debate)</option>
							<option value="room">Bus Room (shared chat)</option>
						</select>
					</label>
					<label className="ds-field">
						Shared goal (optional)
						<textarea
							className="ds-input min-h-[76px] resize-y"
							placeholder="What outcome should this room coordinate?"
							value={goal}
							onChange={(e) => setGoal(e.currentTarget.value)}
						/>
					</label>
					{agents.length > 0 && (
						<AgentChipPicker
							label="Initial members (optional)"
							agents={agents}
							selectedIds={selectedIds}
							onToggle={toggleSelected}
						/>
					)}
				</>
			)}

			{mode === "committee" && (
				<>
					<p className="ds-muted m-0">
						Convene a read-only debate across contrasting harnesses. Members
						analyze tradeoffs without editing files.
					</p>
					<label className="ds-field">
						Debate topic
						<textarea
							className="ds-input min-h-[76px] resize-y"
							placeholder="Should we migrate session state to SQLite WAL or keep append-only logs?"
							value={topic}
							onChange={(e) => setTopic(e.currentTarget.value)}
							required
						/>
					</label>
					<label className="ds-field">
						Room title (optional)
						<input
							type="text"
							className="ds-input"
							placeholder="Committee: Storage Engine"
							value={title}
							onChange={(e) => setTitle(e.currentTarget.value)}
						/>
					</label>
					{agents.length > 0 && (
						<AgentChipPicker
							label="Panel agents (leave empty to auto-pick contrasting harnesses)"
							agents={agents}
							selectedIds={selectedIds}
							onToggle={toggleSelected}
							withHarness
						/>
					)}
				</>
			)}

			{mode === "advisor" && (
				<>
					<p className="ds-muted m-0">
						Ask a contrasting harness advisor for a fast, read-only second
						opinion.
					</p>
					<label className="ds-field">
						Question
						<textarea
							className="ds-input min-h-[76px] resize-y"
							placeholder="Check this PR plan for concurrency hazards or missing rollback edges."
							value={question}
							onChange={(e) => setQuestion(e.currentTarget.value)}
							required
						/>
					</label>
					<div className="ctrl-field-row">
						<label className="ds-field">
							Subject session (optional)
							<select
								className="ds-input"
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
						<label className="ds-field">
							Advisor agent (optional)
							<select
								className="ds-input"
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
				<p className="ds-alert" role="alert">
					{error}
				</p>
			)}

			<div className="ds-row justify-end flex-wrap pt-1">
				<button
					type="button"
					className="ds-btn"
					title="Cancel"
					disabled={submitting}
					onClick={onClose}
				>
					Cancel
				</button>
				<button
					type="submit"
					className="ds-btn is-primary"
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

function AgentChipPicker({
	label,
	agents,
	selectedIds,
	onToggle,
	withHarness = false,
}: {
	label: string;
	agents: AgentRow[];
	selectedIds: string[];
	onToggle: (id: string) => void;
	withHarness?: boolean;
}) {
	return (
		<div className="ds-field">
			<span>{label}</span>
			<div className="flex items-center gap-1.5 flex-wrap">
				{agents.slice(0, 12).map((a) => {
					const on = selectedIds.includes(a.id);
					return (
						<button
							key={a.id}
							type="button"
							className={`rooms-pick-chip${on ? " is-selected" : ""}`}
							aria-pressed={on}
							title={
								withHarness
									? `${on ? "Remove" : "Include"} ${a.name} (${harnessName(a.harness)})`
									: `${on ? "Deselect" : "Select"} ${a.name}`
							}
							onClick={() => onToggle(a.id)}
						>
							<AgentAvatar harness={a.harness} size="xs" />
							<span>
								{withHarness ? `${a.name} · ${harnessName(a.harness)}` : a.name}
							</span>
						</button>
					);
				})}
			</div>
		</div>
	);
}
