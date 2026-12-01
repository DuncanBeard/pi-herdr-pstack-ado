#!/usr/bin/env node
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { delimiter, join } from "node:path";
import { pathToFileURL } from "node:url";

const USAGE = `usage: node boards.mjs <command> --org <url> --project <name> [options]

  get <id> [--description]                 one work item, compact, as JSON
  children <id> [--recursive]              its child items (the whole tree with --recursive)
  frontier <root-id> [--tag-prefix <p>]    open, unassigned, unblocked descendants, earliest first
  create --parent <id> --type <type> --title <title>
         [--tags "<a; b>"] [--area <path>] [--iteration <path>]
         [--assign <name> | --assign-me] [--description-file <file>]
  update <id> [--state <state>] [--assign <name> | --assign-me | --unassign]
         [--tags "<a; b>"] [--add-tag <tag>]... [--remove-tag <tag>]...
         [--description-file <file>] [--comment-file <file>]
  link <blocked-id> <blocker-id>           make <blocker-id> a Predecessor of <blocked-id>
  unlink <blocked-id> <blocker-id>
  insert <id> --heading <text> --html-file <file>
                                           insert the file's HTML before the first </ul> after <text>`;

/** Azure DevOps' first-party resource (application) ID: the token audience, the same in every tenant. */
const AZURE_DEVOPS_RESOURCE = "499b84ac-1321-427f-aa17-267ca6975798";
const API = "api-version=7.1";
const HIERARCHY_FORWARD = "System.LinkTypes.Hierarchy-Forward";
const HIERARCHY_REVERSE = "System.LinkTypes.Hierarchy-Reverse";
/** The Predecessor end of a dependency link, held by the blocked item. */
const PREDECESSOR = "System.LinkTypes.Dependency-Reverse";
const SUCCESSOR = "System.LinkTypes.Dependency-Forward";
/** States that count as done for blocking and frontier purposes. */
export const DONE_STATES = new Set(["Closed", "Resolved", "Removed", "Done"]);
const REPEATED = new Set(["add-tag", "remove-tag"]);
const FLAGS = new Set(["description", "recursive", "assign-me", "unassign"]);

export function parseArgs(argv) {
	const positionals = [];
	const options = {};
	for (let i = 0; i < argv.length; i++) {
		const arg = argv[i];
		if (!arg.startsWith("--")) {
			positionals.push(arg);
			continue;
		}
		const name = arg.slice(2);
		if (FLAGS.has(name)) {
			options[name] = true;
			continue;
		}
		const value = argv[++i];
		if (value === undefined) throw new UsageError(`--${name} needs a value`);
		if (REPEATED.has(name)) (options[name] ??= []).push(value);
		else options[name] = value;
	}
	const [command, ...rest] = positionals;
	return { command, positionals: rest, options };
}

class UsageError extends Error {}

export function splitTags(value) {
	return (value ?? "")
		.split(";")
		.map((tag) => tag.trim())
		.filter(Boolean);
}

/** The full tag value after a set, adds and removes; tag names compare case-insensitively. */
export function nextTags(current, { set, add = [], remove = [] }) {
	const tags = set === undefined ? splitTags(current) : splitTags(set);
	const has = (list, tag) => list.some((t) => t.toLowerCase() === tag.toLowerCase());
	for (const tag of add) if (!has(tags, tag)) tags.push(tag);
	return tags.filter((tag) => !has(remove, tag)).join("; ");
}

/** Inserts html before the first </ul> after heading. Returns the html unchanged if it is already there. */
export function insertUnderHeading(description, heading, html) {
	const start = description.indexOf(heading);
	if (start < 0) throw new Error(`heading not found in the description: ${heading}`);
	const end = description.indexOf("</ul>", start);
	if (end < 0) throw new Error(`no </ul> after the heading: ${heading}`);
	if (description.slice(start, end).includes(html.trim())) return description;
	return description.slice(0, end) + html + description.slice(end);
}

