import { types } from "node:util";

export const maxRpcResponseBytes = 16 * 1024 * 1024;

class ResponseTooLarge extends Error {}

/** Counts bytes while traversing the record so even one huge string has bounded serialization cost. */
export function encodeResponse(record: object, limit = maxRpcResponseBytes): string | undefined {
	let remaining = limit - 1;
	let pending = "";
	const chunks: string[] = [];
	const ancestors = new Set<object>();
	const put = (chunk: string) => {
		remaining -= Buffer.byteLength(chunk);
		if (remaining < 0) throw new ResponseTooLarge();
		pending += chunk;
		if (pending.length >= 16_384) {
			chunks.push(pending);
			pending = "";
		}
	};
	const writeString = (value: string) => {
		if (value.length + 2 > remaining) throw new ResponseTooLarge();
		if (value.length <= 4_096) {
			put(JSON.stringify(value));
			return;
		}
		put('"');
		for (let start = 0; start < value.length; ) {
			let end = Math.min(value.length, start + 4_096);
			const last = value.charCodeAt(end - 1);
			if (end < value.length && last >= 0xd800 && last <= 0xdbff) end--;
			put(JSON.stringify(value.slice(start, end)).slice(1, -1));
			start = end;
		}
		put('"');
	};
	const stack: {
		value: object;
		fields: Iterator<readonly [string | undefined, unknown]>;
		index: number;
		close: "]" | "}";
		first: boolean;
	}[] = [];
	function* fields(value: object): Generator<readonly [string | undefined, unknown]> {
		if (Array.isArray(value)) {
			const length = value.length;
			for (let index = 0; index < length; index++) yield [undefined, value[index]];
			return;
		}
		for (const key of Object.keys(value)) yield [key, Reflect.get(value, key)];
	}
	function normalize(value: unknown, key: string): unknown {
		if ((typeof value === "object" && value !== null) || typeof value === "function" || typeof value === "bigint") {
			const toJSON: unknown = typeof value === "bigint" ? Object(value).toJSON : Reflect.get(value, "toJSON");
			if (typeof toJSON === "function") value = Reflect.apply(toJSON, value, [key]);
		}
		if (types.isNumberObject(value)) return Number(value);
		if (types.isStringObject(value)) return String(value);
		if (types.isBooleanObject(value)) return Boolean.prototype.valueOf.call(value);
		if (types.isBigIntObject(value)) return BigInt.prototype.valueOf.call(value);
		return value;
	}
	const write = (value: unknown): void => {
		if (typeof value === "string") {
			writeString(value);
			return;
		}
		if (value === null || typeof value !== "object") {
			put(JSON.stringify(value) ?? "null");
			return;
		}
		if (ancestors.has(value)) throw new TypeError("Circular RPC response");
		ancestors.add(value);
		const isArray = Array.isArray(value);
		put(isArray ? "[" : "{");
		stack.push({ value, fields: fields(value), close: isArray ? "]" : "}", first: true, index: 0 });
	};
	try {
		write(normalize(record, ""));
		for (let parent = stack.at(-1); parent; parent = stack.at(-1)) {
			const field = parent.fields.next();
			if (field.done) {
				put(parent.close);
				ancestors.delete(parent.value);
				stack.pop();
				continue;
			}
			const [key, raw] = field.value;
			const value = normalize(raw, key ?? String(parent.index++));
			if (key !== undefined && (value === undefined || typeof value === "function" || typeof value === "symbol"))
				continue;
			if (!parent.first) put(",");
			parent.first = false;
			if (key !== undefined) {
				writeString(key);
				put(":");
			}
			write(value);
		}
		chunks.push(pending, "\n");
		return chunks.join("");
	} catch (error) {
		if (error instanceof ResponseTooLarge) return undefined;
		throw error;
	}
}
