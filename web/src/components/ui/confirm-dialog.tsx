import type { ConfirmRequest } from "../../lib/confirm.ts";
import { Layer } from "../desktop/Layer.tsx";

export default function ConfirmDialog({ req }: { req: ConfirmRequest }) {
	return (
		<Layer
			title={req.title}
			hideTitle
			role="alertdialog"
			top
			onClose={() => req.done(false)}
			className="d-confirm ds-confirm"
			initialFocus={() => {}}
		>
			<div className="d-confirm-body">
				<h2>{req.title}</h2>
				{req.body && <p>{req.body}</p>}
			</div>
			<div className="d-pop-foot">
				<button
					type="button"
					className="ds-btn"
					data-testid="confirm-cancel"
					onClick={() => req.done(false)}
				>
					{req.cancelLabel ?? "Cancel"}
				</button>
				<button
					type="button"
					className={`ds-btn ${req.destructive ? "is-danger-fill" : "is-primary"}`}
					data-testid="confirm-ok"
					onClick={() => req.done(true)}
				>
					{req.confirmLabel}
				</button>
			</div>
		</Layer>
	);
}
