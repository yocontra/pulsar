import type { AgentRow } from "../api/types.ts";

export type EmblemMood = "waiting" | "working" | "idle" | "asleep";

export type Rgb = readonly [number, number, number];

// 12 luminous cosmic hues — deterministic per agent id.
export const EMBLEM_HUES: readonly Rgb[] = [
	[1, 0.43, 0.36], // coral
	[1, 0.63, 0.28], // solar orange
	[0.98, 0.82, 0.26], // starlight gold
	[0.6, 0.89, 0.28], // chartreuse
	[0.24, 0.85, 0.59], // aurora mint
	[0.18, 0.82, 0.78], // pulsar teal
	[0.26, 0.75, 0.98], // sky beacon
	[0.39, 0.64, 0.99], // azure
	[0.53, 0.55, 0.98], // indigo
	[0.69, 0.54, 0.99], // nebula violet
	[0.9, 0.48, 0.97], // orchid
	[0.98, 0.44, 0.57], // supernova rose
];

const SLEEP_RGB: Rgb = [0.52, 0.56, 0.64];
const WAIT_BLUE: Rgb = [0.04, 0.52, 1];
const TAU = Math.PI * 2;
const encoder = new TextEncoder();

export function fnv1a64(input: string): bigint {
	let h = 0xcbf29ce484222325n;
	for (const b of encoder.encode(input)) {
		h = BigInt.asUintN(64, (h ^ BigInt(b)) * 0x100000001b3n);
	}
	return h;
}

const pick = (h: bigint, shift: number, mod: number) =>
	Number((h >> BigInt(shift)) % BigInt(mod));

export interface EmblemTraits {
	hueIndex: number;
	hue: Rgb;
	phase: number;
	core: "star" | "diamond" | "orb" | "hex";
	ring: "tilt" | "dual" | "dashed" | "arcs";
	satellites: 1 | 2 | 3;
	rays: 4 | 6;
	tilt: number;
}

const CORES = ["star", "diamond", "orb", "hex"] as const;
const RINGS = ["tilt", "dual", "dashed", "arcs"] as const;

export function emblemTraits(id: string): EmblemTraits {
	const h = fnv1a64(id);
	const hueIndex = pick(h, 17, EMBLEM_HUES.length);
	return {
		hueIndex,
		hue: EMBLEM_HUES[hueIndex]!,
		phase: (pick(h, 29, 1000) / 1000) * TAU,
		core: CORES[pick(h, 0, CORES.length)]!,
		ring: RINGS[pick(h, 3, RINGS.length)]!,
		satellites: (1 + pick(h, 6, 3)) as 1 | 2 | 3,
		rays: pick(h, 9, 2) === 0 ? 4 : 6,
		tilt: -0.62 + (pick(h, 11, 100) / 100) * 1.24,
	};
}

export function emblemHue(id: string): Rgb {
	return emblemTraits(id).hue;
}

const mix = (a: Rgb, b: Rgb, t: number): Rgb => [
	a[0] + (b[0] - a[0]) * t,
	a[1] + (b[1] - a[1]) * t,
	a[2] + (b[2] - a[2]) * t,
];

export function rgbCss(c: Rgb, alpha = 1): string {
	return `rgba(${Math.round(c[0] * 255)},${Math.round(c[1] * 255)},${Math.round(c[2] * 255)},${alpha})`;
}

export function emblemCss(id: string, alpha = 1): string {
	return rgbCss(emblemHue(id), alpha);
}

export function moodOf(
	agent: Pick<AgentRow, "state" | "archived" | "softArchived">,
): EmblemMood {
	if (agent.archived || agent.softArchived) return "asleep";
	switch (agent.state) {
		case "needs-you":
			return "waiting";
		case "busy":
			return "working";
		case "idle":
			return "idle";
		default:
			return "asleep";
	}
}

function drawPolygon(
	ctx: CanvasRenderingContext2D,
	r: number,
	sides: number,
	rot = 0,
) {
	ctx.beginPath();
	for (let i = 0; i < sides; i++) {
		const a = rot + (i / sides) * TAU;
		const x = Math.cos(a) * r;
		const y = Math.sin(a) * r;
		if (i === 0) ctx.moveTo(x, y);
		else ctx.lineTo(x, y);
	}
	ctx.closePath();
}

function drawStar(
	ctx: CanvasRenderingContext2D,
	outer: number,
	inner: number,
	points: number,
	rot = 0,
) {
	ctx.beginPath();
	for (let i = 0; i < points * 2; i++) {
		const a = rot + (i / (points * 2)) * TAU;
		const r = i % 2 === 0 ? outer : inner;
		const x = Math.cos(a) * r;
		const y = Math.sin(a) * r;
		if (i === 0) ctx.moveTo(x, y);
		else ctx.lineTo(x, y);
	}
	ctx.closePath();
}

