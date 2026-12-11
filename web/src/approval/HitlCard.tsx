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
import { api, errorText, ProveCancelled } from "../api/client.ts";
import type { AttentionItem, HitlRequestInfo } from "../api/types.ts";
import { toast } from "../lib/toast.ts";

const PILL =
	"inline-flex items-center min-h-[24px] px-[9px] py-[2px] box-border leading-tight rounded-full border border-border bg-muted text-[var(--ds-text-2)] text-[length:var(--ds-text-caption)] font-medium";
const PILL_REC = "bg-[var(--ds-primary-soft)] border-primary text-primary";
const PILL_OK = "bg-[var(--ds-success-soft)] text-[var(--ds-success-text)]";
const PILL_WARN = "bg-[var(--ds-needs-soft)] text-[var(--ds-needs-text)]";
const INPUT =
	"w-full min-w-0 px-[10px] py-2 rounded-[var(--ds-radius-md)] border border-[var(--ds-border-strong)] bg-background text-foreground text-[length:var(--ds-text-body)]";
const ACTIONS = "hitl-actions flex items-center justify-end gap-2 flex-wrap";
const BTN =
	"inline-flex items-center justify-center gap-1.5 h-8 px-3.5 box-border leading-none rounded-[var(--ds-radius-md)] border border-border bg-muted text-foreground text-[length:var(--ds-text-secondary)] font-medium cursor-pointer max-md:min-h-[44px] max-md:h-auto";
const BTN_PRIMARY = `${BTN} bg-primary border-primary text-primary-foreground`;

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
			const body = {
				...(choiceIds?.length ? { choiceIds } : {}),
				...(cleanText ? { text: cleanText } : {}),
			};
			const res = await api.actPost<{ request: HitlRequestInfo }>(
				"hitl.respond",
				{},
				`/hitl/${encodeURIComponent(req.id)}/respond`,
				{ id: req.id, ...body },
				{ body },
			);
			setOverride(res.request);
			setText("");
			void toast("Sent HITL response", { tone: "success" });
		} catch (e) {
			if (!(e instanceof ProveCancelled))
				void toast("Could not send response", {
					tone: "error",
					description: errorText(e, "Request failed."),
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
			const res = await api.actPost<{
				request: HitlRequestInfo;
				path: string;
				expiresAt: number;
			}>(
				"secrets.release",
				{},
				`/hitl/${encodeURIComponent(req.id)}/secret`,
				{ id: req.id },
				{ body: { value } },
			);
			// Clear sensitive input immediately on release.
			setSecretVal("");
			setOverride(res.request);
			void toast(`Released ${payload.name} (0600 file)`, { tone: "success" });
		} catch (e) {
			if (!(e instanceof ProveCancelled))
				void toast("Secret release failed", {
					tone: "error",
					description: errorText(e, "Request failed."),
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
			className={`hitl-card flex flex-col gap-3 p-3 rounded-[var(--ds-radius-lg)] border border-[var(--ds-border-strong)] bg-card text-foreground min-w-0${mobile ? " is-mobile" : ""}`}
			data-hitl-id={req.id}
			data-hitl-kind={req.kind}
			aria-label={req.title ?? "Agent request"}
		>
			<div className="hitl-head flex items-center justify-between gap-2 flex-wrap">
				<div className="flex items-center gap-2 min-w-0">
					<KindIcon className="size-4" aria-hidden="true" />
					<h3 className="m-0 text-[length:var(--ds-text-headline)] font-semibold text-foreground">
						{req.title ?? "Agent request"}
					</h3>
				</div>
				<span className={`${PILL}${answered ? ` ${PILL_OK}` : ""}`}>
					{answered ? req.status : req.kind}
				</span>
			</div>
			<p className="m-0 text-[length:var(--ds-text-body)] text-[var(--ds-text-2)] whitespace-pre-wrap break-words">
				{req.body}
			</p>

			{answered ? (
				<div className={`${PILL} ${PILL_OK}`} role="status">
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
						className="grid gap-2"
						role="group"
						aria-label={req.title ?? "Choices"}
					>
						{payload.options.map((opt) => {
							const active = picked.includes(opt.id);
							return (
								<button
									key={opt.id}
									type="button"
									className={`flex flex-col items-start gap-[3px] w-full text-left px-3 py-2.5 rounded-[var(--ds-radius-md)] border cursor-pointer max-md:min-h-[44px] ${
										active
											? "border-primary bg-[var(--ds-primary-soft)] text-foreground"
											: "border-border bg-muted text-foreground"
									}`}
									aria-pressed={active}
									onClick={() => toggleChoice(opt.id)}
								>
									<span className="flex items-center justify-between gap-2 w-full text-[length:var(--ds-text-secondary)] font-medium">
										<span>{opt.label}</span>
										{opt.recommended && (
											<span className={`${PILL} ${PILL_REC}`}>Recommended</span>
										)}
									</span>
									{opt.description && (
										<span className="text-[length:var(--ds-text-caption)] text-[var(--ds-text-2)]">
											{opt.description}
										</span>
									)}
								</button>
							);
						})}
					</div>
					{payload.allowCustom !== false && (
						<input
							type="text"
							className={INPUT}
							aria-label="Custom reply note"
							placeholder="Optional custom note…"
							value={text}
							onChange={(e) => setText(e.target.value)}
						/>
					)}
					<div className={ACTIONS}>
						<button
							type="button"
							className={BTN_PRIMARY}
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
						className={`w-full border border-border rounded-[var(--ds-radius-md)] bg-background ${tall ? "h-[460px]" : "h-[260px]"}`}
						title={payload.title ?? "Visual preview"}
						src={`/api/v1/hitl/${encodeURIComponent(req.id)}/visual`}
					/>
					<div className={ACTIONS}>
						<button
							type="button"
							className={BTN}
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
						className={INPUT}
						aria-label="Feedback on visual"
						placeholder="Feedback for agent…"
						value={text}
						onChange={(e) => setText(e.target.value)}
					/>
					<div className={ACTIONS}>
						<button
							type="button"
							className={BTN}
							disabled={busy || !text.trim()}
							onClick={() => void sendChoicesOrVisual(undefined, text)}
						>
							Reply
						</button>
						<button
							type="button"
							className={BTN_PRIMARY}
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
				<form className="grid gap-2" onSubmit={(e) => void releaseSecret(e)}>
					{payload.reason && (
						<p className="text-[length:var(--ds-text-caption)] text-[var(--ds-text-2)] m-0">
							{payload.reason}
						</p>
					)}
					<div className="hitl-head flex items-center justify-between gap-2 flex-wrap">
						<span className={`${PILL} ${PILL_WARN}`}>
							Secret: {payload.name}
							{payload.envVar ? ` (${payload.envVar})` : ""}
						</span>
						<span className={PILL}>
							TTL {payload.ttlSec ?? 300}s · 0600 file
						</span>
					</div>
					<input
						type="password"
						autoComplete="off"
						className={INPUT}
						aria-label={`Secret value for ${payload.name}`}
						placeholder={`Paste ${payload.name} (never stored in SQLite)…`}
						value={secretVal}
						onChange={(e) => setSecretVal(e.target.value)}
						required
					/>
					<div className={ACTIONS}>
						<button
							type="submit"
							className={BTN_PRIMARY}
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
