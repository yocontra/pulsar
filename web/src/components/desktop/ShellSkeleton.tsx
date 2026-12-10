import {
	HouseIcon,
	MegaphoneIcon,
	SearchIcon,
	ShieldAlertIcon,
} from "lucide-react";
import { Kbd, Skeleton } from "../../ds/index.ts";
import { slotEntries } from "../../lib/registry.tsx";
import { D_H, TOP_SKELETON_ROWS } from "../Tree.tsx";

const WIDTHS = [0.42, 0.3, 0.5, 0.36, 0.46, 0.28, 0.4, 0.34];

/**
 * The desktop shell before the pool answers (or while the layout chunk
 * loads): the real sidebar chrome with placeholder rows, and a placeholder
 * home page. Every box matches the loaded layout (desktop.skeleton.e2e.ts
 * checks it to 1 px).
 */
export function ShellSkeleton() {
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
					{/* Features' header buttons (lib/registry.tsx), then the QR button. */}
					{slotEntries("sidebar.header")
						.filter((e) => e.only !== "phone")
						.map((e) => (
							<span
								key={e.id}
								className="d-btn ghost sm icon invisible d-skel-slot"
							/>
						))}
					<span className="d-btn ghost sm icon invisible d-skel-slot" />
				</header>
				<nav className="d-nav">
					<span className="d-nav-item">
						<HouseIcon /> Home
					</span>
					<span className="d-nav-item">
						<SearchIcon /> Search <Kbd keys={["mod", "K"]} />
					</span>
					<span className="d-nav-item">
						<MegaphoneIcon /> Broadcast <Kbd keys={["mod", "shift", "B"]} />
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
									className="w-[132px] h-[22px] rounded-[7px]"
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
					<span className="d-btn ghost sm prove-nav">
						<ShieldAlertIcon />
						Prove Human
					</span>
					<span className="d-btn ghost sm icon invisible d-skel-slot" />
				</footer>
			</aside>
			<main className="d-main" aria-hidden="true">
				<div className="d-scroll d-home-scroll">
					<section className="d-page d-home-deck">
						<header className="d-page-head d-deck-hero">
							<div className="d-deck-hero-id">
								<div className="d-kicker flex items-center h-4">
									<Skeleton data-shine="" className="w-[132px] h-2.5" />
								</div>
								<div className="d-title flex items-center h-[34px]">
									<Skeleton data-shine="" className="w-[180px] h-6" />
								</div>
							</div>
							<div className="d-hero-actions">
								<Skeleton data-shine="" className="h-8 rounded-lg w-24" />
								<Skeleton data-shine="" className="h-8 rounded-lg w-[120px]" />
							</div>
						</header>
						<div className="d-kpi-grid">
							{[0, 1, 2, 3].map((k) => (
								<div key={k} className="d-kpi-card">
									<Skeleton data-shine="" className="w-[72px] h-2.5 mt-0.5" />
									<Skeleton data-shine="" className="w-14 h-6 mt-2" />
									<Skeleton className="w-28 h-2.5 mt-2" />
								</div>
							))}
						</div>
						<div className="d-bento-grid">
							<div className="d-block d-deck-panel">
								<div className="d-block-head">
									<div className="flex items-center h-4">
										<Skeleton data-shine="" className="w-[72px] h-2.5" />
									</div>
								</div>
								<div className="d-needs-label flex items-center h-[1lh]">
									<Skeleton className="w-[68px] h-2.5" />
								</div>
								<ul className="d-card">
									{[0, 1, 2, 3].map((i) => (
										<li key={i}>
											<div className="d-card-row">
												<Skeleton
													data-shine=""
													className="size-8 rounded-[9px] flex-none"
												/>
												<span className="d-card-text">
													<Skeleton
														className="h-[11px] my-[3px]"
														style={{ width: `${40 + i * 7}%` }}
													/>
													<Skeleton
														className="h-[9px] mt-[5px] mb-0.5"
														style={{ width: `${28 + i * 5}%` }}
													/>
												</span>
											</div>
										</li>
									))}
								</ul>
							</div>
							<div className="d-block d-deck-panel">
								<div className="d-block-head">
									<div className="flex items-center h-4">
										<Skeleton data-shine="" className="w-24 h-2.5" />
									</div>
								</div>
								<ul className="d-card">
									{[0, 1, 2, 3, 4, 5].map((i) => (
										<li key={i}>
											<div className="d-card-row">
												<Skeleton
													data-shine=""
													className="size-8 rounded-[9px] flex-none"
												/>
												<span className="d-card-text">
													<Skeleton
														className="h-[11px] my-[3px]"
														style={{ width: `${42 + (i % 4) * 7}%` }}
													/>
													<Skeleton
														className="h-[9px] mt-[5px] mb-0.5"
														style={{ width: `${30 + (i % 3) * 6}%` }}
													/>
												</span>
											</div>
										</li>
									))}
								</ul>
							</div>
						</div>
					</section>
				</div>
			</main>
		</div>
	);
}
