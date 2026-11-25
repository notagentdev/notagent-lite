import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { writeFileAtomic } from "../../fs/index.ts";

export async function writeOutputFile(
	prefix: string,
	extension: string,
	content: string | Uint8Array,
): Promise<string> {
	const path = join(tmpdir(), `${prefix}-${randomUUID()}${extension}`);
	await writeFileAtomic(path, content, { mode: 0o600 });
	return path;
}
