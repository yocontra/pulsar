import { type FormEvent, useId, useRef, useState } from "react";
import { api } from "../../api/client.ts";
import type { AgentRow, RoomKind } from "../../api/types.ts";
import { newClientId } from "../../data/mutations.ts";
import {
	AgentAvatar,
	apiErrorText,
	harnessName,
	Select,
} from "../../ds/index.ts";
import { slugify } from "../../lib/format.ts";
import { navigate } from "../../lib/router.ts";
import { showToast } from "../../lib/store.ts";
import type { ModalMode } from "./useRooms.ts";
import "../control/control.css";
import "./rooms.css";

const TITLES: Record<ModalMode, string> = {
	create: "New group",
	committee: "Request review",
	advisor: "Request review",
};
const SUBMIT_LABEL: Record<ModalMode, string> = {
	create: "Create group",
	committee: "Start panel review",
	advisor: "Request review",
};
export const modalTitle = (mode: ModalMode) => TITLES[mode];

export function RoomModalBody({
	mode: initialMode,
	initialMembers,
	subject,
	agents,
	onClose,
	onCreated,
	mobile = false,
}: {
	mode: ModalMode;
	initialMembers?: string[];
	subject?: string;
	agents: AgentRow[];
	onClose: () => void;
	onCreated: (slug: string) => void;
	mobile?: boolean;
}) {
	const uid = useId();
	const [mode, setMode] = useState(initialMode);
	const [title, setTitle] = useState("");
	const [kind, setKind] = useState<RoomKind>("room");
	const [goal, setGoal] = useState("");
	const [selectedIds, setSelectedIds] = useState<string[]>(
		initialMembers ?? [],
	);
	const attempt = useRef<{ key: string; id: string } | null>(null);
	const [question, setQuestion] = useState("");
	const [targetAgentId, setTargetAgentId] = useState(subject ?? "");
	const [advisorId, setAdvisorId] = useState("");
	const [submitting, setSubmitting] = useState(false);
	const [error, setError] = useState<string | null>(null);

	const toggleSelected = (id: string) =>
		setSelectedIds((prev) =>
			prev.includes(id) ? prev.filter((x) => x !== id) : [...prev, id],
		);

	async function onSubmit(e: FormEvent) {
		e.preventDefault();
		if (submitting) return;
		setSubmitting(true);
		setError(null);
		try {
			const t = title.trim();
			const members = selectedIds.length
				? selectedIds.map((id) => `agent:${id}`)
				: undefined;
			if (mode === "create") {
				if (initialMembers && !members)
					return setError("Select at least one participant.");
				if (!t) return setError("Enter a title.");
				// The address comes from the title; the form does not show it. A
				// title in another script gets a made-up address.
				const base = slugify(t, { allowUnderscore: true });
				const create = (slug: string) =>
					api.createRoom({
						createOnly: true,
						slug,
						title: t,
						...(goal.trim() && { goal: goal.trim() }),
						kind,
						...(members && { members }),
					});
				const unique = `${base || "group"}-${Date.now().toString(36)}`;
				const res = await create(base || unique).catch(async (err) => {
					if ((err as { status?: number } | null)?.status !== 409) throw err;
					const { items } = await api.rooms(true);
					return items.some((r) => r.title === t) ? null : create(unique);
				});
				if (!res)
					return setError(
						"A group with this title already exists. Choose another title.",
					);
				showToast(`Created ${res.room.title}`);
				return onCreated(res.room.slug);
			}
			if (mode === "committee") {
				if (!question.trim()) return setError("Enter a review question.");
				const res = await api.startCommittee({
					topic:
						question.trim() +
						(targetAgentId ? ` (subject: agent:${targetAgentId})` : ""),
					...(t && { title: t }),
					...(members && { agentIds: members }),
				});
				showToast("Started the panel review");
				return onCreated(res.room.slug);
			}
			if (!question.trim()) return setError("Review question is required.");
			if (
				!advisorId ||
				advisorId === targetAgentId ||
				!agents.some((a) => a.id === advisorId)
			)
				return setError("Choose another available reviewer.");
			const body = [
				"Please review without editing files.",
				question.trim(),
				targetAgentId
					? "Subject session: agent:" +
						targetAgentId +
						". Use inspect_agent if needed."
					: "",
				"Reply with risks and a recommendation.",
			]
				.filter(Boolean)
				.join("\n");
			const key = JSON.stringify([advisorId, body]);
			if (attempt.current?.key !== key)
				attempt.current = { key, id: newClientId() };
			const result = await api.send({
				ids: [advisorId],
				body,
				priority: "normal",
				clientId: attempt.current.id,
			});
			if (
				!result.messageId ||
				result.total !== 1 ||
				result.drift ||
				result.reconfirm
			) {
				attempt.current = null;
				return setError("Check the reviewer and try again.");
			}
			onClose();
			navigate({ view: "agent", id: advisorId });
		} catch (err) {
			setError(
				apiErrorText(
					err,
					mode === "create" ? "create the group" : "start the review",
				),
			);
		} finally {
			setSubmitting(false);
		}
	}

	return (
		<form
			className={`ds-stack gap-3${mobile ? " ctrl-mobile" : ""}`}
			onSubmit={(e) => void onSubmit(e)}
		>
			{mode !== "create" && (
				<div className="ds-row gap-2" role="group" aria-label="Reviewers">
					{(["advisor", "committee"] as const).map((key) => (
						<button
							key={key}
							type="button"
							disabled={submitting}
							aria-pressed={mode === key}
							className={`ds-btn${mode === key ? " is-primary" : ""}`}
							onClick={() => {
								setMode(key);
								setError(null);
							}}
						>
							{key === "advisor" ? "One reviewer" : "Panel"}
						</button>
					))}
				</div>
			)}
			{mode === "create" && (
				<>
					<label className="ds-field">
						Title
						<input
							type="text"
							className="ds-input"
							placeholder="Auth migration"
							value={title}
							onChange={(e) => setTitle(e.currentTarget.value)}
							required
						/>
					</label>
					<label className="ds-field" htmlFor={`${uid}-kind`}>
						Audience and notifications
						<Select
							id={`${uid}-kind`}
							wrapClassName="w-full"
							value={kind}
							onChange={(e) => setKind(e.currentTarget.value as RoomKind)}
						>
							<option value="room">All members · member discussion</option>
							<option value="swarm">
								Mentions only · visible to nonmembers
							</option>
						</Select>
					</label>
					<label className="ds-field">
						Shared goal (optional)
						<textarea
							className="ds-input min-h-[76px] resize-y"
							placeholder="What outcome should this group achieve?"
							value={goal}
							onChange={(e) => setGoal(e.currentTarget.value)}
						/>
					</label>
					{agents.length > 0 && (
						<AgentChipPicker
							label={
								initialMembers ? "Participants" : "Participants (optional)"
							}
							agents={agents}
							selectedIds={selectedIds}
							onToggle={toggleSelected}
						/>
					)}
				</>
			)}

			{mode === "committee" && targetAgentId && (
				<p className="ds-muted">
					Subject ·{" "}
					{agents.find((a) => a.id === targetAgentId)?.name ?? "another agent"}
				</p>
			)}
			{mode === "committee" && (
				<>
					<p className="ds-muted m-0">
						Start a shared discussion to compare options and recommend one.
					</p>
					<label className="ds-field">
						Review question
						<textarea
							className="ds-input min-h-[76px] resize-y"
							placeholder="Should we migrate session state to SQLite WAL or keep append-only logs?"
							value={question}
							onChange={(e) => setQuestion(e.currentTarget.value)}
							required
						/>
					</label>
					<label className="ds-field">
						Group title (optional)
						<input
							type="text"
							className="ds-input"
							placeholder="Storage engine review"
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
					<p className="ds-muted m-0">Send a private request to one agent.</p>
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
						{(
							[
								[
									"Subject session (optional)",
									targetAgentId,
									setTargetAgentId,
									"None",
								],
								["Reviewer", advisorId, setAdvisorId, "Select a reviewer"],
							] as const
						).map(([label, value, set, emptyLabel]) => (
							<label
								key={label}
								className="ds-field"
								htmlFor={`${uid}-${set === setAdvisorId ? "reviewer" : "subject"}`}
							>
								{label}
								<Select
									id={`${uid}-${set === setAdvisorId ? "reviewer" : "subject"}`}
									wrapClassName="w-full"
									value={value}
									disabled={submitting}
									required={set === setAdvisorId}
									onChange={(e) => set(e.currentTarget.value)}
								>
									<option value="">{emptyLabel}</option>
									{agents.map((a) => (
										<option
											key={a.id}
											value={a.id}
											disabled={set === setAdvisorId && a.id === targetAgentId}
										>
											{a.name} ({harnessName(a.harness)}) · {a.machine}
										</option>
									))}
								</Select>
							</label>
						))}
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
					{submitting ? "Starting…" : SUBMIT_LABEL[mode]}
				</button>
			</div>
		</form>
	);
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
			<div className="flex items-center gap-1.5 flex-wrap min-w-0 max-h-44 overflow-y-auto overflow-x-hidden">
				{agents.map((a) => {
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
							<span className="min-w-0">
								{withHarness ? `${a.name} · ${harnessName(a.harness)}` : a.name}
							</span>
						</button>
					);
				})}
			</div>
		</div>
	);
}
