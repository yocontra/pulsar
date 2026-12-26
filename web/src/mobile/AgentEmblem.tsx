import { memo, useEffect, useRef } from "react";
import { drawEmblem, type EmblemMood } from "./emblem.ts";

const SIZES = {
	sm: 32,
	md: 44,
	lg: 52,
} as const;

interface Entry {
	canvas: HTMLCanvasElement;
	ctx: CanvasRenderingContext2D;
	size: number;
	id: string;
	mood: EmblemMood;
	visible: boolean;
}

const entries = new Set<Entry>();
let rafId: number | null = null;
let lastFrame = 0;
let io: IntersectionObserver | null = null;
const FRAME_MS = 1000 / 30;
const canvasToEntry = new WeakMap<Element, Entry>();

function reducedMotion(): boolean {
	return (
		typeof matchMedia === "function" &&
		matchMedia("(prefers-reduced-motion: reduce)").matches
	);
}

function paint(e: Entry, timeSec: number) {
	const dpr = Math.min(2, globalThis.devicePixelRatio || 1);
	const px = Math.round(e.size * dpr);
	if (e.canvas.width !== px || e.canvas.height !== px) {
		e.canvas.width = px;
		e.canvas.height = px;
	}
	e.ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
	e.ctx.clearRect(0, 0, e.size, e.size);
	drawEmblem(e.ctx, e.size, e.size, e.id, e.mood, timeSec);
}

function tick(now: number) {
	rafId = null;
	if (document.hidden || reducedMotion()) return;
	if (now - lastFrame < FRAME_MS) {
		rafId = requestAnimationFrame(tick);
		return;
	}
	lastFrame = now;
	const t = now / 1000;
	let active = false;
	for (const e of entries) {
		if (!e.visible) continue;
		if (e.mood === "asleep") continue;
		active = true;
		paint(e, t);
	}
	if (active) rafId = requestAnimationFrame(tick);
}

function ensureLoop() {
	if (rafId !== null || document.hidden || reducedMotion()) return;
	for (const e of entries) {
		if (e.visible && e.mood !== "asleep") {
			rafId = requestAnimationFrame(tick);
			return;
		}
	}
}

function getObserver(): IntersectionObserver | null {
	if (typeof IntersectionObserver === "undefined") return null;
	if (!io) {
		io = new IntersectionObserver(
			(list) => {
				for (const item of list) {
					const e = canvasToEntry.get(item.target);
					if (!e) continue;
					e.visible = item.isIntersecting;
					if (e.visible) paint(e, performance.now() / 1000);
				}
				ensureLoop();
			},
			{ rootMargin: "80px" },
		);
		document.addEventListener("visibilitychange", () => {
			if (!document.hidden) ensureLoop();
		});
	}
	return io;
}

export const AgentEmblem = memo(function AgentEmblem({
	id,
	mood,
	size = "md",
	className,
}: {
	id: string;
	mood: EmblemMood;
	size?: keyof typeof SIZES;
	className?: string;
}) {
	const ref = useRef<HTMLCanvasElement>(null);
	const px = SIZES[size];
	useEffect(() => {
		const canvas = ref.current;
		if (!canvas) return;
		const ctx = canvas.getContext("2d");
		if (!ctx) return;
		const entry: Entry = {
			canvas,
			ctx,
			size: px,
			id,
			mood,
			visible: true,
		};
		entries.add(entry);
		canvasToEntry.set(canvas, entry);
		paint(entry, reducedMotion() ? 0 : performance.now() / 1000);
		const obs = getObserver();
		if (obs) obs.observe(canvas);
		else ensureLoop();
		return () => {
			entries.delete(entry);
			canvasToEntry.delete(canvas);
			obs?.unobserve(canvas);
		};
	}, [id, mood, px]);

	return (
		<canvas
			ref={ref}
			aria-hidden="true"
			tabIndex={-1}
			className={className ? `cw-emblem ${className}` : "cw-emblem"}
			style={{ width: px, height: px }}
		/>
	);
});
