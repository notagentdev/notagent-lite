/**
 * Wraps text in an SGR attribute the way chalk does: an inner close code is followed by the open code again,
 * so nested styling keeps the attribute, and every line is wrapped separately, so a line split never leaves
 * the attribute open across rows. Empty text stays empty.
 */
function attribute(open: string, close: string): (text: string) => string {
	return (text) => {
		if (text === "") return "";
		const reopened = text.includes(close) ? text.replaceAll(close, close + open) : text;
		const perLine = reopened.includes("\n") ? reopened.replace(/\r?\n/g, `${close}$&${open}`) : reopened;
		return open + perLine + close;
	};
}

export const bold = attribute("\x1b[1m", "\x1b[22m");
export const italic = attribute("\x1b[3m", "\x1b[23m");
export const underline = attribute("\x1b[4m", "\x1b[24m");
export const inverse = attribute("\x1b[7m", "\x1b[27m");
export const strikethrough = attribute("\x1b[9m", "\x1b[29m");
