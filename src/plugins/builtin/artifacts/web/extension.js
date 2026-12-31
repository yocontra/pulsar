/** @typedef {import("../../../../web-plugin-sdk.ts").WebPluginModule} WebPluginModule */

const API_BASE = "/api/plugins/artifacts";

/**
 * Zero-dependency Web UI extension for the built-in `artifacts` plugin.
 * Registers an "Artifacts" view showing sandboxed HTML widgets and
 * commentable Markdown documents with anchored quote comments.
 *
 * @type {WebPluginModule}
 */
export function setup(web) {
	return web.views.register({
		id: "artifacts",
		title: "Artifacts",
		order: 50,
		mount(container) {
			let disposed = false;
			let activeTab = "widgets";
			let activeWidget = null;
			let activeIframe = null;
			let activeDoc = null;
			const viewerId = `viewer_${Math.random().toString(36).slice(2, 10)}`;

			const root = document.createElement("div");
			root.style.display = "flex";
			root.style.flexDirection = "column";
			root.style.height = "100%";
			root.style.gap = "10px";
			root.style.padding = "12px";
			root.style.boxSizing = "border-box";

			const tabs = document.createElement("div");
			tabs.style.display = "flex";
			tabs.style.gap = "8px";
			const widgetsBtn = document.createElement("button");
			widgetsBtn.type = "button";
			widgetsBtn.textContent = "Widgets";
			const docsBtn = document.createElement("button");
			docsBtn.type = "button";
			docsBtn.textContent = "Docs";
			const statusEl = document.createElement("span");
			statusEl.style.fontSize = "12px";
			statusEl.style.opacity = "0.75";
			statusEl.style.marginLeft = "auto";
			tabs.append(widgetsBtn, docsBtn, statusEl);

			const body = document.createElement("div");
			body.style.display = "grid";
			body.style.gridTemplateColumns = "220px 1fr";
			body.style.gap = "12px";
			body.style.flex = "1";
			body.style.minHeight = "0";

			const sidebar = document.createElement("div");
			sidebar.style.display = "flex";
			sidebar.style.flexDirection = "column";
			sidebar.style.gap = "6px";
			sidebar.style.overflow = "auto";

			const main = document.createElement("div");
			main.style.display = "flex";
			main.style.flexDirection = "column";
			main.style.gap = "8px";
			main.style.minHeight = "0";
			main.style.overflow = "auto";

			body.append(sidebar, main);
			root.append(tabs, body);
			container.append(root);

			const leaveActiveWidget = () => {
				if (!activeWidget) return;
				const prevId = activeWidget.id;
				activeWidget = null;
				activeIframe = null;
				web.api
					.fetch(`${API_BASE}/widgets/${encodeURIComponent(prevId)}/presence`, {
						method: "POST",
						headers: { "Content-Type": "application/json" },
						body: JSON.stringify({ action: "leave", viewerId }),
					})
					.catch(() => {});
			};

			const onMessage = async (event) => {
				if (!activeWidget || !activeIframe) return;
				if (event.source !== activeIframe.contentWindow) return;
				const data = event.data;
				if (!data || typeof data !== "object") return;
				if (data.widgetId !== activeWidget.id) return;
				const iframe = activeIframe;
				const widgetId = activeWidget.id;

				if (data.type === "pulsar:widget:setState") {
					try {
						const res = await web.api.json(
							`${API_BASE}/widgets/${encodeURIComponent(widgetId)}/state`,
							{
								method: "PATCH",
								headers: { "Content-Type": "application/json" },
								body: JSON.stringify({ patch: data.patch }),
							},
						);
						// The user can open another widget while this request runs.
						if (activeIframe === iframe && iframe.contentWindow) {
							iframe.contentWindow.postMessage(
								{
									type: "pulsar:widget:state",
									widgetId,
									state: res.state,
								},
								"*",
							);
						}
					} catch (err) {
						statusEl.textContent = String(err);
					}
				} else if (data.type === "pulsar:widget:send") {
					try {
						await web.api.fetch(
							`${API_BASE}/widgets/${encodeURIComponent(widgetId)}/send`,
							{
								method: "POST",
								headers: { "Content-Type": "application/json" },
								body: JSON.stringify({ payload: data.payload }),
							},
						);
						statusEl.textContent = "Sent to agent";
					} catch (err) {
						statusEl.textContent = String(err);
					}
				}
			};
			window.addEventListener("message", onMessage);

			const openWidget = async (w) => {
				leaveActiveWidget();
				activeDoc = null;
				activeWidget = w;
				main.textContent = "";
				const header = document.createElement("div");
				header.textContent = `${w.title} (v${w.latestVersion})`;
				header.style.fontWeight = "600";

				const iframe = document.createElement("iframe");
				// Strictly opaque origin: allow-scripts ONLY (never allow-same-origin).
				iframe.setAttribute("sandbox", "allow-scripts");
				iframe.setAttribute("referrerpolicy", "no-referrer");
				iframe.src = w.frameUrl;
				iframe.style.width = "100%";
				iframe.style.flex = "1";
				iframe.style.minHeight = "360px";
				iframe.style.border = "1px solid rgba(128,128,128,0.25)";
				iframe.style.borderRadius = "6px";
				activeIframe = iframe;

				main.append(header, iframe);

				try {
					await web.api.fetch(
						`${API_BASE}/widgets/${encodeURIComponent(w.id)}/presence`,
						{
							method: "POST",
							headers: { "Content-Type": "application/json" },
							body: JSON.stringify({ action: "join", viewerId }),
						},
					);
				} catch {}
			};

			const renderDocView = (doc) => {
				activeDoc = doc;
				main.textContent = "";

				const title = document.createElement("h3");
				title.textContent = doc.title;
				title.style.margin = "0";

				const meta = document.createElement("div");
				meta.textContent = `v${doc.version}${doc.sessionId ? ` · session: ${doc.sessionId}` : ""}${doc.room ? ` · room: ${doc.room}` : ""}`;
				meta.style.fontSize = "11px";
				meta.style.opacity = "0.7";

				const content = document.createElement("pre");
				content.textContent = doc.markdown;
				content.style.whiteSpace = "pre-wrap";
				content.style.margin = "0";
				content.style.padding = "10px";
				content.style.border = "1px solid rgba(128,128,128,0.25)";
				content.style.borderRadius = "6px";

				const commentsHeader = document.createElement("div");
				commentsHeader.textContent = `Comments (${(doc.comments || []).length})`;
				commentsHeader.style.fontWeight = "600";

				const commentsList = document.createElement("div");
				commentsList.style.display = "flex";
				commentsList.style.flexDirection = "column";
				commentsList.style.gap = "6px";
				for (const c of doc.comments || []) {
					const item = document.createElement("div");
					item.style.padding = "6px 8px";
					item.style.borderLeft = "3px solid rgba(128,128,128,0.5)";
					const quote = document.createElement("blockquote");
					quote.textContent = c.quote;
					quote.style.margin = "0 0 4px 0";
					quote.style.opacity = "0.75";
					const text = document.createElement("div");
					text.textContent = `${c.author}: ${c.comment}`;
					item.append(quote, text);
					commentsList.append(item);
				}

				const form = document.createElement("form");
				form.style.display = "flex";
				form.style.flexDirection = "column";
				form.style.gap = "6px";

				const quoteInput = document.createElement("input");
				quoteInput.type = "text";
				quoteInput.placeholder = "Selected quote from doc";
				quoteInput.required = true;

				content.addEventListener("mouseup", () => {
					const sel = window.getSelection()?.toString().trim();
					if (sel) quoteInput.value = sel;
				});

				const commentInput = document.createElement("textarea");
				commentInput.placeholder = "Write an anchored comment...";
				commentInput.required = true;
				commentInput.rows = 3;

				const row = document.createElement("div");
				row.style.display = "flex";
				row.style.gap = "8px";
				row.style.alignItems = "center";

				const sendLabel = document.createElement("label");
				sendLabel.style.fontSize = "12px";
				const sendCheck = document.createElement("input");
				sendCheck.type = "checkbox";
				sendCheck.checked = true;
				sendLabel.append(sendCheck, document.createTextNode(" Send to agent"));

				const submitBtn = document.createElement("button");
				submitBtn.type = "submit";
				submitBtn.textContent = "Add Comment";

				row.append(sendLabel, submitBtn);
				form.append(quoteInput, commentInput, row);

				form.addEventListener("submit", async (e) => {
					e.preventDefault();
					try {
						const res = await web.api.json(
							`${API_BASE}/docs/${encodeURIComponent(doc.id)}/comments`,
							{
								method: "POST",
								headers: { "Content-Type": "application/json" },
								body: JSON.stringify({
									quote: quoteInput.value,
									comment: commentInput.value,
									sendToAgent: sendCheck.checked,
								}),
							},
						);
						statusEl.textContent = res.comment?.forwarded
							? "Comment sent"
							: "Comment saved";
						renderDocView(res.doc);
					} catch (err) {
						statusEl.textContent = String(err);
					}
				});

				main.append(title, meta, content, commentsHeader, commentsList, form);
			};

			const openDoc = async (docId) => {
				leaveActiveWidget();
				try {
					const res = await web.api.json(
						`${API_BASE}/docs/${encodeURIComponent(docId)}`,
					);
					if (!disposed) renderDocView(res.doc);
				} catch (err) {
					if (!disposed) statusEl.textContent = String(err);
				}
			};

			let lastLoad = 0;
			const loadList = async () => {
				if (disposed) return;
				const load = ++lastLoad;
				const stale = () => disposed || load !== lastLoad;
				sidebar.textContent = "";
				try {
					if (activeTab === "widgets") {
						const res = await web.api.json(`${API_BASE}/widgets`);
						if (stale()) return;
						for (const w of res.widgets || []) {
							const btn = document.createElement("button");
							btn.type = "button";
							btn.textContent = `${w.title} (v${w.latestVersion})`;
							btn.style.textAlign = "left";
							btn.addEventListener("click", () => void openWidget(w));
							sidebar.append(btn);
						}
					} else {
						const res = await web.api.json(`${API_BASE}/docs`);
						if (stale()) return;
						for (const d of res.docs || []) {
							const btn = document.createElement("button");
							btn.type = "button";
							btn.textContent = `${d.title} (${d.commentCount})`;
							btn.style.textAlign = "left";
							btn.addEventListener("click", () => void openDoc(d.id));
							sidebar.append(btn);
						}
					}
					statusEl.textContent = "";
				} catch (err) {
					if (!stale()) statusEl.textContent = String(err);
				}
			};

			widgetsBtn.addEventListener("click", () => {
				activeTab = "widgets";
				leaveActiveWidget();
				activeDoc = null;
				main.textContent = "";
				void loadList();
			});
			docsBtn.addEventListener("click", () => {
				activeTab = "docs";
				leaveActiveWidget();
				activeDoc = null;
				main.textContent = "";
				void loadList();
			});

			const unsub = web.events.subscribePlugin("artifacts", (event, data) => {
				if (
					event === "widget:state" &&
					activeWidget &&
					activeIframe?.contentWindow
				) {
					if (data && data.widgetId === activeWidget.id) {
						activeIframe.contentWindow.postMessage(
							{
								type: "pulsar:widget:state",
								widgetId: activeWidget.id,
								state: data.state,
							},
							"*",
						);
					}
					return;
				}
				if (
					event === "doc:comment" &&
					activeDoc &&
					data?.docId === activeDoc.id
				) {
					void openDoc(activeDoc.id);
					return;
				}
				void loadList();
			});

			void loadList();

			return () => {
				disposed = true;
				leaveActiveWidget();
				window.removeEventListener("message", onMessage);
				unsub();
				root.remove();
			};
		},
	});
}

export default { setup };
