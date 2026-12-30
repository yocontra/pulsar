import { fileURLToPath } from "node:url";
import {
	definePlugin,
	HTTP_ROUTE,
	MCP_TOOL,
	WEB_EXTENSION,
} from "../../../plugin-sdk.ts";
import {
	type DocComment,
	type DocRecord,
	DocStore,
	type DocSummary,
	formatAnchoredDocComment,
} from "./docs.ts";
import {
	ArtifactError,
	assertWidgetStateSize,
	MAX_WIDGET_STATE_BYTES,
	renderWidgetFrameHtml,
	WIDGET_FRAME_CSP,
	type WidgetRecord,
	WidgetStore,
	type WidgetSummary,
	type WidgetVersion,
	type WidgetViewer,
	widgetFrameResponse,
} from "./widgets.ts";

export {
	ArtifactError,
	assertWidgetStateSize,
	type DocComment,
	type DocRecord,
	DocStore,
	type DocSummary,
	formatAnchoredDocComment,
	MAX_WIDGET_STATE_BYTES,
	renderWidgetFrameHtml,
	WIDGET_FRAME_CSP,
	type WidgetRecord,
	WidgetStore,
	type WidgetSummary,
	type WidgetVersion,
	type WidgetViewer,
	widgetFrameResponse,
};

async function readJsonBody(req: Request): Promise<Record<string, unknown>> {
	const text = await req.text();
	if (!text.trim()) return {};
	const parsed = JSON.parse(text) as unknown;
	if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
		throw new ArtifactError(
			"request body must be a JSON object",
			"invalid_body",
			400,
		);
	}
	return parsed as Record<string, unknown>;
}

function errorResponse(err: unknown): Response {
	if (err instanceof ArtifactError) {
		return Response.json(
			{ error: { code: err.code, message: err.message } },
			{ status: err.status },
		);
	}
	if (err instanceof SyntaxError) {
		return Response.json(
			{ error: { code: "invalid_json", message: err.message } },
			{ status: 400 },
		);
	}
	return Response.json(
		{
			error: {
				code: "internal_error",
				message: err instanceof Error ? err.message : String(err),
			},
		},
		{ status: 500 },
	);
}

