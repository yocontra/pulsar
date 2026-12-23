import {
	type PageProps,
	registerCommand,
	registerDualPage,
} from "../../lib/registry.tsx";
import { navigate } from "../../lib/router.ts";
import { can } from "../../lib/store.ts";

const offered = () => can("hosted");
const open = () => navigate({ view: "page", name: "hosted" });

registerDualPage(
	"hosted",
	() => import("./HostedView.tsx").then((m) => ({ default: m.HostedDesktop })),
	() =>
		Promise.all([
			import("../../mobile-ui/PageShell.tsx"),
			import("./HostedView.tsx"),
		]).then(([{ PageShell }, { HostedView }]) => ({
			default: ({ params }: PageProps) => (
				<PageShell
					title="Hosted tasks"
					route={{ view: "page", name: "hosted", params }}
					large={false}
					testId="hosted"
				>
					<HostedView key={JSON.stringify(params)} params={params} />
				</PageShell>
			),
		})),
);
registerCommand({
	id: "hosted.open",
	label: "Hosted tasks",
	group: "Go to",
	keywords: ["Copilot", "Codex Cloud", "Cursor"],
	when: offered,
	run: open,
});
