import type { AgentRow } from "../../api/types.ts";
import { observer } from "../../base/signals.ts";
import { issueOf } from "../../lib/issue-link.ts";
import { lazy } from "../../lib/lazy.tsx";
import { registerSlot, type SlotProps } from "../../lib/registry.tsx";

type Props = { agent: AgentRow; mobile: boolean; number: string };
const none = () => <></>;
const Desktop = lazy<Props>(() => import("./IssueDesktop.tsx"), none);
const Phone = lazy<Props>(() => import("./IssuePhone.tsx"), none);

registerSlot("session.header", {
	id: "issue",
	order: -10,
	component: observer(({ agent, mobile }: SlotProps["session.header"]) => {
		const n = issueOf(agent);
		if (!n) return null;
		return mobile ? (
			<Phone agent={agent} mobile number={n} />
		) : (
			<Desktop agent={agent} mobile={false} number={n} />
		);
	}),
});
