import assert from "node:assert/strict";
import { execFileSync, execSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { basename, isAbsolute, join, relative, resolve, sep } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { scanReleaseLeaks } from "./leaks.mjs";

const root = fileURLToPath(new URL("../", import.meta.url));
const upstream = "node_modules/pi-herdr-pstack";
const tla = "node_modules/tla-ts";
const text = (path) => readFileSync(resolve(root, path), "utf8");
const json = (path) => JSON.parse(text(path));
const bundlePath = (path) => `./${upstream}/${path.replace(/^\.\//, "")}`;

function files(dir) {
	return readdirSync(resolve(root, dir), { withFileTypes: true, recursive: true })
		.filter((entry) => !entry.isDirectory())
		.map((entry) => relative(root, join(entry.parentPath, entry.name)).split(sep).join("/"));
}

function ownSkills() {
	const dirs = readdirSync(join(root, "skills"), { withFileTypes: true })
		.filter((entry) => entry.isDirectory())
		.map((entry) => `skills/${entry.name}`);
	assert.ok(dirs.length, "skills/ must contain at least one skill");
	return dirs;
}

const upstreamSkills = () => files(`${upstream}/skills`).filter((path) => basename(path) === "SKILL.md");

// Dependency-free reader for the top-level scalar fields in skill frontmatter.
function frontmatter(path) {
	const match = /^---[ \t]*\n([\s\S]*?)^---[ \t]*(?:\n|$)/m.exec(text(path).replaceAll("\r\n", "\n"));
	assert.ok(match?.index === 0, `${path}: missing YAML frontmatter`);
	const lines = match[1].split("\n");
	const fields = new Map();
	for (let i = 0; i < lines.length; i++) {
		const field = /^(name|description|disable-model-invocation):(?:[ \t]+(.*)|$)$/.exec(lines[i]);
		if (!field) continue;
		const [, key, raw = ""] = field;
		assert.ok(!fields.has(key), `${path}: duplicate ${key} field`);
		const value = raw.trimEnd();
		if (/^[|>][-+]?(?:[ \t]+#.*)?$/.test(value)) {
			const block = [];
			while (i + 1 < lines.length && /^(?: |$)/.test(lines[i + 1])) block.push(lines[++i]);
			const indent = Math.min(...block.filter((line) => line.trim()).map((line) => line.search(/\S/)));
			fields.set(key, block.map((line) => line.slice(indent)).join(value[0] === ">" ? " " : "\n"));
		} else if (value.startsWith("\"")) {
			const quoted = /^("(?:[^"\\]|\\.)*")(?:[ \t]+#.*)?$/.exec(value);
			assert.ok(quoted, `${path}: invalid quoted ${key}`);
			fields.set(key, JSON.parse(quoted[1]));
		} else if (value.startsWith("'")) {
			const quoted = /^'((?:[^']|'')*)'(?:[ \t]+#.*)?$/.exec(value);
			assert.ok(quoted, `${path}: invalid quoted ${key}`);
			fields.set(key, quoted[1].replaceAll("''", "'"));
		} else {
			const stripComment = (line) => line.replace(/(?:^|[ \t]+)#.*$/, "").trim();
			const parts = [stripComment(value)];
			while (i + 1 < lines.length && /^ +\S/.test(lines[i + 1])) parts.push(stripComment(lines[++i]));
			const plain = parts.filter(Boolean).join(" ");
			if (plain === "true" || plain === "false") fields.set(key, plain === "true");
			else if (/^(?:[\[\]{}&*!]|-[ \t])|^(?:null|~)$/i.test(plain) || (plain && !Number.isNaN(Number(plain)))) {
				fields.set(key, null); // Not a string scalar.
			} else fields.set(key, plain);
		}
	}
	return fields;
}

function skillName(path, fields = frontmatter(path)) {
	const name = fields.get("name");
	assert.ok(typeof name === "string" && /^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(name) && name.length <= 64,
		`${path}: name must be kebab-case and at most 64 characters`);
	return name;
}

