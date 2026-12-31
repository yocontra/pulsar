/** @typedef {import("../../../../web-plugin-sdk.ts").WebPluginModule} WebPluginModule */

const API_BASE = "/api/plugins/ports";

/**
 * Zero-dependency Web UI extension for the built-in `ports` plugin.
 * Registers a "Port Forwards" settings section with 1-click links and close buttons.
 *
 * @type {WebPluginModule}
 */
export function setup(web) {
	return web.settings.register({
		id: "ports-forwards",
		title: "Port Forwards",
		order: 60,
		mount(container) {
			let disposed = false;

			const root = document.createElement("div");
			root.style.display = "flex";
			root.style.flexDirection = "column";
			root.style.gap = "10px";

			const statusEl = document.createElement("div");
			statusEl.style.fontSize = "12px";
			statusEl.style.opacity = "0.75";

			const form = document.createElement("form");
			form.style.display = "flex";
			form.style.flexWrap = "wrap";
			form.style.gap = "6px";
			form.style.alignItems = "center";

			const portInput = document.createElement("input");
			portInput.type = "number";
			portInput.min = "1024";
			portInput.max = "65535";
			portInput.placeholder = "Port (e.g. 5173)";
			portInput.required = true;
			portInput.style.width = "130px";

			const labelInput = document.createElement("input");
			labelInput.type = "text";
			labelInput.placeholder = "Label (optional)";
			labelInput.style.width = "150px";

			const teamLabel = document.createElement("label");
			teamLabel.style.display = "inline-flex";
			teamLabel.style.alignItems = "center";
			teamLabel.style.gap = "4px";
			teamLabel.style.fontSize = "12px";
			const teamCheck = document.createElement("input");
			teamCheck.type = "checkbox";
			teamLabel.append(teamCheck, document.createTextNode("Team"));

			const openBtn = document.createElement("button");
			openBtn.type = "submit";
			openBtn.textContent = "Open";

			form.append(portInput, labelInput, teamLabel, openBtn);

			const listEl = document.createElement("div");
			listEl.style.display = "flex";
			listEl.style.flexDirection = "column";
			listEl.style.gap = "6px";

			root.append(form, statusEl, listEl);
			container.append(root);

			const renderForwards = (forwards) => {
				listEl.textContent = "";
				if (!Array.isArray(forwards) || forwards.length === 0) {
					const empty = document.createElement("div");
					empty.textContent = "No active port forwards.";
					empty.style.fontSize = "12px";
					empty.style.opacity = "0.65";
					listEl.append(empty);
					return;
				}
				for (const fwd of forwards) {
					const row = document.createElement("div");
					row.style.display = "flex";
					row.style.alignItems = "center";
					row.style.justifyContent = "space-between";
					row.style.gap = "8px";
					row.style.padding = "6px 8px";
					row.style.border = "1px solid rgba(128,128,128,0.25)";
					row.style.borderRadius = "6px";

					const info = document.createElement("div");
					info.style.display = "flex";
					info.style.flexDirection = "column";
					info.style.gap = "2px";

					const link = document.createElement("a");
					link.href = fwd.proxyPath;
					link.target = "_blank";
					link.rel = "noopener noreferrer";
					link.textContent = fwd.label || `${fwd.host}:${fwd.port}`;

					const meta = document.createElement("span");
					meta.textContent = `${fwd.host}:${fwd.port} · ${fwd.visibility} · ${fwd.id}`;
					meta.style.fontSize = "11px";
					meta.style.opacity = "0.7";

					info.append(link, meta);

					const closeBtn = document.createElement("button");
					closeBtn.type = "button";
					closeBtn.textContent = "Close";
					closeBtn.addEventListener("click", async () => {
						try {
							await web.api.fetch(
								`${API_BASE}/forwards/${encodeURIComponent(fwd.id)}`,
								{
									method: "DELETE",
								},
							);
							await refresh();
						} catch (err) {
							statusEl.textContent = String(err);
						}
					});

					row.append(info, closeBtn);
					listEl.append(row);
				}
			};

			const refresh = async () => {
				if (disposed) return;
				try {
					const data = await web.api.json(`${API_BASE}/forwards`);
					if (disposed) return;
					statusEl.textContent = "";
					renderForwards(data.forwards);
				} catch (err) {
					if (!disposed) statusEl.textContent = String(err);
				}
			};

			form.addEventListener("submit", async (e) => {
				e.preventDefault();
				const port = Number(portInput.value);
				if (!Number.isInteger(port)) return;
				try {
					await web.api.fetch(`${API_BASE}/forwards`, {
						method: "POST",
						headers: { "Content-Type": "application/json" },
						body: JSON.stringify({
							port,
							label: labelInput.value.trim() || undefined,
							visibility: teamCheck.checked ? "team" : "owner",
						}),
					});
					portInput.value = "";
					labelInput.value = "";
					teamCheck.checked = false;
					await refresh();
				} catch (err) {
					statusEl.textContent = String(err);
				}
			});

			const unsub = web.events.subscribePlugin("ports", () => {
				void refresh();
			});

			void refresh();

			return () => {
				disposed = true;
				unsub();
				root.remove();
			};
		},
	});
}

export default { setup };
