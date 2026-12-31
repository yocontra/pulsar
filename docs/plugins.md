# Pulsar Plugin System

Pulsar uses a microkernel architecture built on three primitives:

1. **Typed Extension Points & Services**: Any module (core or plugin) can declare extension points (`defineExtensionPoint`) and singleton services (`defineService`). Plugins call `ctx.contribute(...)`, `ctx.observe(...)`, `ctx.service(...)`, and `ctx.use(...)`. Everything auto-disposes cleanly on disable, reload, or shutdown.
2. **Unified Event & Action Bus (`ctx.pulsar`)**: One bus carries core daemon events (`agent`, `agent:status`, `message`, `room`, `lane`, `approval`, `pool`, ...) and namespaced plugin events (`plugin:<id>:<name>`), which also stream over SSE at `/api/plugins/<id>/events`.
3. **Composable HTTP Host**: Selects the highest-priority `HTTP_TRANSPORT` contribution (such as `mesh` Tailscale HTTPS when active), falls back to loopback `http://127.0.0.1:7337` when any plugin wants HTTP (such as `web`), or stays off when none do.

Both built-in capabilities use the exact same plugin interface with zero backdoors:

- **`web`** (enabled by default): serves the desktop and mobile web app (`HTTP_UI`), hosts `WEB_EXTENSION` themes/views/scripts at `/api/plugins/web/*`, and contributes `pulsar ui` / `pulsar qr`.
- **`mesh`** (enabled by default, dormant until configured): provides Tailscale HTTPS (`HTTP_TRANSPORT`), federation (`/fed/*`), `POOL`, `pool.list`/`pool.change` RPCs, `MESH_SERVICE`, and `MESH_EXTENSION` dynamic features and peer actions.

## Managing Plugins

```bash
pulsar plugin list
pulsar plugin install pulsar-plugin-office-3d   # npm package (installed with --ignore-scripts)
pulsar plugin install ./my-plugin               # local development directory or file
pulsar plugin disable web                       # disable the built-in Web UI
pulsar plugin disable mesh                      # disable the built-in Mesh plugin
pulsar plugin enable web
pulsar plugin ui office-3d                      # mount a UI plugin at /
pulsar plugin ui none                           # leave / unmounted
pulsar plugin open office-3d                    # open /p/office-3d/
pulsar plugin config office-3d theme dark
pulsar plugin uninstall office-3d
```

State is stored atomically in `~/.local/state/pulsar/plugins.json`. Built-in plugins cannot be uninstalled; disable them instead.

`pulsar mesh off` disables the `mesh` plugin while keeping management verbs (`pulsar mesh status`, `pulsar mesh on`, `pulsar mesh help`) reachable so you never lock yourself out.

## Writing a Standalone UI Plugin (e.g. 3D Agent Office)

```ts
import { fileURLToPath } from "node:url";
import { definePlugin } from "pulsar/plugin";

export default definePlugin({
	id: "office-3d",
	name: "3D Agent Office",
	version: "1.0.0",

	daemon(ctx) {
		ctx.pulsar.on("agent", (ev) => ctx.http.emit("agent", ev));
		ctx.pulsar.on("agent:status", (ev) => ctx.http.emit("status", ev));
		ctx.pulsar.on("message", (ev) => ctx.http.emit("message", ev));

		ctx.http.get("/layout", async () =>
			Response.json(await ctx.storage.readJson("layout.json", { desks: {} })),
		);
		ctx.http.post("/talk", async (req) => {
			const { agentId, body } = (await req.json()) as {
				agentId: string;
				body: string;
			};
			return Response.json(
				await ctx.pulsar.send({ to: `agent:${agentId}`, body }),
			);
		});

		ctx.http.ui({
			dir: fileURLToPath(new URL("./web", import.meta.url)),
			spa: true,
			title: "3D Office",
			rootCandidate: true,
			immutablePrefixes: ["/assets/"],
			csp: {
				scriptSrc: ["'self'", "'wasm-unsafe-eval'"],
				workerSrc: ["'self'", "blob:"],
				connectSrc: ["'self'", "blob:", "data:"],
				baseUri: "'self'",
			},
		});
	},

	commands: [
		{
			name: "office",
			synopsis: "office",
			summary: "open the 3D agent office",
			usage: "usage: pulsar office",
			async run(_args, ctx) {
				const url = await ctx.pluginUrl();
				if (!url) throw new Error("Pulsar HTTP server is not running.");
				await ctx.openUrl(url);
				return 0;
			},
		},
	],
});
```

