import { type ConfirmRequest, confirmRequest } from "../../lib/confirm.ts";
import { lazy } from "../../lib/lazy.tsx";
import { observer } from "../../lib/signals.ts";

const Dialog = lazy<{ req: ConfirmRequest }>(
	() => import("./confirm-dialog.tsx"),
	() => <></>,
	{ layer: true },
);

function ConfirmHostImpl() {
	const req = confirmRequest.value;
	return req ? <Dialog key={req.id} req={req} /> : null;
}

/** Desktop host for `confirmAction`. The phone uses `ActionsHost`. */
export const ConfirmHost = observer(ConfirmHostImpl);
