import { type TUnsafe, Type } from "typebox";

export * from "@earendil-works/pi-ai/compat";
export type { Static, TSchema } from "typebox";
export { Type };

export function StringEnum<const T extends readonly string[]>(
	values: T,
	options?: { description?: string; default?: T[number] },
): TUnsafe<T[number]> {
	return Type.Unsafe<T[number]>({ type: "string", enum: [...values], ...options });
}
