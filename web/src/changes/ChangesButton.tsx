/** The phone agent page's "Changes (N)" button: opens the changes page. */
import { FileDiffIcon } from "lucide-react";
import { navigate } from "../lib/router.ts";
import { IonButton } from "../mobile/ionic.ts";
import { canOpenChanges, useChangesPeek } from "./data.ts";

export function ChangesButton({ id }: { id: string }) {
	const peek = useChangesPeek(id).data;
	if (!canOpenChanges(peek)) return null;
	const n = peek?.available ? peek.total : 0;
	return (
		<IonButton
			className="p-changes-btn relative"
			aria-label={n ? `Changes (${n})` : "Changes"}
			onClick={() => navigate({ view: "changes", id })}
		>
			<FileDiffIcon aria-hidden="true" />
			{n > 0 && (
				<span className="absolute -top-[5px] left-[calc(50%+2px)] min-w-4 h-4 px-1 rounded-lg bg-(--ds-needs-badge) text-(--ds-on-needs) text-[10.5px] font-semibold leading-4 text-center ds-num shadow-[0_0_0_1.5px_var(--ds-surface)]">
					{n}
				</span>
			)}
		</IonButton>
	);
}
