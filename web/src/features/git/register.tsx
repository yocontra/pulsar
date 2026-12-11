import type { AgentRow } from "../../api/types.ts";
import { lazy } from "../../lib/lazy.tsx";
import { registerSlot } from "../../lib/registry.tsx";

type Props = { agent: AgentRow; mobile: boolean };
const none = () => <></>;
const Desktop = lazy<Props>(() => import("./GitDesktop.tsx"), none);
const Phone = lazy<Props>(() => import("./GitPhone.tsx"), none);

registerSlot("session.header", {
	id: "git",
	component: (p: Props) => (p.mobile ? <Phone {...p} /> : <Desktop {...p} />),
});
