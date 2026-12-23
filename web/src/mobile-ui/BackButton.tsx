import { ArrowLeftIcon, ChevronLeftIcon } from "lucide-react";
import { observer } from "../base/signals.ts";
import { back, hrefFor, type Route, stack } from "../lib/router.ts";
import { IonButton } from "./ionic.ts";
import { isMaterial } from "./platform.ts";
import { pagesOf } from "./stack-pages.ts";
import { backTitle } from "./titles.ts";
import "./text-size.ts";

function BackButtonImpl({
	route,
	compact = false,
}: {
	route: Route;
	compact?: boolean;
}) {
	const first = pagesOf(stack.value)[0];
	if (first && hrefFor(first) === hrefFor(route)) return null;
	if (isMaterial)
		return (
			<IonButton
				className="p-back is-md"
				aria-label="Back"
				onClick={() => back()}
			>
				<ArrowLeftIcon aria-hidden="true" />
			</IonButton>
		);
	const title = backTitle(route);
	return (
		<IonButton
			className={compact ? "p-back is-compact" : "p-back"}
			aria-label={compact && title ? `Back to ${title}` : "Back"}
			onClick={() => back()}
		>
			<ChevronLeftIcon aria-hidden="true" />
			{!compact && <span>{title}</span>}
		</IonButton>
	);
}

export const BackButton = observer(BackButtonImpl);
