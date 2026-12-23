import { SkeletonText } from "../ds/ui/skeleton.tsx";
import type { Variant } from "./Transcript.tsx";

export function TranscriptSkeleton({ variant }: { variant: Variant }) {
	return (
		<div
			className={`ds-conv ds-conv--${variant}${variant === "phone" ? " ds-phone" : ""} transcript-skel ds-sk-group`}
			role="status"
			aria-busy="true"
			aria-label="Loading conversation"
		>
			<div className="ds-turn ds-turn--assistant" aria-hidden="true">
				<div className="ds-author">
					<span className="ds-sk ds-avatar ds-avatar--xs" />
					<SkeletonText w={2} className="ds-author-sk" />
				</div>
				<div className="ds-prose">
					<SkeletonText w={10} />
					<SkeletonText w={9} />
					<SkeletonText w={5} />
				</div>
				<div className="ds-tool ds-sk-tool">
					<div className="ds-tool-head">
						<span className="ds-sk ds-tool-icon" />
						<SkeletonText w={4} />
					</div>
				</div>
			</div>
			<div className="ds-turn ds-turn--user" aria-hidden="true">
				<div className="ds-bubble ds-sk-bubble">
					<SkeletonText w={10} />
				</div>
			</div>
			<div className="ds-turn ds-turn--assistant" aria-hidden="true">
				<div className="ds-prose">
					<SkeletonText w={8} />
					<SkeletonText w={10} />
					<SkeletonText w={3} />
				</div>
			</div>
		</div>
	);
}
