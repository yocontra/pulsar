import { observer } from "../../base/signals.ts";
import { type ConfirmRequest, confirmRequest } from "../../lib/confirm.ts";
import { lazy } from "../../lib/lazy.tsx";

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
