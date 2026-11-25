// Prints the environment variables the model providers read credentials from, one name per line.
// The start scripts use it for --no-env, so the list is the model layer's own and cannot go stale.
import { getAgentDir } from "../src/config/index.ts";
import { ModelRuntime } from "../src/models/index.ts";

const runtime = await ModelRuntime.create({ agentDir: getAgentDir() });
try {
	process.stdout.write(`${(await runtime.credentialEnvironment()).join("\n")}\n`);
} finally {
	await runtime.close();
}
