/**
 * Full-screen states: can't reach the pool (offline, daemon down, wrong
 * account, error) and the first run (no agents yet). They show instead of
 * the navigation stack and tab bar: an IonContent scroller with the state
 * hero (app.css .st, shared with the boot screen) and Konsta inside.
 */

import { Button } from "konsta/react";
import { MonitorIcon, TerminalIcon } from "lucide-react";
import type { ReactNode } from "react";
import { useState } from "react";
import type { FailureKind } from "../api/client.ts";
import { copyText } from "../lib/clipboard.ts";
import { offlineCopy } from "../lib/reach.ts";
import { navigate } from "../lib/router.ts";
import { observer } from "../lib/signals.ts";
import {
	FAILURE_COPY,
	FAILURE_ICONS,
	FIRST_RUN_STEPS,
} from "../lib/status-copy.ts";
import { failure, hello, lastKnown, retry } from "../lib/store.ts";
import { IonContent } from "./ionic.ts";
import { linkWord } from "./rows.tsx";
import { GroupedList, ListItem } from "./ui/GroupedList.tsx";
import { LinkRow, RowIcon, ValueRow } from "./ui/rows.tsx";

function FailureMore({ kind }: { kind: FailureKind }) {
	const entry = FAILURE_COPY[kind];
	if (entry.bullets)
		return (
			<ul>
				{entry.bullets.map((b) => (
					<li key={b}>{b}</li>
				))}
			</ul>
		);
	if (entry.command)
		return (
			<>
				<p>On that machine, run:</p>
				<pre>{entry.command}</pre>
			</>
		);
	return entry.note ? <p>{entry.note}</p> : null;
}

const Failure = observer(function Failure() {
	const f = failure.value;
	const [busy, setBusy] = useState(false);
	if (!f) return null;
	const c =
		f.kind === "offline"
			? { ...FAILURE_COPY.offline, ...offlineCopy(true) }
			: FAILURE_COPY[f.kind];
	const Icon = FAILURE_ICONS[f.kind];
	const known = lastKnown();
	const detail = f.kind === "http" ? f.detail : undefined;
	return (
		<IonContent className="p-status" data-failure={f.kind}>
			<div className="p-status-hero st" role="alert">
				<span className="st-mark" aria-hidden="true">
					<img src="/icon.svg" alt="" width={76} height={76} />
					<span className={`st-badge k-${f.kind}`}>
						<Icon />
					</span>
				</span>
				<h1 className="st-title">{c.title}</h1>
				<p className="st-text">{c.body}</p>
				<Button
					large
					rounded
					className="p-status-btn"
					disabled={busy}
					onClick={async () => {
						setBusy(true);
						await retry();
						setBusy(false);
					}}
				>
					{busy ? "Trying Again…" : "Try Again"}
				</Button>
				{(f.kind !== "http" || detail) && (
					<details className="st-more">
						<summary>{c.moreLabel}</summary>
						<div className="p-status-more">
							<FailureMore kind={f.kind} />
							{detail && <p className="st-code">{detail}</p>}
						</div>
					</details>
				)}
			</div>
			{known.length > 0 && (
				<GroupedList title="Last Known Machines">
					{known.slice(0, 12).map((n) => (
						<ValueRow
							key={n.id}
							icon={
								<RowIcon tone="gray">
									<MonitorIcon />
								</RowIcon>
							}
							title={n.label}
							after={linkWord(n.link) ?? "Unreachable"}
						/>
					))}
				</GroupedList>
			)}
		</IonContent>
	);
});

function Step({ n, children }: { n: number; children: ReactNode }) {
	return (
		<ListItem
			media={
				<span className="p-step" aria-hidden="true">
					{n}
				</span>
			}
			title={<span className="p-step-text">{children}</span>}
		/>
	);
}

const FirstRun = observer(function FirstRun() {
	const h = hello.value;
	return (
		<IonContent className="p-status">
			<div className="p-status-hero">
				<img className="p-status-app" src="/icon.svg" alt="" />
				<h1>Welcome to Pulsar</h1>
				<p>
					{h ? (
						<>
							Pulsar is running on <strong>{h.machine}</strong>. Your agents
							show up here as soon as they start.
						</>
					) : (
						"Your agents show up here as soon as they start."
					)}
				</p>
			</div>
			<GroupedList>
				{h?.features.includes("launch") && (
					<LinkRow
						title="New agent"
						onClick={() => navigate({ view: "page", name: "new" })}
					/>
				)}
				<LinkRow
					title="Search sessions"
					onClick={() => navigate({ view: "page", name: "search" })}
				/>
				<LinkRow
					title="Copy setup command"
					onClick={() =>
						void copyText("npx pulsar setup", "Copied setup command")
					}
				/>
				<LinkRow
					title="Settings"
					onClick={() => navigate({ view: "settings" })}
				/>
			</GroupedList>
			<GroupedList title="Get Started">
				{FIRST_RUN_STEPS.map((s) => (
					<Step key={s.n} n={s.n}>
						{"code" in s ? (
							<>
								{s.bodyPrefix}
								<code>{s.code}</code>
								{s.bodySuffix}
							</>
						) : (
							s.body
						)}
					</Step>
				))}
			</GroupedList>
			<p className="p-status-foot">
				<TerminalIcon aria-hidden="true" /> Pulsar checks for new agents
				automatically.
			</p>
		</IonContent>
	);
});

function StatusScreensImpl({ kind }: { kind: "failure" | "first-run" }) {
	return kind === "failure" ? <Failure /> : <FirstRun />;
}

export default observer(StatusScreensImpl);