test("own skill frontmatter follows the Agent Skills constraints", () => {
	for (const dir of ownSkills()) {
		const path = `${dir}/SKILL.md`;
		const fields = frontmatter(path);
		assert.equal(skillName(path, fields), basename(dir), `${path}: name must match directory`);
		const description = fields.get("description");
		assert.ok(typeof description === "string" && description.trim() && description.length <= 1024,
			`${path}: description must be non-empty and at most 1024 characters`);
		if (fields.has("disable-model-invocation")) {
			assert.equal(typeof fields.get("disable-model-invocation"), "boolean",
				`${path}: disable-model-invocation must be true or false`);
		}
	}
});

test("own and bundled upstream skills have distinct names", (t) => {
	const paths = upstreamSkills();
	const bundled = new Set(paths.map((path) => skillName(path)));
	const counts = `upstream: ${paths.length} SKILL.md files, ${bundled.size} distinct names`;
	t.diagnostic(counts);
	assert.equal(bundled.size, paths.length, counts);
	// Future upstream pins may have a different inventory, but not duplicates.
	if (json(`${upstream}/package.json`).version === "1.1.0") assert.equal(paths.length, 80, counts);
	const own = new Set();
	for (const dir of ownSkills()) {
		const name = skillName(`${dir}/SKILL.md`);
		assert.ok(!own.has(name), `${dir}: duplicate own skill name ${name}`);
		assert.ok(!bundled.has(name), `${dir}: skill name ${name} collides with bundled upstream (${counts})`);
		own.add(name);
	}
});

