import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { describe, expect, it } from "vitest";
import { parsePackageSource } from "../../src/packages/index.ts";

const base = resolve("config");
const parse = (source: string) => parsePackageSource(source, base);

describe("package sources", () => {
	it.each(["", "1", "1.2.3", "^1.2.3", "~1.2", "v1.2.3-beta.1+build", ">=1 <2 || 3.x", "1.0 - 2.0", "*", "next"])(
		"recognizes npm selector %j and identifies it by package name",
		(selector) => {
			const spec = selector ? `@owner/my-package@${selector}` : "@owner/my-package";
			expect(parse(` npm:${spec} `)).toMatchObject({
				kind: "npm",
				identity: "npm:@owner/my-package",
				name: "@owner/my-package",
				spec,
				selector,
			});
		},
	);

	it("recognizes git shorthand, https, ssh, historical SCP syntax, and ref spellings", () => {
		for (const [source, ref, url] of [
			["git:GitHub.COM/owner/repo@release/v1", "release/v1", "https://github.com/owner/repo"],
			["https://github.com:443/owner/repo.git#v1.0", "v1.0", "https://github.com/owner/repo.git"],
			["ssh://git@github.com:22/owner/repo.git", undefined, "ssh://git@github.com/owner/repo.git"],
			["git:git@github.com:owner/repo.git@main", "main", "git@github.com:owner/repo.git"],
			["git@github.com:owner/repo.git", undefined, "git@github.com:owner/repo.git"],
		]) {
			if (source === undefined) throw new Error("Missing test source");
			expect(parse(source)).toMatchObject({ kind: "git", identity: `git:${url}`, url, ref });
		}
		expect(parse("ssh://git@gitlab.example:2222/team/nested/pi.git")).toMatchObject({
			identity: "git:ssh://git@gitlab.example:2222/team/nested/pi.git",
		});
	});

	it("resolves equivalent local paths relative to their base and expands the home directory", () => {
		const home = resolve("home");
		const path = join(base, "pkg");
		const expected = {
			kind: "local",
			path,
			identity: `local:${process.platform === "win32" ? path.toLowerCase() : path}`,
		};
		expect(parse("./fixtures/../pkg")).toMatchObject(expected);
		expect(parse(pathToFileURL(path).href)).toMatchObject(expected);
		expect(parsePackageSource("~/pkg", base, home)).toMatchObject({ path: join(home, "pkg") });
		expect(parse("npm:file:./pkg.tgz")).toMatchObject({ kind: "tarball", path: join(base, "pkg.tgz") });
	});

	it.each([
		"--version",
		"npm:--global",
		"npm:@owner/--help",
		"npm:foo@-latest",
		"npm:foo@",
		"npm:foo@https://example.org/a",
		"npm:foo@latest;whoami",
		"npm:foo@1\n--global",
		"npm:foo$(whoami)",
		"npm:../foo",
		"npm:@owner/../foo",
		"npm:foo@1 && whoami",
		"npm:file:../package.tgz",
		"npm:file:./package;name.tgz",
		"git:--upload-pack=arg",
		"git:github.com/owner/../repo",
		"git:github.com/owner/repo@../main",
		"git:github.com/owner/repo@-main",
		"git:github.com/owner/repo@main;whoami",
		"git:github.com/owner/repo@a@b",
		"git:github.com/owner/repo@branch.lock",
		"https://github.com/owner/%2E%2e/repo",
		"https://github.com/owner/repo?param=value",
		"ssh://-option@example.org/owner/repo",
		"ssh://git@example.org:65536/owner/repo",
		"git:file:///tmp/%2E%2e/repo",
		"git:ext::program",
		"ext::program",
	])("rejects unsafe package source %j", (source) => {
		expect(() => parse(source)).toThrow();
	});
});

it("A different transport or SSH account cannot reuse an unrelated installed checkout", () => {
	const remotes = [
		"http://example.org/owner/repo",
		"https://example.org/owner/repo",
		"ssh://first@example.org/owner/repo",
		"ssh://second@example.org/owner/repo",
		"ssh://first@example.org:2222/owner/repo",
		"first@example.org:owner/repo",
	];
	expect(new Set(remotes.map((remote) => parse(remote).identity)).size).toBe(remotes.length);
	expect(parse("ssh://first@EXAMPLE.ORG:022/owner/repo").identity).toBe(parse(remotes[2] ?? "").identity);
});