Inside your frontend bundle, import the browser-safe client with zero Node built-ins:

```ts
import { PulsarBrowserClient } from "pulsar/browser";

const client = new PulsarBrowserClient();
client.subscribePlugin("office-3d", (event, data) => {
	console.log(event, data);
});
```

## Extending the Built-in `web` UI (Skins, Views, Slots, Chat Renderers)

Contribute `WEB_EXTENSION` from your daemon plugin:

```ts
import { definePlugin, WEB_EXTENSION } from "pulsar/plugin";

export default definePlugin({
	id: "my-skin",
	daemon(ctx) {
		ctx.contribute(WEB_EXTENSION, {
			assetsDir: new URL("./web", import.meta.url).pathname,
			themes: [
				{
					id: "midnight",
					label: "Midnight",
					colorScheme: "dark",
					mode: "selectable",
					cssFile: "midnight.css",
				},
			],
			scripts: [{ entry: "extension.js" }],
		});
	},
});
```

Your browser module implements `WebPluginModule` from `pulsar/web-plugin`:

```ts
import type { WebPluginModule } from "pulsar/web-plugin";

export const setup: WebPluginModule["setup"] = (web) => {
	const offView = web.views.register({
		id: "dashboard",
		title: "Dashboard",
		mount(el) {
			el.textContent = "Hello from plugin view";
			return () => {
				el.textContent = "";
			};
		},
	});
	const offTransform = web.chat.registerTextTransform((text) => text);
	return () => {
		offView();
		offTransform();
	};
};
```

## Giving Agents MCP Tools

A plugin can offer tools to agents with the `MCP_TOOL` extension point:

```ts
import { definePlugin, MCP_TOOL } from "pulsar/plugin";

export default definePlugin({
	id: "acme",
	daemon(ctx) {
		ctx.contribute(MCP_TOOL, {
			name: "ping",
			title: "Ping",
			description: "Answer with the same text.",
			inputSchema: { type: "object", properties: { msg: { type: "string" } } },
			access: "agent", // or "operator", "any"
			handler: (args) => ({ echo: args.msg }),
		});
	},
});
```

The agent sees this tool as `plugin_acme_ping`. The built-in `ports` and `artifacts` plugins offer `port_open`, `widget_publish`, `doc_create`, and more in the same way.

These tools are off by default, because each one takes space in the context of every agent. To turn them on, set `PULSAR_PLUGIN_MCP_TOOLS=1` in the environment of the Pulsar MCP server of your harness, and start the session again. An agent gets the tools of a new plugin within about 30 seconds, at its next Pulsar call. Remote MCP clients do not get plugin tools.

## Extending the Built-in `mesh` Plugin

```ts
import { definePlugin, MESH_EXTENSION, MESH_SERVICE } from "pulsar/plugin";

export default definePlugin({
	id: "gpu-mesh",
	daemon(ctx) {
		ctx.contribute(MESH_EXTENSION, {
			features: ["gpu-stats"],
			actions: {
				stats: async () => ({ gpus: 0 }),
			},
		});
		ctx.use(MESH_SERVICE, (mesh) => {
			return mesh.onPeerChange((machines) => {
				ctx.log(`peers online: ${machines.length}`);
			});
		});
	},
});
```
