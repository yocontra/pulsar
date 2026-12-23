import {
	HouseIcon,
	InboxIcon,
	SearchIcon,
	ShieldAlertIcon,
} from "lucide-react";
import { Kbd } from "../../ds/ui/kbd.tsx";
import { Skeleton } from "../../ds/ui/skeleton.tsx";
import { PageWait } from "../../lib/lazy.tsx";
import { slotEntries } from "../../lib/registry.tsx";
import type { Route } from "../../lib/router.ts";
import { D_H, TOP_SKELETON_ROWS } from "../Tree.tsx";
import { SessionSkeleton } from "./skeletons.tsx";

const WIDTHS = [0.42, 0.3, 0.5, 0.36, 0.46, 0.28, 0.4, 0.34];

export function ShellSkeleton({ view = "home" }: { view?: Route["view"] }) {
	return (
		<div className="d-app" aria-busy="true">
			<span className="sr-only" role="status">
				Loading Pulsar…
			</span>
			<aside className="d-side" aria-hidden="true">
				<header className="d-brand">
					<img src="/icon.svg" alt="" width={22} height={22} />
					<div className="d-brand-text">
						<span className="d-brand-name">Pulsar</span>
						<span className="d-brand-sub">
							<Skeleton
								data-shine=""
								className="inline-block w-14 h-[9px] align-middle rounded"
							/>
						</span>
					</div>
					{slotEntries("sidebar.header")
						.filter((e) => e.only !== "phone")
						.map((e) => (
							<span
								key={e.id}
								className="ds-btn is-ghost is-sm is-icon invisible d-skel-slot"
							/>
						))}
					<span className="ds-btn is-ghost is-sm is-icon invisible d-skel-slot" />
				</header>
				<nav className="d-nav">
					<span className="d-nav-item">
						<HouseIcon /> Agents
					</span>
					<span className="d-nav-item">
						<InboxIcon /> Inbox
					</span>
					<span className="d-nav-item">
						<SearchIcon /> Search <Kbd keys={["mod", "K"]} />
					</span>
				</nav>
				<div className="d-filter-wrap">
					<span className="d-filter">
						<SearchIcon aria-hidden="true" />
						<span className="d-input flex items-center !bg-transparent !border-transparent text-[var(--d-fg-3)] select-none">
							Filter machines, projects, agents
						</span>
						<Kbd className="d-filter-kbd" keys={["/"]} />
					</span>
				</div>
				<div className="tree tree-desktop">
					<div className="tree-inner">
						<div className="vrow h-[26px]">
							<div className="d-section">
								<Skeleton
									data-shine=""
									className="w-[132px] h-[22px] rounded-[var(--ds-radius-md)]"
								/>
							</div>
						</div>
						{Array.from({ length: TOP_SKELETON_ROWS }, (_, i) => (
							<div
								key={i}
								className="vrow"
								style={{
									height: D_H.node,
									transform: `translateY(${D_H.sectionFirst + i * D_H.node}px)`,
								}}
							>
								<div className="d-row d-skel-row pl-1">
									<span className="chev-space" />
									<Skeleton data-shine="" className="d-skel-ico" />
									<Skeleton
										className="h-2.5"
										style={{
											width: `${Math.round(WIDTHS[i % WIDTHS.length]! * 100)}%`,
										}}
									/>
								</div>
							</div>
						))}
					</div>
				</div>
				<footer className="d-side-foot">
					<span className="d-conn">
						<span className="d-conn-dot" />
						Connecting…
					</span>
					<span className="spacer" />
					<span className="ds-btn is-ghost is-sm prove-nav">
						<ShieldAlertIcon />
						Confirm it's you
					</span>
					<span className="ds-btn is-ghost is-sm is-icon invisible d-skel-slot" />
				</footer>
			</aside>
			<main className="d-main" aria-hidden="true">
				{["agent", "subagent", "changes", "approval"].includes(view) ? (
					<SessionSkeleton />
				) : view !== "home" ? (
					<PageWait />
				) : (
					<div className="d-scroll d-home-scroll">
						<section className="d-page d-home-deck">
							<header className="d-page-head">
								<h1 className="d-title">Agents</h1>
							</header>
							<div className="flex gap-2 mb-4">
								{[90, 80, 120].map((width) => (
									<Skeleton
										key={width}
										className="h-9 rounded-lg"
										style={{ width }}
									/>
								))}
							</div>
							<div className="d-block">
								<div className="d-block-head">
									<h2>Recently active</h2>
								</div>
								<ul className="d-card">
									{[0, 1, 2, 3, 4, 5].map((i) => (
										<li key={i} className="d-card-row">
											<Skeleton className="size-8 rounded-lg" />
											<span className="d-card-text">
												<Skeleton className="h-3 w-32 mb-1" />
												<Skeleton className="h-2 w-44" />
											</span>
										</li>
									))}
								</ul>
							</div>
						</section>
					</div>
				)}
			</main>
		</div>
	);
}
