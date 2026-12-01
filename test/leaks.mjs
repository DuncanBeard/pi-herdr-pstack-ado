import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, lstatSync, readFileSync, readlinkSync, realpathSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../", import.meta.url));
const gitOptions = { cwd: root, encoding: "utf8", maxBuffer: 32 * 1024 * 1024, timeout: 30_000 };
const git = (...args) => execFileSync("git", args, gitOptions);

function visualStudioHost(text) {
	const urls = /(?:\b[a-z][a-z\d+.-]*:)?\/\/(?:[^/\s?#<>"'`]+@)?([a-z\d._%-]+)/gi;
	for (const [, host] of text.matchAll(urls)) {
		try {
			if (decodeURIComponent(host).toLowerCase().replace(/\.$/, "").endsWith("visualstudio.com")) return true;
		} catch {
			// An invalid percent escape is not a URL host.
		}
	}
	return false;
}

/** Addresses the maintainer publishes on purpose, such as the commit identity. */
const PUBLIC_EMAILS = new Set(["duncan@duncanbeard.com"]);

/** GUIDs that are public, first-party constants, the same in every tenant. */
const PUBLIC_GUIDS = new Set([
	"499b84ac-1321-427f-aa17-267ca6975798", // Azure DevOps' resource (application) ID: the token audience.
]);

function nonPublicGuid(text) {
	const guids = text.match(/[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}/gi) ?? [];
	return guids.some((guid) => !PUBLIC_GUIDS.has(guid.toLowerCase()));
}

function nonPublicEmail(text) {
	const addresses = /([a-z\d.!#$%&'*+/=?^_`{|}~[\]-]+)@([a-z\d-]+(?:\.[a-z\d-]+)+)/gi;
	for (const [address, local, domain] of text.matchAll(addresses)) {
		if (local === "git") continue; // An ssh remote's user, as in git@<host>:<path>.
		if (PUBLIC_EMAILS.has(address.toLowerCase())) continue;
		// A numeric final label in prose is usually an npm version pin, not a domain.
		if (/\.[a-z][a-z\d-]*$/i.test(domain) && domain.toLowerCase() !== "users.noreply.github.com") return true;
	}
	return false;
}

function hasResolvedKey(contents) {
	let found = false;
	try {
		JSON.parse(contents, (key, value) => {
			if (key === "resolved") found = true;
			return value;
		});
	} catch {
		assert.fail("package-lock.json: invalid JSON");
	}
	return found;
}

export function scanReleaseLeaks(t) {
	const failures = new Set();
	const lock = join(root, "package-lock.json");
	if (existsSync(lock)) {
		if (hasResolvedKey(readFileSync(lock, "utf8"))) failures.add('package-lock.json: forbidden "resolved" key');
	}

	const repo = spawnSync("git", ["rev-parse", "--show-toplevel"], gitOptions);
	if (repo.error && repo.error.code !== "ENOENT") throw repo.error;
	if (repo.status !== 0 || realpathSync(repo.stdout.trim()) !== realpathSync(root)) {
		t.diagnostic("Not a Git checkout; skipping Git corpus");
	} else {
		const denylistPath = resolve(root, git("rev-parse", "--git-path", "info/leak-denylist").trim());
		const denylist = existsSync(denylistPath)
			? readFileSync(denylistPath, "utf8").split(/\r?\n/).map((line) => line.toLowerCase())
				.filter((line) => line.trim() && !line.trimStart().startsWith("#"))
			: [];
		const redact = denylist.map((literal) => new RegExp(literal.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "gi"));
		const scan = (location, contents) => {
			const label = redact.reduce((value, pattern) => value.replace(pattern, "[redacted]"), location);
			if (visualStudioHost(contents)) failures.add(`${label}: Visual Studio URL host`);
			if (/dev\.azure\.com\/(?![<{])/i.test(contents)) failures.add(`${label}: non-placeholder Azure DevOps URL path`);
			if (nonPublicEmail(contents)) failures.add(`${label}: email address outside the public allowlist`);
			if (nonPublicGuid(contents)) failures.add(`${label}: GUID`);
			const folded = contents.toLowerCase();
			if (denylist.some((literal) => folded.includes(literal))) failures.add(`${label}: local leak denylist match`);
		};

		for (const path of new Set(git("ls-files", "-z").split("\0").filter(Boolean))) {
			const file = join(root, path);
			const info = lstatSync(file, { throwIfNoEntry: false });
			if (info?.isFile()) scan(path, readFileSync(file, "utf8"));
			else if (info?.isSymbolicLink()) scan(path, readlinkSync(file));
		}
		const log = git("log", "--all", "-z", "--format=%H%x00%B%x00%an%x00%ae%x00%cn%x00%ce").split("\0");
		for (let i = 0; i + 5 < log.length; i += 6) {
			const [sha, message, ...identities] = log.slice(i, i + 6);
			scan(`commit ${sha} message`, message);
			scan(`commit ${sha} author/committer`, identities.join("\n"));
		}
	}
	assert.ok(failures.size === 0, [...failures].join("\n"));
}
