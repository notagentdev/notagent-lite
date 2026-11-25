import { execFile } from "node:child_process";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { expect, it } from "vitest";
import { oauthErrorHtml, oauthSuccessHtml } from "../../src/branding/sign-in-page.ts";

const run = promisify(execFile);
const probe = fileURLToPath(new URL("./callback-probe.ts", import.meta.url));
/** The first path of notagent's mark, and a colour that only the provider layer's own mark uses. */
const NOTAGENT_MARK = "M96 66H77C69 66 65 70 65 78";
const PROVIDER_MARK = "#F09082";

async function served(mode: "own" | "provider"): Promise<string> {
	const { stdout } = await run(process.execPath, ["--conditions=notagent-lite-source", probe, mode]);
	return stdout;
}

it("renders the success and the failure page with notagent's mark and escaped text", () => {
	const success = oauthSuccessHtml('Signed in to <Provider> & "friends".');
	expect(success).toContain("<title>Authentication successful</title>");
	expect(success).toContain(NOTAGENT_MARK);
	expect(success).toContain("Signed in to &lt;Provider&gt; &amp; &quot;friends&quot;.");
	expect(success).not.toContain('class="details"');
	const failure = oauthErrorHtml("Sign-in failed.", "<script>alert('x')</script>");
	expect(failure).toContain("<title>Authentication failed</title>");
	expect(failure).toContain('<div class="details">&lt;script&gt;alert(&#39;x&#39;)&lt;/script&gt;</div>');
});

it("makes the provider layer's own callback server serve notagent's page", async () => {
	const page = await served("own");
	expect(page).toContain("Signed in to Fixture. You may now close this page.");
	expect(page).toContain(NOTAGENT_MARK);
	expect(page).not.toContain(PROVIDER_MARK);
});

it("would serve the provider layer's mark without the registration, so the check above means something", async () => {
	const page = await served("provider");
	expect(page).toContain(PROVIDER_MARK);
	expect(page).not.toContain(NOTAGENT_MARK);
});
