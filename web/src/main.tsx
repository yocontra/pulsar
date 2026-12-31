import "./features.ts";
import { createRoot } from "react-dom/client";
import { App } from "./App.tsx";
import { api, request, setSessionToken } from "./api/client.ts";
import { reportLoad } from "./lib/load-report.ts";
import {
	pluginsReady,
	registerCommand,
	registerPage,
	registerPaletteProvider,
	registerSettingsSection,
	registerSlot,
} from "./lib/registry.tsx";
import { boot, hello, setDataLayer } from "./lib/store.ts";
import { toast } from "./lib/toast.ts";

setDataLayer(() => import("./data/bridge.ts"));

const registry = {
	registerCommand,
	registerPage,
	registerPaletteProvider,
	registerSettingsSection,
	registerSlot,
};

const vv = window.visualViewport;
if (vv) {
	const root = document.documentElement;
	// No screen leaves less than this above a keyboard.
	const LEAST_VISIBLE = 60;
	const update = () => {
		// When a phone unfolds with the keyboard open, iOS can report a negative
		// height until the keyboard closes. Keep the page at its full height, and
		// close the keyboard so that iOS measures again.
		if (root.dataset.platform === "phone" && vv.height < LEAST_VISIBLE) {
			root.removeAttribute("data-vv");
			root.style.removeProperty("--vvh");
			root.style.removeProperty("--vv-top");
			root.style.setProperty("--kb", "0px");
			if (document.activeElement instanceof HTMLElement)
				document.activeElement.blur();
			return;
		}
		const phone = root.dataset.platform === "phone" && vv.scale <= 1.01;
		const fullH = Math.min(
			root.clientHeight,
			window.innerHeight || root.clientHeight,
		);
		const open = phone && (vv.height < fullH - 1 || vv.offsetTop > 0.5);
		root.toggleAttribute("data-vv", open);
		if (open) {
			root.style.setProperty("--vvh", `${Math.round(vv.height)}px`);
			root.style.setProperty("--vv-top", `${Math.round(vv.offsetTop)}px`);
			root.style.setProperty("--kb", "0px");
			return;
		}
		root.style.removeProperty("--vvh");
		root.style.removeProperty("--vv-top");
		const covered = window.innerHeight - vv.height - vv.offsetTop;
		root.style.setProperty("--kb", `${Math.max(0, Math.round(covered))}px`);
	};
	document.addEventListener(
		"touchend",
		(e) => {
			const t = e.target;
			if (
				root.dataset.platform === "phone" &&
				t instanceof HTMLTextAreaElement &&
				t.closest(".m-composer") &&
				document.activeElement !== t
			) {
				e.preventDefault();
				t.focus({ preventScroll: true });
			}
		},
		{ capture: true, passive: false },
	);
	vv.addEventListener("resize", update);
	vv.addEventListener("scroll", update);
	window.addEventListener("resize", update);
	window.addEventListener("orientationchange", update);
	update();
}

const root = document.getElementById("app");
if (root) {
	root.textContent = "";
	const appRoot = createRoot(root);
	if (location.pathname === "/shared")
		location.replace(
			location.hash.length > 1 ? `/#/a/${location.hash.slice(1)}` : "/",
		);
	else {
		appRoot.render(<App />);
		void boot()
			.then(async () => {
				try {
					if (hello.value?.sharedAccess) return;
					const { loadWebPluginExtensions } = await import(
						"./lib/plugin-runtime.tsx"
					);
					await loadWebPluginExtensions();
				} catch {}
			})
			.finally(() => {
				pluginsReady.value = "ready";
			});
	}
	document.documentElement.setAttribute("data-booted", "");
}

const e2e = (window as { __pulsarE2E?: Record<string, unknown> }).__pulsarE2E;
if (e2e && typeof e2e === "object")
	Object.assign(e2e, { toast, api, request, setSessionToken, ...registry });

if (
	"serviceWorker" in navigator &&
	import.meta.env.PROD &&
	window.isSecureContext
) {
	const registerSw = () =>
		navigator.serviceWorker.register("/sw.js").then(
			(reg) =>
				reg?.addEventListener("updatefound", () => {
					const w = reg.installing;
					w?.addEventListener("statechange", () => {
						if (w.state === "redundant" && reg.active !== w)
							void reportLoad("sw-install", {
								name: "InstallError",
								message: "the service worker did not install",
							});
					});
				}),
			(err: unknown) => void reportLoad("sw-register", err),
		);
	requestAnimationFrame(() => setTimeout(registerSw, 0));
}
