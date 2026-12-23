import type { LazyIonic } from "../mobile-ui/lazyIonic.ts";

export type SwipeOpt = { label: string; color: string; run: () => void };

/** Swipe actions for one `IonItem` row. Only `end` can run on a full swipe. */
export function Swipe({
	lz,
	start,
	end,
	onFull,
	children,
}: {
	lz: LazyIonic | null;
	start?: SwipeOpt[];
	end?: SwipeOpt[];
	onFull?: () => void;
	children: React.ReactNode;
}) {
	if (!lz || (!start?.length && !end?.length)) return <>{children}</>;
	const close = (e: React.SyntheticEvent) =>
		void (
			e.currentTarget.closest(
				"ion-item-sliding",
			) as HTMLIonItemSlidingElement | null
		)?.close();
	const opts = (
		side: "start" | "end",
		list: SwipeOpt[] | undefined,
		expand?: () => void,
	) =>
		list?.length ? (
			<lz.IonItemOptions
				side={side}
				onIonSwipe={expand ? () => expand() : undefined}
			>
				{list.map((o, i) => (
					<lz.IonItemOption
						key={o.label}
						color={o.color}
						expandable={!!expand && i === 0}
						onClick={(e: React.MouseEvent) => {
							close(e);
							o.run();
						}}
					>
						{o.label}
					</lz.IonItemOption>
				))}
			</lz.IonItemOptions>
		) : null;
	return (
		<lz.IonItemSliding>
			{children}
			{opts("start", start)}
			{opts("end", end, onFull)}
		</lz.IonItemSliding>
	);
}

/** Pull to refresh for a tab root: a direct child of the page's content. */
export function Refresher({
	lz,
	onRefresh,
}: {
	lz: LazyIonic | null;
	onRefresh: () => Promise<unknown>;
}) {
	if (!lz) return null;
	return (
		<lz.IonRefresher
			slot="fixed"
			data-testid="pull-refresh"
			onIonRefresh={(e: CustomEvent) => {
				const el = e.target as HTMLIonRefresherElement;
				void onRefresh()
					.catch(() => {})
					.finally(() => void el.complete());
			}}
		>
			<lz.IonRefresherContent />
		</lz.IonRefresher>
	);
}
