import { ArrowLeftIcon } from "lucide-react";
import type { ReactNode, Ref } from "react";
import { createPortal } from "react-dom";
import { CloseX } from "../../components/CloseX.tsx";
import { useEscapeDismiss } from "../../lib/use-dismiss.ts";
import { useMedia } from "../../lib/use-media.ts";
import { IonContent } from "../ionic.ts";
import { useIonicLazy } from "../lazyIonic.ts";
import { isMaterial } from "../platform.ts";

const SHORT_SCREEN = "(max-height: 500px)";
const SHORT_DETENT = 0.85;

type CanDismiss =
	| boolean
	| ((data?: unknown, role?: string) => Promise<boolean>);

export function SheetShell({
	open,
	onClose,
	onClosed,
	title,
	label,
	detents = [0, 0.6, 1],
	initial = 0.6,
	head = true,
	card = false,
	canDismiss,
	start,
	onBack,
	end,
	footer,
	toolbar,
	scrollBody = false,
	grabber = detents.filter((d) => d > 0).length > 1,
	className,
	modalRef,
	testId,
	children,
}: {
	open: boolean;
	onClose: () => void;
	onClosed?: () => void;
	title: ReactNode;
	label?: string;
	detents?: number[];
	initial?: number;
	head?: boolean;
	card?: boolean;
	canDismiss?: CanDismiss;
	start?: ReactNode;
	onBack?: () => void;
	end?: ReactNode;
	footer?: ReactNode;
	toolbar?: ReactNode;
	scrollBody?: boolean;
	grabber?: boolean;
	className?: string;
	modalRef?: Ref<HTMLIonModalElement>;
	testId?: string;
	children: ReactNode;
}) {
	const lz = useIonicLazy();
	const short = useMedia(SHORT_SCREEN);
	useEscapeDismiss(open, onClose);
	if (!lz) return null;
	const initialBreakpoint =
		short && initial < SHORT_DETENT ? SHORT_DETENT : initial;
	const breakpoints =
		initialBreakpoint !== initial
			? Array.from(
					new Set(detents.map((d) => (d === initial ? initialBreakpoint : d))),
				).sort((a, b) => a - b)
			: detents;
	const present = card
		? {
				presentingElement:
					document.querySelector<HTMLElement>("ion-nav") ?? undefined,
			}
		: {
				breakpoints,
				initialBreakpoint,
				handle: isMaterial || grabber,
				...(scrollBody ? { expandToScroll: false } : {}),
			};
	const back = onBack && (
		<button
			type="button"
			className={isMaterial ? "p-sheet-back is-arrow" : "p-sheet-back"}
			aria-label="Back"
			onClick={onBack}
		>
			{isMaterial ? <ArrowLeftIcon aria-hidden="true" /> : "Back"}
		</button>
	);
	return createPortal(
		<lz.IonModal
			ref={modalRef}
			className={className ? `p-sheet ${className}` : "p-sheet"}
			isOpen={open}
			aria-label={label ?? (typeof title === "string" ? title : undefined)}
			{...present}
			{...(canDismiss === undefined ? {} : { canDismiss })}
			onIonModalDidDismiss={() => {
				onClose();
				onClosed?.();
			}}
			data-testid={testId}
		>
			<IonContent className="p-sheet-content" scrollY={false}>
				<div className="p-sheet-frame">
					{head && (
						<header className="p-sheet-head">
							<span className="p-sheet-start">{back ?? start}</span>
							<h2>{title}</h2>
							<span className="p-sheet-end">
								{end ?? <CloseX onClick={onClose} />}
							</span>
						</header>
					)}
					{toolbar && <div className="p-sheet-toolbar">{toolbar}</div>}
					<div
						className={
							scrollBody
								? "m-sheet-scroll p-sheet-body ion-content-scroll-host"
								: "m-sheet-scroll p-sheet-body"
						}
					>
						{children}
					</div>
					{footer}
				</div>
			</IonContent>
		</lz.IonModal>,
		document.querySelector("ion-app") ?? document.body,
	);
}
