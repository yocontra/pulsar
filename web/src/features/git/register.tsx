import type { AgentRow } from "../../api/types.ts";
import { lazy } from "../../lib/lazy.tsx";
import { registerSlot } from "../../lib/registry.tsx";

type Props = { agent: AgentRow; mobile: boolean };
const none = () => <></>;
const Desktop = lazy<Props>(() => import("./GitDesktop.tsx"), none);
const Phone = lazy<Props>(() => import("./GitPhone.tsx"), none);

const Stats = lazy<Props>(() => import("./GitStats.tsx"), none);

// Two entries: the desktop header puts "git.stats" (diff totals, pull request)
// in its Details panel and keeps "git" (the action button) in the row. The
// phone shows both in its own Git sheet.
registerSlot("session.header", {
	id: "git.stats",
	only: "desktop",
	component: (p: Props) => (p.mobile ? null : <Stats {...p} />),
});
registerSlot("session.header", {
	id: "git",
	component: (p: Props) => (p.mobile ? <Phone {...p} /> : <Desktop {...p} />),
});