/** Azure DevOps answers an expired or missing token with an HTML sign-in page (often HTTP 203), not a 401. */
export function isSignInPage(status, text) {
	return status === 203 || /^\s*</.test(text);
}

export function relatedIds(item, rel) {
	return (item.relations ?? [])
		.filter((r) => r.rel === rel)
		.map((r) => Number(r.url.split("/").pop()));
}

export function compact(item) {
	const f = item.fields ?? {};
	const person = f["System.AssignedTo"];
	return {
		id: item.id,
		rev: item.rev,
		type: f["System.WorkItemType"],
		title: f["System.Title"],
		state: f["System.State"],
		assignedTo: person ? (person.uniqueName ?? person.displayName) : null,
		tags: splitTags(f["System.Tags"]),
		parent: relatedIds(item, HIERARCHY_REVERSE)[0] ?? null,
		children: relatedIds(item, HIERARCHY_FORWARD),
		predecessors: relatedIds(item, PREDECESSOR),
		successors: relatedIds(item, SUCCESSOR),
	};
}

/**
 * Open, unassigned descendants of rootId whose predecessors are all done, earliest ID first.
 * items maps every descendant and every predecessor ID to its work item.
 */
export function frontierOf(items, rootId, tagPrefix) {
	const seen = new Set();
	const queue = [...relatedIds(items.get(rootId), HIERARCHY_FORWARD)];
	while (queue.length) {
		const id = queue.shift();
		if (seen.has(id) || !items.has(id)) continue;
		seen.add(id);
		queue.push(...relatedIds(items.get(id), HIERARCHY_FORWARD));
	}
	const done = (id) => DONE_STATES.has(items.get(id)?.fields?.["System.State"]);
	return [...seen]
		.map((id) => compact(items.get(id)))
		.filter((item) => !DONE_STATES.has(item.state))
		.filter((item) => item.assignedTo === null)
		.filter((item) => !tagPrefix || item.tags.some((tag) => tag.startsWith(tagPrefix)))
		.filter((item) => item.predecessors.every(done))
		.sort((a, b) => a.id - b.id);
}

