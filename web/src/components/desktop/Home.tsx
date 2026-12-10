import {
	ActivityIcon,
	ArrowUpRightIcon,
	CheckIcon,
	ChevronRightIcon,
	ClipboardListIcon,
	ClockIcon,
	MegaphoneIcon,
	MessageCircleQuestionIcon,
	SearchIcon,
	ServerIcon,
	ShieldIcon,
	SquareTerminalIcon,
} from "lucide-react";
import type { AgentRow, AttentionItem } from "../../api/types.ts";
import {
	attentionAction,
	attentionType,
	groupAttention,
} from "../../approval/attention.ts";
import { openAttention } from "../../approval/focus.ts";
import { terminalWhy } from "../../approval/terminal.ts";
import { useNow } from "../../data/clock.ts";
import { AgentAvatar, AgentStatus, Kbd } from "../../ds/index.ts";
import { activityLine, age, fullDate, num } from "../../lib/format.ts";
import { lazy } from "../../lib/lazy.tsx";
import { navigate } from "../../lib/router.ts";
import { observer } from "../../lib/signals.ts";
import { attention, hello, recent } from "../../lib/store.ts";
import { showHelp, showPalette } from "../chrome.tsx";
import { needsLine } from "../TreeDesktop.tsx";

const WelcomeCard = lazy<object>(
	() => import("../WelcomeCard.tsx"),
	() => <></>,
);

export function NeedsRow({ item }: { item: AttentionItem }) {
	const now = useNow();
	const a = item.agent;
	const type = attentionType(item);
	const action = attentionAction(item);
	const terminal = type === "terminal";
	const why = terminal ? terminalWhy(item) : null;
	return (
		<li>
			<button
				type="button"
				className="d-card-row attn"
				onClick={() => void openAttention(item)}
				aria-label={`${action}, ${needsLine(item)}, ${a.name} on ${a.machine}, ${age(item.createdAt)} ago`}
			>
				<span className="relative flex-none inline-flex">
					<AgentAvatar harness={a.harness} size="list" />
					<span
						className="absolute -right-1 -bottom-1 grid place-items-center size-[18px] rounded-full bg-[var(--d-needs)] text-[oklch(0.22_0.04_60)] shadow-[0_0_0_2px_var(--d-raised)] [&>svg]:size-[11px] [&>svg]:stroke-[2.4]"
						aria-hidden="true"
					>
						{type === "permission" ? (
							<ShieldIcon />
						) : terminal ? (
							<SquareTerminalIcon />
						) : type === "plan" ? (
							<ClipboardListIcon />
						) : (
							<MessageCircleQuestionIcon />
						)}
					</span>
				</span>
				<span className="d-card-text">
					<span className="d-card-title">{needsLine(item)}</span>
					<span className="d-card-sub">
						{a.name}
						<span className="d-dot-sep" aria-hidden="true" />
						{a.machine}
						{a.project && a.project !== a.name && (
							<>
								<span className="d-dot-sep" aria-hidden="true" />
								{a.project}
							</>
						)}
						{why && (
							<>
								<span className="d-dot-sep" aria-hidden="true" />
								{why}
							</>
						)}
					</span>
				</span>
				<span className="d-card-age" title={fullDate(item.createdAt)}>
					{age(item.createdAt, now)}
				</span>
				<span className="d-btn sm d-card-cta">{action}</span>
			</button>
		</li>
	);
}

function AgentCardRow({ a }: { a: AgentRow }) {
	useNow();
	return (
		<li>
			<button
				type="button"
				className="d-card-row"
				data-prefetch-agent={a.id}
				onClick={() => navigate({ view: "agent", id: a.id })}
			>
				<AgentAvatar harness={a.harness} size="list" />
				<span className="d-card-text">
					<span className="d-card-title">{a.name}</span>
					<span className="d-card-sub">{activityLine(a)}</span>
				</span>
				<span className="d-card-meta">{a.machine}</span>
				<AgentStatus
					state={a.state}
					since={a.stateSince}
					needsReason={a.needsYou?.reason}
					lastSession={a.sessionFrom === "folder"}
					variant={a.state === "needs-you" ? "soft" : "plain"}
				/>
				<ChevronRightIcon className="d-card-chev" aria-hidden="true" />
			</button>
		</li>
	);
}

