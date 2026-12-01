import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
	compact,
	frontierOf,
	insertUnderHeading,
	isSignInPage,
	nextTags,
	parseArgs,
	run,
} from "../skills/ado-boards/scripts/boards.mjs";

const SCRIPT = fileURLToPath(new URL("../skills/ado-boards/scripts/boards.mjs", import.meta.url));
const url = (id) => `https://boards.example/_apis/wit/workItems/${id}`;
const rel = (kind, id) => ({
	rel: {
		child: "System.LinkTypes.Hierarchy-Forward",
		parent: "System.LinkTypes.Hierarchy-Reverse",
		predecessor: "System.LinkTypes.Dependency-Reverse",
	}[kind],
	url: url(id),
});
const item = (id, fields = {}, relations = []) => ({
	id,
	rev: 1,
	fields: { "System.Title": `Item ${id}`, "System.State": "New", ...fields },
	relations,
});

/** An in-memory stand-in for the REST client: the same four calls, recorded. */
function fakeApi(items) {
	const calls = [];
	return {
		calls,
		itemUrl: url,
		get: async (id) => structuredClone(items.get(id)),
		getMany: async (ids) => ids.map((id) => structuredClone(items.get(id))),
		patch: async (id, ops, rev) => {
			calls.push({ id, ops, rev });
			const current = items.get(id);
			if (rev !== undefined && rev !== current.rev) throw new Error("rev conflict");
			for (const op of ops) {
				if (op.path.startsWith("/fields/")) current.fields[op.path.slice(8)] = op.value;
				if (op.path === "/relations/-") current.relations.push(op.value);
			}
			current.rev++;
			return structuredClone(current);
		},
		create: async (type, ops) => {
			calls.push({ create: type, ops });
			return { id: 999 };
		},
	};
}

test("parseArgs keeps repeated tag flags and boolean flags", () => {
	const { command, positionals, options } = parseArgs(["update", "7", "--add-tag", "a", "--add-tag", "b", "--unassign", "--state", "Closed"]);
	assert.equal(command, "update");
	assert.deepEqual(positionals, ["7"]);
	assert.deepEqual(options, { "add-tag": ["a", "b"], unassign: true, state: "Closed" });
});

test("nextTags sets, adds and removes, comparing names case-insensitively", () => {
	assert.equal(nextTags("Metrics; wayfinder:research", { remove: ["wayfinder:research"], add: ["wayfinder:task"] }), "Metrics; wayfinder:task");
	assert.equal(nextTags("Metrics", { add: ["metrics"] }), "Metrics");
	assert.equal(nextTags("a; b", { set: "c" }), "c");
	assert.equal(nextTags("", { add: ["x"] }), "x");
});

test("insertUnderHeading inserts before the first list end after the heading, once", () => {
	const html = "<h3>Notes</h3><ul><li>n</li></ul><h3>Decisions so far</h3><ul><li>d1</li></ul>";
	const next = insertUnderHeading(html, "Decisions so far", "<li>d2</li>");
	assert.equal(next, "<h3>Notes</h3><ul><li>n</li></ul><h3>Decisions so far</h3><ul><li>d1</li><li>d2</li></ul>");
	assert.equal(insertUnderHeading(next, "Decisions so far", "<li>d2</li>"), next);
	assert.throws(() => insertUnderHeading(html, "Missing", "<li>x</li>"), /heading not found/);
});

test("isSignInPage catches the HTML page an expired token gets instead of a 401", () => {
	assert.equal(isSignInPage(203, ""), true);
	assert.equal(isSignInPage(200, "\n<!DOCTYPE html>"), true);
	assert.equal(isSignInPage(200, '{"id":1}'), false);
});

test("compact reads the parent, children, predecessors and assignee", () => {
	const view = compact(item(2, { "System.AssignedTo": { displayName: "Someone" }, "System.Tags": "a; b" }, [rel("parent", 1), rel("child", 3), rel("predecessor", 4)]));
	assert.deepEqual(
		{ assignedTo: view.assignedTo, tags: view.tags, parent: view.parent, children: view.children, predecessors: view.predecessors },
		{ assignedTo: "Someone", tags: ["a", "b"], parent: 1, children: [3], predecessors: [4] },
	);
});

