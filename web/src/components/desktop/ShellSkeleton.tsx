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
								className="d-skel-inline"
								style={{ width: 56 }}
							/>
						</span>
					</div>
					{/* Features' header buttons (lib/registry.tsx), then the QR button. */}
					{slotEntries("sidebar.header")
						.filter((e) => e.only !== "phone")
						.map((e) => (
							<span key={e.id} className="d-btn ghost sm icon d-skel-slot" />
						))}
					<span className="d-btn ghost sm icon d-skel-slot" />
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
						<span className="d-input d-input-skel">
							Filter machines, projects, agents
						</span>
						<Kbd className="d-filter-kbd" keys={["/"]} />
					</span>
				</div>
				<div className="tree tree-desktop">
					<div className="tree-inner">
						<div className="vrow" style={{ height: D_H.sectionFirst }}>
							<div className="d-section">
								<Skeleton
									data-shine=""
									style={{ width: 132, height: 22, borderRadius: 7 }}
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
								<div className="d-row d-skel-row" style={{ paddingLeft: 4 }}>
									<span className="chev-space" />
									<Skeleton data-shine="" className="d-skel-ico" />
									<Skeleton
										style={{
											height: 10,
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
					<span className="d-btn ghost sm icon d-skel-slot" />
				</footer>
			</aside>
			<main className="d-main" aria-hidden="true">
				<div className="d-scroll d-home-scroll">
					<section className="d-page d-home-deck">
						<header className="d-page-head d-deck-hero">
							<div className="d-deck-hero-id">
								<div className="d-kicker d-skel-line" style={{ height: 16 }}>
									<Skeleton data-shine="" style={{ width: 132, height: 10 }} />
								</div>
								<div className="d-title d-skel-line" style={{ height: 34 }}>
									<Skeleton data-shine="" style={{ width: 180, height: 24 }} />
								</div>
							</div>
							<div className="d-hero-actions">
								<Skeleton
									data-shine=""
									style={{ width: 96, height: 32, borderRadius: 8 }}
								/>
								<Skeleton
									data-shine=""
									style={{ width: 120, height: 32, borderRadius: 8 }}
								/>
							</div>
						</header>
						<div className="d-kpi-grid">
							{[0, 1, 2, 3].map((k) => (
								<div key={k} className="d-kpi-card">
									<Skeleton
										data-shine=""
										style={{ width: 72, height: 10, marginTop: 2 }}
									/>
									<Skeleton
										data-shine=""
										style={{ width: 56, height: 24, marginTop: 8 }}
									/>
									<Skeleton style={{ width: 112, height: 10, marginTop: 8 }} />
								</div>
							))}
						</div>
						<div className="d-bento-grid">
							<div className="d-block d-deck-panel">
								<div className="d-block-head">
									<div className="d-skel-line" style={{ height: 16 }}>
										<Skeleton data-shine="" style={{ width: 72, height: 10 }} />
									</div>
								</div>
								<div
									className="d-needs-label d-skel-line"
									style={{ height: "1lh" }}
								>
									<Skeleton style={{ width: 68, height: 10 }} />
								</div>
								<ul className="d-card">
									{[0, 1, 2, 3].map((i) => (
										<li key={i}>
											<div className="d-card-row">
												<Skeleton data-shine="" className="d-card-av-skel" />
												<span className="d-card-text">
													<Skeleton
														style={{
															width: `${40 + i * 7}%`,
															height: 11,
															margin: "3px 0",
														}}
													/>
													<Skeleton
														style={{
															width: `${28 + i * 5}%`,
															height: 9,
															margin: "5px 0 2px",
														}}
													/>
												</span>
											</div>
										</li>
									))}
								</ul>
							</div>
							<div className="d-block d-deck-panel">
								<div className="d-block-head">
									<div className="d-skel-line" style={{ height: 16 }}>
										<Skeleton data-shine="" style={{ width: 96, height: 10 }} />
									</div>
								</div>
								<ul className="d-card">
									{[0, 1, 2, 3, 4, 5].map((i) => (
										<li key={i}>
											<div className="d-card-row">
												<Skeleton data-shine="" className="d-card-av-skel" />
												<span className="d-card-text">
													<Skeleton
														style={{
															width: `${42 + (i % 4) * 7}%`,
															height: 11,
															margin: "3px 0",
														}}
													/>
													<Skeleton
														style={{
															width: `${30 + (i % 3) * 6}%`,
															height: 9,
															margin: "5px 0 2px",
														}}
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
