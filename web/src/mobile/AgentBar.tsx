import type { ReactNode } from "react";
import type { Route } from "../lib/router.ts";
import { BackButton } from "../mobile-ui/BackButton.tsx";
import {
	IonButtons,
	IonHeader,
	IonTitle,
	IonToolbar,
} from "../mobile-ui/ionic.ts";
import "./agent.css";

export function AgentBar({
	route,
	name,
	mark,
	sub,
	end,
	below,
	compactBack = true,
	className,
}: {
	route: Route;
	name: string;
	mark?: ReactNode;
	sub?: ReactNode;
	end?: ReactNode;
	below?: ReactNode;
	compactBack?: boolean;
	className?: string;
}) {
	return (
		<IonHeader
			className={`p-bar p-agent-header${className ? ` ${className}` : ""}`}
			data-testid="agent-bar"
		>
			<IonToolbar>
				<IonButtons slot="start">
					<BackButton route={route} compact={compactBack} />
				</IonButtons>
				<IonTitle>
					<span className="p-nav-title">
						<h1>
							{mark}
							{name}
						</h1>
						{sub && <span className="p-nav-sub">{sub}</span>}
					</span>
				</IonTitle>
				{end && (
					<IonButtons slot="end">
						<div className="p-agent-actions" data-testid="agent-actions">
							{end}
						</div>
					</IonButtons>
				)}
			</IonToolbar>
			{below}
		</IonHeader>
	);
}
