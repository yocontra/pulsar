import { useEffect, useRef } from "react";
import { effect } from "../base/signals.ts";
import {
	back,
	canLeave,
	hrefFor,
	motion,
	type Route,
	stack,
} from "../lib/router.ts";
import { sessionless } from "../lib/sessionless.ts";
import { IonNav } from "../mobile-ui/ionic.ts";
import { loadIonicLazy } from "../mobile-ui/lazyIonic.ts";
import { pagesOf } from "../mobile-ui/stack-pages.ts";
import { PageFor, preloadPage } from "./pages.tsx";

export const isOverlay = (r: Route) =>
	r.view === "node" ||
	r.view === "broadcast" ||
	(r.view === "approval" && sessionless(r.id));

const component = (r: Route) => () => <PageFor route={r} />;

// Ionic starts swipe-back up to 50 px from the screen edge. A conversation has
// code, tables and diffs that scroll sideways there, so on it the drag must
// start in the page gutter.
const CONVERSATION_EDGE = 20;

export function PhoneNav() {
	const ref = useRef<HTMLIonNavElement>(null);
	useEffect(() => {
		const nav = ref.current;
		if (!nav) return;
		let actual: string[] = [];
		let busy = false;
		let chain: Promise<void> = Promise.resolve();
		let conversation = false;
		// Runs before Ionic's own touchstart listener on the nav.
		const onTouch = (e: TouchEvent) => {
			const x = e.touches[0]?.clientX;
			if (x === undefined) return;
			const fromEdge = document.dir === "rtl" ? window.innerWidth - x : x;
			// Ionic takes the page away before the app can ask about unsaved text.
			nav.swipeGesture =
				(!conversation || fromEdge <= CONVERSATION_EDGE) && canLeave();
		};
		document.addEventListener("touchstart", onTouch, {
			capture: true,
			passive: true,
		});

		const reconcile = async () => {
			const snapshot = stack.peek();
			const want = pagesOf(snapshot);
			const page = want.at(-1);
			conversation = page?.view === "agent" || page?.view === "subagent";
			nav.swipeGesture = true;
			const keys = want.map(hrefFor);
			let p = 0;
			while (p < actual.length && p < keys.length && actual[p] === keys[p]) p++;
			const motionOn = motion.peek() !== "none" && actual.length > 0;
			const ready = Promise.all([
				...want.slice(p).map(preloadPage),
				actual.length > 0 &&
					!nav.animation &&
					loadIonicLazy().then((lazy) => {
						nav.animation ??= document.documentElement.classList.contains("md")
							? lazy.mdTransitionAnimation
							: lazy.iosTransitionAnimation;
					}),
			]).catch(() => {});
			// Paint cold routes immediately. Keep the current view during short imports.
			if (actual.length)
				await Promise.race([ready, new Promise((r) => setTimeout(r, 100))]);
			if (snapshot !== stack.peek()) return;
			const animated = motionOn && !!nav.animation;
			const setAll = () =>
				nav.setPages(
					want.map((r) => ({ component: component(r) })),
					{ animated: false },
				);
			busy = true;
			try {
				if (p === actual.length && keys.length === p + 1 && p > 0)
					await nav.push(component(want[p]!), undefined, { animated });
				else if (p === keys.length && actual.length > p && p > 0)
					await nav.popTo(p - 1, { animated });
				else if (p !== actual.length || p !== keys.length) await setAll();
				// A swipe back that was under way took one more page away.
				if ((await nav.getLength()) !== keys.length) await setAll();
				actual = keys;
			} finally {
				busy = false;
			}
		};
		const queue = (_depth: number) => {
			chain = chain.then(reconcile, reconcile);
		};

		const onChange = async () => {
			if (busy) return;
			const len = await nav.getLength();
			if (busy || len >= actual.length) return;
			const popped = actual.length - len;
			actual = actual.slice(0, len);
			for (let i = 0; i < popped; i++) back({ animated: false });
		};
		nav.addEventListener("ionNavDidChange", onChange);
		const stop = effect(() => queue(stack.value.length));
		return () => {
			stop();
			nav.removeEventListener("ionNavDidChange", onChange);
			document.removeEventListener("touchstart", onTouch, { capture: true });
		};
	}, []);
	return <IonNav ref={ref} animated />;
}
