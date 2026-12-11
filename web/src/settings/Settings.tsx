import { lazy, Suspense, useEffect, useRef, useState } from "react";
import { showHelp, showQr } from "../components/chrome.tsx";
import { Layer } from "../components/desktop/Layer.tsx";
import { restoreWelcome } from "../components/WelcomeCard.tsx";
import { clock, plural } from "../lib/format.ts";
import {
	customKeybindings,
	hasCustomBindings,
	resetAllBindings,
} from "../lib/keybindings.ts";
import { shownSettingsSections } from "../lib/registry.tsx";
import { observer } from "../lib/signals.ts";
import { can, hello, showToast } from "../lib/store.ts";
import { setShowInactive, showInactive } from "../lib/subagents.ts";
import { APPEARANCES, appearance, setAppearance } from "../lib/theme.ts";
import { PUSH_TEXT, useSettings } from "./useSettings.ts";

const ControlSettings = lazy(() =>
	import("../features/control/AgentControlPanels.tsx").then((m) => ({
		default: m.ControlSettings,
	})),
);

const IntegrationsSection = lazy(() => import("./IntegrationsSection.tsx"));
const VoiceSettingsDesktop = lazy(() =>
	import("../features/voice/voice.tsx").then((m) => ({
		default: m.VoiceSettingsDesktop,
	})),
);

const SECTIONS = [
	["set-general", "General"],
	["set-appearance", "Appearance"],
	["set-shortcuts", "Shortcuts"],
	["set-push", "Notifications"],
	["set-keys", "Proven devices"],
	["set-sessions", "Signed-in browsers"],
	["set-machines", "Machines"],
	["set-voice", "Voice"],
	["set-control", "Agent control"],
	["set-integrations", "Integrations"],
] as const;

const SET_SEC =
	"pt-6 first:pt-0 [&_h3]:mt-0 [&_h3]:mb-1.5 [&_h3]:text-[14px] [&_h3]:font-[650]";
const SET_EMPTY =
	"m-0 py-3.5 px-4 border border-dashed border-[var(--d-line-strong)] rounded-xl text-[var(--d-fg-2)] text-[13px]";

/**
 * Desktop preferences: one scrolling page with a section list on the left
 * (General, Appearance, Notifications, Proven devices, Signed-in browsers,
 * Machines).
 */
