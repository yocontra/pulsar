import { useId, useRef, useState } from "react";
import { harnessKey } from "../ds/index.ts";
import { chartTicks, niceMax, type Series } from "./model.ts";

const W = 600;
const H = 224;
const PAD_TOP = 8;

export function seriesColor(key: string): string {
	const k = harnessKey(key);
	return k === "other"
		? "var(--ds-text-3)"
		: `var(--ds-h-${k}-fg, var(--ds-text-3))`;
}

export function UsageChart({
	buckets,
	series,
	label,
	format,
	axisFormat = format,
	bucketLabel,
	name,
	color = seriesColor,
}: {
	buckets: number[];
	series: Series[];
	label: string;
	format: (n: number) => string;
	/** Text of a y-axis tick; `top` is the top value of the scale. */
	axisFormat?: (n: number, top: number) => string;
	bucketLabel: (t: number) => string;
	name: (key: string) => string;
	color?: (key: string) => string;
}) {
	const ref = useRef<HTMLDivElement>(null);
	const gradId = useId();
	const [hover, setHover] = useState<number | null>(null);
	const n = buckets.length;
	const max = Math.max(0, ...series.flatMap((s) => s.points));
	const top = niceMax(max);
	const x = (i: number) => (n <= 1 ? W / 2 : (i / (n - 1)) * W);
	const y = (v: number) => H - (top > 0 ? (v / top) * (H - PAD_TOP) : 0);
	// The grid lines and the labels come from this one list.
	const ticks = chartTicks(top, axisFormat, PAD_TOP / H);
	const widest = ticks.reduce(
		(a, t) => (t.label.length > a.length ? t.label : a),
		"",
	);
	const line = (pts: number[]) =>
		pts
			.map((v, i) => `${i ? "L" : "M"}${x(i).toFixed(1)},${y(v).toFixed(1)}`)
			.join("");
	const area = (pts: number[]) =>
		`${line(pts)}L${x(n - 1).toFixed(1)},${H}L${x(0).toFixed(1)},${H}Z`;
	const pick = (clientX: number) => {
		const el = ref.current;
		if (!el || n === 0) return;
		const r = el.getBoundingClientRect();
		const f = Math.min(1, Math.max(0, (clientX - r.left) / r.width));
		setHover(Math.round(f * (n - 1)));
	};
	const labelEvery = Math.max(1, Math.ceil(n / 6));
	return (
		<figure className="usage-chart" aria-label={label}>
			<div className="usage-chart-y" aria-hidden="true">
				<span className="usage-chart-y-size">{widest}</span>
				{ticks.map((t) => (
					<span
						key={t.value}
						className="usage-tick"
						style={{ top: `${t.pos * 100}%` }}
					>
						{t.label}
					</span>
				))}
			</div>
			<div
				ref={ref}
				className="usage-chart-plot"
				onPointerMove={(e) => pick(e.clientX)}
				onPointerDown={(e) => pick(e.clientX)}
				onPointerLeave={() => setHover(null)}
			>
				<svg
					viewBox={`0 0 ${W} ${H}`}
					preserveAspectRatio="none"
					role="img"
					aria-label={label}
				>
					<defs>
						{series.map((s, i) => (
							<linearGradient
								key={s.key}
								id={`${gradId}-${i}`}
								x1="0"
								y1="0"
								x2="0"
								y2="1"
								style={{ color: color(s.key) }}
							>
								<stop offset="0%" stopColor="currentColor" stopOpacity={0.22} />
								<stop
									offset="100%"
									stopColor="currentColor"
									stopOpacity={0.01}
								/>
							</linearGradient>
						))}
					</defs>
					{ticks.map((t) => (
						<line
							key={t.value}
							className="usage-grid"
							x1={0}
							x2={W}
							y1={t.pos * H}
							y2={t.pos * H}
						/>
					))}
					{series.map((s, i) => (
						<g key={s.key} style={{ color: color(s.key) }}>
							<path
								className="usage-area usage-area-grad"
								d={area(s.points)}
								fill={`url(#${gradId}-${i})`}
							/>
							<path className="usage-line" d={line(s.points)} />
						</g>
					))}
					{hover !== null && (
						<line
							className="usage-cursor"
							x1={x(hover)}
							x2={x(hover)}
							y1={0}
							y2={H}
						/>
					)}
				</svg>
				{hover !== null && (
					<div
						className="usage-tip"
						role="status"
						data-side={hover > (n - 1) / 2 ? "left" : "right"}
						style={{ left: `${n <= 1 ? 50 : (hover / (n - 1)) * 100}%` }}
					>
						<div className="usage-tip-title">
							{bucketLabel(buckets[hover]!)}
						</div>
						{series.map((s) => (
							<div key={s.key} className="usage-tip-row">
								<span
									className="h-2 w-2 flex-none rounded-full"
									style={{ background: color(s.key) }}
								/>
								<span>{name(s.key)}</span>
								<span className="ds-num">{format(s.points[hover] ?? 0)}</span>
							</div>
						))}
					</div>
				)}
			</div>
			<div className="usage-chart-x" aria-hidden="true">
				{buckets.map((t, i) =>
					i % labelEvery === 0 ? (
						<span
							key={t}
							className={
								n > 1 && i === 0
									? "is-first"
									: n > 1 && i === n - 1
										? "is-last"
										: undefined
							}
							style={{ left: `${n <= 1 ? 50 : (i / (n - 1)) * 100}%` }}
						>
							{bucketLabel(t)}
						</span>
					) : null,
				)}
			</div>
		</figure>
	);
}

/** The color key of a chart with more than one line. */
export function UsageLegend({
	keys,
	name,
	color = seriesColor,
}: {
	keys: string[];
	name: (key: string) => string;
	color?: (key: string) => string;
}) {
	if (keys.length < 2) return null;
	return (
		<ul className="usage-chart-legend" aria-label="Chart lines">
			{keys.map((k) => (
				<li key={k}>
					<span
						className="usage-chart-key"
						style={{ background: color(k) }}
						aria-hidden="true"
					/>
					{name(k)}
				</li>
			))}
		</ul>
	);
}
