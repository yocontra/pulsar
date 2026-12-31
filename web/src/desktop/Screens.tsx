import {
	CheckIcon,
	PencilIcon,
	RotateCcwIcon,
	SmartphoneIcon,
	XIcon,
} from "lucide-react";
import { useEffect, useState } from "react";
import type { FailureKind } from "../api/client.ts";
import { groupAttention } from "../approval/attention.ts";
import { useRequestFilter } from "../approval/useRequestFilter.ts";
import { observer } from "../base/signals.ts";
import {
	FailureMore,
	FirstRunStepBody,
	useFailureScreen,
} from "../components/StatusShared.tsx";
import { EmptyState, ErrorState, Kbd, LoadingRows } from "../ds/index.ts";
import { Layer } from "../ds/Layer.tsx";
import { Btn } from "../ds/ui/kit.tsx";
import { copyText } from "../lib/clipboard.ts";
import { age, plural, rollupOf } from "../lib/format.ts";
import {
	bindingFor,
	customKeybindings,
	eventToBinding,
	hasCustomBindings,
	isCustomBinding,
	resetAllBindings,
	resetBinding,
	SHORTCUTS,
	type ShortcutActionId,
	setBinding,
} from "../lib/keybindings.ts";
import { navigate } from "../lib/router.ts";
import { FAILURE_ICONS, FIRST_RUN_STEPS } from "../lib/status-copy.ts";
import {
	attention,
	attentionRead,
	hello,
	lastKnown,
	refreshAll,
} from "../lib/store.ts";
import { InboxSections } from "../shell/InboxSections.tsx";
import { showHelp, showPalette, showSettings } from "./chrome.tsx";
import { NeedsRow } from "./NeedsRow.tsx";

const SCREEN_PAD =
	"d-screen min-h-dvh flex flex-col items-center justify-center px-[calc(24px+var(--sar,0px))] py-[calc(48px+var(--sat,0px))] pb-[calc(48px+var(--sab,0px))] pl-[calc(24px+var(--sal,0px))]";
const HELP_ROW =
	"d-help-row flex items-center justify-between gap-2 h-9 border-b border-[var(--d-line)] min-w-0";
const HELP_DT = "min-w-0 truncate text-[var(--d-fg)] text-[13px]";
const HELP_DD = "m-0 flex items-center justify-end gap-1.5 shrink-0";
const GROUP_LABEL: Record<string, string> = {
	"Agent & Panes": "Agent and panes",
};