function* destinations(markdown) {
	// Fenced code is neither a Markdown link nor an inline code span.
	let fence;
	markdown = markdown.split(/\r?\n/).map((line) => {
		const marker = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line);
		if (fence) {
			if (marker?.[1][0] === fence[0] && marker[1].length >= fence.length && !marker[2].trim()) fence = undefined;
			return "";
		}
		if (marker && (marker[1][0] === "~" || !marker[2].includes("`"))) {
			fence = marker[1];
			return "";
		}
		return line;
	}).join("\n");
	// Inline links/images and reference definitions; support angle brackets,
	// escaped punctuation, and balanced parentheses in an unbracketed path.
	const start = /\]\([ \t\r\n]*|^ {0,3}\[(?:\\.|[^\]\n])+\]:[ \t]*(?:\r?\n[ \t]*)?/gm;
	for (const match of markdown.matchAll(start)) {
		const rest = markdown.slice(match.index + match[0].length);
		const angle = /^<((?:\\.|[^<>\r\n])*)>/.exec(rest);
		if (angle) {
			yield angle[1];
			continue;
		}
		let depth = 0;
		let end = 0;
		for (; end < rest.length; end++) {
			const c = rest[end];
			if (c === "\\" && /[!-/:-@[-`{-~]/.test(rest[end + 1] ?? "")) end++;
			else if (c === "(") depth++;
			else if (c === ")" && depth-- === 0) break;
			else if (/\s/.test(c)) break;
		}
		if (end) yield rest.slice(0, end);
	}
	for (const [, , span] of markdown.matchAll(/(?<!`)(`+)(?!`)([\s\S]*?)(?<!`)\1(?!`)/g)) {
		const token = span.trim();
		if (/^(?:\.\.?\/|scripts\/|references\/)/.test(token)) yield token;
	}
}

test("own skill Markdown links and relative code paths resolve from the skill directory", () => {
	for (const dir of ownSkills()) {
		for (const path of files(dir).filter((file) => file.endsWith(".md"))) {
			for (const target of destinations(text(path))) {
				const pathPart = target.replace(/\\([!-/:-@[-`{-~])/g, "$1").split("#", 1)[0].replace(/:\d+$/, "");
				if (!pathPart || /^(?:\/\/|[a-z][a-z\d+.-]*:)/i.test(pathPart)) continue;
				const pathname = decodeURIComponent(pathPart);
				assert.ok(!isAbsolute(pathname) && existsSync(resolve(root, dir, pathname)),
					`${path}: broken skill-relative path ${target}`);
			}
		}
	}
});

test("the Pi manifest maps upstream resources and bundles only the intended dependencies", () => {
	const pkg = json("package.json");
	const base = json(`${upstream}/package.json`);
	assert.deepEqual(pkg.pi.extensions, base.pi.extensions.map(bundlePath));
	assert.deepEqual(pkg.pi.skills, [...base.pi.skills.map(bundlePath), "./skills"]);
	assert.match(pkg.dependencies["pi-herdr-pstack"], /^\d+\.\d+\.\d+$/);
	assert.equal(pkg.dependencies["pi-herdr-pstack"], base.version);
	assert.ok(Array.isArray(pkg.bundleDependencies) && pkg.bundleDependencies.includes("pi-herdr-pstack"));
	assert.deepEqual(pkg.peerDependencies, base.peerDependencies);
	for (const name of [...Object.keys(pkg.dependencies), ...pkg.bundleDependencies]) {
		assert.ok(!name.startsWith("@earendil-works/") && name !== "pi-herdr-agents", `${name} must remain a peer`);
	}
});

test("the documentation records the upstream pin, babysit hash, and current release", () => {
	const { dependencies, version } = json("package.json");
	const pin = `pi-herdr-pstack@${dependencies["pi-herdr-pstack"]}`;
	const hash = createHash("sha256")
		.update(readFileSync(join(root, upstream, "skills/pstack/poteto-mode/playbooks/babysit.md")))
		.digest("hex");
	const docs = [
		["README.md", (body) => body.includes(pin), `must record ${pin}`],
		["THIRD_PARTY_NOTICES.md", (body) => body.includes(pin) && body.includes(hash),
			`must record ${pin} and the babysit.md SHA-256 (${hash}); re-review the port on upstream changes`],
		["CHANGELOG.md", (body) => body.split(/\r?\n/).some((line) => /^## \[([^\]]+)\]/.exec(line)?.[1] === version),
			`must have a ## [${version}] heading`],
	];
	const failures = docs.flatMap(([path, matches, message]) => {
		if (!existsSync(join(root, path))) return [`${path}: missing`];
		return matches(text(path)) ? [] : [`${path}: ${message}`];
	});
	assert.ok(!failures.length, failures.join("\n"));
});

test("LICENSE is byte-identical to the bundled upstream LICENSE", () => {
	assert.ok(readFileSync(join(root, "LICENSE")).equals(readFileSync(join(root, upstream, "LICENSE"))),
		"LICENSE differs from the bundled upstream LICENSE");
});

test("npm dry-run tarball contains the skills, extension and runtime dependencies but no tooling or peers", (t) => {
	const options = {
		cwd: root,
		encoding: "utf8",
		timeout: 30_000,
		env: { ...process.env, npm_config_offline: "true", npm_config_ignore_scripts: "true" },
	};
	const output = process.platform === "win32"
		? execSync("npm pack --dry-run --json", options)
		: execFileSync("npm", ["pack", "--dry-run", "--json"], options);
	const [{ files: entries }] = JSON.parse(output);
	const paths = new Set(entries.map(({ path }) => path));
	t.diagnostic(`${entries.length} tarball entries`);
	const required = [
		"package.json", "README.md", "LICENSE", "THIRD_PARTY_NOTICES.md", "CHANGELOG.md",
		...files("skills"),
		...["package.json", "LICENSE", "THIRD_PARTY_NOTICES.md"].map((path) => `${upstream}/${path}`),
		...files(`${upstream}/pi-extension`),
		...upstreamSkills(),
		`${tla}/package.json`,
	];
	const missing = required.filter((path) => !paths.has(path));
	for (const name of Object.keys(json(`${tla}/package.json`).dependencies ?? {})) {
		if (![`${tla}/node_modules`, "node_modules"].some((dir) => paths.has(`${dir}/${name}/package.json`))) {
			missing.push(`runtime dependency of tla-ts: ${name}`);
		}
	}
	const { pi } = json("package.json");
	for (const resource of [...pi.extensions, ...pi.skills]) {
		const path = resource.replace(/^\.\//, "");
		if (!paths.has(path) && !entries.some((entry) => entry.path.startsWith(`${path}/`))) missing.push(resource);
	}
	const forbidden = [...paths].filter((path) => /(?:^|\/)(?:\.pi|\.github|\.git|test|tests|fixtures|__tests__|\.npmrc)(?:\/|$)/.test(path)
		|| /(?:^|\/)node_modules\/(?:@earendil-works\/|pi-herdr-agents(?:\/|$))/.test(path)
		|| path.startsWith("scripts/") || path.endsWith(".tgz"));
	assert.deepEqual({ missing, forbidden }, { missing: [], forbidden: [] });
});

test("tracked files, commit messages and commit identities pass the release leak scan", scanReleaseLeaks);
