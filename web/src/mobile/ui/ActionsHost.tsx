import type { ActionsRequest } from "../../lib/actions.ts";
import { actionsRequest } from "../../lib/actions.ts";
import { lazy } from "../../lib/lazy.tsx";
import { observer } from "../../lib/signals.ts";

const Sheet = lazy<{ req: ActionsRequest }>(
	() => import("./ActionsSheet.tsx"),
	() => <></>,
	{ layer: true },
);

function ActionsHostImpl() {
	const req = actionsRequest.value;
	return req ? <Sheet key={req.id} req={req} /> : null;
}

export const ActionsHost = observer(ActionsHostImpl);
