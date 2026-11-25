import { createServer } from "node:net";
import { describe, expect, it, vi } from "vitest";
import {
	authorizeUrl,
	deviceCode,
	deviceFixture,
	deviceUrl,
	loginTestTimeoutMs,
	loginWaitOptions,
	oauthFixture,
} from "../modes/interactive/oauth-fixture.ts";
import { fixture, piped } from "./fixture.ts";

const { openBrowser } = vi.hoisted(() => ({ openBrowser: vi.fn(async () => true) }));
vi.mock("../../src/process/index.ts", async (load) => ({
	...(await load<typeof import("../../src/process/index.ts")>()),
	openBrowser,
}));

async function setup() {
	openBrowser.mockClear();
	const oauth = oauthFixture();
	const { run } = await fixture();
	const stdin = Object.assign(piped(), { isTTY: true });
	const result = run(["auth", "login", oauth.provider.id, "--offline"], {
		stdin,
		modelOptions: { providerFactories: { [oauth.provider.id]: () => oauth.provider } },
	});
	try {
		await vi.waitFor(() => expect(result.stderr.text()).toContain("paste the authorization code"), loginWaitOptions);
		return { ...result, oauth, stdin };
	} catch (error) {
		result.signals.emit("SIGINT");
		stdin.end();
		await result.done;
		throw error;
	}
}

describe("auth login", { timeout: loginTestTimeoutMs }, () => {
	it("prints browser instructions and URL to stderr, opens it and accepts a manual code from the terminal", async () => {
		const { done, stdin, stderr, stdout } = await setup();
		try {
			expect(stderr.text()).toContain(`Complete fixture login.\n${authorizeUrl}`);
			expect(openBrowser).toHaveBeenCalledExactlyOnceWith(authorizeUrl, expect.anything());
			expect(stdout.text()).toBe("");
			stdin.write("fixture-code\r");
			expect(await done).toBe(0);
		} finally {
			stdin.end();
			await done;
		}
	});

	it("prints the device code and continues when the browser opener is unavailable", async () => {
		openBrowser.mockResolvedValueOnce(false);
		const device = deviceFixture();
		const { run } = await fixture();
		const { done, stdout, stderr } = run(["auth", "login", device.provider.id, "--offline"], {
			modelOptions: { providerFactories: { [device.provider.id]: () => device.provider } },
		});
		try {
			await vi.waitFor(() => expect(stderr.text()).toContain("open the URL yourself"), loginWaitOptions);
			expect(stderr.text()).toContain(`${deviceUrl} and enter ${deviceCode}`);
			expect(stdout.text()).toBe("");
		} finally {
			device.finish();
		}
		expect(await done).toBe(0);
	});

	it.each(["terminal", "signal"])("closes the callback server on Ctrl+C via %s", async (source) => {
		const { oauth, done, stdin, signals } = await setup();
		try {
			if (source === "terminal") stdin.write("\x03");
			else signals.emit("SIGINT");
			expect(await done).toBe(130);
			expect(oauth.attemptsClosed).toBe(1);
			expect(openBrowser).toHaveBeenCalledOnce();
			const port = Number(new URL(oauth.redirect).port);
			const probe = createServer();
			await new Promise<void>((resolve, reject) => {
				probe.once("error", reject);
				probe.listen(port, "127.0.0.1", () => probe.close((error) => (error ? reject(error) : resolve())));
			});
		} finally {
			stdin.end();
		}
	});
});
