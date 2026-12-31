import { XIcon } from "lucide-react";
import { type ReactNode, useEffect, useRef, useState } from "react";
import { api } from "../api/client.ts";
import type { UsagePrice, UsageReport, UsageRow } from "../api/types.ts";
import { apiErrorText, DisabledReason, SectionHeader } from "../ds/index.ts";
import { invalidateUsage } from "./data.ts";
import {
	ACP_UNATTRIBUTED_MODEL,
	addTokens,
	bucketLabel,
	cacheHitRate,
	compact,
	isLocalModel,
	LOCAL_LABEL,
	type Metric,
	modelName,
	money,
	normalizeModel,
	percent,
	priceOf,
	processed,
	series,
	ZERO,
} from "./model.ts";
import { UsageChart } from "./UsageChart.tsx";

export type SheetFrame = (p: {
	title: string;
	onClose: () => void;
	children: ReactNode;
}) => ReactNode;

function Sheet({
	title,
	onClose,
	children,
}: {
	title: string;
	onClose: () => void;
	children: ReactNode;
}) {
	const ref = useRef<HTMLDivElement>(null);
	const close = useRef(onClose);
	useEffect(() => {
		close.current = onClose;
	}, [onClose]);
	useEffect(() => {
		const back = document.activeElement as HTMLElement | null;
		ref.current?.focus();
		const onKey = (e: KeyboardEvent) => {
			if (e.key !== "Escape") return;
			e.stopImmediatePropagation();
			e.preventDefault();
			close.current();
		};
		window.addEventListener("keydown", onKey, true);
		return () => {
			window.removeEventListener("keydown", onKey, true);
			back?.focus?.();
		};
	}, []);
	return (
		<div className="usage-sheet-wrap absolute inset-0 z-10 flex items-start justify-center overflow-y-auto px-4 py-6">
			<button
				type="button"
				className="absolute inset-0 border-0 bg-[var(--ds-overlay)]"
				aria-label="Close"
				tabIndex={-1}
				onClick={onClose}
			/>
			<div
				ref={ref}
				className="usage-sheet ds-card relative w-full max-w-[560px] p-4 shadow-[var(--ds-shadow-lg)] outline-none"
				role="dialog"
				aria-modal="true"
				data-state="open"
				aria-label={title}
				tabIndex={-1}
			>
				<div className="mb-3 flex items-center justify-between gap-2">
					<h2 className="ds-ellipsis m-0 text-[length:var(--ds-text-headline)] font-semibold">
						{title}
					</h2>
					<button
						type="button"
						className="ds-focus-ring inline-grid h-[var(--ds-hit)] w-[var(--ds-hit)] place-items-center rounded-[var(--ds-radius-sm)] border-0 bg-transparent text-[var(--ds-text-2)] cursor-pointer hover:bg-[var(--ds-surface-hover)]"
						aria-label="Close"
						onClick={onClose}
					>
						<XIcon className="size-4" aria-hidden="true" />
					</button>
				</div>
				{children}
			</div>
		</div>
	);
}

type PriceFields = Omit<UsagePrice, "model" | "source">;
const FIELDS: { key: keyof PriceFields; label: string }[] = [
	{ key: "input", label: "Input" },
	{ key: "output", label: "Output" },
	{ key: "cacheRead", label: "Cache read" },
	{ key: "cacheWrite5m", label: "Cache write (5m)" },
	{ key: "cacheWrite1h", label: "Cache write (1h)" },
];