function drawOrbit(
	ctx: CanvasRenderingContext2D,
	rx: number,
	ry: number,
	angle: number,
	color: string,
	lineWidth: number,
	dashed = false,
	arcs = false,
) {
	ctx.save();
	ctx.rotate(angle);
	ctx.strokeStyle = color;
	ctx.lineWidth = lineWidth;
	ctx.lineCap = "round";
	if (dashed) ctx.setLineDash([lineWidth * 2.2, lineWidth * 2.2]);
	ctx.beginPath();
	if (arcs) {
		ctx.ellipse(0, 0, rx, ry, 0, -0.75, 0.75);
		ctx.stroke();
		ctx.beginPath();
		ctx.ellipse(0, 0, rx, ry, 0, Math.PI - 0.75, Math.PI + 0.75);
	} else {
		ctx.ellipse(0, 0, rx, ry, 0, 0, TAU);
	}
	ctx.stroke();
	ctx.restore();
}

function drawSatellite(
	ctx: CanvasRenderingContext2D,
	rx: number,
	ry: number,
	orbitAngle: number,
	theta: number,
	dotR: number,
	color: string,
) {
	const lx = Math.cos(theta) * rx;
	const ly = Math.sin(theta) * ry;
	const cos = Math.cos(orbitAngle);
	const sin = Math.sin(orbitAngle);
	const x = lx * cos - ly * sin;
	const y = lx * sin + ly * cos;
	ctx.beginPath();
	ctx.arc(x, y, dotR, 0, TAU);
	ctx.fillStyle = color;
	ctx.fill();
}

/**
 * Draws Pulsar's deterministic luminous beacon emblem for one agent.
 * Pure Canvas 2D — zero image or external font dependencies.
 */