test("frontierOf keeps open, unassigned, unblocked, tagged descendants, earliest first", () => {
	const items = new Map([
		[1, item(1, {}, [rel("child", 2), rel("child", 3), rel("child", 4), rel("child", 5)])],
		[2, item(2, { "System.Tags": "wayfinder:grilling" }, [rel("child", 6)])],
		[3, item(3, { "System.Tags": "wayfinder:research" }, [rel("predecessor", 9)])],
		[4, item(4, { "System.Tags": "wayfinder:task", "System.AssignedTo": { displayName: "Someone" } })],
		[5, item(5, { "System.Tags": "Metrics" })],
		[6, item(6, { "System.Tags": "wayfinder:task" }, [rel("predecessor", 8)])],
		[8, item(8, { "System.State": "Closed" })],
		[9, item(9, { "System.State": "Active" })],
	]);
	assert.deepEqual(frontierOf(items, 1, "wayfinder:").map((i) => i.id), [2, 6]);
	assert.deepEqual(frontierOf(items, 1).map((i) => i.id), [2, 5, 6]);
});

test("update writes tags with replace so a removal sticks, and checks the rev", async () => {
	const items = new Map([[7, item(7, { "System.Tags": "Metrics; wayfinder:research" })]]);
	const api = fakeApi(items);
	await run(["update", "7", "--remove-tag", "wayfinder:research", "--add-tag", "wayfinder:task"], { api, out: () => {} });
	const [{ ops, rev }] = api.calls;
	assert.equal(rev, 1);
	assert.deepEqual(ops, [{ op: "replace", path: "/fields/System.Tags", value: "Metrics; wayfinder:task" }]);
});

test("link adds a Predecessor once", async () => {
	const items = new Map([[7, item(7)]]);
	const api = fakeApi(items);
	const results = [];
	await run(["link", "7", "5"], { api, out: (v) => results.push(v) });
	await run(["link", "7", "5"], { api, out: (v) => results.push(v) });
	assert.deepEqual(results.map((r) => r.changed), [true, false]);
	assert.equal(api.calls.length, 1);
});

test("create returns the existing child with the same title instead of a duplicate", async () => {
	const items = new Map([
		[1, item(1, { "System.AreaPath": "Area", "System.IterationPath": "Iteration" }, [rel("child", 2)])],
		[2, item(2, { "System.Title": "Same title" })],
	]);
	const api = fakeApi(items);
	const results = [];
	await run(["create", "--parent", "1", "--type", "Task", "--title", "Same title"], { api, out: (v) => results.push(v) });
	await run(["create", "--parent", "1", "--type", "Task", "--title", "New title"], { api, out: (v) => results.push(v) });
	assert.deepEqual(results, [{ id: 2, created: false }, { id: 999, created: true }]);
	const created = api.calls.find((c) => c.create);
	assert.ok(created.ops.some((op) => op.path === "/fields/System.IterationPath" && op.value === "Iteration"), "inherits the parent's iteration");
});

test("insert re-reads and retries when another writer bumps the rev", async () => {
	const items = new Map([[1, item(1, { "System.Description": "<h3>Decisions so far</h3><ul></ul>" })]]);
	const api = fakeApi(items);
	const realPatch = api.patch;
	let first = true;
	api.patch = async (id, ops, rev) => {
		if (first) {
			first = false;
			items.get(1).rev++; // a concurrent edit lands between read and write
		}
		return realPatch(id, ops, rev);
	};
	const dir = mkdtempSync(join(tmpdir(), "boards-"));
	const file = join(dir, "line.html");
	writeFileSync(file, "<li>decided</li>");
	const results = [];
	await run(["insert", "1", "--heading", "Decisions so far", "--html-file", file], { api, out: (v) => results.push(v) });
	assert.deepEqual(results, [{ id: 1, changed: true }]);
	assert.equal(items.get(1).fields["System.Description"], "<h3>Decisions so far</h3><ul><li>decided</li></ul>");
});

test("the CLI prints usage and exits 2 without a command", () => {
	const result = spawnSync(process.execPath, [SCRIPT], { encoding: "utf8" });
	assert.equal(result.status, 2);
	assert.match(result.stderr, /usage: node boards\.mjs/);
});