function PriceForm({
	model,
	current,
	harness,
	onSaved,
}: {
	model: string;
	current: UsagePrice | null;
	harness?: string;
	onSaved?: () => void;
}) {
	const fieldsFor = (price: UsagePrice | null) =>
		Object.fromEntries(
			FIELDS.map((f) => [f.key, price ? String(price[f.key]) : ""]),
		) as Record<keyof PriceFields, string>;
	const [v, setV] = useState(() => fieldsFor(current));
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState<string | null>(null);
	const [saved, setSaved] = useState(false);
	const parsed = FIELDS.map((f) => Number(v[f.key]));
	const valid = FIELDS.every(
		(f, i) => v[f.key].trim() !== "" && parsed[i]! >= 0 && parsed[i]! <= 10_000,
	);
	const save = async (price: PriceFields | null) => {
		setBusy(true);
		setError(null);
		setSaved(false);
		try {
			const updated = await api.setUsagePrice(model, price);
			if (price === null)
				setV(fieldsFor(priceOf(model, updated.prices, harness)));
			await invalidateUsage();
			setSaved(true);
			onSaved?.();
		} catch (e) {
			setError(apiErrorText(e, "save the price"));
		} finally {
			setBusy(false);
		}
	};
	return (
		<form
			className="flex flex-col gap-3 py-2"
			aria-label={`Price for ${modelName(model)}`}
			onSubmit={(e) => {
				e.preventDefault();
				if (valid && !busy)
					void save(
						Object.fromEntries(
							FIELDS.map((f, i) => [f.key, parsed[i]!]),
						) as PriceFields,
					);
			}}
		>
			<p className="ds-muted m-0 [overflow-wrap:anywhere]">
				{modelName(model)}: US dollars per million tokens.
			</p>
			<div className="usage-price-grid">
				{FIELDS.map((f) => {
					const bad =
						v[f.key].trim() !== "" &&
						!(Number(v[f.key]) >= 0 && Number(v[f.key]) <= 10_000);
					return (
						<label key={f.key}>
							<span>{f.label}</span>
							<input
								inputMode="decimal"
								value={v[f.key]}
								onChange={(e) => {
									const val = e.currentTarget.value;
									setV((o) => ({ ...o, [f.key]: val }));
								}}
								aria-invalid={bad}
							/>
							{bad && (
								<span className="usage-field-error">Enter 0 to 10000</span>
							)}
						</label>
					);
				})}
			</div>
			<div className="flex min-h-[var(--ds-hit)] min-w-0 flex-wrap items-center gap-3">
				{busy ? (
					<span className="text-[var(--ds-text-2)]" role="status">
						Saving…
					</span>
				) : (
					<DisabledReason
						reason={!valid && "Enter a number from 0 to 10000 in every field."}
					>
						{(describedBy) => (
							<button
								type="submit"
								className="ds-btn is-primary h-[var(--ds-hit)]"
								disabled={!valid}
								aria-describedby={describedBy}
							>
								Set price
							</button>
						)}
					</DisabledReason>
				)}
				{current?.source === "custom" &&
					current.model === normalizeModel(model) &&
					!busy && (
						<button
							type="button"
							className="usage-link"
							onClick={() => void save(null)}
						>
							Use default
						</button>
					)}
				{saved && !busy && (
					<span className="ds-muted" role="status">
						Saved.
					</span>
				)}
			</div>
			{error && (
				<p
					className="m-0 text-[length:var(--ds-text-secondary)] text-[var(--ds-danger-text)]"
					role="alert"
				>
					{error}
				</p>
			)}
		</form>
	);
}

export function ModelSheet({
	report,
	rows,
	model,
	metric,
	onClose,
	frame: Frame = Sheet,
}: {
	report: UsageReport;
	rows: UsageRow[];
	model: string;
	metric: Metric;
	onClose: () => void;
	frame?: SheetFrame;
}) {
	const mine = rows.filter((r) => r.model === model);
	const tokens = mine.reduce(addTokens, ZERO);
	const priced = mine.every((r) => r.cost !== null);
	const cost = mine.reduce((n, r) => n + (r.cost ?? 0), 0);
	const all = processed(tokens);
	const chart = series(report, mine, metric, () => model);
	const harness = mine.every((r) => r.harness === mine[0]?.harness)
		? mine[0]?.harness
		: undefined;
	const price = priced ? priceOf(model, report.prices, harness) : null;
	const local = isLocalModel(model);
	const name = modelName(model);
	return (
		<Frame title={name} onClose={onClose}>
			<dl className="usage-totals usage-model-totals mb-4">
				{(
					[
						[
							priced && !local ? "API estimate" : "Cost",
							local ? LOCAL_LABEL : priced ? money(cost) : "No price",
						],
						[
							"Cache hit rate",
							tokens.inputUnspecified
								? "Unavailable"
								: percent(cacheHitRate(tokens)),
						],
						[
							"Per million tokens",
							priced && all > 0 ? money((cost / all) * 1e6) : "—",
						],
					] as const
				).map(([k, v]) => (
					<div key={k}>
						<dt>{k}</dt>
						<dd className="ds-num">{v}</dd>
					</div>
				))}
			</dl>
			{Boolean(tokens.inputUnspecified) && (
				<p className="ds-muted">
					{compact(tokens.inputUnspecified ?? 0)} input tokens with no complete
					cache breakdown
				</p>
			)}
			{Boolean(tokens.cacheWriteUnspecified) && (
				<p className="ds-muted">
					{compact(tokens.cacheWriteUnspecified ?? 0)} cache write tokens with
					no reported lifetime
				</p>
			)}
			<UsageChart
				buckets={chart.buckets}
				series={chart.series}
				label={`${name} trend`}
				format={metric === "cost" ? money : compact}
				bucketLabel={(b) => bucketLabel(b, report.bucket)}
				name={() => name}
				color={() => "var(--ds-primary)"}
			/>
			<SectionHeader title="Price" as="h3" />
			{model === ACP_UNATTRIBUTED_MODEL ? (
				<p className="ds-muted">
					The provider did not report which model used these tokens.
				</p>
			) : local ? (
				<p className="ds-muted">Local models cost $0.</p>
			) : (
				<PriceForm model={model} current={price} harness={harness} />
			)}
		</Frame>
	);
}

