import { lazy, Suspense } from "react";
import { navigate } from "../../lib/router.ts";
import { observer } from "../../lib/signals.ts";
import { approvalItem } from "../../lib/store.ts";
import { Home } from "./Home.tsx";
import { Layer } from "./Layer.tsx";

const ApprovalCard = lazy(() => import("../../approval/ApprovalCard.tsx"));

/**
 * A prompt with no conversation to show it in (approval/sessionless.ts):
 * the card as a dialog over Home. Answered or gone, it closes to Home.
 */
function PromptDialogImpl({ id }: { id: string }) {
	const item = approvalItem(id);
	const close = () => navigate({ view: "home" }, { replace: true });
	return (
		<>
			<Home />
			{item?.approval && (
				<Layer
					title={item.approval.prompt ? "Confirm" : "Approval"}
					hideTitle
					onClose={close}
					className="w-[min(600px,calc(100vw-48px-var(--sal,0px)-var(--sar,0px)))] max-h-[calc(100vh-80px-var(--sat,0px)-var(--sab,0px))]"
				>
					<div className="overflow-y-auto min-h-0 px-4 pt-11 pb-4 !m-0 prompt-inline">
						<Suspense fallback={<div className="d-approval-loading" />}>
							<ApprovalCard item={item} mobile={false} inline />
						</Suspense>
					</div>
				</Layer>
			)}
		</>
	);
}

export const PromptDialog = observer(PromptDialogImpl);
