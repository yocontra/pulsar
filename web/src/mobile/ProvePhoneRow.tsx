import { ShieldAlertIcon, ShieldCheckIcon } from "lucide-react";
import { observer } from "../lib/signals.ts";
import { LinkRow, RowIcon } from "../mobile-ui/rows.tsx";
import { PROVE_TITLE, proveStatus } from "../prove/ProveNav.tsx";
import { proveHuman } from "../prove/state.ts";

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
