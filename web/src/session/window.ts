const WINDOW = 300;
const STEP = 50;
/** Events that stay mounted. One size in every state, so scrolling up never hides the newest events. */
export const SPAN = WINDOW + STEP;

/**
 * Start of the window at the live end. It moves in steps: a new start gives the
 * first message a new key, and React then mounts the whole message again.
 */
//@ verify
//@ requires count >= 0
//@ ensures 0 <= \result && \result <= count
//@ ensures count < \result + SPAN
//@ ensures \result % STEP === 0
export const latestStart = (count: number) =>
	Math.floor(Math.max(0, count - WINDOW) / STEP) * STEP;

/** True when the transcript shrank and `start` now hides almost everything. */
//@ verify
//@ requires count >= 0
//@ ensures start <= latestStart(count) ==> !\result
//@ ensures start > count ==> \result
export const startLost = (start: number, count: number) =>
	start > latestStart(count + STEP);
