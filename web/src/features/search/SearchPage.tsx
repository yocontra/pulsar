/**
 * The phone's message search (`#/search`, "See all" from Home's "In
 * messages"): transcript messages that match, across the pool, with the
 * same snippets as Cmd-K on the desktop. Tapping one opens its session at
 * that message, with the find bar on top.
 */
import { Searchbar } from "konsta/react";
import { MessageSquareTextIcon } from "lucide-react";
import { useEffect, useState } from "react";
import type { PageProps } from "../../lib/registry.tsx";
import { can } from "../../lib/store.ts";
import { GroupedList, ListItem } from "../../mobile/ui/GroupedList.tsx";
import { PageShell } from "../../mobile/ui/PageShell.tsx";
import { searchable } from "./api.ts";
import {
	HitRow,
	SavedSessions,
	SearchMessageStatus,
	SearchRetry,
	SessionMatches,
	useMessageSearch,
} from "./results.tsx";
import { SavedCoverage } from "./SavedCoverage.tsx";
import "../../mobile/home.css";

export default function SearchPage({ params }: PageProps) {
	const [q, setQ] = useState(params.q ?? "");
	const [query, setQuery] = useState(q.trim());
	useEffect(() => {
		const t = setTimeout(() => setQuery(q.trim()), 180);
		return () => clearTimeout(t);
	}, [q]);
	const current = query === q.trim();
	const off = !can("search");
	const result = useMessageSearch(q, off);
	const [searchSaved, setSearchSaved] = useState(false);
	const canSearchSaved = !off && can("search-saved") && searchable(q);
	const archive = useMessageSearch(q, !canSearchSaved || !searchSaved, true);
	const changeQuery = (value: string) => {
		setSearchSaved(false);
		setQ(value);
	};
	return (
		<PageShell
			title="Search"
			route={{ view: "page", name: "search" }}
			className="p-search-page"
			below={
				<div role="search" className="p-home-search" data-testid="page-search">
					<label htmlFor="p-search-q" className="sr-only">
						Search conversations and messages
					</label>
					<Searchbar
						inputId="p-search-q"
						placeholder="Search conversations and messages"
						value={q}
						onInput={(e: React.FormEvent<HTMLInputElement>) =>
							changeQuery(e.currentTarget.value)
						}
						onClear={() => changeQuery("")}
					/>
				</div>
			}
		>
			{current && (
				<>
					<SessionMatches query={query} />
					<SavedSessions query={query} />
				</>
			)}
			{result.kind === "idle" && (
				<div className="p-empty msr-empty">
					<MessageSquareTextIcon />
					<h3>Search Messages</h3>
					<p>
						{off
							? "Message search is off on this machine."
							: "Find what you and your agents wrote. Type a word of 3 letters or more."}
					</p>
				</div>
			)}
			{result.kind === "done" && result.res.hits.length > 0 && (
				<GroupedList title="Messages">
					{result.res.hits.map((hit) => (
						<HitRow
							key={`${hit.agentId}#${hit.eventId}`}
							hit={hit}
							res={result.res}
							q={q}
						/>
					))}
				</GroupedList>
			)}
			<SearchMessageStatus result={result} emptyLabel="No matching messages" />
			{canSearchSaved && (
				<GroupedList title="Saved message search">
					{archive.kind === "idle" ? (
						<ListItem
							className="msr-all text-[var(--ds-link)]"
							link
							linkComponent="button"
							title="Search saved messages"
							onClick={() => setSearchSaved(true)}
						/>
					) : archive.kind === "loading" ? (
						<ListItem
							title={<span role="status">Searching saved messages…</span>}
						/>
					) : archive.kind === "error" ? (
						<ListItem
							title={
								<SearchRetry retry={archive.retry}>
									Could not search saved messages.
								</SearchRetry>
							}
						/>
					) : (
						<>
							{archive.res.hits.map((hit) => (
								<HitRow
									key={`${hit.agentId}#${hit.eventId}`}
									hit={hit}
									res={archive.res}
									q={q}
								/>
							))}
							{archive.res.hits.length === 0 && !archive.res.nextCursor && (
								<ListItem
									title={
										<span role="status">
											{archive.res.savedLimited
												? "No matches in searched conversations."
												: "No saved messages match."}
										</span>
									}
								/>
							)}
							{(archive.res.savedCoverage || archive.res.savedLimited) && (
								<ListItem
									title={<SavedCoverage coverage={archive.res.savedCoverage} />}
								/>
							)}
							{archive.res.nextCursor && (
								<ListItem
									className="msr-all text-[var(--ds-link)]"
									link
									linkComponent="button"
									title={
										archive.loadingMore
											? "Searching…"
											: archive.continuationFailed
												? "Retry older saved messages"
												: "Search older saved messages"
									}
									onClick={archive.more}
								/>
							)}
						</>
					)}
				</GroupedList>
			)}
		</PageShell>
	);
}
