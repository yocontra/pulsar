import { FileDiffIcon } from "lucide-react";
import { navigate } from "../lib/router.ts";
import { IonButton } from "../mobile-ui/ionic.ts";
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
				<span className="relative -top-1 -ml-1 shrink-0 min-w-[1.5em] h-[1.5em] px-[0.35em] rounded-full bg-(--ds-surface-3) text-(--ds-text-2) text-[length:var(--ds-text-caption)] font-semibold leading-[1.5em] text-center ds-num shadow-[0_0_0_1.5px_var(--ds-surface)]">
					{n > 99 ? "99+" : n}
				</span>
			)}
		</IonButton>
	);
}