export function drawEmblem(
	ctx: CanvasRenderingContext2D,
	width: number,
	height: number,
	id: string,
	mood: EmblemMood,
	time: number,
) {
	const tr = emblemTraits(id);
	const t = time + tr.phase;
	const cx = width / 2;
	const cy = height / 2;
	const s = Math.min(width, height);
	const body = mood === "asleep" ? SLEEP_RGB : tr.hue;
	const light = mix(body, [1, 1, 1], mood === "asleep" ? 0.14 : 0.45);
	const dark = mix(body, [0, 0, 0], 0.34);

	let scale = 1;
	let orbitSpeed = 0;
	let bobY = 0;
	let pulse = 0;

	if (mood === "waiting") {
		pulse = 0.5 + 0.5 * Math.sin(t * TAU * 0.9);
		const hop = Math.max(0, Math.sin(t * TAU * 0.9)) ** 2.4;
		scale = 0.96 + hop * 0.14;
		bobY = -hop * s * 0.04;
		orbitSpeed = t * 1.6;
	} else if (mood === "working") {
		pulse = 0.5 + 0.5 * Math.sin(t * TAU * 0.7);
		scale = 0.98 + Math.sin(t * TAU * 0.7) * 0.05;
		bobY = Math.sin(t * TAU * 0.5) * s * 0.025;
		orbitSpeed = t * 2.1;
	} else if (mood === "idle") {
		pulse = 0.25 + 0.15 * Math.sin(t * TAU * 0.25);
		scale = 1 + Math.sin(t * TAU * 0.25) * 0.025;
		orbitSpeed = t * 0.32;
	} else {
		orbitSpeed = 0;
	}

	// Waiting beacon aura + expanding radar ping.
	if (mood === "waiting") {
		const auraR = s * (0.45 + 0.07 * pulse);
		const aura = ctx.createRadialGradient(cx, cy, s * 0.05, cx, cy, auraR);
		aura.addColorStop(0, rgbCss(WAIT_BLUE, 0.48 + 0.22 * pulse));
		aura.addColorStop(1, rgbCss(WAIT_BLUE, 0));
		ctx.fillStyle = aura;
		ctx.beginPath();
		ctx.arc(cx, cy, auraR, 0, TAU);
		ctx.fill();

		const pingPhase = (t * 0.85) % 1;
		ctx.strokeStyle = rgbCss(WAIT_BLUE, (1 - pingPhase) * 0.72);
		ctx.lineWidth = Math.max(1.2, s * 0.032);
		ctx.beginPath();
		ctx.arc(cx, cy, s * (0.24 + pingPhase * 0.23), 0, TAU);
		ctx.stroke();
	} else if (mood === "working") {
		const auraR = s * 0.45;
		const aura = ctx.createRadialGradient(cx, cy, s * 0.04, cx, cy, auraR);
		aura.addColorStop(0, rgbCss(body, 0.28 + 0.14 * pulse));
		aura.addColorStop(1, rgbCss(body, 0));
		ctx.fillStyle = aura;
		ctx.beginPath();
		ctx.arc(cx, cy, auraR, 0, TAU);
		ctx.fill();
	}

	ctx.save();
	ctx.translate(cx, cy + bobY);
	ctx.scale(scale, scale);

	const coreR = s * 0.235;
	const rx = s * 0.39;
	const ry = s * 0.175;
	const lw = Math.max(1.2, s * 0.036);
	const ringAlpha = mood === "asleep" ? 0.32 : mood === "working" ? 0.78 : 0.56;
	const ringColor = rgbCss(
		mood === "waiting" ? mix(body, WAIT_BLUE, 0.45) : light,
		ringAlpha,
	);

	// Back orbital ring(s).
	if (tr.ring === "dual") {
		drawOrbit(ctx, rx, ry, tr.tilt + orbitSpeed * 0.28, ringColor, lw * 0.9);
		drawOrbit(
			ctx,
			rx * 0.92,
			ry * 0.95,
			tr.tilt + Math.PI * 0.48 - orbitSpeed * 0.22,
			rgbCss(light, ringAlpha * 0.7),
			lw * 0.85,
		);
	} else {
		drawOrbit(
			ctx,
			rx,
			ry,
			tr.tilt + orbitSpeed * 0.22,
			ringColor,
			lw,
			tr.ring === "dashed",
			tr.ring === "arcs",
		);
	}

	// Polar emission rays for active agents.
	if (mood === "working" || mood === "waiting") {
		const rayInner = coreR * 1.12;
		const rayOuter = coreR * (1.42 + 0.26 * pulse);
		ctx.strokeStyle = rgbCss(light, mood === "waiting" ? 0.72 : 0.48);
		ctx.lineWidth = lw * 0.78;
		ctx.lineCap = "round";
		const rot = mood === "working" ? orbitSpeed * 0.18 : 0;
		for (let i = 0; i < tr.rays; i++) {
			const a = rot + (i / tr.rays) * TAU;
			ctx.beginPath();
			ctx.moveTo(Math.cos(a) * rayInner, Math.sin(a) * rayInner);
			ctx.lineTo(Math.cos(a) * rayOuter, Math.sin(a) * rayOuter);
			ctx.stroke();
		}
	}

	// Luminous Pulsar core.
	if (mood !== "asleep") {
		ctx.shadowColor = rgbCss(mood === "waiting" ? WAIT_BLUE : body, 0.6);
		ctx.shadowBlur = s * 0.16;
	}
	const grad = ctx.createRadialGradient(
		-coreR * 0.3,
		-coreR * 0.32,
		coreR * 0.08,
		0,
		0,
		coreR * 1.15,
	);
	grad.addColorStop(0, rgbCss(light));
	grad.addColorStop(0.58, rgbCss(body));
	grad.addColorStop(1, rgbCss(dark));
	ctx.fillStyle = grad;

	const coreRot =
		mood === "working"
			? Math.sin(t * 1.1) * 0.14
			: mood === "waiting"
				? Math.sin(t * 2.1) * 0.1
				: 0;
	if (tr.core === "star") {
		drawStar(ctx, coreR * 1.18, coreR * 0.56, 4, coreRot - Math.PI / 4);
	} else if (tr.core === "diamond") {
		drawPolygon(ctx, coreR * 1.1, 4, coreRot - Math.PI / 2);
	} else if (tr.core === "hex") {
		drawPolygon(ctx, coreR * 1.04, 6, coreRot - Math.PI / 6);
	} else {
		ctx.beginPath();
		ctx.arc(0, 0, coreR, 0, TAU);
	}
	ctx.fill();
	ctx.shadowBlur = 0;

	// Crisp specular highlight inside core.
	ctx.fillStyle = `rgba(255,255,255,${mood === "asleep" ? 0.18 : 0.72})`;
	ctx.beginPath();
	ctx.arc(-coreR * 0.24, -coreR * 0.26, coreR * 0.22, 0, TAU);
	ctx.fill();

	// Orbiting satellite nodes.
	const satColor = mood === "asleep" ? rgbCss(SLEEP_RGB, 0.55) : "#fff";
	const satR = Math.max(1.6, s * 0.056);
	const baseOrbitAngle = tr.tilt + orbitSpeed * 0.22;
	for (let i = 0; i < tr.satellites; i++) {
		const theta = orbitSpeed * 0.95 + (i / tr.satellites) * TAU;
		drawSatellite(
			ctx,
			rx,
			ry,
			baseOrbitAngle,
			theta,
			satR * (i === 0 ? 1 : 0.78),
			satColor,
		);
	}

	ctx.restore();

	// Dormant sleep mark for offline/archived agents.
	if (mood === "asleep") {
		ctx.fillStyle = "rgba(255,255,255,0.48)";
		ctx.font = `700 ${Math.round(s * 0.2)}px ui-rounded, -apple-system, sans-serif`;
		ctx.fillText("z", cx + s * 0.24, cy - s * 0.24);
	}
}
