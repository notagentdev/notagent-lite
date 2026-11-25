import type { RgbColor } from "@notagent-lite/tui";

/** One shimmer frame every 32 ms: the step at which the band moves less than one character per frame. */
export const SHIMMER_FRAME_MS = 32;

const SWEEP_MS = 2000;
/** Blank positions before and after the text, so the band enters and leaves instead of appearing. */
const PADDING = 10;
const BAND_HALF_WIDTH = 5;
/** The band never fades the text completely. */
const MAX_FADE = 0.9;

/**
 * The colour the band pulls the text toward when the terminal did not report its background: black for light
 * text (Rec. 601 luma above 127.5), white for dark text.
 */
export function fadeTowardBackground(base: RgbColor): RgbColor {
	const luma = 0.299 * base.r + 0.587 * base.g + 0.114 * base.b;
	return luma > 127.5 ? { r: 0, g: 0, b: 0 } : { r: 255, g: 255, b: 255 };
}

/**
 * `text` with a band of fading colour at the position `elapsedMs` puts it. The position comes from the time,
 * not a frame count, so a dropped frame shifts nothing. One escape per run of equal colour; ends with `ESC[39m`.
 */
export function shimmer(text: string, base: RgbColor, fade: RgbColor, elapsedMs: number): string {
	return shimmerSlice(text, base, fade, elapsedMs, 0, Number.POSITIVE_INFINITY);
}

/**
 * The characters `[start, end)` of a shimmered `text`, coloured as they are within the whole text. A prefix
 * that sits in a gutter is drawn this way, so it shimmers with its message without being wrapped with it.
 */
export function shimmerSlice(
	text: string,
	base: RgbColor,
	fade: RgbColor,
	elapsedMs: number,
	start: number,
	end: number,
): string {
	const characters = [...text];
	const period = characters.length + PADDING * 2;
	const position = ((((elapsedMs % SWEEP_MS) + SWEEP_MS) % SWEEP_MS) / SWEEP_MS) * period;
	let output = "";
	let current = "";
	characters.slice(start, end).forEach((character, offset) => {
		const amount = fadeAt(start + offset, position);
		const color = `\x1b[38;2;${mix(base.r, fade.r, amount)};${mix(base.g, fade.g, amount)};${mix(base.b, fade.b, amount)}m`;
		if (color !== current) {
			output += color;
			current = color;
		}
		output += character;
	});
	return output === "" ? "" : `${output}\x1b[39m`;
}

/** How far into the fade the band pushes the character at `index`: a raised cosine, so the band has no edge. */
export function fadeAt(index: number, position: number): number {
	const distance = Math.abs(index + PADDING - position);
	if (distance > BAND_HALF_WIDTH) return 0;
	return 0.5 * (1 + Math.cos(Math.PI * (distance / BAND_HALF_WIDTH))) * MAX_FADE;
}

function mix(from: number, to: number, amount: number): number {
	return Math.min(255, Math.max(0, Math.round(from * (1 - amount) + to * amount)));
}