export function stripHtml(html) {
	return (html ?? "")
		.replace(/<br\s*\/?>/gi, "\n")
		.replace(/<\/(p|div|li|h\d|tr)>/gi, "\n")
		.replace(/<li>/gi, "- ")
		.replace(/<[^>]+>/g, "")
		.replace(/&nbsp;/g, " ")
		.replace(/&lt;/g, "<")
		.replace(/&gt;/g, ">")
		.replace(/&quot;/g, '"')
		.replace(/&#39;/g, "'")
		.replace(/&amp;/g, "&")
		.replace(/\n\s*\n+/g, "\n")
		.trim();
}

/** The same launcher as babysit-ado's pr-state.mjs: on Windows, run the MSI's Python directly so output stays UTF-8. */
function azInvocation() {
	if (process.platform !== "win32") return { command: "az", prefix: [], env: {} };
	for (const dir of (process.env.PATH ?? "").split(delimiter)) {
		if (!existsSync(join(dir, "az.cmd"))) continue;
		const python = join(dir, "..", "python.exe");
		if (existsSync(python))
			return { command: python, prefix: ["-X", "utf8", "-IBm", "azure.cli"], env: { AZ_INSTALLER: "MSI" } };
	}
	throw new Error("az.cmd with its bundled python.exe was not found on PATH; this script supports the Azure CLI MSI layout on Windows");
}

function runAz(args) {
	const { command, prefix, env } = azInvocation();
	return execFileSync(command, [...prefix, ...args], {
		encoding: "utf8",
		env: { ...process.env, ...env, PYTHONIOENCODING: "utf-8" },
		stdio: ["ignore", "pipe", "pipe"],
		timeout: 90_000,
	}).trim();
}

/** A REST client over the az CLI's sign-in. The token lives only in memory. */
export function client(org, project, { fetchImpl = fetch, tokenSource = () => runAz(["account", "get-access-token", "--resource", AZURE_DEVOPS_RESOURCE, "--query", "accessToken", "-o", "tsv"]) } = {}) {
	const base = org.replace(/\/+$/, "");
	let token;
	async function call(method, path, body, contentType = "application/json-patch+json") {
		for (let attempt = 0; attempt < 2; attempt++) {
			token ??= tokenSource();
			const res = await fetchImpl(`${base}${path}`, {
				method,
				headers: { Authorization: `Bearer ${token}`, ...(body ? { "Content-Type": contentType } : {}) },
				body: body ? JSON.stringify(body) : undefined,
			});
			const text = await res.text();
			if (res.status === 401 || isSignInPage(res.status, text)) {
				token = undefined;
				if (attempt === 0) continue;
				throw new Error(`${method} ${path}: Azure DevOps rejected the az sign-in (HTTP ${res.status}); run az login and retry`);
			}
			if (!res.ok) throw new Error(`${method} ${path}: HTTP ${res.status}: ${text.slice(0, 600)}`);
			return text ? JSON.parse(text) : null;
		}
	}
	const projectPath = `/${encodeURIComponent(project)}/_apis/wit`;
	const itemUrl = (id) => `${base}/_apis/wit/workItems/${id}`;
	return {
		itemUrl,
		get: (id) => call("GET", `${projectPath}/workitems/${id}?$expand=relations&${API}`),
		async getMany(ids) {
			const out = [];
			for (let i = 0; i < ids.length; i += 200) {
				const batch = ids.slice(i, i + 200).join(",");
				out.push(...(await call("GET", `${projectPath}/workitems?ids=${batch}&$expand=relations&${API}`)).value);
			}
			return out;
		},
		patch: (id, ops, rev) =>
			call("PATCH", `${projectPath}/workitems/${id}?${API}`, rev === undefined ? ops : [{ op: "test", path: "/rev", value: rev }, ...ops]),
		create: (type, ops) => call("POST", `${projectPath}/workitems/$${encodeURIComponent(type)}?${API}`, ops),
	};
}

async function descendants(api, rootId, recursive) {
	const items = new Map([[rootId, await api.get(rootId)]]);
	let level = relatedIds(items.get(rootId), HIERARCHY_FORWARD);
	while (level.length) {
		const fetched = await api.getMany(level.filter((id) => !items.has(id)));
		for (const item of fetched) items.set(item.id, item);
		if (!recursive) break;
		level = fetched.flatMap((item) => relatedIds(item, HIERARCHY_FORWARD));
	}
	return items;
}

const readFile = (path) => readFileSync(path, "utf8");
const me = () => runAz(["account", "show", "--query", "user.name", "-o", "tsv"]);

async function assignee(options) {
	if (options["assign-me"]) return me();
	if (options.unassign) return "";
	return options.assign;
}

export async function run(argv, { api: apiOverride, out = (value) => console.log(JSON.stringify(value, null, 2)) } = {}) {
	const { command, positionals, options } = parseArgs(argv);
	if (!command) throw new UsageError("missing command");
	if (!apiOverride && (!options.org || !options.project)) throw new UsageError("--org and --project are required");
	const api = apiOverride ?? client(options.org, options.project);
	const id = Number(positionals[0]);

	switch (command) {
		case "get": {
			const item = await api.get(id);
			out({ ...compact(item), ...(options.description ? { description: stripHtml(item.fields["System.Description"]) } : {}) });
			return;
		}
		case "children": {
			const items = await descendants(api, id, options.recursive);
			out([...items.values()].filter((item) => item.id !== id).map(compact).sort((a, b) => a.id - b.id));
			return;
		}
		case "frontier": {
			const items = await descendants(api, id, true);
			const missing = [...new Set([...items.values()].flatMap((item) => relatedIds(item, PREDECESSOR)))].filter((p) => !items.has(p));
			for (const item of await api.getMany(missing)) items.set(item.id, item);
			out(frontierOf(items, id, options["tag-prefix"]));
			return;
		}
		case "create": {
			const parentId = Number(options.parent);
			if (!parentId || !options.type || !options.title) throw new UsageError("create needs --parent, --type and --title");
			const parent = await api.get(parentId);
			const siblings = await api.getMany(relatedIds(parent, HIERARCHY_FORWARD));
			const existing = siblings.find((item) => item.fields["System.Title"] === options.title);
			if (existing) {
				out({ id: existing.id, created: false });
				return;
			}
			const field = (name, value) => ({ op: "add", path: `/fields/${name}`, value });
			const ops = [
				field("System.Title", options.title),
				field("System.AreaPath", options.area ?? parent.fields["System.AreaPath"]),
				field("System.IterationPath", options.iteration ?? parent.fields["System.IterationPath"]),
				{ op: "add", path: "/relations/-", value: { rel: HIERARCHY_REVERSE, url: api.itemUrl(parentId) } },
			];
			if (options.tags) ops.push(field("System.Tags", nextTags("", { set: options.tags })));
			if (options["description-file"]) ops.push(field("System.Description", readFile(options["description-file"])));
			const who = await assignee(options);
			if (who) ops.push(field("System.AssignedTo", who));
			const created = await api.create(options.type, ops);
			out({ id: created.id, created: true });
			return;
		}
		case "update": {
			const item = await api.get(id);
			const ops = [];
			const field = (name, value, op = "add") => ops.push({ op, path: `/fields/${name}`, value });
			if (options.state) field("System.State", options.state);
			const who = await assignee(options);
			if (who !== undefined) field("System.AssignedTo", who);
			if (options.tags !== undefined || options["add-tag"] || options["remove-tag"]) {
				const current = item.fields["System.Tags"];
				const value = nextTags(current, { set: options.tags, add: options["add-tag"], remove: options["remove-tag"] });
				// An "add" on System.Tags merges and can never drop a tag; only "replace" writes the exact value.
				field("System.Tags", value, current ? "replace" : "add");
			}
			if (options["description-file"]) field("System.Description", readFile(options["description-file"]));
			if (options["comment-file"]) field("System.History", readFile(options["comment-file"]));
			if (!ops.length) throw new UsageError("update needs at least one change");
			const updated = await api.patch(id, ops, item.rev);
			out(compact(updated));
			return;
		}
		case "link":
		case "unlink": {
			const blocker = Number(positionals[1]);
			if (!id || !blocker) throw new UsageError(`${command} needs <blocked-id> <blocker-id>`);
			const item = await api.get(id);
			const index = (item.relations ?? []).findIndex((r) => r.rel === PREDECESSOR && Number(r.url.split("/").pop()) === blocker);
			if (command === "link" && index < 0)
				await api.patch(id, [{ op: "add", path: "/relations/-", value: { rel: PREDECESSOR, url: api.itemUrl(blocker) } }], item.rev);
			if (command === "unlink" && index >= 0) await api.patch(id, [{ op: "remove", path: `/relations/${index}` }], item.rev);
			out({ blocked: id, blocker, changed: command === "link" ? index < 0 : index >= 0 });
			return;
		}
		case "insert": {
			if (!options.heading || !options["html-file"]) throw new UsageError("insert needs --heading and --html-file");
			const html = readFile(options["html-file"]);
			for (let attempt = 1; ; attempt++) {
				const item = await api.get(id);
				const current = item.fields["System.Description"] ?? "";
				const next = insertUnderHeading(current, options.heading, html);
				if (next === current) {
					out({ id, changed: false });
					return;
				}
				try {
					await api.patch(id, [{ op: "add", path: "/fields/System.Description", value: next }], item.rev);
					out({ id, changed: true });
					return;
				} catch (error) {
					// Another writer bumped the rev between our read and write: re-read and retry.
					if (attempt >= 5) throw error;
					await new Promise((resolve) => setTimeout(resolve, 1000 * attempt));
				}
			}
		}
		default:
			throw new UsageError(`unknown command: ${command}`);
	}
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
	run(process.argv.slice(2)).catch((error) => {
		if (error instanceof UsageError) {
			console.error(`${error.message}\n\n${USAGE}`);
			process.exit(2);
		}
		console.error(error.message);
		process.exit(1);
	});
}
