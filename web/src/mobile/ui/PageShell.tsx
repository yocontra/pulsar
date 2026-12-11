import type { ReactNode } from "react";
import type { Route } from "../../lib/router.ts";
import { BackButton } from "../BackButton.tsx";
import {
	IonButtons,
	IonContent,
	IonHeader,
	IonTitle,
	IonToolbar,
} from "../ionic.ts";
import { isMaterial } from "../platform.ts";

export interface PageShellProps {
	title: string;
	subtitle?: string;
	route?: Route;
	start?: ReactNode;
	end?: ReactNode;
	below?: ReactNode;
	large?: boolean;
	scrollY?: boolean;
	className?: string;
	footer?: ReactNode;
	testId?: string;
	children: ReactNode;
}

export function PageShell({
	title,
	subtitle,
	route,
	start,
	end,
	below,
	large = true,
	scrollY = true,
	className,
	footer,
	testId,
	children,
}: PageShellProps) {
	const condense = large && !isMaterial;
	return (
		<>
			<IonHeader className="p-bar">
				<IonToolbar>
					{(route || start) && (
						<IonButtons slot="start">
							{route && <BackButton route={route} />}
							{start}
						</IonButtons>
					)}
					<IonTitle>
						{subtitle ? (
							<span className="p-nav-title">
								<h1>{title}</h1>
								<span className="p-nav-sub">{subtitle}</span>
							</span>
						) : (
							title
						)}
					</IonTitle>
					{end && <IonButtons slot="end">{end}</IonButtons>}
				</IonToolbar>
			</IonHeader>
			<IonContent
				fullscreen
				scrollY={scrollY}
				className={className ? `p-page ${className}` : "p-page"}
				data-testid={testId}
			>
				{condense && (
					<IonHeader collapse="condense">
						<IonToolbar>
							<IonTitle size="large">{title}</IonTitle>
						</IonToolbar>
						{below && <IonToolbar className="p-bar-below">{below}</IonToolbar>}
					</IonHeader>
				)}
				{!condense && below && <div className="p-bar-below">{below}</div>}
				{children}
			</IonContent>
			{footer}
		</>
	);
}

export type TabShellProps = Omit<PageShellProps, "route">;

export function TabShell({
	title,
	start,
	end,
	below,
	scrollY = true,
	className,
	footer,
	testId,
	children,
}: TabShellProps) {
	const row = !!(below || start || end);
	const cls = ["p-page", "p-tab-root", row ? "" : "p-tab-bare", className]
		.filter(Boolean)
		.join(" ");
	return (
		<>
			{row && (
				<IonHeader className="p-bar p-tab-bar">
					<IonToolbar>
						<div className="p-tab-row">
							{start}
							<div className="p-tab-row-main">{below}</div>
							{end && <IonButtons className="p-tab-row-end">{end}</IonButtons>}
						</div>
					</IonToolbar>
				</IonHeader>
			)}
			<IonContent
				fullscreen
				scrollY={scrollY}
				className={cls}
				data-testid={testId}
			>
				{!row && (
					<div slot="fixed" aria-hidden="true" className="p-sat-scrim" />
				)}
				<h1 className="p-tab-title">{title}</h1>
				{children}
			</IonContent>
			{footer}
		</>
	);
}