export const artifactsPlugin = definePlugin({
	id: "artifacts",
	name: "Artifacts",
	description:
		"Sandboxed HTML widgets and commentable Markdown documents for sessions.",

	daemon(ctx) {
		const widgets = new WidgetStore(ctx.storage);
		const docs = new DocStore(ctx.storage);

		const disposers: Array<() => void> = [];

		// --- Widget MCP Tools ---
		disposers.push(
			ctx.contribute(MCP_TOOL, {
				name: "widget_publish",
				title: "Publish Widget",
				description:
					"Publish a sandboxed HTML widget or push a new version by providing widgetId.",
				rawName: true,
				access: "agent",
				inputSchema: {
					type: "object",
					properties: {
						title: { type: "string", description: "Widget title." },
						html: {
							type: "string",
							description: "Self-contained HTML document.",
						},
						sessionId: {
							type: "string",
							description: "Optional owning agent session id.",
						},
						widgetId: {
							type: "string",
							description: "Existing widget id to publish a new version.",
						},
						initialState: {
							type: "object",
							description: "Initial JSON state object (max 1 MiB).",
						},
					},
					required: ["title", "html"],
				},
				handler: async (args) => {
					const res = await widgets.publish({
						title: args.title,
						html: args.html,
						sessionId: args.sessionId,
						widgetId: args.widgetId,
						initialState: args.initialState,
					});
					ctx.pulsar.emit("widget:published", res.widget);
					return res;
				},
			}),
		);

		disposers.push(
			ctx.contribute(MCP_TOOL, {
				name: "widget_update_state",
				title: "Update Widget State",
				description:
					"Merge a JSON patch into a widget's shared state (max 1 MiB serialized).",
				rawName: true,
				access: "agent",
				inputSchema: {
					type: "object",
					properties: {
						widgetId: { type: "string", description: "Widget id." },
						patch: {
							type: "object",
							description: "JSON object patch to merge into state.",
						},
					},
					required: ["widgetId", "patch"],
				},
				handler: async (args) => {
					const widgetId =
						typeof args.widgetId === "string" ? args.widgetId : "";
					const res = await widgets.updateState(widgetId, args.patch);
					ctx.pulsar.emit("widget:state", res);
					return res;
				},
			}),
		);

		disposers.push(
			ctx.contribute(MCP_TOOL, {
				name: "widget_list",
				title: "List Widgets",
				description:
					"List published HTML widgets, optionally filtered by sessionId.",
				rawName: true,
				access: "agent",
				readOnly: true,
				inputSchema: {
					type: "object",
					properties: {
						sessionId: {
							type: "string",
							description: "Optional session filter.",
						},
					},
				},
				handler: async (args) => ({
					widgets: await widgets.list(
						typeof args.sessionId === "string" ? args.sessionId : undefined,
					),
				}),
			}),
		);

		// --- Doc MCP Tools ---
		disposers.push(
			ctx.contribute(MCP_TOOL, {
				name: "doc_create",
				title: "Create Doc",
				description:
					"Create a commentable Markdown document linked to a session or room.",
				rawName: true,
				access: "agent",
				inputSchema: {
					type: "object",
					properties: {
						title: { type: "string", description: "Document title." },
						markdown: { type: "string", description: "Markdown content." },
						sessionId: {
							type: "string",
							description: "Optional owning agent session id.",
						},
						room: {
							type: "string",
							description: "Optional owning room slug.",
						},
					},
					required: ["title", "markdown"],
				},
				handler: async (args) => {
					const doc = await docs.create({
						title: args.title,
						markdown: args.markdown,
						sessionId: args.sessionId,
						room: args.room,
					});
					ctx.pulsar.emit("doc:created", { id: doc.id, title: doc.title });
					return { doc };
				},
			}),
		);

		disposers.push(
			ctx.contribute(MCP_TOOL, {
				name: "doc_read",
				title: "Read Doc",
				description: "Read a Markdown document and its anchored comments.",
				rawName: true,
				access: "agent",
				readOnly: true,
				inputSchema: {
					type: "object",
					properties: {
						docId: { type: "string", description: "Document id." },
					},
					required: ["docId"],
				},
				handler: async (args) => {
					const docId = typeof args.docId === "string" ? args.docId : "";
					const doc = await docs.read(docId);
					if (!doc) {
						throw new ArtifactError(
							`doc "${docId}" not found`,
							"not_found",
							404,
						);
					}
					return { doc };
				},
			}),
		);

		disposers.push(
			ctx.contribute(MCP_TOOL, {
				name: "doc_edit",
				title: "Edit Doc",
				description:
					"Update a Markdown document with full replacement (`markdown`) or targeted replace (`old`/`new`).",
				rawName: true,
				access: "agent",
				inputSchema: {
					type: "object",
					properties: {
						docId: { type: "string", description: "Document id." },
						markdown: {
							type: "string",
							description: "Replacement full Markdown content.",
						},
						old: {
							type: "string",
							description: "Existing text snippet to replace.",
						},
						new: {
							type: "string",
							description: "New text snippet.",
						},
					},
					required: ["docId"],
				},
				handler: async (args) => {
					const docId = typeof args.docId === "string" ? args.docId : "";
					const doc = await docs.edit(docId, {
						markdown: args.markdown,
						old: args.old,
						new: args.new,
					});
					ctx.pulsar.emit("doc:updated", {
						id: doc.id,
						version: doc.version,
					});
					return { doc };
				},
			}),
		);

		disposers.push(
			ctx.contribute(MCP_TOOL, {
				name: "doc_list",
				title: "List Docs",
				description:
					"List commentable Markdown documents, optionally filtered by sessionId or room.",
				rawName: true,
				access: "agent",
				readOnly: true,
				inputSchema: {
					type: "object",
					properties: {
						sessionId: {
							type: "string",
							description: "Optional session filter.",
						},
						room: { type: "string", description: "Optional room slug filter." },
					},
				},
				handler: async (args) => ({
					docs: await docs.list({
						sessionId:
							typeof args.sessionId === "string" ? args.sessionId : undefined,
						room: typeof args.room === "string" ? args.room : undefined,
					}),
				}),
			}),
		);

		// --- HTTP Routes ---
		disposers.push(
			ctx.contribute(HTTP_ROUTE, {
				allowTeam: false,
				fetch: async (req, rctx) => {
					const method = req.method.toUpperCase();
					const path = rctx.path;
					const url = new URL(req.url);

					try {
						// Dedicated sandboxed iframe route: GET /frame/:id/:version
						const frameMatch = /^\/frame\/([a-zA-Z0-9_-]+)\/(\d+)$/.exec(path);
						if (frameMatch && method === "GET") {
							const id = frameMatch[1]!;
							const ver = Number(frameMatch[2]!);
							const found = await widgets.getVersion(id, ver);
							if (!found) {
								return new Response("widget frame not found", {
									status: 404,
									headers: {
										"Content-Security-Policy": WIDGET_FRAME_CSP,
										"X-Content-Type-Options": "nosniff",
										"Referrer-Policy": "no-referrer",
									},
								});
							}
							return widgetFrameResponse(found.widget, found.version);
						}

						// Widgets API
						if (path === "/widgets" && method === "GET") {
							const sessionId = url.searchParams.get("sessionId") ?? undefined;
							return Response.json({ widgets: await widgets.list(sessionId) });
						}

						if (path === "/widgets" && method === "POST") {
							const body = await readJsonBody(req);
							const res = await widgets.publish({
								title: body.title,
								html: body.html,
								sessionId: body.sessionId,
								widgetId: body.widgetId,
								initialState: body.initialState,
							});
							ctx.pulsar.emit("widget:published", res.widget);
							return Response.json(res, { status: 201 });
						}

						const widgetMatch = /^\/widgets\/([a-zA-Z0-9_-]+)$/.exec(path);
						if (widgetMatch && method === "GET") {
							const summary = await widgets.getSummary(widgetMatch[1]!);
							if (!summary) {
								throw new ArtifactError("widget not found", "not_found", 404);
							}
							const rec = await widgets.get(widgetMatch[1]!);
							return Response.json({
								widget: summary,
								state: rec?.state ?? {},
							});
						}

						const widgetStateMatch =
							/^\/widgets\/([a-zA-Z0-9_-]+)\/state$/.exec(path);
						if (widgetStateMatch && method === "GET") {
							const rec = await widgets.get(widgetStateMatch[1]!);
							if (!rec) {
								throw new ArtifactError("widget not found", "not_found", 404);
							}
							return Response.json({
								widgetId: rec.id,
								state: rec.state,
								stateBytes: Buffer.byteLength(
									JSON.stringify(rec.state),
									"utf8",
								),
							});
						}
						if (widgetStateMatch && method === "PATCH") {
							const body = await readJsonBody(req);
							const patch = body.patch !== undefined ? body.patch : body;
							const res = await widgets.updateState(
								widgetStateMatch[1]!,
								patch,
							);
							ctx.pulsar.emit("widget:state", res);
							return Response.json(res);
						}

						const widgetSendMatch = /^\/widgets\/([a-zA-Z0-9_-]+)\/send$/.exec(
							path,
						);
						if (widgetSendMatch && method === "POST") {
							const isVerified =
								rctx.principal.kind === "terminal" ||
								(rctx.principal.kind === "human" &&
									rctx.principal.verified === true);
							if (!isVerified) {
								throw new ArtifactError(
									"sending widget events requires a verified operator",
									"forbidden",
									403,
								);
							}
							const rec = await widgets.get(widgetSendMatch[1]!);
							if (!rec) {
								throw new ArtifactError("widget not found", "not_found", 404);
							}
							if (!rec.sessionId) {
								throw new ArtifactError(
									"widget has no owning sessionId configured",
									"no_session",
									400,
								);
							}
							const body = await readJsonBody(req);
							const formatted = widgets.formatAgentMessage(rec, body.payload);
							await ctx.pulsar.send({ to: rec.sessionId, body: formatted });
							return Response.json({
								sent: true,
								to: rec.sessionId,
								widgetId: rec.id,
							});
						}

						const widgetPresenceMatch =
							/^\/widgets\/([a-zA-Z0-9_-]+)\/presence$/.exec(path);
						if (widgetPresenceMatch && method === "GET") {
							return Response.json(
								await widgets.updatePresence(widgetPresenceMatch[1]!, "list"),
							);
						}
						if (widgetPresenceMatch && method === "POST") {
							const body = await readJsonBody(req);
							const res = await widgets.updatePresence(
								widgetPresenceMatch[1]!,
								body.action ?? "list",
								body.viewerId,
								body.name,
							);
							ctx.pulsar.emit("widget:presence", res);
							return Response.json(res);
						}

						// Docs API
						if (path === "/docs" && method === "GET") {
							return Response.json({
								docs: await docs.list({
									sessionId: url.searchParams.get("sessionId") ?? undefined,
									room: url.searchParams.get("room") ?? undefined,
								}),
							});
						}

						if (path === "/docs" && method === "POST") {
							const body = await readJsonBody(req);
							const doc = await docs.create({
								title: body.title,
								markdown: body.markdown,
								sessionId: body.sessionId,
								room: body.room,
							});
							ctx.pulsar.emit("doc:created", { id: doc.id, title: doc.title });
							return Response.json({ doc }, { status: 201 });
						}

						const docMatch = /^\/docs\/([a-zA-Z0-9_-]+)$/.exec(path);
						if (docMatch && method === "GET") {
							const doc = await docs.read(docMatch[1]!);
							if (!doc) {
								throw new ArtifactError("doc not found", "not_found", 404);
							}
							return Response.json({ doc });
						}
						if (docMatch && method === "PUT") {
							const body = await readJsonBody(req);
							const doc = await docs.edit(docMatch[1]!, {
								title: body.title,
								markdown: body.markdown,
								old: body.old,
								new: body.new,
							});
							ctx.pulsar.emit("doc:updated", {
								id: doc.id,
								version: doc.version,
							});
							return Response.json({ doc });
						}

						const docCommentMatch = /^\/docs\/([a-zA-Z0-9_-]+)\/comments$/.exec(
							path,
						);
						if (docCommentMatch && method === "POST") {
							const body = await readJsonBody(req);
							const author =
								rctx.principal.kind === "human"
									? (rctx.principal.name ?? rctx.principal.login)
									: rctx.principal.kind === "agent"
										? `agent:${rctx.principal.agentId}`
										: rctx.principal.kind;
							const res = await docs.addComment(
								docCommentMatch[1]!,
								{
									quote: body.quote,
									comment: body.comment,
									author,
									sendToAgent: body.sendToAgent,
								},
								{
									send: (to, text) => ctx.pulsar.send({ to, body: text }),
									postRoom: (room, text) => ctx.pulsar.postRoom(room, text),
								},
							);
							ctx.pulsar.emit("doc:comment", {
								docId: res.doc.id,
								comment: res.comment,
							});
							return Response.json(res, { status: 201 });
						}

						return Response.json(
							{ error: { code: "not_found", message: `no route ${path}` } },
							{ status: 404 },
						);
					} catch (err) {
						return errorResponse(err);
					}
				},
			}),
		);

		// --- Web Extension ---
		disposers.push(
			ctx.contribute(WEB_EXTENSION, {
				assetsDir: fileURLToPath(new URL("./web", import.meta.url)),
				views: [
					{
						id: "artifacts",
						title: "Artifacts",
						order: 50,
						module: "extension.js",
					},
				],
			}),
		);

		return () => {
			widgets.clearPresence();
			for (const off of disposers.reverse()) off();
		};
	},
});
