import { ShieldAlertIcon, ShieldCheckIcon } from "lucide-react";
import { proveHuman, proven } from "../api/prove-state.ts";
import { observer } from "../base/signals.ts";
import { stamp } from "../lib/format.ts";
import { hello } from "../lib/store.ts";

/** The name of the passkey check, on the dialog and on the controls that open it. */
export const PROVE_TITLE = "Confirm it's you";

export function proveStatus(): {
	ok: boolean;
	text: string;
	/** Short state for a visible label: "Confirmed until 3:40 PM". */
	short: string;
} {
	const h = hello.value;
	const session = h?.session;
	const name = h?.you?.name ?? h?.you?.login ?? "you";
	if (!proven.value && !session)
		return { ok: false, text: "Not confirmed", short: PROVE_TITLE };
	const until = session ? `until ${stamp(session.expiresAt)}` : "";
	return {
		ok: true,
		text: `Confirmed as ${name} · this device${until ? ` · ${until}` : ""}`,
		short: until ? `Confirmed ${until}` : "Confirmed",
	};
}

function DesktopItemImpl() {
	const s = proveStatus();
	return (
		<button
			type="button"
			className={`ds-btn is-ghost is-sm prove-nav${s.ok ? " ok" : ""}`}
			title={s.text}
			aria-label={`${PROVE_TITLE}: ${s.text}`}
			onClick={() => void proveHuman("manual")}
		>
			{s.ok ? (
				<ShieldCheckIcon aria-hidden="true" />
			) : (
				<ShieldAlertIcon aria-hidden="true" />
			)}
			<span className="prove-nav-label">{s.short}</span>
		</button>
	);
}
export const ProveNavItem = observer(DesktopItemImpl);
