import {
	CheckIcon,
	CircleAlertIcon,
	PowerOffIcon,
	SmartphoneIcon,
	UserRoundXIcon,
	WifiOffIcon,
} from "lucide-react";
import type { ReactNode } from "react";
import { useEffect, useState } from "react";
import type { FailureKind } from "../api/client.ts";
import { groupAttention } from "../approval/attention.ts";
import { Kbd } from "../ds/index.ts";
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
import { offlineCopy } from "../lib/reach.ts";
import { navigate } from "../lib/router.ts";
import { observer } from "../lib/signals.ts";
import { attention, hello, lastKnown, retry } from "../lib/store.ts";
import { showHelp, showPalette, showSettings } from "./chrome.tsx";
import { NeedsRow } from "./desktop/Home.tsx";
import { Layer } from "./desktop/Layer.tsx";

const FAILURE_ICON = {
	offline: WifiOffIcon,
	"daemon-down": PowerOffIcon,
	forbidden: UserRoundXIcon,
	http: CircleAlertIcon,
} as const;

const FAILURES: Record<
	FailureKind,
	{ title: string; line: string; moreLabel: string; more?: ReactNode }
> = {
	offline: {
		// Filled in per render (lib/reach.ts): "Can't reach studio".
		title: "",
		line: "",
		moreLabel: "What to check",
		more: (
			<ul>
				<li>Open the Tailscale app and check that it's connected.</li>
				<li>Use the same Tailscale account as your machines.</li>
				<li>
					If a laptop served this page, it may be asleep. Open another node's
					address.
				</li>
			</ul>
		),
	},
	"daemon-down": {
		title: "Pulsar isn't running on that machine",
		line: "Tailscale answered, but the Pulsar daemon behind it didn't.",
		moreLabel: "How to fix it",
		more: (
			<>
				<p>On that machine, run:</p>
				<pre className="mono">pulsar doctor{"\n"}pulsar setup</pre>
				<p>Messages you send from another node wait until it's back.</p>
			</>
		),
	},
	forbidden: {
		title: "Wrong Tailscale account",
		line: "This pool belongs to a different Tailscale user.",
		moreLabel: "How to fix it",
		more: <p>Switch accounts in the Tailscale app, then retry.</p>,
	},
	http: {
		title: "Something went wrong",
		line: "The daemon returned an error. Try again in a moment.",
		moreLabel: "Error details",
	},
};