function FailureScreenImpl({
	kind,
	detail,
}: {
	kind: FailureKind;
	detail?: string;
}) {
	const { copy: f, busy, onRetry } = useFailureScreen(kind, false);
	const Icon = FAILURE_ICONS[kind];
	const known = lastKnown();
	return (
		<main
			className={`${SCREEN_PAD} failure gap-2 bg-[var(--d-bg)] [&_.st]:pb-2`}
			data-failure={kind}
		>
			<div className="st">
				<span className="st-mark" aria-hidden="true">
					<img src="/icon.svg" alt="" width={64} height={64} />
					<span className={`st-badge k-${kind}`}>
						<Icon size={14} strokeWidth={2.2} />
					</span>
				</span>
				<h1 className="st-title">{f.title}</h1>
				<p className="st-text">{f.body}</p>
				<Btn cls="st-btn" disabled={busy} onClick={() => void onRetry()}>
					{busy ? "Retrying…" : "Retry"}
				</Btn>
				{(kind !== "http" || detail) && (
					<details className="st-more">
						<summary>{f.moreLabel}</summary>
						<div className="text-[var(--d-fg-2)] text-[14px] leading-[21px] text-left [&>:first-child]:mt-0 [&_p]:mt-2 [&_p]:mb-0 [&_ul]:m-0 [&_pre]:mt-2 [&_pre]:mb-0 [&_pre]:max-w-full [&_pre]:overflow-x-auto [&_pre]:px-3 [&_pre]:py-2.5 [&_pre]:rounded-[var(--ds-radius-md)] [&_pre]:bg-[var(--ds-surface)] [&_pre]:shadow-[0_0_0_1px_var(--d-line)] [&_pre]:text-[var(--d-fg)] [&_pre]:[font:12.5px/19px_var(--ds-font-mono)] [&_.st-code]:mt-2.5 [&_.st-code]:text-[var(--d-fg-3)]">
							<FailureMore kind={kind} />
							{detail && <p className="st-code">{detail}</p>}
						</div>
					</details>
				)}
			</div>
			{known.length > 0 && (
				<section
					className="w-[min(360px,100%)]"
					aria-label="Last known machines"
				>
					<h2 className="mt-0 mb-2 ml-0.5 text-[var(--d-fg-3)] text-[12px] font-semibold">
						Last known
					</h2>
					<ul className="list-none m-0 py-1 px-0 rounded-xl shadow-[0_0_0_1px_var(--d-line)]">
						{known.slice(0, 8).map((n) => (
							<li
								key={n.id}
								className="flex justify-between gap-3 px-4 py-2 text-[13px]"
							>
								<span className="font-medium text-[var(--d-fg-2)]">
									{n.label}
								</span>
								<span className="text-[var(--d-fg-3)]">
									{plural(rollupOf(n).agents, "agent")}
									{rollupOf(n).lastActive !== null &&
										` · seen ${age(rollupOf(n).lastActive!)} ago`}
								</span>
							</li>
						))}
					</ul>
				</section>
			)}
		</main>
	);
}

function FirstRunImpl({ onQr }: { onQr: () => void }) {
	const h = hello.value;
	const actions: [string, () => void][] = [
		["Search sessions", () => (showPalette.value = true)],
		[
			"Copy setup command",
			() => void copyText("npx pulsar setup", "Copied setup command"),
		],
		["Shortcuts", () => (showHelp.value = true)],
		["Settings", () => (showSettings.value = true)],
	];
	return (
		<main className={`${SCREEN_PAD} first-run gap-6 bg-[var(--d-side)]`}>
			<div className="w-[min(520px,100%)] px-9 pt-9 pb-8 rounded-[18px] bg-[var(--d-raised)] shadow-[0_0_0_1px_var(--d-line),0_10px_30px_-12px_oklch(0_0_0/0.12)] text-center">
				<img
					className="block mx-auto size-14 rounded-[14px]"
					src="/icon.svg"
					alt=""
				/>
				<h1 className="mt-4 mb-2 text-[22px] leading-[28px] font-[650] tracking-[-0.01em]">
					Welcome to Pulsar
				</h1>
				<p className="text-[var(--d-fg-2)] text-[14px] leading-[21px] text-center mt-0 mb-5">
					{h ? (
						<>
							This is <strong>{h.machine}</strong>. No agents are running yet.
						</>
					) : (
						"No agents are running yet."
					)}
				</p>
				<div className="cv-review-actions flex flex-wrap justify-center gap-2 px-3 pb-2">
					{h?.features.includes("launch") && (
						<Btn
							cls="ds-btn is-primary"
							onClick={() => navigate({ view: "page", name: "new" })}
						>
							New agent
						</Btn>
					)}
					{actions.map(([lbl, run]) => (
						<Btn key={lbl} onClick={run}>
							{lbl}
						</Btn>
					))}
				</div>
				<ol className="list-none m-0 p-0 ds-stack gap-3.5 text-left text-[var(--d-fg-2)] text-[14px] leading-[21px] [&_strong]:text-[var(--d-fg)] [&_strong]:font-semibold">
					{FIRST_RUN_STEPS.map((s) => (
						<li key={s.n} className="flex gap-3">
							<span
								className="flex-none grid place-items-center size-[22px] -mt-px rounded-full bg-[var(--d-hover)] text-[var(--d-fg)] text-[12px] font-[650]"
								aria-hidden="true"
							>
								{s.n}
							</span>
							<span>
								<FirstRunStepBody step={s} codeClassName="d-code" />
							</span>
						</li>
					))}
				</ol>
				<Btn
					cls="ds-btn is-primary mt-[22px] h-9 min-w-[140px] text-[14px]"
					onClick={onQr}
				>
					<SmartphoneIcon /> Open on phone
				</Btn>
			</div>
		</main>
	);
}

