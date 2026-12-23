// Larger Text: CSS cannot ask for the root font size (a rem media query reads
// the browser default, not Dynamic Type), so mark it on <html>. Rows use
// `html[data-text-size="large"]` to stack what shares a line at 17 px.
const LARGE_PX = 20;

function mark() {
	const root = document.documentElement;
	const px = Number.parseFloat(getComputedStyle(root).fontSize);
	if (px >= LARGE_PX) root.dataset.textSize = "large";
	else delete root.dataset.textSize;
}

if (typeof document !== "undefined" && typeof ResizeObserver !== "undefined") {
	// One rem wide: its box changes when the text size setting does.
	const probe = document.createElement("div");
	probe.setAttribute("aria-hidden", "true");
	probe.style.position = "absolute";
	probe.style.width = "1rem";
	probe.style.height = "1px";
	probe.style.visibility = "hidden";
	probe.style.pointerEvents = "none";
	const start = () => {
		document.body.append(probe);
		new ResizeObserver(mark).observe(probe);
		mark();
	};
	if (document.body) start();
	else document.addEventListener("DOMContentLoaded", start, { once: true });
}