function FailureScreenImpl({
	kind,
	detail,
}: {
	kind: FailureKind;
	detail?: string;
}) {
	const f =
		kind === "offline"
			? (({ title, body }) => ({ ...FAILURES.offline, title, line: body }))(
					offlineCopy(false),
				)
			: FAILURES[kind];
	const Icon = FAILURE_ICON[kind];
	const known = lastKnown();
	const [busy, setBusy] = useState(false);
	return (
		<main className="failure d-screen is-plain" data-failure={kind}>
			<div className="st">
				<span className="st-mark" aria-hidden="true">
					<img src="/icon.svg" alt="" width={64} height={64} />
					<span className={`st-badge k-${kind}`}>
						<Icon size={14} strokeWidth={2.2} />
					</span>
				</span>
				<h1 className="st-title">{f.title}</h1>
				<p className="st-text">{f.line}</p>
				<button
					type="button"
					className="st-btn"
					disabled={busy}
					onClick={async () => {
						setBusy(true);
						await retry();
						setBusy(false);
					}}
				>
					{busy ? "Retrying…" : "Retry"}
				</button>
				{(f.more || detail) && (
					<details className="st-more">
						<summary>{f.moreLabel}</summary>
						<div className="d-screen-more">
							{f.more}
							{detail && <p className="st-code">{detail}</p>}
						</div>
					</details>
				)}
			</div>
			{known.length > 0 && (
				<section className="d-screen-known" aria-label="Last known machines">
					<h2>Last known</h2>
					<ul>
						{known.slice(0, 8).map((n) => (
							<li key={n.id}>
								<span className="d-known-name">{n.label}</span>
								<span className="d-known-sub">
									{plural(rollupOf(n).agents, "agent")} · seen{" "}
									{age(rollupOf(n).lastActive ?? 0)} ago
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
	return (
		<main className="first-run d-screen">
			<div className="d-screen-card wide">
				<img className="d-screen-logo" src="/icon.svg" alt="" />
				<h1>Welcome to Pulsar</h1>
				<p className="d-screen-lead">
					{h ? (
						<>
							This is <strong>{h.machine}</strong>. No agents are running yet.
						</>
					) : (
						"No agents are running yet."
					)}
				</p>
				<div className="cv-review-actions">
					{h?.features.includes("launch") && (
						<button
							className="d-btn primary"
							type="button"
							onClick={() => navigate({ view: "page", name: "new" })}
						>
							New agent
						</button>
					)}
					<button
						className="d-btn"
						type="button"
						onClick={() => {
							showPalette.value = true;
						}}
					>
						Search sessions
					</button>
					<button
						className="d-btn"
						type="button"
						onClick={() =>
							void copyText("npx pulsar setup", "Copied setup command")
						}
					>
						Copy setup command
					</button>
					<button
						className="d-btn"
						type="button"
						onClick={() => {
							showHelp.value = true;
						}}
					>
						Shortcuts
					</button>
					<button
						className="d-btn"
						type="button"
						onClick={() => {
							showSettings.value = true;
						}}
					>
						Settings
					</button>
				</div>
				<ol className="d-steps">
					<li>
						<span className="d-step-n" aria-hidden="true">
							1
						</span>
						<span>
							<strong>Set up each machine.</strong> Run{" "}
							<code className="d-code">npx pulsar setup</code> and turn on the
							agent mesh on every computer you want in the pool.
						</span>
					</li>
					<li>
						<span className="d-step-n" aria-hidden="true">
							2
						</span>
						<span>
							<strong>Restart your agents.</strong> Claude Code, Codex,
							OpenCode, Google Antigravity, pi and omp show up here on their
							own.
						</span>
					</li>
					<li>
						<span className="d-step-n" aria-hidden="true">
							3
						</span>
						<span>
							<strong>That's it.</strong> Every machine on your Tailscale
							account joins automatically. No codes, no pairing.
						</span>
					</li>
				</ol>
				<button
					type="button"
					className="d-btn primary d-screen-cta"
					onClick={onQr}
				>
					<SmartphoneIcon /> Open on phone
				</button>
			</div>
		</main>
	);
}

function NeedsListImpl(_: { mobile: boolean }) {
	const items = attention.value;
	return (
		<div className="d-scroll">
			<section className="d-page needs-list" aria-labelledby="needs-title">
				<header className="d-page-head">
					<h1 id="needs-title" className="d-title">
						Needs you
					</h1>
					<p className="d-subtitle">
						{items.length
							? `${plural(items.length, "request")} waiting on you.`
							: "Nothing is waiting on you."}
					</p>
				</header>
				{items.length === 0 ? (
					<div className="d-card d-allclear" role="status">
						<span className="d-allclear-icon" aria-hidden="true">
							<CheckIcon />
						</span>
						<div>
							<p className="d-card-title">All clear</p>
							<p className="d-card-sub">
								No agent is waiting on you. Approvals and questions show up
								here.
							</p>
						</div>
					</div>
				) : (
					groupAttention(items).map(({ label, items: group }) => (
						<section key={label} className="d-block">
							<div className="d-block-head">
								<h2>
									{label}
									<span className="d-block-count" aria-hidden="true">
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
			</section>
		</div>
	);
}

/** Fixed navigation/tree shortcuts not customized per-action. */
const STATIC_SHORTCUTS: [string, [string[][], string][]][] = [
	[
		"Anywhere",
		[
			[[["mod", "1..9"]], "Jump to pane or agent"],
			[[["mod", "0"]], "Go to Home"],
			[[["shift", "F6"]], "Cycle focus backward"],
			[[["esc"]], "Close or go back"],
		],
	],
	[
		"Sidebar",
		[
			[[["J"], ["K"]], "Move down, up"],
			[[["H"], ["L"]], "Collapse, expand"],
			[[["enter"]], "Open"],
			[[["X"]], "Select an agent"],
			[[["B"]], "Message the selection"],
		],
	],
	["Agent & Panes", [[[["mod", "enter"]], "Send message"]]],
];

function HelpImpl({ onClose }: { onClose: () => void }) {
	const [capturing, setCapturing] = useState<ShortcutActionId | null>(null);
	// Touch reactive signal so remapped keys re-render immediately.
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
			className="d-help"
			onEscape={() => {
				if (!capturing) return false;
				setCapturing(null);
				return true;
			}}
		>
			<div className="d-pop-body">
				<div className="d-help-headbar">
					<span className="d-help-note">
						Click <strong>Remap</strong> on an action, then press your new key
						combo.
					</span>
					{hasCustom && (
						<button
							type="button"
							className="d-btn sm"
							onClick={() => resetAllBindings()}
						>
							Reset defaults
						</button>
					)}
				</div>
				<div className="d-help-body">
					{groups.map((group) => {
						const remappable = SHORTCUTS.filter((s) => s.group === group);
						const staticRows =
							STATIC_SHORTCUTS.find(([g]) => g === group)?.[1] ?? [];
						return (
							<section key={group} className="d-help-group">
								<h3>{group}</h3>
								<dl>
									{remappable.map((s) => {
										const keys = bindingFor(s.id);
										const active = capturing === s.id;
										const custom = isCustomBinding(s.id);
										return (
											<div key={s.id} className="d-help-row">
												<dt>{s.label}</dt>
												<dd>
													<span className="d-help-keys">
														{active ? (
															<span className="d-help-capture" role="status">
																Press keys…
															</span>
														) : keys.length > 0 ? (
															<Kbd keys={keys} spoken />
														) : (
															<span className="d-help-unbound">Unbound</span>
														)}
													</span>
													<span className="d-help-slot">
														<button
															type="button"
															className={`d-btn sm d-help-remap${active ? " is-active" : ""}`}
															aria-label={
																active
																	? `Cancel remap for ${s.label}`
																	: `Remap ${s.label}`
															}
															onClick={() => setCapturing(active ? null : s.id)}
														>
															{active ? "Cancel" : "Remap"}
														</button>
														{custom && !active && (
															<button
																type="button"
																className="d-btn sm d-help-reset"
																aria-label={`Reset ${s.label} shortcut`}
																onClick={() => resetBinding(s.id)}
															>
																Reset
															</button>
														)}
													</span>
												</dd>
											</div>
										);
									})}
									{staticRows.map(([combos, d]) => (
										<div key={d} className="d-help-row">
											<dt>{d}</dt>
											<dd>
												<span className="d-help-keys">
													{combos.map((c) => (
														<Kbd key={c.join("+")} keys={c} spoken />
													))}
												</span>
												<span className="d-help-slot" aria-hidden="true" />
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
