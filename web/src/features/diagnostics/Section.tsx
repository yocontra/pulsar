import { navigate } from "../../lib/router.ts";
import { LeaveButton, SetCard, SetRow } from "../../settings/kit.tsx";

export default function DesktopSection({ close }: { close: () => void }) {
	return (
		<SetCard section="diagnostics">
			<SetRow
				label="Check every machine"
				help="See the problems on each machine and how to fix them, with versions, Tailscale and certificates. Settings closes and the Diagnostics page opens."
			>
				<LeaveButton
					onClick={() => {
						close();
						navigate({ view: "page", name: "diagnostics" });
					}}
				>
					Open Diagnostics
				</LeaveButton>
			</SetRow>
		</SetCard>
	);
}
