import { writeFile } from "node:fs/promises";

const path = process.env.MCP_TEST_PID_PATH;
if (!path) throw new Error("The fixture needs a PID path");
await writeFile(path, String(process.pid));
await import("./stdio-fixture.ts");
