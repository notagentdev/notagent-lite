export const BRACKETED_PASTE_START = "\x1b[200~";
const BRACKETED_PASTE_END = "\x1b[201~";
const MAX_PASTE_BYTES = 8 * 1024 * 1024;

export class PasteBuffer {
	private blocks: string[] = [];
	private parts: string[] = [];
	private tail = "";
	private bytes = 0;
	private discarded = false;

	push(chunk: string): { content: string | undefined; remaining: string } | undefined {
		const text = this.tail + chunk;
		const end = text.indexOf(BRACKETED_PASTE_END);
		let boundary = end === -1 ? Math.max(0, text.length - BRACKETED_PASTE_END.length + 1) : end;
		const last = text.charCodeAt(boundary - 1);
		const next = text.charCodeAt(boundary);
		if (last >= 0xd800 && last <= 0xdbff && next >= 0xdc00 && next <= 0xdfff) boundary--;
		if (!this.discarded && boundary > 0) {
			const part = text.slice(0, boundary);
			this.bytes += Buffer.byteLength(part);
			if (this.bytes > MAX_PASTE_BYTES) {
				this.blocks = [];
				this.parts = [];
				this.discarded = true;
			} else {
				this.parts.push(part);
				// Coalesce tiny chunks so their metadata cannot dominate the byte budget.
				if (this.parts.length === 1024) {
					this.blocks.push(this.parts.join(""));
					this.parts = [];
				}
			}
		}
		if (end === -1) {
			this.tail = text.slice(boundary);
			return undefined;
		}
		return {
			content: this.discarded ? undefined : this.blocks.concat(this.parts).join(""),
			remaining: text.slice(end + BRACKETED_PASTE_END.length),
		};
	}
}
