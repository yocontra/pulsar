/** The rows that hold the reader's place while the content above them changes. */
export interface Place {
	sc: HTMLElement;
	marks: { el: Element; top: number }[];
}

/** `top` counts from the start of the content, so a scroll does not change it. */
export const markPlace = (el: Element, sc: HTMLElement) => ({
	el,
	top: el.getBoundingClientRect().top + sc.scrollTop,
});

/** Scrolls by the distance that the content moved. */
export function holdPlace(place: Place): void {
	const { sc } = place;
	const marks = place.marks.filter((mark) => mark.el.isConnected);
	const m = marks[0];
	if (!m) return;
	const moved = markPlace(m.el, sc).top - m.top;
	if (Math.abs(moved) < 1) return;
	sc.scrollTop += moved;
	place.marks = marks.map((mark) => markPlace(mark.el, sc));
}