function SettingsImpl({ onClose }: { onClose: () => void }) {
	const {
		keys,
		push,
		busy,
		sessions,
		revoke,
		node,
		arming,
		remove,
		togglePush,
	} = useSettings();
	const h = hello.value;
	const [active, setActive] = useState<string>("set-general");
	// Sections features registered (lib/registry.tsx) come after ours.
	const extra = shownSettingsSections(false);
	const shown: (readonly [string, string])[] = [
		...SECTIONS.filter(
			([id]) =>
				(id !== "set-push" || can("push")) &&
				(id !== "set-keys" || can("approvals")),
		),
		...extra.map((x) => [`set-x-${x.id}`, x.title] as const),
	];
	// A clicked section stays current while its smooth scroll runs (one
	// near the bottom never reaches the top, so the spy would pick another).
	const jumping = useRef<ReturnType<typeof setTimeout> | null>(null);
	const jump = (id: string) => {
		setActive(id);
		if (jumping.current) clearTimeout(jumping.current);
		jumping.current = setTimeout(() => {
			jumping.current = null;
		}, 1000);
		document
			.getElementById(id)
			?.closest("section")
			?.scrollIntoView({ block: "start", behavior: "smooth" });
	};
	useEffect(
		() => () => {
			if (jumping.current) clearTimeout(jumping.current);
		},
		[],
	);
	const onScroll = (e: React.UIEvent<HTMLDivElement>) => {
		if (jumping.current) return;
		const box = e.currentTarget;
		const top = box.getBoundingClientRect().top;
		let cur: string = shown[0]![0];
		for (const [id] of shown) {
			const el = document.getElementById(id);
			if (el && el.getBoundingClientRect().top - top < 80) cur = id;
		}
		// Scrolled to the bottom by hand: the last sections can't reach the
		// top, so the last one is current.
		if (
			box.scrollTop > 0 &&
			box.scrollTop + box.clientHeight >= box.scrollHeight - 2
		)
			cur = shown.at(-1)![0];
		setActive(cur);
	};
	return (
		<Layer
			title="Settings"
			hideTitle
			onClose={onClose}
			className="d-settings !flex-row !w-[min(860px,calc(100vw-64px))] h-[min(600px,calc(100vh-96px))]"
		>
			<nav
				className="w-[200px] flex-none py-4 px-2 bg-[var(--d-side)] border-r border-[var(--d-line)] flex flex-col gap-px [--d-fg-3:color-mix(in_srgb,var(--ds-text-3)_65%,var(--ds-text-2))] [&_.d-nav-item[aria-current='true']]:bg-[var(--d-active)] [&_.d-nav-item[aria-current='true']]:text-[var(--d-fg)]"
				aria-label="Settings sections"
			>
				<p className="mt-0 mb-2 py-1 px-2.5 text-[15px] font-[650]">Settings</p>
				{shown.map(([id, label]) => (
					<button
						key={id}
						type="button"
						className="d-nav-item"
						aria-current={active === id ? "true" : undefined}
						onClick={() => jump(id)}
					>
						{label}
					</button>
				))}
			</nav>
			<div className="flex-1 min-w-0 flex flex-col pt-11">
				<div
					className="d-set-scroll flex-1 min-h-0 overflow-y-auto pt-[52px] px-8 pb-10"
					onScroll={onScroll}
				>
					<section className={SET_SEC} aria-labelledby="set-general">
						<h3 id="set-general">General</h3>
						<ul className="d-card d-set-card">
							<li className="d-set-row">
								<span className="d-set-label">Served by</span>
								<span className="text-[var(--d-fg-2)]">{h?.machine}</span>
							</li>
							{h?.you && (
								<li className="d-set-row">
									<span className="d-set-label">Operator</span>
									<span className="text-[var(--d-fg-2)]">
										{h.you.name && h.you.name !== h.you.login
											? `${h.you.name} (${h.you.login})`
											: h.you.login}
									</span>
								</li>
							)}
							<li className="d-set-row">
								<span className="d-set-label">Version</span>
								<span className="text-[var(--d-fg-2)]">
									Pulsar {h?.version}
								</span>
							</li>
							<li className="d-set-row">
								<span className="d-set-text">
									<span className="d-set-label">Open on phone</span>
									<span className="d-set-help">
										Scan a code with a phone on the same Tailscale account.
									</span>
								</span>
								<button
									type="button"
									className="d-btn sm"
									onClick={() => {
										onClose();
										showQr.value = true;
									}}
								>
									Show code
								</button>
							</li>
							<li className="d-set-row">
								<span className="d-set-text">
									<span className="d-set-label">Welcome guide</span>
									<span className="d-set-help">
										Show the onboarding card on the desktop Flight Deck again.
									</span>
								</span>
								<button
									type="button"
									className="d-btn sm"
									onClick={() => {
										restoreWelcome();
										showToast("Welcome card restored");
									}}
								>
									Show welcome card
								</button>
							</li>
						</ul>
					</section>
					<section className={SET_SEC} aria-labelledby="set-appearance">
						<h3 id="set-appearance">Appearance</h3>
						<ul className="d-card d-set-card">
							<li className="d-set-row">
								<span className="d-set-text">
									<span className="d-set-label">Theme</span>
									<span className="d-set-help">
										System follows your computer's light or dark setting. Saved
										on this device.
									</span>
								</span>
								<div
									className="d-seg"
									role="radiogroup"
									aria-label="Appearance"
								>
									{APPEARANCES.map(([value, label]) => (
										<button
											type="button"
											key={value}
											role="radio"
											aria-checked={appearance.value === value}
											onClick={() => setAppearance(value)}
										>
											{label}
										</button>
									))}
								</div>
							</li>
							<li className="d-set-row">
								<span className="d-set-text">
									<span className="d-set-label">
										Show idle and finished subagents
									</span>
									<span className="d-set-help">
										Lists normally show running subagents. Turn this on to
										include idle subagents and those that finished in the last
										day. Saved on this device.
									</span>
								</span>
								<input
									type="checkbox"
									role="switch"
									className="d-switch"
									aria-label="Show idle and finished subagents"
									aria-checked={showInactive.value}
									checked={showInactive.value}
									data-setting="show-finished-subagents"
									onChange={(e) => setShowInactive(e.currentTarget.checked)}
								/>
							</li>
						</ul>
					</section>
					<section className={SET_SEC} aria-labelledby="set-shortcuts">
						<h3 id="set-shortcuts">Shortcuts</h3>
						<ul className="d-card d-set-card">
							<li className="d-set-row">
								<span className="d-set-text">
									<span className="d-set-label">Keyboard shortcuts</span>
									<span className="d-set-help">
										Remap global hotkeys, or use F6 / Cmd+1..9 to focus split
										panes and sessions.
									</span>
								</span>
								<div className="flex items-center gap-2 shrink-0">
									{hasCustomBindings() && (
										<button
											type="button"
											className="d-btn sm"
											onClick={() => {
												resetAllBindings();
												showToast("Shortcuts reset to defaults");
											}}
										>
											Reset defaults
										</button>
									)}
									<button
										type="button"
										className="d-btn sm"
										onClick={() => {
											void customKeybindings.value;
											onClose();
											showHelp.value = true;
										}}
									>
										Customize…
									</button>
								</div>
							</li>
						</ul>
					</section>
					{can("push") && (
						<section className={SET_SEC} aria-labelledby="set-push">
							<h3 id="set-push">Notifications</h3>
							<ul className="d-card d-set-card">
								<li className="d-set-row">
									<span className="d-set-text">
										<span className="d-set-label">Approval alerts</span>
										<span className="d-set-help">
											{push ? PUSH_TEXT[push] : "Checking this browser…"}
										</span>
									</span>
									<input
										type="checkbox"
										role="switch"
										className="d-switch"
										aria-label="Approval alerts"
										aria-checked={push === "on"}
										checked={push === "on"}
										disabled={busy || (push !== "on" && push !== "off")}
										onChange={togglePush}
									/>
								</li>
							</ul>
						</section>
					)}
					{can("approvals") && (
						<section className={SET_SEC} aria-labelledby="set-keys">
							<h3 id="set-keys">Proven devices</h3>
							<p className="d-set-desc">
								Each device that proved you're human on {node} has a passkey
								here (Face ID or Touch ID). To add one, open Prove Human on that
								device: a phone needs nothing else, a computer needs your
								approval from a proven device.
							</p>
							{keys === null ? (
								<ul className="d-card d-set-card" aria-busy="true">
									<li className="d-set-row">
										<span className="d-skel h-3 w-[40%]" />
									</li>
								</ul>
							) : keys.length === 0 ? (
								<p className={SET_EMPTY}>
									No device has proven you're human on {node} yet.
								</p>
							) : (
								<ul className="d-card d-set-card">
									{keys.map((k) => (
										<li key={k.id} className="d-set-row">
											<span className="d-set-text">
												<span className="d-set-label">{k.label}</span>
												<span className="d-set-help">
													Added {new Date(k.createdAt).toLocaleDateString()}
													{k.lastUsedAt
														? ` · last used ${clock(k.lastUsedAt)}`
														: ""}
												</span>
											</span>
											<button
												type="button"
												className={`d-btn sm ${arming === k.id ? "danger-fill" : "danger"}`}
												aria-label={
													arming === k.id
														? `Confirm: remove passkey ${k.label}; that device must prove you're human again to approve`
														: `Remove passkey ${k.label}`
												}
												onClick={() => remove(k)}
											>
												{arming === k.id ? "Remove for good" : "Remove"}
											</button>
										</li>
									))}
								</ul>
							)}
						</section>
					)}
					<section className={SET_SEC} aria-labelledby="set-sessions">
						<h3 id="set-sessions">Signed-in browsers</h3>
						<p className="d-set-desc">
							Browsers that proved you're human can send as you, answer prompts,
							stop agents and remove devices: 12 hours on a computer running
							Pulsar, 7 days on a phone or tablet.
						</p>
						{sessions === null ? (
							<ul className="d-card d-set-card" aria-busy="true">
								<li className="d-set-row">
									<span className="d-skel h-3 w-[40%]" />
								</li>
							</ul>
						) : sessions.length === 0 ? (
							<p className={SET_EMPTY}>None yet.</p>
						) : (
							<ul className="d-card d-set-card">
								{sessions.map((x) => (
									<li key={x.id} className="d-set-row">
										<span className="d-set-text">
											<span className="d-set-label">
												{x.device}
												{x.id === h?.session?.id && (
													<span className="d-set-tag">This browser</span>
												)}
											</span>
											<span className="d-set-help">
												on {x.node} · until{" "}
												{new Date(x.expiresAt).toLocaleString([], {
													dateStyle: "medium",
													timeStyle: "short",
												})}
											</span>
										</span>
										<button
											type="button"
											className="d-btn sm"
											aria-label={`Sign out ${x.device} on ${x.node}`}
											onClick={() => revoke(x)}
										>
											Sign out
										</button>
									</li>
								))}
							</ul>
						)}
					</section>
					<section className={SET_SEC} aria-labelledby="set-machines">
						<h3 id="set-machines">Machines</h3>
						<p className="d-set-desc">
							Every machine on your Tailscale account that runs Pulsar joins the
							pool on its own. No codes, no pairing.
						</p>
						<ul className="d-card d-set-card">
							<li className="d-set-row">
								<span className="d-set-label">In the pool</span>
								<span className="text-[var(--d-fg-2)]">
									{h ? plural(h.machines, "machine") : "…"}
								</span>
							</li>
							<li className="d-set-row">
								<span className="d-set-label">Agents running</span>
								<span className="text-[var(--d-fg-2)]">
									{h ? plural(h.agents, "agent") : "…"}
								</span>
							</li>
							<li className="d-set-row">
								<span className="d-set-text">
									<span className="d-set-label">Add a machine</span>
									<span className="d-set-help">
										On that machine, run{" "}
										<code className="d-code">npx pulsar setup</code> and turn on
										the agent mesh, then restart its agents.
									</span>
								</span>
							</li>
						</ul>
					</section>
					{(
						[
							["voice", "Voice", VoiceSettingsDesktop],
							["control", "Agent control", ControlSettings],
							["integrations", "Integrations & AI", IntegrationsSection],
						] as const
					).map(([id, title, Comp]) => (
						<section key={id} className={SET_SEC} aria-labelledby={`set-${id}`}>
							<h3 id={`set-${id}`}>{title}</h3>
							<Suspense fallback={<p className="d-set-desc">Loading…</p>}>
								<Comp />
							</Suspense>
						</section>
					))}
					{extra.map((x) => {
						const Body = x.desktop!;
						return (
							<section
								key={x.id}
								className={SET_SEC}
								aria-labelledby={`set-x-${x.id}`}
							>
								<h3 id={`set-x-${x.id}`}>{x.title}</h3>
								<Body close={onClose} />
							</section>
						);
					})}
				</div>
			</div>
		</Layer>
	);
}

export default observer(SettingsImpl);