function HomeImpl() {
	const h = hello.value!;
	const items = attention.value;
	const rec = recent.value.slice(0, 6);
	const permissions = items.filter(
		(item) => attentionType(item) === "permission",
	).length;
	const otherNeeds = items.length - permissions;
	const busyCount = recent.value.filter((a) => a.state === "busy").length;
	const catchUp = h.features.includes("catch-up");
	return (
		<div className="d-scroll d-home-scroll">
			<section className="d-page d-home-deck" aria-labelledby="home-title">
				<header className="d-page-head d-deck-hero">
					<div className="d-deck-hero-id">
						<p className="d-kicker flex items-center gap-[7px]">
							<span
								className="size-[7px] rounded-full bg-[var(--d-success)] shadow-[0_0_0_3px_var(--ds-success-soft)] flex-none"
								aria-hidden="true"
							/>
							Flight Deck · {h.machine}
						</p>
						<h1 id="home-title" className="d-title">
							Agent Pool
						</h1>
					</div>
					<div className="d-hero-actions">
						<button
							type="button"
							className="d-btn sm !h-8 !px-[11px] !gap-[7px] !rounded-lg [&>svg]:!size-[14px]"
							onClick={() => (showPalette.value = true)}
						>
							<SearchIcon aria-hidden="true" />
							Search
							<Kbd keys={["mod", "K"]} />
						</button>
						<button
							type="button"
							className="d-btn sm primary !h-8 !px-[11px] !gap-[7px] !rounded-lg [&>svg]:!size-[14px]"
							onClick={() => navigate({ view: "broadcast", selector: "*" })}
						>
							<MegaphoneIcon aria-hidden="true" />
							Broadcast
							<Kbd keys={["mod", "shift", "B"]} />
						</button>
					</div>
				</header>

				<div className="d-kpi-grid" role="region" aria-label="Fleet telemetry">
					<button
						type="button"
						className={`d-kpi-card ${items.length > 0 ? "is-needs" : "is-clear"}`}
						onClick={() => navigate({ view: "needs" })}
					>
						<span className="d-kpi-top">
							<span className="d-kpi-label">Needs you</span>
							<ShieldIcon className="d-kpi-ico" aria-hidden="true" />
						</span>
						<strong className="d-kpi-val">{num(items.length)}</strong>
						<span className="d-kpi-sub">
							{items.length === 0
								? "No blocking prompts"
								: otherNeeds > 0
									? `${num(permissions)} ${permissions === 1 ? "permission" : "permissions"} · ${num(otherNeeds)} other`
									: `${num(permissions)} ${permissions === 1 ? "permission" : "permissions"}`}
						</span>
					</button>

					<div className="d-kpi-card is-fleet">
						<span className="d-kpi-top">
							<span className="d-kpi-label">Fleet online</span>
							<ServerIcon className="d-kpi-ico" aria-hidden="true" />
						</span>
						<strong className="d-kpi-val">{num(h.agents)}</strong>
						<span className="d-kpi-sub">
							{h.agents === 1 ? "agent" : "agents"} across {num(h.machines)}{" "}
							{h.machines === 1 ? "machine" : "machines"}
						</span>
					</div>

					<div className="d-kpi-card is-active">
						<span className="d-kpi-top">
							<span className="d-kpi-label">Active turns</span>
							<ActivityIcon className="d-kpi-ico" aria-hidden="true" />
						</span>
						<strong className="d-kpi-val">{num(busyCount)}</strong>
						<span className="d-kpi-sub">
							working in {num(recent.value.length)} recent sessions
						</span>
					</div>

					{catchUp ? (
						<button
							type="button"
							className="d-kpi-card is-catchup"
							onClick={() => navigate({ view: "page", name: "catch-up" })}
						>
							<span className="d-kpi-top">
								<span className="d-kpi-label">Catch up</span>
								<ClockIcon className="d-kpi-ico" aria-hidden="true" />
							</span>
							<strong className="d-kpi-val is-word">
								Open feed
								<ArrowUpRightIcon aria-hidden="true" />
							</strong>
							<span className="d-kpi-sub">Unread turns, diffs & requests</span>
						</button>
					) : (
						<button
							type="button"
							className="d-kpi-card is-catchup"
							onClick={() => navigate({ view: "broadcast", selector: "*" })}
						>
							<span className="d-kpi-top">
								<span className="d-kpi-label">Broadcast</span>
								<MegaphoneIcon className="d-kpi-ico" aria-hidden="true" />
							</span>
							<strong className="d-kpi-val is-word">
								Message fleet
								<ArrowUpRightIcon aria-hidden="true" />
							</strong>
							<span className="d-kpi-sub">Send instructions across hosts</span>
						</button>
					)}
				</div>

				<div className="d-bento-grid">
					<section
						className="d-block d-deck-panel"
						aria-labelledby="home-needs"
					>
						<div className="d-block-head">
							<h2 id="home-needs">
								<span
									className={`d-head-dot ${items.length > 0 ? "is-needs" : "is-clear"}`}
									aria-hidden="true"
								/>
								Needs you
							</h2>
							{items.length > 4 && (
								<button
									type="button"
									className="d-link"
									onClick={() => navigate({ view: "needs" })}
								>
									View all {items.length}
								</button>
							)}
						</div>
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
							groupAttention(items.slice(0, 4)).map((group) => (
								<div className="d-needs-group" key={group.label}>
									<h3>{group.label}</h3>
									<ul className="d-card">
										{group.items.map((i) => (
											<NeedsRow key={i.id} item={i} />
										))}
									</ul>
								</div>
							))
						)}
					</section>

					{rec.length > 0 && (
						<section
							className="d-block d-deck-panel"
							aria-labelledby="home-recent"
						>
							<div className="d-block-head">
								<h2 id="home-recent">
									<span className="d-head-dot is-busy" aria-hidden="true" />
									Recently active
								</h2>
							</div>
							<ul className="d-card">
								{rec.map((a) => (
									<AgentCardRow key={a.id} a={a} />
								))}
							</ul>
						</section>
					)}
				</div>

				<WelcomeCard />

				<section
					className="flex flex-wrap gap-x-5 gap-y-2 text-[var(--d-fg-3)] text-[12.5px] [&>*]:inline-flex [&>*]:items-center [&>*]:gap-2 [&>*]:border-0 [&>*]:bg-transparent [&>*]:p-0 [&>*]:text-inherit [&_button:hover]:text-[var(--d-fg)]"
					aria-label="Keyboard shortcuts"
				>
					<button type="button" onClick={() => (showPalette.value = true)}>
						<Kbd keys={["mod", "K"]} /> Search or ask
					</button>
					<span>
						<Kbd keys={["/"]} /> Filter
					</span>
					<span>
						<Kbd keys={["N"]} /> Next waiting
					</span>
					<button type="button" onClick={() => (showHelp.value = true)}>
						<Kbd keys={["?"]} /> All shortcuts
					</button>
				</section>
			</section>
		</div>
	);
}

export const Home = observer(HomeImpl);
