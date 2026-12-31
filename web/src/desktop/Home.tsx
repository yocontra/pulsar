import { SquarePenIcon } from "lucide-react";
import { useEffect, useState } from "react";
import { observer } from "../base/signals.ts";
import { AgentScopes } from "../components/AgentScopes.tsx";
import { Kbd } from "../ds/ui/kbd.tsx";
import { NeedsBadge } from "../ds/ui/status.tsx";
import { openDraft } from "../lib/draft-seed.ts";
import { num, plural, rollupOf } from "../lib/format.ts";
import type { ShortcutActionId } from "../lib/keybindings.ts";
import { lazy, PageWait } from "../lib/lazy.tsx";
import { hrefFor } from "../lib/router.ts";
import {
	attention,
	attentionRead,
	branches,
	can,
	filter,
	hello,
	nodes,
	treeVersion,
} from "../lib/store.ts";
import { showHelp, showPalette } from "./chrome.tsx";

const WelcomeCard = lazy<object>(
	() => import("./WelcomeCard.tsx"),
	() => <></>,
);

const Outbox = lazy<object>(() =>
	import("../features/queue/Outbox.tsx").then((m) => ({
		default: m.Outbox,
	})),
);
const RecentWork = lazy<object>(() => import("./RecentWork.tsx"), PageWait);
// Working, idle and offline counts come from the machine list. They show
// only when the whole list is loaded; else the line shows the fleet totals.
function fleetCounts() {
	const top = branches.get("");
	if (!top || top.loading || top.nextCursor || filter.value) return null;
	const sum = { busy: 0, idle: 0, offline: 0 };
	for (const id of top.ids) {
		const n = nodes.get(id);
		if (!n) return null;
		const r = rollupOf(n);
		sum.busy += r.busy;
		sum.idle += r.idle;
		sum.offline += r.offline;
	}
	return sum;
}

// The keys of an action. The shortcut table is not part of the first
// download: the default (as in SHORTCUTS) shows first, then a remapped
// shortcut replaces it.
function ActionKeys({
	id,
	keys: first,
}: {
	id: ShortcutActionId;
	keys: string;
}) {
	const [keys, setKeys] = useState(() => first.split(" "));
	useEffect(() => {
		let stop: (() => void) | undefined;
		let live = true;
		void import("../lib/keybindings.ts").then((m) => {
			if (!live) return;
			const read = () => setKeys(m.bindingFor(id));
			read();
			stop = m.customKeybindings.subscribe(read);
		});
		return () => {
			live = false;
			stop?.();
		};
	}, [id]);
	return <Kbd keys={keys} />;
}

const FleetLine = observer(function FleetLine() {
	const h = hello.value;
	const needs = attention.value.length;
	const counts = treeVersion.value >= 0 ? fleetCounts() : null;
	const parts = counts
		? [
				`${num(counts.busy)} working`,
				`${num(counts.idle)} idle`,
				...(counts.offline ? [`${num(counts.offline)} offline`] : []),
			]
		: h
			? [`${plural(h.agents, "agent")} on ${plural(h.machines, "machine")}`]
			: [];
	const lead =
		needs > 0 ? (
			<a className="d-fleet-needs" href={hrefFor({ view: "needs" })}>
				<NeedsBadge count={needs} />
				{needs === 1 ? "needs you" : "need you"}
			</a>
		) : attentionRead.value === "success" ? (
			<span>Nothing needs you</span>
		) : null;
	if (!lead && !parts.length) return null;
	return (
		<p className="d-subtitle d-fleet" data-testid="fleet-state">
			{lead}
			{parts.map((part, i) => (
				<span key={part} className="inline-flex items-center">
					{(lead || i > 0) && <span className="d-dot-sep" aria-hidden="true" />}
					{part}
				</span>
			))}
		</p>
	);
});

function HomeImpl() {
	return (
		<div className="d-scroll d-home-scroll">
			<section className="d-page d-home-deck" aria-labelledby="home-title">
				<Outbox />
				<header className="d-page-head d-deck-hero">
					<div className="d-deck-hero-id">
						<h1 id="home-title" className="d-title">
							Agents
						</h1>
						<FleetLine />
					</div>
					{can("launch") && (
						<button
							type="button"
							className="ds-btn is-primary"
							onClick={() => openDraft()}
						>
							<SquarePenIcon aria-hidden="true" />
							New agent
							<ActionKeys id="newAgent" keys="mod alt N" />
						</button>
					)}
				</header>
				<AgentScopes />
				{/* The same space under the card as between two sections. */}
				<div className="mb-8 empty:hidden">
					<WelcomeCard />
				</div>
				<RecentWork />

				<section
					className="flex flex-wrap gap-x-5 gap-y-2 mt-5 text-[var(--d-fg-3)] text-[12.5px] [&>*]:inline-flex [&>*]:items-center [&>*]:gap-2 [&>*]:border-0 [&>*]:bg-transparent [&>*]:p-0 [&>*]:text-inherit [&_button:hover]:text-[var(--d-fg)]"
					aria-label="Keyboard shortcuts"
				>
					<button type="button" onClick={() => (showPalette.value = true)}>
						<ActionKeys id="palette" keys="mod K" /> Search or ask
					</button>
					<span>
						<ActionKeys id="focusFilter" keys="/" /> Filter
					</span>
					<span>
						<ActionKeys id="nextWaiting" keys="N" /> Next waiting
					</span>
					<button type="button" onClick={() => (showHelp.value = true)}>
						<ActionKeys id="help" keys="?" /> All shortcuts
					</button>
				</section>
			</section>
		</div>
	);
}

export const Home = observer(HomeImpl);