export function PricesSheet({
	report,
	onClose,
	frame: Frame = Sheet,
}: {
	report: UsageReport;
	onClose: () => void;
	frame?: SheetFrame;
}) {
	const [editing, setEditing] = useState<string | null>(null);
	const [adding, setAdding] = useState("");
	const unpriced = [
		...new Set(
			report.rows
				.filter((r) => r.cost === null && r.model !== ACP_UNATTRIBUTED_MODEL)
				.map((r) => r.model),
		),
	].sort();
	return (
		<Frame title="Model prices" onClose={onClose}>
			<p className="ds-muted">
				Prices are in US dollars per million tokens. A price applies on every
				machine and to dated and numbered versions of the model.
			</p>
			{unpriced.length > 0 && (
				<section aria-label="Models with no price">
					<p className="ds-muted m-0">
						No price yet. Choose a model to set one:
					</p>
					<ul className="m-0 flex min-w-0 list-none flex-wrap gap-x-4 p-0">
						{unpriced.map((m) => (
							<li key={m} className="min-w-0">
								<button
									type="button"
									className="usage-link [overflow-wrap:anywhere]"
									title={m}
									onClick={() => setEditing(m)}
								>
									{modelName(m)}
								</button>
							</li>
						))}
					</ul>
				</section>
			)}
			<ul className="m-0 list-none p-0">
				{report.prices.map((p) => (
					<li key={p.model}>
						<button
							type="button"
							className="usage-row ds-focus-ring"
							aria-expanded={editing === p.model}
							onClick={() => setEditing(editing === p.model ? null : p.model)}
						>
							<span className="usage-row-name ds-ellipsis" title={p.model}>
								{modelName(p.model)}
							</span>
							<span className="ds-muted">
								{p.source === "custom" ? "Edited" : "Default"}
							</span>
							<span className="ds-num">
								In ${p.input} · Out ${p.output}
							</span>
						</button>
						{editing === p.model && <PriceForm model={p.model} current={p} />}
					</li>
				))}
			</ul>
			<form
				className="usage-add-price mt-3 flex min-w-0 items-end gap-3"
				onSubmit={(e) => {
					e.preventDefault();
					if (adding.trim()) setEditing(adding.trim());
				}}
			>
				<label className="min-w-0 flex-1">
					<span>Add a model by its name</span>
					<input
						className="min-w-0"
						value={adding}
						placeholder={unpriced[0] ?? "claude-opus-5-6"}
						onChange={(e) => setAdding(e.currentTarget.value)}
					/>
				</label>
				<button type="submit" className="usage-link" disabled={!adding.trim()}>
					Add
				</button>
			</form>
			{editing && !report.prices.some((p) => p.model === editing) && (
				<PriceForm
					key={editing}
					model={editing}
					current={null}
					onSaved={() => setAdding("")}
				/>
			)}
		</Frame>
	);
}
