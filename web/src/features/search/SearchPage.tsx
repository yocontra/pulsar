import { Searchbar } from "konsta/react";
import { CircleXIcon, MessageSquareTextIcon } from "lucide-react";
import { useEffect, useState } from "react";
import { observer } from "../../base/signals.ts";
import type { PageProps } from "../../lib/registry.tsx";
import { navigate } from "../../lib/router.ts";
import { can, recent } from "../../lib/store.ts";
import { AgentRowView } from "../../mobile-ui/agent-rows.tsx";
import { GroupedList, ListItem } from "../../mobile-ui/GroupedList.tsx";
import { PageShell } from "../../mobile-ui/PageShell.tsx";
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

function RecentConversations() {
	const rows = [...recent.value]
		.sort((a, b) => b.lastSeen - a.lastSeen)
		.slice(0, 5);
	if (!rows.length) return null;
	return (
		<GroupedList title="Recent conversations" className="msr-recent">
			{rows.map((a) => (
				<ListItem
					key={a.id}
					link
					linkComponent="button"
					innerClassName="min-w-0"
					titleWrapClassName="min-w-0 [&>div:first-child]:w-full [&>div:first-child]:min-w-0"
					title={<AgentRowView a={a} withPlace />}
					onClick={() => navigate({ view: "agent", id: a.id })}
				/>
			))}
		</GroupedList>
	);
}

export default observer(function SearchPage({ params }: PageProps) {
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
					<div className="p-search-field">
						<Searchbar
							inputId="p-search-q"
							placeholder="Search conversations"
							value={q}
							onInput={(e: React.FormEvent<HTMLInputElement>) =>
								changeQuery(e.currentTarget.value)
							}
							clearButton={false}
						/>
						{q && (
							<button
								type="button"
								className="p-search-clear"
								aria-label="Clear search"
								onPointerDown={(e) => e.preventDefault()}
								onClick={() => {
									changeQuery("");
									document.getElementById("p-search-q")?.focus();
								}}
							>
								<CircleXIcon aria-hidden="true" size={18} />
							</button>
						)}
					</div>
				</div>
			}
		>
			{current && (
				<>
					<SessionMatches query={query} />
					<SavedSessions query={query} />
				</>
			)}
			{!q.trim() && !off && <RecentConversations />}
			{result.kind === "idle" &&
				(off || !!q.trim() || !recent.value.length) && (
					<div className="p-empty msr-empty">
						<MessageSquareTextIcon />
						<h3>Search messages</h3>
						<p>
							{off
								? "Message search is off on this machine."
								: "Enter at least three characters to search messages."}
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
});
