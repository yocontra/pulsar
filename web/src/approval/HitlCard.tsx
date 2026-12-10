import {
	CheckIcon,
	EyeIcon,
	KeyRoundIcon,
	ListChecksIcon,
	Maximize2Icon,
	Minimize2Icon,
	SendIcon,
} from "lucide-react";
import { type FormEvent, useState } from "react";
import { ApiError, api, ProveCancelled, request } from "../api/client.ts";
import type { AttentionItem, HitlRequestInfo } from "../api/types.ts";
import { toast } from "../lib/toast.ts";
import "./hitl.css";

function errText(e: unknown, fallback: string): string {
	if (e instanceof ApiError) return e.message;
	if (e instanceof Error && e.message) return e.message;
	return fallback;
}

export default function HitlCard({
	item,
	mobile,
}: {
	item: AttentionItem;
	mobile: boolean;
}) {
	const initial = item.hitl!;
	const [override, setOverride] = useState<HitlRequestInfo | null>(null);
	const req =
		override && override.id === initial.id && initial.status === "pending"
			? override
			: initial;
	const [picked, setPicked] = useState<string[]>(() => {
		if (initial.payload.kind !== "choices") return [];
		const rec = initial.payload.options.find((o) => o.recommended);
		return rec ? [rec.id] : [];
	});
	const [text, setText] = useState("");
	const [secretVal, setSecretVal] = useState("");
	const [tall, setTall] = useState(false);
	const [busy, setBusy] = useState(false);

	const payload = req.payload;
	const answered = req.status !== "pending";

	function toggleChoice(id: string) {
		if (payload.kind !== "choices" || answered) return;
		if (payload.multi) {
			setPicked((cur) =>
				cur.includes(id) ? cur.filter((x) => x !== id) : [...cur, id],
			);
		} else {
			setPicked([id]);
		}
	}

	async function sendChoicesOrVisual(
		choiceIds?: string[],
		customText?: string,
	) {
		if (busy || answered) return;
		const cleanText = customText?.trim() || undefined;
		if (!choiceIds?.length && !cleanText) return;
		setBusy(true);
		try {
			const res = await api.acting(
				"hitl.respond",
				{},
				{
					id: req.id,
					...(choiceIds?.length ? { choiceIds } : {}),
					...(cleanText ? { text: cleanText } : {}),
				},
				(assertion) =>
					request<{ request: HitlRequestInfo }>(
						`/hitl/${encodeURIComponent(req.id)}/respond`,
						{
							method: "POST",
							body: {
								...(choiceIds?.length ? { choiceIds } : {}),
								...(cleanText ? { text: cleanText } : {}),
								...(assertion !== undefined ? { assertion } : {}),
							},
						},
					),
			);
			setOverride(res.request);
			setText("");
			void toast("Sent HITL response", { tone: "success" });
		} catch (e) {
			if (!(e instanceof ProveCancelled))
				void toast("Could not send response", {
					tone: "error",
					description: errText(e, "Request failed."),
				});
		} finally {
			setBusy(false);
		}
	}

	async function releaseSecret(e: FormEvent) {
		e.preventDefault();
		if (busy || answered || payload.kind !== "secret") return;
		const value = secretVal;
		if (!value.trim()) return;
		setBusy(true);
		try {
			const res = await api.acting(
				"secrets.release",
				{},
				{ id: req.id },
				(assertion) =>
					request<{
						request: HitlRequestInfo;
						path: string;
						expiresAt: number;
					}>(`/hitl/${encodeURIComponent(req.id)}/secret`, {
						method: "POST",
						body: {
							value,
							...(assertion !== undefined ? { assertion } : {}),
						},
					}),
			);
			// Clear sensitive input immediately on release.
			setSecretVal("");
			setOverride(res.request);
			void toast(`Released ${payload.name} (0600 file)`, { tone: "success" });
		} catch (e) {
			if (!(e instanceof ProveCancelled))
				void toast("Secret release failed", {
					tone: "error",
					description: errText(e, "Request failed."),
				});
		} finally {
			setBusy(false);
		}
	}

	const KindIcon =
		payload.kind === "secret"
			? KeyRoundIcon
			: payload.kind === "visual"
				? EyeIcon
				: ListChecksIcon;

	return (
		<article
			className={`hitl-card${mobile ? " is-mobile" : ""}`}
			data-hitl-id={req.id}
			data-hitl-kind={req.kind}
			aria-label={req.title ?? "Agent request"}
		>
			<div className="hitl-head">
				<div className="hitl-title-row">
					<KindIcon className="size-4" aria-hidden="true" />
					<h3 className="hitl-title">{req.title ?? "Agent request"}</h3>
				</div>
				<span className={`hitl-pill${answered ? " ok" : ""}`}>
					{answered ? req.status : req.kind}
				</span>
			</div>
			<p className="hitl-body">{req.body}</p>

			{answered ? (
				<div className="hitl-pill ok" role="status">
					<CheckIcon className="size-3.5" aria-hidden="true" />
					<span>
						{req.answer?.secretReleased
							? `Released ${req.answer.secretReleased.name} to 0600 file`
							: req.answer?.choiceIds?.length
								? `Answered: ${req.answer.choiceIds.join(", ")}${req.answer.text ? ` — ${req.answer.text}` : ""}`
								: (req.answer?.text ?? "Answered")}
					</span>
				</div>
			) : payload.kind === "choices" ? (
				<>
					<div
						className="hitl-options"
						role="group"
						aria-label={req.title ?? "Choices"}
					>
						{payload.options.map((opt) => {
							const active = picked.includes(opt.id);
							return (
								<button
									key={opt.id}
									type="button"
									className={`hitl-opt${active ? " is-picked" : ""}`}
									aria-pressed={active}
									onClick={() => toggleChoice(opt.id)}
								>
									<span className="hitl-opt-top">
										<span>{opt.label}</span>
										{opt.recommended && (
											<span className="hitl-pill rec">Recommended</span>
										)}
									</span>
									{opt.description && (
										<span className="hitl-opt-desc">{opt.description}</span>
									)}
								</button>
							);
						})}
					</div>
					{payload.allowCustom !== false && (
						<input
							type="text"
							className="hitl-input"
							aria-label="Custom reply note"
							placeholder="Optional custom note…"
							value={text}
							onChange={(e) => setText(e.target.value)}
						/>
					)}
					<div className="hitl-actions">
						<button
							type="button"
							className="hitl-btn is-primary"
							disabled={busy || (picked.length === 0 && !text.trim())}
							onClick={() => void sendChoicesOrVisual(picked, text)}
						>
							<SendIcon className="size-3.5" aria-hidden="true" />
							<span>Send answer</span>
						</button>
					</div>
				</>
			) : payload.kind === "visual" ? (
				<>
					<iframe
						sandbox="allow-scripts"
						className={`hitl-frame${tall ? " is-tall" : ""}`}
						title={payload.title ?? "Visual preview"}
						src={`/api/v1/hitl/${encodeURIComponent(req.id)}/visual`}
					/>
					<div className="hitl-actions">
						<button
							type="button"
							className="hitl-btn"
							onClick={() => setTall((v) => !v)}
						>
							{tall ? (
								<>
									<Minimize2Icon className="size-3.5" aria-hidden="true" />
									<span>Compact view</span>
								</>
							) : (
								<>
									<Maximize2Icon className="size-3.5" aria-hidden="true" />
									<span>Expand preview</span>
								</>
							)}
						</button>
					</div>
					<input
						type="text"
						className="hitl-input"
						aria-label="Feedback on visual"
						placeholder="Feedback for agent…"
						value={text}
						onChange={(e) => setText(e.target.value)}
					/>
					<div className="hitl-actions">
						<button
							type="button"
							className="hitl-btn"
							disabled={busy || !text.trim()}
							onClick={() => void sendChoicesOrVisual(undefined, text)}
						>
							Reply
						</button>
						<button
							type="button"
							className="hitl-btn is-primary"
							disabled={busy}
							onClick={() =>
								void sendChoicesOrVisual(
									undefined,
									text.trim() || "Looks good — approved.",
								)
							}
						>
							<CheckIcon className="size-3.5" aria-hidden="true" />
							<span>Approve</span>
						</button>
					</div>
				</>
			) : (
				<form className="hitl-options" onSubmit={(e) => void releaseSecret(e)}>
					{payload.reason && (
						<p className="hitl-opt-desc m-0">{payload.reason}</p>
					)}
					<div className="hitl-head">
						<span className="hitl-pill warn">
							Secret: {payload.name}
							{payload.envVar ? ` (${payload.envVar})` : ""}
						</span>
						<span className="hitl-pill">
							TTL {payload.ttlSec ?? 300}s · 0600 file
						</span>
					</div>
					<input
						type="password"
						autoComplete="off"
						className="hitl-input"
						aria-label={`Secret value for ${payload.name}`}
						placeholder={`Paste ${payload.name} (never stored in SQLite)…`}
						value={secretVal}
						onChange={(e) => setSecretVal(e.target.value)}
						required
					/>
					<div className="hitl-actions">
						<button
							type="submit"
							className="hitl-btn is-primary"
							disabled={busy || !secretVal.trim()}
						>
							<KeyRoundIcon className="size-3.5" aria-hidden="true" />
							<span>Release via passkey</span>
						</button>
					</div>
				</form>
			)}
		</article>
	);
}
