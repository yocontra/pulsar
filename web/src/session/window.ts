const WINDOW = 300;
const STEP = 50;
/** Events that stay mounted. One size in every state, so scrolling up never hides the newest events. */
export const SPAN = WINDOW + STEP;

/**
 * Start of the window at the live end. It moves in steps: a new start gives the
 * first message a new key, and React then mounts the whole message again.
 */
//@ verify
//@ requires Number.isSafeInteger(count) && 0 <= count && count <= 4294967345
//@ ensures 0 <= \result && \result <= count
//@ ensures count - SPAN < \result
//@ ensures count <= WINDOW ==> \result === 0
//@ ensures count > WINDOW ==> \result === count - WINDOW - ((count - WINDOW) % STEP)
export const latestStart = (count: number) =>
	count <= WINDOW ? 0 : count - WINDOW - ((count - WINDOW) % STEP);

/** True when the transcript shrank and `start` now hides almost everything. */
//@ verify
//@ requires Number.isSafeInteger(start) && Number.isSafeInteger(count) && 0 <= count && count <= 4294967295
//@ ensures start <= latestStart(count) ==> !\result
//@ ensures start > count ==> \result
export const startLost = (start: number, count: number) =>
	start > latestStart(count + STEP);
