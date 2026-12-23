import { FolderTreeIcon } from "lucide-react";
import { createElement } from "react";
import { fileRoute } from "../../lib/file-links.ts";
import {
	registerDualPage,
	registerSlot,
	type SlotProps,
} from "../../lib/registry.tsx";
import { navigate } from "../../lib/router.ts";

const { desktop: FilesDesktop } = registerDualPage(
	"file",
	() => import("./FilesPage.tsx"),
	() => import("./FilesPhone.tsx"),
);

function FilesButton({
	agent,
	mobile,
}: SlotProps["session.header"] | SlotProps["subagent.header"]) {
	if (!agent.cwd) return null;
	const open = () => navigate(fileRoute(agent.id, ""));
	return mobile ? (
		createElement(
			"ion-button",
			{ "aria-label": "Files", title: "Files", onClick: open },
			<FolderTreeIcon aria-hidden="true" />,
		)
	) : (
		<button
			type="button"
			className="ds-btn is-ghost is-sm is-icon"
			aria-label="Files"
			title="Files"
			onMouseEnter={() => void FilesDesktop.preload()}
			onClick={open}
		>
			<FolderTreeIcon aria-hidden="true" />
		</button>
	);
}

registerSlot("subagent.header", { id: "files", component: FilesButton });
registerSlot("archive.header", { id: "files", component: FilesButton });
