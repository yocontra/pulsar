import { ShieldAlertIcon, ShieldCheckIcon } from "lucide-react";
import { proveHuman } from "../api/prove-state.ts";
import { observer } from "../base/signals.ts";
import { LinkRow, RowIcon } from "../mobile-ui/rows.tsx";
import { PROVE_TITLE, proveStatus } from "../prove/ProveNav.tsx";

function PhoneRowImpl() {
	const s = proveStatus();
	return (
		<LinkRow
			icon={
				<RowIcon tone={s.ok ? "green" : "gray"}>
					{s.ok ? <ShieldCheckIcon /> : <ShieldAlertIcon />}
				</RowIcon>
			}
			title={PROVE_TITLE}
			after={s.ok ? "Confirmed" : "Not confirmed"}
			label={`${PROVE_TITLE}: ${s.text}`}
			onClick={() => void proveHuman("manual")}
			setting="prove-human"
		/>
	);
}
export const ProvePhoneRow = observer(PhoneRowImpl);
