import { SearchIcon, XIcon } from "lucide-react";
import { useState } from "react";
import "./list-filter.css";

export function FilterSkeleton() {
	return (
		<div className="list-filter" aria-hidden="true">
			<input disabled placeholder=" " tabIndex={-1} />
		</div>
	);
}
export function useListFilter<T>(
	items: readonly T[],
	label: string,
	describe: (item: T) => string,
) {
	const [query, setQuery] = useState("");
	const term = query.trim().toLowerCase();
	const matches = term
		? items.filter((item) => describe(item).toLowerCase().includes(term))
		: items;
	const field = items.length > 0 && (
		<div className="list-filter">
			<SearchIcon aria-hidden="true" />
			<input
				type="search"
				placeholder={label}
				aria-label={label}
				value={query}
				onChange={(e) => setQuery(e.target.value)}
				onKeyDown={(e) => {
					if (e.key !== "Escape" || !query) return;
					e.stopPropagation();
					setQuery("");
				}}
			/>
			<span role="status">
				{term
					? `${matches.length} of ${items.length} shown`
					: `${items.length} ${items.length === 1 ? "item" : "items"}`}
			</span>
			{query && (
				<button
					type="button"
					className="list-filter-clear"
					aria-label="Clear filter"
					title="Clear filter"
					onClick={() => setQuery("")}
				>
					<XIcon aria-hidden="true" />
				</button>
			)}
		</div>
	);
	return { field, matches, term, clear: () => setQuery("") };
}
