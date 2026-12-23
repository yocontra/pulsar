import { Skeleton, SkeletonGroup, SkeletonText } from "./skeleton.tsx";

const widths = [6, 4, 7, 5, 3, 8] as const;

export function ContentSkeleton({
	label,
	layout = "cards",
	rowClass,
	className,
}: {
	label: string;
	layout?: "cards" | "code" | "messages" | "rows" | "preview";
	rowClass?: string;
	className?: string;
}) {
	const code = layout === "code";
	const rows = layout === "rows";
	const messages = layout === "messages";
	return (
		<SkeletonGroup
			label={label}
			className={`pointer-events-none overflow-hidden ${className ?? ""}`}
		>
			{layout === "preview" ? (
				<Skeleton className="block mx-auto w-3/4 aspect-video rounded-md" />
			) : (
				Array.from({ length: code ? 14 : rows ? 6 : 3 }, (_, i) => {
					const w = widths[i % widths.length]!;
					return (
						<div
							key={i}
							aria-hidden="true"
							className={
								rowClass ??
								(code
									? "flex items-center gap-4 font-mono text-[13px] leading-5 px-4"
									: messages
										? "flex items-start gap-3 p-4"
										: "ds-card p-3 mb-2")
							}
						>
							{(rows || messages || code) && (
								<Skeleton
									className={
										code
											? "w-5 h-2"
											: messages
												? "size-8 rounded-full"
												: "size-[15px] shrink-0"
									}
								/>
							)}
							<div className="min-w-0 flex-1">
								<SkeletonText w={w} />
								{!code && !rows && <SkeletonText w={i % 2 ? 7 : 9} />}
								{messages && <SkeletonText w={4} />}
							</div>
						</div>
					);
				})
			)}
		</SkeletonGroup>
	);
}
