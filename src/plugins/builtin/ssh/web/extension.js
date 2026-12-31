const API_BASE = "/api/plugins/ssh";

function el(tag, attrs, children) {
	const node = document.createElement(tag);
	if (attrs) {
		for (const [k, v] of Object.entries(attrs)) {
			if (v === undefined || v === null || v === false) continue;
			if (k === "textContent") node.textContent = String(v);
			else if (k === "className") node.className = String(v);
			// The app's CSP refuses a style attribute, but not this.
			else if (k === "style") node.style.cssText = String(v);
			else if (k.startsWith("on") && typeof v === "function") {
				node.addEventListener(k.slice(2).toLowerCase(), v);
			} else {
				node.setAttribute(k, v === true ? "" : String(v));
			}
		}
	}
	if (Array.isArray(children)) {
		for (const child of children) {
			if (child) node.appendChild(child);
		}
	}
	return node;
}

export async function setup(web) {
	const dispose = web.settings.register({
		id: "hosts",
		title: "SSH Hosts",
		order: 60,
		mount(container) {
			let disposed = false;
			let hosts = [];
			let statusText = "";
			let statusKind = "info";
			const testResults = new Map();

			const root = el("div", {
				className: "pulsar-ssh-settings",
				style: "display:flex;flex-direction:column;gap:12px;font-size:13px;",
			});
			container.appendChild(root);

			const setStatus = (msg, kind = "info") => {
				statusText = msg;
				statusKind = kind;
				render();
			};

			const loadHosts = async () => {
				try {
					const data = await web.api.json(`${API_BASE}/hosts`);
					if (disposed) return;
					hosts = Array.isArray(data?.hosts) ? data.hosts : [];
					render();
				} catch (err) {
					if (disposed) return;
					setStatus(
						`Failed to load SSH hosts: ${err instanceof Error ? err.message : String(err)}`,
						"error",
					);
				}
			};

			const addHost = async (payload, form) => {
				try {
					await web.api.json(`${API_BASE}/hosts`, {
						method: "POST",
						body: JSON.stringify(payload),
					});
					form.reset();
					testResults.delete(payload.id);
					setStatus(`Added host "${payload.id}".`, "ok");
					await loadHosts();
				} catch (err) {
					setStatus(
						`Add failed: ${err instanceof Error ? err.message : String(err)}`,
						"error",
					);
				}
			};

			const removeHost = async (id) => {
				try {
					await web.api.json(`${API_BASE}/hosts/${encodeURIComponent(id)}`, {
						method: "DELETE",
					});
					testResults.delete(id);
					setStatus(`Removed host "${id}".`, "ok");
					await loadHosts();
				} catch (err) {
					setStatus(
						`Remove failed: ${err instanceof Error ? err.message : String(err)}`,
						"error",
					);
				}
			};

			const testHost = async (id) => {
				setStatus(`Testing "${id}"...`, "info");
				try {
					const res = await web.api.fetch(
						`${API_BASE}/hosts/${encodeURIComponent(id)}/test`,
						{ method: "POST" },
					);
					const data = await res.json().catch(() => null);
					if (disposed) return;
					testResults.set(id, data);
					if (data?.ok) {
						setStatus(
							`Reachable: ${id} (${data.latencyMs}ms)${data.hostKeyFingerprint ? ` — ${data.hostKeyFingerprint}` : ""}`,
							"ok",
						);
					} else {
						setStatus(
							`Unreachable: ${id} — ${data?.error ?? `HTTP ${res.status}`}`,
							"error",
						);
					}
					await loadHosts();
				} catch (err) {
					if (disposed) return;
					setStatus(
						`Test failed: ${err instanceof Error ? err.message : String(err)}`,
						"error",
					);
				}
			};

			const render = () => {
				if (disposed) return;
				statusWrap.textContent = "";
				listWrap.textContent = "";

				if (statusText) {
					const color =
						statusKind === "error"
							? "#e5484d"
							: statusKind === "ok"
								? "#30a46c"
								: "inherit";
					statusWrap.appendChild(
						el("div", {
							role: "status",
							style: `padding:6px 10px;border-radius:6px;border:1px solid ${color};color:${color};`,
							textContent: statusText,
						}),
					);
				}

				if (hosts.length === 0) {
					listWrap.appendChild(
						el("div", {
							style: "opacity:0.65;",
							textContent: "No SSH hosts configured. SSH plugin is dormant.",
						}),
					);
				} else {
					for (const h of hosts) {
						const probe = testResults.get(h.id);
						const target = h.user ? `${h.user}@${h.host}` : h.host;
						const metaParts = [target];
						if (h.port) metaParts.push(`port ${h.port}`);
						if (h.identityFile) metaParts.push(`-i ${h.identityFile}`);
						if (h.defaultCwd) metaParts.push(`cwd ${h.defaultCwd}`);
						const fp = probe?.hostKeyFingerprint ?? h.hostKeyFingerprint;
						const statusBadge = h.status ?? "unknown";

						const row = el(
							"div",
							{
								style:
									"display:flex;align-items:center;justify-content:space-between;gap:8px;padding:8px 10px;border:1px solid rgba(128,128,128,0.28);border-radius:8px;",
							},
							[
								el(
									"div",
									{
										style:
											"display:flex;flex-direction:column;gap:2px;min-width:0;",
									},
									[
										el("strong", {
											textContent: `${h.id} (${statusBadge})`,
										}),
										el("span", {
											style: "opacity:0.8;word-break:break-all;",
											textContent: metaParts.join(" · "),
										}),
										fp
											? el("span", {
													style:
														"font-family:monospace;font-size:11px;opacity:0.75;",
													textContent: `Host key: ${fp}`,
												})
											: null,
									],
								),
								el("div", { style: "display:flex;gap:6px;flex-shrink:0;" }, [
									el("button", {
										type: "button",
										textContent: "Test",
										style: "padding:4px 10px;cursor:pointer;",
										onClick: () => testHost(h.id),
									}),
									el("button", {
										type: "button",
										textContent: "Remove",
										style: "padding:4px 10px;cursor:pointer;",
										onClick: () => removeHost(h.id),
									}),
								]),
							],
						);
						listWrap.appendChild(row);
					}
				}
			};

			const intro = el("p", {
				style: "margin:0;opacity:0.8;",
				textContent:
					"Connect remote SSH hosts using ~/.ssh/config, ssh-agent, or an explicit identity file path (-i). Passwords and private keys are never stored.",
			});

			const statusWrap = el("div");
			const listWrap = el("div", {
				style: "display:flex;flex-direction:column;gap:8px;",
			});

			const inputStyle =
				"padding:6px 8px;border:1px solid rgba(128,128,128,0.35);border-radius:6px;background:transparent;color:inherit;";
			const idInput = el("input", {
				type: "text",
				name: "id",
				placeholder: "Name (e.g. devbox)",
				required: true,
				style: inputStyle,
			});
			const targetInput = el("input", {
				type: "text",
				name: "target",
				placeholder: "Target (user@host or ~/.ssh/config alias)",
				required: true,
				style: inputStyle,
			});
			const keyInput = el("input", {
				type: "text",
				name: "identityFile",
				placeholder: "Identity file path (-i, optional)",
				style: inputStyle,
			});
			const portInput = el("input", {
				type: "number",
				name: "port",
				placeholder: "Port (optional)",
				min: "1",
				max: "65535",
				style: inputStyle,
			});
			const cwdInput = el("input", {
				type: "text",
				name: "defaultCwd",
				placeholder: "Default remote cwd (optional)",
				style: inputStyle,
			});

			const form = el(
				"form",
				{
					style:
						"display:flex;flex-direction:column;gap:8px;padding-top:8px;border-top:1px solid rgba(128,128,128,0.2);",
					onSubmit: (ev) => {
						ev.preventDefault();
						const payload = {
							id: idInput.value.trim(),
							target: targetInput.value.trim(),
						};
						if (keyInput.value.trim()) {
							payload.identityFile = keyInput.value.trim();
						}
						if (portInput.value.trim()) {
							payload.port = Number(portInput.value.trim());
						}
						if (cwdInput.value.trim()) {
							payload.defaultCwd = cwdInput.value.trim();
						}
						addHost(payload, form);
					},
				},
				[
					el("strong", { textContent: "Add SSH Host" }),
					idInput,
					targetInput,
					el("div", { style: "display:flex;gap:8px;" }, [keyInput, portInput]),
					cwdInput,
					el("div", {}, [
						el("button", {
							type: "submit",
							textContent: "Add Host",
							style: "padding:6px 12px;cursor:pointer;",
						}),
					]),
				],
			);
			for (const part of [intro, statusWrap, listWrap, form]) {
				root.appendChild(part);
			}

			render();
			void loadHosts();

			return () => {
				disposed = true;
				root.remove();
			};
		},
	});

	return () => {
		dispose();
	};
}
