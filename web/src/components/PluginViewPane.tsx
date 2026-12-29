import { observer } from "../base/signals.ts";
import { NotFound } from "../ds/ui/states.tsx";
import { PageWait } from "../lib/lazy.tsx";
import { findPluginView, pluginsReady } from "../lib/registry.tsx";
import { PluginMount } from "./PluginMount.tsx";

function PluginViewPaneImpl({
	pluginId,
	viewId,
}: {
	pluginId: string;
	viewId: string;
}) {
	const view = findPluginView(pluginId, viewId);
	if (!view) {
		if (pluginsReady.value === "pending") return <PageWait />;
		return <NotFound />;
	}
	if (view.iframeUrl) {
		return (
			<iframe
				title={view.title}
				src={view.iframeUrl}
				className="w-full h-full border-0 flex-1 min-h-0"
				sandbox="allow-scripts allow-same-origin allow-forms allow-popups"
			/>
		);
	}
	if (view.mount) {
		return (
			<PluginMount
				label={`${pluginId}:${viewId}`}
				mount={view.mount}
				props={{ pluginId, viewId }}
				className="flex-1 min-h-0 w-full overflow-auto"
			/>
		);
	}
	return <NotFound />;
}

export const PluginViewPane = observer(PluginViewPaneImpl);
export default PluginViewPane;
