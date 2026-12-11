import {
	lazy,
	type ReactNode,
	Suspense,
	useEffect,
	useRef,
	useState,
} from "react";
import { showHelp, showQr } from "../components/chrome.tsx";
import { Layer } from "../components/desktop/Layer.tsx";
import { Btn } from "../components/ui/kit.tsx";
import { restoreWelcome } from "../components/WelcomeCard.tsx";
import { OperatorSettings } from "../features/notify/OperatorSettings.tsx";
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

function SetRow({
	label,
	help,
	children,
}: {
	label: ReactNode;
	help?: ReactNode;
	children?: ReactNode;
}) {
	return (
		<li className="d-set-row">
			{help ? (
				<span className="d-set-text">
					<span className="d-set-label">{label}</span>
					<span className="d-set-help">{help}</span>
				</span>
			) : (
				<span className="d-set-label">{label}</span>
			)}
			{children}
		</li>
	);
}

function ListState<T>({
	items,
	empty,
	render,
}: {
	items: T[] | null;
	empty: ReactNode;
	render: (items: T[]) => ReactNode;
}) {
	if (items === null)
		return (
			<ul className="d-card d-set-card" aria-busy="true">
				<li className="d-set-row">
					<span className="d-skel h-3 w-[40%]" />
				</li>
			</ul>
		);
	if (items.length === 0) return <p className={SET_EMPTY}>{empty}</p>;
	return <ul className="d-card d-set-card">{render(items)}</ul>;
}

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
	const extra = shownSettingsSections(false);
	const shown: (readonly [string, string])[] = [
		...SECTIONS.filter(
			([id]) =>
				(id !== "set-push" || can("push")) &&
				(id !== "set-keys" || can("approvals")),
		),
		...extra.map((x) => [`set-x-${x.id}`, x.title] as const),
	];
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
					<Btn
						key={id}
						cls="d-nav-item"
						aria-current={active === id ? "true" : undefined}
						onClick={() => jump(id)}
					>
						{label}
					</Btn>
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
							<SetRow label="Served by">
								<span className="text-[var(--d-fg-2)]">{h?.machine}</span>
							</SetRow>
							{h?.you && (
								<SetRow label="Operator">
									<span className="text-[var(--d-fg-2)]">
										{h.you.name && h.you.name !== h.you.login
											? `${h.you.name} (${h.you.login})`
											: h.you.login}
									</span>
								</SetRow>
							)}
							<SetRow label="Version">
								<span className="text-[var(--d-fg-2)]">
									Pulsar {h?.version}
								</span>
							</SetRow>
							<SetRow
								label="Open on phone"
								help="Scan a code with a phone on the same Tailscale account."
							>
								<Btn
									cls="d-btn sm"
									onClick={() => {
										onClose();
										showQr.value = true;
									}}
								>
									Show code
								</Btn>
							</SetRow>
							<SetRow
								label="Welcome guide"
								help="Show the onboarding card on the desktop Flight Deck again."
							>
								<Btn
									cls="d-btn sm"
									onClick={() => {
										restoreWelcome();
										showToast("Welcome card restored");
									}}
								>
									Show welcome card
								</Btn>
							</SetRow>
						</ul>
					</section>
					<section className={SET_SEC} aria-labelledby="set-appearance">
						<h3 id="set-appearance">Appearance</h3>
						<ul className="d-card d-set-card">
							<SetRow
								label="Theme"
								help="System follows your computer's light or dark setting. Saved on this device."
							>
								<div
									className="d-seg"
									role="radiogroup"
									aria-label="Appearance"
								>
									{APPEARANCES.map(([value, label]) => (
										<Btn
											key={value}
											cls=""
											role="radio"
											aria-checked={appearance.value === value}
											onClick={() => setAppearance(value)}
										>
											{label}
										</Btn>
									))}
								</div>
							</SetRow>
							<SetRow
								label="Show idle and finished subagents"
								help="Lists normally show running subagents. Turn this on to include idle subagents and those that finished in the last day. Saved on this device."
							>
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
							</SetRow>
						</ul>
					</section>
					<section className={SET_SEC} aria-labelledby="set-shortcuts">
						<h3 id="set-shortcuts">Shortcuts</h3>
						<ul className="d-card d-set-card">
							<SetRow
								label="Keyboard shortcuts"
								help="Remap global hotkeys, or use F6 / Cmd+1..9 to focus split panes and sessions."
							>
								<div className="flex items-center gap-2 shrink-0">
									{hasCustomBindings() && (
										<Btn
											cls="d-btn sm"
											onClick={() => {
												resetAllBindings();
												showToast("Shortcuts reset to defaults");
											}}
										>
											Reset defaults
										</Btn>
									)}
									<Btn
										cls="d-btn sm"
										onClick={() => {
											void customKeybindings.value;
											onClose();
											showHelp.value = true;
										}}
									>
										Customize…
									</Btn>
								</div>
							</SetRow>
						</ul>
					</section>
					{can("push") && (
						<section className={SET_SEC} aria-labelledby="set-push">
							<h3 id="set-push">Notifications</h3>
							<ul className="d-card d-set-card">
								<SetRow
									label="Operator push notifications"
									help={push ? PUSH_TEXT[push] : "Checking this browser…"}
								>
									<input
										type="checkbox"
										role="switch"
										className="d-switch"
										aria-label="Operator push notifications"
										aria-checked={push === "on"}
										checked={push === "on"}
										disabled={busy || (push !== "on" && push !== "off")}
										onChange={togglePush}
									/>
								</SetRow>
								{push === "on" && <OperatorSettings />}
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
							<ListState
								items={keys}
								empty={`No device has proven you're human on ${node} yet.`}
								render={(list) =>
									list.map((k) => (
										<SetRow
											key={k.id}
											label={k.label}
											help={
												<>
													Added {new Date(k.createdAt).toLocaleDateString()}
													{k.lastUsedAt
														? ` · last used ${clock(k.lastUsedAt)}`
														: ""}
												</>
											}
										>
											<Btn
												cls={`d-btn sm ${arming === k.id ? "danger-fill" : "danger"}`}
												aria-label={
													arming === k.id
														? `Confirm: remove passkey ${k.label}; that device must prove you're human again to approve`
														: `Remove passkey ${k.label}`
												}
												onClick={() => remove(k)}
											>
												{arming === k.id ? "Remove for good" : "Remove"}
											</Btn>
										</SetRow>
									))
								}
							/>
						</section>
					)}
					<section className={SET_SEC} aria-labelledby="set-sessions">
						<h3 id="set-sessions">Signed-in browsers</h3>
						<p className="d-set-desc">
							Browsers that proved you're human can send as you, answer prompts,
							stop agents and remove devices: 12 hours on a computer running
							Pulsar, 7 days on a phone or tablet.
						</p>
						<ListState
							items={sessions}
							empty="None yet."
							render={(list) =>
								list.map((x) => (
									<SetRow
										key={x.id}
										label={
											<>
												{x.device}
												{x.id === h?.session?.id && (
													<span className="d-set-tag">This browser</span>
												)}
											</>
										}
										help={
											<>
												on {x.node} · until{" "}
												{new Date(x.expiresAt).toLocaleString([], {
													dateStyle: "medium",
													timeStyle: "short",
												})}
											</>
										}
									>
										<Btn
											cls="d-btn sm"
											aria-label={`Sign out ${x.device} on ${x.node}`}
											onClick={() => revoke(x)}
										>
											Sign out
										</Btn>
									</SetRow>
								))
							}
						/>
					</section>
					<section className={SET_SEC} aria-labelledby="set-machines">
						<h3 id="set-machines">Machines</h3>
						<p className="d-set-desc">
							Every machine on your Tailscale account that runs Pulsar joins the
							pool on its own. No codes, no pairing.
						</p>
						<ul className="d-card d-set-card">
							<SetRow label="In the pool">
								<span className="text-[var(--d-fg-2)]">
									{h ? plural(h.machines, "machine") : "…"}
								</span>
							</SetRow>
							<SetRow label="Agents running">
								<span className="text-[var(--d-fg-2)]">
									{h ? plural(h.agents, "agent") : "…"}
								</span>
							</SetRow>
							<SetRow
								label="Add a machine"
								help={
									<>
										On that machine, run{" "}
										<code className="d-code">npx pulsar setup</code> and turn on
										the agent mesh, then restart its agents.
									</>
								}
							/>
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