function NeedsListImpl(_: { mobile: boolean }) {
	const items = attention.value;
	const { field, matches, clear } = useRequestFilter(items);
	return (
		<div className="d-scroll">
			<section
				className="d-page d-page-left needs-list"
				aria-labelledby="needs-title"
			>
				<header className="d-page-head">
					<h1 id="needs-title" className="d-title">
						Inbox
					</h1>
				</header>
				<InboxSections>
					{attentionRead.value === "pending" ? (
						<LoadingRows rows={4} avatar label="Loading requests" />
					) : attentionRead.value === "error" && items.length === 0 ? (
						<ErrorState what="load requests" onRetry={() => refreshAll()} />
					) : (
						<>
							{field}
							{items.length > 0 && !matches.length && (
								<EmptyState
									text="No request matches the filter."
									action={{ label: "Clear filter", onClick: clear }}
								/>
							)}
							{items.length === 0 ? (
								<div className="d-card d-allclear" role="status">
									<span className="d-allclear-icon" aria-hidden="true">
										<CheckIcon />
									</span>
									<div>
										<p className="d-card-title">All clear</p>
										<p className="d-card-sub">
											No pending approvals or questions.
										</p>
									</div>
								</div>
							) : (
								groupAttention(matches).map(({ label, items: group }) => (
									<section key={label} className="d-block">
										<div className="d-block-head">
											<h2>
												{label}
												<span
													className="ml-2 text-[var(--d-fg-3)] font-medium"
													aria-hidden="true"
												>
													{group.length}
												</span>
											</h2>
										</div>
										<ul className="d-card">
											{group.map((i) => (
												<NeedsRow key={i.id} item={i} />
											))}
										</ul>
									</section>
								))
							)}
						</>
					)}
				</InboxSections>
			</section>
		</div>
	);
}

const STATIC_SHORTCUTS: [string, [string[][], string][]][] = [
	[
		"Anywhere",
		[
			[[["mod", "1..9"]], "Jump to pane or agent"],
			[[["mod", "0"]], "Go to Agents"],
			[[["shift", "F6"]], "Cycle focus backward"],
			[[["esc"]], "Close or go back"],
		],
	],
	[
		"Sidebar",
		[
			[[["J"], ["K"]], "Move down, up"],
			[[["H"], ["L"]], "Collapse, expand"],
			[[["enter"]], "Open the agent, or open the branch"],
			[[["X"]], "Select an agent"],
			[[["B"]], "Message the selection, or the machine in focus"],
			[[["shift", "F10"]], "Show the actions of a row"],
		],
	],
	[
		"Agent & Panes",
		[
			[[["mod", "enter"]], "Send message"],
			[[["ctrl", "`"]], "Show or hide the terminal (fixed keys)"],
		],
	],
];

