/**
 * Lazy: a JSON value as a collapsible tree. Objects and arrays below the
 * first level start folded; long arrays show their first items. Every value
 * is a text node.
 */
import { useState } from "react";

const MAX_ITEMS = 50;

function Scalar({ value }: { value: unknown }) {
	if (value === null)
		return (
			<span className="ds-json-null text-[var(--ds-syn-punct)]">null</span>
		);
	if (typeof value === "string")
		return (
			<span className="ds-json-str text-[var(--ds-syn-string)]">"{value}"</span>
		);
	if (typeof value === "number")
		return (
			<span className="ds-json-num text-[var(--ds-syn-number)]">
				{String(value)}
			</span>
		);
	if (typeof value === "boolean")
		return (
			<span className="ds-json-bool text-[var(--ds-syn-keyword)]">
				{String(value)}
			</span>
		);
	return <span>{String(value)}</span>;
}

const ROW =
	"ds-json-row whitespace-pre-wrap [overflow-wrap:anywhere] max-w-[var(--ds-code-measure)]";

function Node({
	name,
	value,
	depth,
}: {
	name?: string;
	value: unknown;
	depth: number;
}) {
	// Before any early return: a hook must run on every render of a node.
	const [all, setAll] = useState(false);
	const label =
		name !== undefined ? (
			<span className="ds-json-key text-[var(--ds-syn-function)]">
				{name}:{" "}
			</span>
		) : null;
	if (value === null || typeof value !== "object")
		return (
			<div className={ROW}>
				{label}
				<Scalar value={value} />
			</div>
		);
	const isArray = Array.isArray(value);
	const entries: [string, unknown][] = isArray
		? (value as unknown[]).map((v, i) => [String(i), v])
		: Object.entries(value as Record<string, unknown>);
	const shown = all ? entries : entries.slice(0, MAX_ITEMS);
	const count = isArray
		? `${entries.length} ${entries.length === 1 ? "item" : "items"}`
		: `${entries.length} ${entries.length === 1 ? "key" : "keys"}`;
	if (entries.length === 0)
		return (
			<div className={ROW}>
				{label}
				<span className="ds-json-punct text-[var(--ds-syn-punct)]">
					{isArray ? "[]" : "{}"}
				</span>
			</div>
		);
	return (
		<details className="ds-json-node group" open={depth < 1}>
			<summary
				className={`${ROW} list-none cursor-pointer rounded [&::-webkit-details-marker]:hidden before:content-['▸'] before:inline-block before:w-[1.1em] before:text-[var(--ds-text-4)] before:transition-transform before:duration-[var(--ds-dur-fast)] group-open:before:rotate-90 ds-focus-ring`}
			>
				{label}
				<span className="ds-json-punct text-[var(--ds-syn-punct)]">
					{isArray ? "[" : "{"}
				</span>
				<span className="ml-1.5 text-[var(--ds-text-3)] font-sans text-[length:var(--ds-text-footnote)]">
					{count}
				</span>
			</summary>
			<div className="pl-[1.1em] ml-[0.35em] border-l border-[var(--ds-border)] [&>.ds-json-row]:pl-[1.1em]">
				{shown.map(([k, v]) => (
					<Node
						key={k}
						name={isArray ? undefined : k}
						value={v}
						depth={depth + 1}
					/>
				))}
				{entries.length > shown.length && (
					<button
						type="button"
						className="mt-0.5 ml-[1.1em] p-0 border-0 bg-transparent text-[var(--ds-link)] font-inherit cursor-pointer"
						onClick={() => setAll(true)}
					>
						Show {entries.length - shown.length} more
					</button>
				)}
			</div>
		</details>
	);
}

export default function JsonView({ value }: { value: unknown }) {
	return (
		<div className="ds-json mono px-3 py-2 overflow-x-auto font-mono text-[calc(var(--ds-text-code)-0.5px)] leading-[var(--ds-text-code-lh)] text-[var(--ds-syn-fg)]">
			<Node value={value} depth={0} />
		</div>
	);
}
