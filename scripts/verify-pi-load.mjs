import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import {
	copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync,
	realpathSync, rmSync, statSync, symlinkSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { parseArgs } from "node:util";

const usage = "node scripts/verify-pi-load.mjs --package <dir | file.tgz | npm:spec> [--via npm] [--host npm:pi-herdr-agents] [--keep]";
const windows = process.platform === "win32";
const npmName = /^(?:@[a-z\d][a-z\d._-]*\/)?[a-z\d][a-z\d._-]*$/;
const rpcTimeout = 30_000;

function packageName(source) {
	const match = /^npm:(@?[^@]+)(?:@([a-z\d.^~+*-]+))?$/i.exec(source);
	assert.ok(match && npmName.test(match[1]), "Expected npm:<name> with an optional version or tag");
	return match[1];
}

function isolatedEnv(root, requestLog) {
	const home = join(root, "home");
	const userConfig = process.env.NPM_CONFIG_USERCONFIG ?? process.env.npm_config_userconfig ?? join(homedir(), ".npmrc");
	const overrides = {
		PI_CODING_AGENT_DIR: join(root, "agent"),
		HOME: home,
		USERPROFILE: home,
		XDG_CONFIG_HOME: join(home, ".config"),
		XDG_DATA_HOME: join(home, ".local", "share"),
		XDG_STATE_HOME: join(home, ".local", "state"),
		XDG_CACHE_HOME: join(home, ".cache"),
		XDG_RUNTIME_DIR: join(home, "run"),
		PI_SKIP_VERSION_CHECK: "1",
		PI_TELEMETRY: "0",
		NPM_CONFIG_USERCONFIG: resolve(userConfig),
		NPM_CONFIG_CACHE: join(home, ".npm"),
		PSTACK_ADO_VERIFY_REQUESTS: requestLog,
	};
	const env = { ...process.env };
	for (const key of Object.keys(env)) {
		if (/^(HERDR_|PI_SUBAGENT_|PI_DENY_TOOLS|PI_SESSION_|PI_MODEL|PI_PROVIDER|PI_REASONING|XDG_)/i.test(key)
			|| Object.hasOwn(overrides, key.toUpperCase())) delete env[key];
	}
	return { ...env, ...overrides };
}

function start(command, args, { cwd, env }, onStdout) {
	const opts = { cwd, env, detached: !windows, stdio: [onStdout ? "pipe" : "ignore", "pipe", "pipe"] };
	const shell = windows && (command === "pi" || command === "npm");
	// cmd wrappers take only fixed arguments, work-relative paths we created,
	// or registry specs restricted by packageName() and this shell allowlist.
	if (shell) assert.ok(args.every((arg) => /^[\w./:@^~+*-]+$/.test(arg)), "Unsafe argument to Windows wrapper");
	const child = shell
		? spawn(`${command} ${args.map((arg) => `"${arg}"`).join(" ")}`, { ...opts, shell: true })
		: spawn(command, args, opts);
	const result = { child, stdout: "", stderr: "", closed: false, error: undefined };
	child.stdout.setEncoding("utf8").on("data", (chunk) => {
		if (onStdout) onStdout(chunk);
		else result.stdout += chunk;
	});
	child.stderr.setEncoding("utf8").on("data", (chunk) => { result.stderr += chunk; });
	child.on("error", (error) => { result.error = error; });
	child.stdin?.on("error", (error) => { result.error = error; });
	result.done = new Promise((done) => {
		child.once("close", (code, signal) => {
			result.closed = true;
			done({ code, signal });
		});
	});
	return result;
}

async function bounded(promise, ms, label) {
	let timer;
	try {
		return await Promise.race([promise, new Promise((_, reject) => {
			timer = setTimeout(() => reject(new Error(`${label} timed out`)), ms);
		})]);
	} finally {
		clearTimeout(timer);
	}
}

function kill(result) {
	const { child, closed } = result;
	if (closed || !child.pid) return;
	if (windows) {
		const killed = spawnSync("taskkill", ["/pid", String(child.pid), "/t", "/f"], { stdio: "ignore", timeout: 5_000 });
		if (killed.status !== 0) child.kill("SIGKILL");
	} else {
		try { process.kill(-child.pid, "SIGKILL"); }
		catch (error) { if (error.code !== "ESRCH") throw error; }
	}
	child.stdin?.destroy();
	child.stdout.destroy();
	child.stderr.destroy();
	child.unref();
}

async function run(command, args, options, label, timeout = 120_000) {
	const result = start(command, args, options);
	try {
		const { code, signal } = await bounded(result.done, timeout, label);
		if (result.error) throw result.error;
		assert.equal(code, 0, `${label} exited with ${signal ?? code}`);
	} catch (error) {
		if (result.stdout) process.stderr.write(result.stdout);
		if (result.stderr) process.stderr.write(result.stderr);
		throw error;
	} finally {
		kill(result);
	}
}

async function installTarget({ options, root, source, via }) {
	let localPath;
	let installedRoot;
	if (source.startsWith("npm:")) {
		installedRoot = join(root, "agent", "npm", "node_modules", packageName(source));
	} else {
		const path = resolve(source);
		if (statSync(path).isDirectory()) {
			// Use a controlled work-relative alias; Pi does not copy local packages.
			symlinkSync(realpathSync(path), join(root, "local"), windows ? "junction" : "dir");
			localPath = "../local";
		} else {
			assert.ok(path.endsWith(".tgz"), "--package file must end in .tgz");
			copyFileSync(path, join(root, "candidate.tgz"));
			if (via === "npm") {
				mkdirSync(join(root, "npm"));
				await run("npm", ["install", "../candidate.tgz", "--prefix", "../npm", "--legacy-peer-deps", "--no-audit", "--no-fund"],
					options, "npm install tarball");
				const { dependencies } = JSON.parse(readFileSync(join(root, "npm", "package.json"), "utf8"));
				const names = Object.keys(dependencies ?? {});
				assert.ok(names.length === 1 && npmName.test(names[0]), "Expected one installed root npm package");
				localPath = `../npm/node_modules/${names[0]}`;
			} else {
				mkdirSync(join(root, "unpacked"));
				await run("tar", ["-xzf", "candidate.tgz", "-C", "unpacked"], { ...options, cwd: root }, "extract tarball", 30_000);
				localPath = "../unpacked/package";
			}
		}
		installedRoot = resolve(options.cwd, localPath);
		assert.ok(existsSync(join(installedRoot, "package.json")), "Local package.json is missing");
	}
	await run("pi", ["install", localPath ?? source], options, "pi install target");
	return realpathSync(installedRoot);
}

function rpc(options) {
	const records = [];
	let rest = "";
	let parseError;
	let sequence = 0;
	const process = start("pi", ["--mode", "rpc", "--no-session", "-nc", "--no-approve", "--offline",
		"-e", "../faux-provider.ts", "--provider", "faux", "--model", "faux-1"], options, (chunk) => {
		const lines = (rest + chunk).split("\n");
		rest = lines.pop();
		for (const line of lines) {
			try { records.push(JSON.parse(line)); }
			catch { parseError ??= new Error("Pi emitted non-JSON RPC output"); }
		}
	});
	async function waitFor(from, matches, label) {
		const end = Date.now() + rpcTimeout;
		for (;;) {
			if (parseError || process.error) throw parseError ?? process.error;
			const record = records.slice(from).find(matches);
			if (record) return record;
			if (process.closed) throw new Error(`Pi exited while waiting for ${label}`);
			if (Date.now() >= end) throw new Error(`Timed out waiting for ${label}`);
			await sleep(25);
		}
	}
	async function request(type, fields = {}) {
		const from = records.length;
		const id = String(++sequence);
		process.child.stdin.write(`${JSON.stringify({ type, id, ...fields })}\n`);
		const response = await waitFor(from, (record) => record.type === "response" && record.id === id, type);
		assert.equal(response.success, true, `Pi rejected ${type}: ${response.error ?? "unknown error"}`);
		return response.data;
	}
	async function close() {
		process.child.stdin.end();
		try {
			const { code, signal } = await bounded(process.done, 5_000, "Pi RPC shutdown");
			assert.equal(code, 0, `Pi RPC exited with ${signal ?? code}`);
			if (parseError || rest.trim()) throw parseError ?? new Error("Pi emitted incomplete RPC output");
		} finally {
			kill(process);
		}
	}
	return { records, request, waitFor, close, get stderr() { return process.stderr; } };
}

function isInside(root, path) {
	if (typeof path !== "string" || !isAbsolute(path) || !existsSync(path)) return false;
	const rel = relative(root, realpathSync(path));
	return rel !== "" && rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
}

async function verify({ options, installedRoot, requestLog, report }) {
	const expected = readdirSync(installedRoot, { recursive: true, withFileTypes: true })
		.filter((entry) => entry.isFile() && entry.name === "SKILL.md").length;
	const pi = rpc(options);
	try {
		const { commands } = await pi.request("get_commands");
		const skills = commands.filter(({ name }) => name.startsWith("skill:"));
		const owned = skills.filter(({ sourceInfo }) => isInside(installedRoot, sourceInfo?.path));
		report("Package skill commands", `${owned.length} / ${expected} SKILL.md files`);
		report("Total skill commands", skills.length);
		assert.equal(owned.length, expected, "Package skill command and file counts differ");
		const byName = new Map(commands.map((item) => [item.name, item]));
		assert.equal(byName.size, commands.length, "Duplicate command names");
		report("Duplicate command names", "none");
		for (const [name, source] of [["skill:babysit-ado", "skill"], ["poteto-mode", "extension"], ["setup-pstack", "extension"]]) {
			const command = byName.get(name);
			assert.ok(command?.source === source && isInside(installedRoot, command.sourceInfo?.path),
				`${name} is missing or not owned by the installed package`);
			report(name, "owned by package");
		}
		const statusFrom = pi.records.length;
		await pi.request("prompt", { message: "/poteto-mode status" });
		await pi.waitFor(statusFrom, (event) => event.type === "extension_ui_request" && event.method === "notify"
			&& event.message?.startsWith("poteto-mode:"), "/poteto-mode status notification");
		report("/poteto-mode status", "extension_ui_request notify");
		const skillFrom = pi.records.length;
		await pi.request("prompt", { message: "/skill:babysit-ado check" });
		await pi.waitFor(skillFrom, (event) => event.type === "agent_settled", "skill prompt to settle");
		const requests = existsSync(requestLog) ? readFileSync(requestLog, "utf8").trim().split("\n").map(JSON.parse) : [];
		assert.ok(requests.at(-1)?.includes('<skill name="babysit-ado"'), "Faux model did not receive the expanded skill");
		report("/skill:babysit-ado check", "expanded in faux model request");
	} finally {
		try { await pi.close(); }
		finally { if (pi.stderr.trim()) process.stderr.write(pi.stderr); }
	}
	assert.equal(pi.stderr.trim().length, 0, "Pi emitted startup or runtime diagnostics (stderr above)");
	report("Pi stderr", "empty");
}

async function main() {
	const { values } = parseArgs({ options: {
		package: { type: "string" }, via: { type: "string" }, host: { type: "string", default: "npm:pi-herdr-agents" },
		keep: { type: "boolean" }, help: { type: "boolean", short: "h" },
	} });
	if (values.help) return console.log(usage);
	if (!values.package) throw new Error(`Usage: ${usage}`);
	packageName(values.host);
	if (values.package.startsWith("npm:")) packageName(values.package);
	if (values.via !== undefined && (values.via !== "npm" || values.package.startsWith("npm:") || !values.package.endsWith(".tgz"))) {
		throw new Error("--via npm can only be used with a .tgz file");
	}
	const root = mkdtempSync(join(tmpdir(), "pi-pstack-ado-verify-"));
	const rows = [];
	const report = (label, value) => rows.push([label, value]);
	try {
		for (const dir of ["agent", "home", "home/run", "work"]) mkdirSync(join(root, dir));
		const requestLog = join(root, "requests.jsonl");
		const options = { cwd: join(root, "work"), env: isolatedEnv(root, requestLog) };
		copyFileSync(new URL("./faux-provider.ts", import.meta.url), join(root, "faux-provider.ts"));
		await run("pi", ["install", values.host], options, "pi install host");
		const hostRoot = join(root, "agent", "npm", "node_modules", packageName(values.host));
		report("Host", `${packageName(values.host)}@${JSON.parse(readFileSync(join(hostRoot, "package.json"), "utf8")).version}`);
		const installedRoot = await installTarget({ options, root, source: values.package, via: values.via });
		await verify({ options, installedRoot, requestLog, report });
		report("Result", "PASS");
	} catch (error) {
		report("Result", "FAIL");
		throw error;
	} finally {
		console.log("Check                          Result\n-----------------------------  ------------------------------");
		for (const [label, value] of rows) console.log(`${label.padEnd(29)}  ${value}`);
		if (values.keep) console.log(`Kept isolated root: ${root}`);
		else rmSync(root, { force: true, recursive: true, maxRetries: 3 });
	}
}

main().catch((error) => {
	console.error(error.message);
	process.exitCode = 1;
});