function HelpImpl({ onClose }: { onClose: () => void }) {
	const [capturing, setCapturing] = useState<ShortcutActionId | null>(null);
	void customKeybindings.value;
	const hasCustom = hasCustomBindings();
	const groups: Array<"Anywhere" | "Sidebar" | "Agent & Panes"> = [
		"Anywhere",
		"Sidebar",
		"Agent & Panes",
	];

	useEffect(() => {
		if (!capturing) return;
		const onKey = (e: KeyboardEvent) => {
			e.preventDefault();
			e.stopPropagation();
			if (e.key === "Escape") {
				setCapturing(null);
				return;
			}
			const combo = eventToBinding(e);
			if (!combo) return;
			setBinding(capturing, combo);
			setCapturing(null);
		};
		addEventListener("keydown", onKey, true);
		return () => removeEventListener("keydown", onKey, true);
	}, [capturing]);

	return (
		<Layer
			title="Keyboard shortcuts"
			onClose={onClose}
			className="d-help w-[min(720px,calc(100vw-48px))]"
			onEscape={() => {
				if (!capturing) return false;
				setCapturing(null);
				return true;
			}}
		>
			<div className="d-pop-body">
				<div className="flex items-center justify-between gap-3 mb-3 pb-2.5 border-b border-[var(--d-line)]">
					<span className="text-[var(--d-fg-2)] text-[12px] min-w-0">
						To change a shortcut, select the pencil on its row. Then press the
						new keys.
					</span>
					{hasCustom && (
						<Btn cls="ds-btn is-sm" onClick={() => resetAllBindings()}>
							Reset defaults
						</Btn>
					)}
				</div>
				<div className="grid grid-cols-2 max-[720px]:grid-cols-1 gap-x-7 gap-y-3">
					{groups.map((group) => {
						const remappable = SHORTCUTS.filter((s) => s.group === group);
						const staticRows =
							STATIC_SHORTCUTS.find(([g]) => g === group)?.[1] ?? [];
						return (
							<section key={group} className="d-help-group">
								<h3 className="mt-1 mb-1.5 text-[var(--d-fg-3)] text-[12px] font-semibold">
									{GROUP_LABEL[group] ?? group}
								</h3>
								<dl className="mt-0 mb-3">
									{remappable.map((s) => {
										const keys = bindingFor(s.id);
										const active = capturing === s.id;
										return (
											<div key={s.id} className={HELP_ROW}>
												<dt className={HELP_DT} title={s.label}>
													{s.label}
												</dt>
												<dd className={HELP_DD}>
													<span className="d-help-acts inline-flex items-center gap-0.5">
														{isCustomBinding(s.id) && !active && (
															<Btn
																cls="ds-btn is-ghost is-sm is-icon"
																aria-label={`Reset ${s.label} shortcut`}
																title="Reset to the default keys"
																onClick={() => resetBinding(s.id)}
															>
																<RotateCcwIcon aria-hidden="true" />
															</Btn>
														)}
														<Btn
															cls={`ds-btn is-ghost is-sm is-icon${active ? " is-active" : ""}`}
															aria-label={
																active
																	? `Cancel remap for ${s.label}`
																	: `Remap ${s.label}`
															}
															title={active ? "Cancel" : "Change the keys"}
															onClick={() => setCapturing(active ? null : s.id)}
														>
															{active ? (
																<XIcon aria-hidden="true" />
															) : (
																<PencilIcon aria-hidden="true" />
															)}
														</Btn>
													</span>
													<span className="d-help-keys inline-flex items-center gap-1">
														{active ? (
															<span
																className="d-help-capture text-[12px] font-semibold text-[var(--ds-link)] px-1.5 py-0.5 rounded-md bg-[color-mix(in_srgb,var(--d-focus)_12%,transparent)]"
																role="status"
															>
																Press keys…
															</span>
														) : keys.length > 0 ? (
															<Kbd keys={keys} spoken />
														) : (
															<span className="text-[12px] text-[var(--d-fg-3)]">
																No keys
															</span>
														)}
													</span>
												</dd>
											</div>
										);
									})}
									{staticRows.map(([combos, d]) => (
										<div key={d} className={HELP_ROW}>
											<dt className={HELP_DT} title={d}>
												{d}
											</dt>
											<dd className={HELP_DD}>
												<span className="d-help-keys inline-flex items-center gap-1">
													{combos.map((c) => (
														<Kbd key={c.join("+")} keys={c} spoken />
													))}
												</span>
											</dd>
										</div>
									))}
								</dl>
							</section>
						);
					})}
				</div>
			</div>
		</Layer>
	);
}

export const FailureScreen = observer(FailureScreenImpl);
export const FirstRun = observer(FirstRunImpl);
export const NeedsList = observer(NeedsListImpl);
export const Help = observer(HelpImpl);
