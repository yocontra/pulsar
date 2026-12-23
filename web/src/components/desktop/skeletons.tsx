import { Skeleton } from "../../ds/ui/skeleton.tsx";
import { TranscriptSkeleton } from "../../session/TranscriptSkeleton.tsx";

export function SessionHeaderSkeleton() {
	return (
		<header className="d-session-head session-header loading" aria-busy="true">
			<div className="d-sh-top">
				<Skeleton data-shine="" className="d-sh-avatar-skel" />
				<div className="d-sh-id">
					<Skeleton data-shine="" style={{ width: 180, height: 15 }} />
				</div>
				<div className="d-sh-actions">
					<Skeleton
						data-shine=""
						style={{ width: 140, height: 26, borderRadius: 7 }}
					/>
				</div>
			</div>
			<div className="d-sh-bar">
				<Skeleton data-shine="" style={{ width: 260, height: 11 }} />
				<Skeleton
					data-shine=""
					style={{
						width: 112,
						height: 22,
						borderRadius: 999,
						marginLeft: "auto",
					}}
				/>
			</div>
		</header>
	);
}

export function SessionSkeleton() {
	return (
		<section className="d-session overflow-hidden" aria-busy="true">
			<SessionHeaderSkeleton />
			<div className="session">
				<div className="ds-column">
					<TranscriptSkeleton variant="desktop" />
				</div>
			</div>
		</section>
	);
}
