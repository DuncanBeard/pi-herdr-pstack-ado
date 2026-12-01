import assert from "node:assert/strict";
import test from "node:test";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import {
	classify,
	repositoryFromRemote,
	watch,
} from "../skills/babysit-ado/scripts/pr-state.mjs";

const SCRIPT = fileURLToPath(new URL("../skills/babysit-ado/scripts/pr-state.mjs", import.meta.url));

const policy = (fields) => ({
	evaluationId: "eval-1",
	status: "approved",
	blocking: true,
	type: "Synthetic type",
	...fields,
});
const build = (fields) =>
	policy({ buildDefinitionId: 1, buildDefinitionName: "ci", ...fields });
const reviewerCount = (fields) =>
	policy({ minimumApproverCount: 1, ...fields });
const statusCheck = (fields) => policy({ statusName: "lint", ...fields });

const ready = () => ({
	pr: {
		status: "active",
		isDraft: false,
		mergeStatus: "succeeded",
		target: "refs/heads/main",
		reviewers: [{ name: "reviewer-a", vote: 10, isRequired: true }],
	},
	policies: [
		build({ buildId: 7, isExpired: false, buildIsNotCurrent: false }),
		reviewerCount(),
		statusCheck(),
	],
	threads: [],
	latestIteration: 3,
});

const frontierState = (mutate) => {
	const state = ready();
	mutate(state);
	return state;
};
const frontier = (mutate) => classify(frontierState(mutate));

test("an active, approved, conflict-free PR is merge-ready", () => {
	assert.equal(classify(ready()).frontier, "merge-ready");
});

test("conflicts, rejections and negative votes block", () => {
	for (const [mutate, reason] of [
		[(s) => (s.pr.mergeStatus = "conflicts"), /merge conflicts/],
		[(s) => (s.policies[2].status = "rejected"), /rejected: lint/],
		[(s) => (s.pr.reviewers[0].vote = -10), /rejected by reviewer-a/],
		[(s) => (s.pr.reviewers[0].vote = -5), /waiting for author/],
		[(s) => (s.policies[0] = build({ status: "queued", buildId: 7, isExpired: true })), /needs a run/],
		[(s) => (s.policies[0] = build({ status: "queued", buildId: null })), /needs a run/],
	]) {
		const result = frontier(mutate);
		assert.equal(result.frontier, "blocked");
		assert.match(result.reasons.join("\n"), reason);
	}
});

test("non-blocking policies never gate", () => {
	const result = frontier((s) =>
		s.policies.push(policy({ status: "rejected", blocking: false, type: "Advisory" })),
	);
	assert.equal(result.frontier, "merge-ready");
	assert.equal(result.policies.at(-1).verdict, "fail");
});

test("running policies, queued status checks and current queued builds wait on checks", () => {
	for (const mutate of [
		(s) => (s.policies[2].status = "running"),
		(s) => (s.policies[2].status = "queued"),
		(s) => (s.policies[0] = build({ status: "queued", buildId: 7, isExpired: false, buildIsNotCurrent: false })),
	])
		assert.equal(frontier(mutate).frontier, "waiting-on-checks");
});

test("reviewer policies, required reviewers, other gates and drafts wait on the human", () => {
	for (const mutate of [
		(s) => (s.policies[1].status = "queued"),
		(s) => (s.pr.reviewers[0].vote = 0),
		(s) => s.policies.push(policy({ status: "queued", type: "Org gate" })),
		(s) => (s.pr.isDraft = true),
	])
		assert.equal(frontier(mutate).frontier, "waiting-on-human");
});

test("unrecognized votes are unknown and a declined required reviewer still waits", () => {
	assert.equal(frontier((s) => (s.pr.reviewers[0].vote = 7)).frontier, "unknown");
	const declined = frontier((s) => {
		s.pr.reviewers[0].vote = 0;
		s.pr.reviewers[0].hasDeclined = true;
	});
	assert.equal(declined.frontier, "waiting-on-human");
});

test("a queued build is current only when both freshness flags are false", () => {
	const missing = frontier((s) => (s.policies[0] = build({ status: "queued", buildId: 7 })));
	assert.equal(missing.frontier, "unknown");
	assert.equal(missing.policies[0].verdict, "unknown");
});

test("status check details join by latestStatusId", () => {
	const result = frontier((s) => {
		s.policies[2] = statusCheck({ status: "running", latestStatusId: 9 });
		s.statuses = [{ id: 9, state: "pending", description: "Waiting on a reviewer", targetUrl: "https://example.test/check" }];
	});
	assert.deepEqual(result.policies[2].latestStatus, {
		state: "pending",
		description: "Waiting on a reviewer",
		targetUrl: "https://example.test/check",
	});
});

test("waiting on checks outranks waiting on the human", () => {
	const result = frontier((s) => {
		s.policies[1].status = "queued";
		s.policies[2].status = "running";
	});
	assert.equal(result.frontier, "waiting-on-checks");
});

test("uncomputed or unrecognized values are unknown and named", () => {
	assert.equal(frontier((s) => (s.pr.mergeStatus = null)).frontier, "unknown");
	const result = frontier((s) => (s.policies[2].status = "novel"));
	assert.equal(result.frontier, "unknown");
	assert.match(result.reasons.join("\n"), /novel/);
	assert.equal(frontier((s) => (s.pr.status = "novel")).frontier, "unknown");
});

test("completed and abandoned PRs end the PR's babysit", () => {
	assert.equal(frontier((s) => (s.pr.status = "completed")).frontier, "advanced");
	assert.equal(frontier((s) => (s.pr.status = "abandoned")).frontier, "abandoned");
});

test("threads are listed for triage, unfamiliar statuses included, with passes per extension", () => {
	const result = frontier((s) => {
		s.threads = [
			{ id: 1, status: "active", extension: "SyntheticBot", severity: "High", iteration: 1, file: "/a.ts", line: 3 },
			{ id: 2, status: "active", iteration: 3 },
			{ id: 3, status: "closed", extension: "SyntheticBot", iteration: 2 },
			{ id: 4, status: "closed", extension: "SyntheticLinker" },
			{ id: 5, status: "novel" },
		];
	});
	assert.equal(result.frontier, "merge-ready");
	assert.match(result.reasons.join("\n"), /3 open thread\(s\) await triage/);
	assert.deepEqual(
		result.openThreads.map(({ id, automation, filedOnOlderIteration }) => [id, automation, filedOnOlderIteration]),
		[[1, true, true], [2, false, false], [5, false, false]],
	);
	assert.deepEqual(result.automationPasses, { SyntheticBot: 2 });
});

test("auto-complete is reported with its completion options", () => {
	const result = frontier((s) => {
		s.pr.autoCompleteSetBy = "author-a";
		s.pr.completion = { mergeStrategy: "squash" };
	});
	assert.deepEqual(result.autoComplete, { setBy: "author-a", mergeStrategy: "squash" });
});

function clock(states) {
	let time = 0;
	const sleeps = [];
	return {
		sleeps,
		options: {
			poll: () => states[Math.min(sleeps.length, states.length - 1)],
			finalRead: () => states[Math.min(sleeps.length, states.length - 1)],
			now: () => time,
			sleep: async (ms) => {
				sleeps.push(ms);
				time += ms;
			},
			log: () => {},
		},
	};
}

test("the watch stops at its bound while checks still wait", async () => {
	const waiting = frontierState((s) => (s.policies[2].status = "running"));
	const { options, sleeps } = clock([waiting]);
	const code = await watch({ ...options, minutes: 5, interval: 60 });
	assert.equal(code, 3);
	assert.ok(sleeps.reduce((a, b) => a + b, 0) <= 5 * 60_000, "never sleeps past the bound");
	assert.equal(sleeps.length, 5);
});

test("the watch keeps waiting while merge status is computed and a check is pending", async () => {
	const computing = frontierState((s) => {
		s.pr.mergeStatus = null;
		s.policies[2].status = "running";
	});
	const done = frontierState(() => {});
	const { options, sleeps } = clock([computing, computing, done]);
	assert.equal(await watch({ ...options, minutes: 30, interval: 60 }), 0);
	assert.equal(sleeps.length, 2);
});

test("the final read decides the exit code", async () => {
	const waiting = frontierState((s) => (s.policies[2].status = "running"));
	const passed = frontierState(() => {});
	const { options } = clock([waiting]);
	assert.equal(await watch({ ...options, finalRead: () => passed, minutes: 1, interval: 60 }), 0);
	assert.equal(await watch({ ...clock([passed]).options, finalRead: () => waiting, minutes: 1, interval: 60 }), 3);
});

test("an az failure exits 1 and delivers the last complete verdict", async () => {
	const waiting = frontierState((s) => (s.policies[2].status = "running"));
	const lines = [];
	let polls = 0;
	const code = await watch({
		poll: () => {
			if (polls++ > 0) throw new Error("az call timed out");
			return waiting;
		},
		finalRead: () => waiting,
		minutes: 30,
		interval: 60,
		sleep: async () => {},
		now: () => 0,
		log: (line) => lines.push(line),
	});
	assert.equal(code, 1);
	assert.match(lines.join("\n"), /az read failed: az call timed out/);
	assert.match(lines.join("\n"), /last complete verdict[\s\S]*waiting-on-checks/);
});

test("the CLI rejects unbounded or malformed watch arguments before any az call", () => {
	for (const args of [["12", "--watch", "Infinity"], ["12", "--watch", "0"], ["12", "--interval", "1"], ["x"], ["12", "--org", "not a url"]]) {
		const run = spawnSync(process.execPath, [SCRIPT, ...args], { encoding: "utf8", env: { ...process.env, PATH: "" } });
		assert.equal(run.status, 1, args.join(" "));
		assert.match(run.stderr, /usage:/);
	}
});

test("the checkout's repository comes from https and ssh remotes", () => {
	assert.equal(repositoryFromRemote("https://dev.azure.com/{org}/{project}/_git/my-repo\n"), "my-repo");
	assert.equal(repositoryFromRemote("https://dev.azure.com/{org}/{project}/_git/My%20Repo"), "My Repo");
	assert.equal(repositoryFromRemote("git@ssh.dev.azure.com:v3/{org}/{project}/my-repo"), "my-repo");
	assert.equal(repositoryFromRemote("https://github.com/{owner}/my-repo.git"), null);
});

test("the watch returns as soon as the frontier leaves waiting on checks", async () => {
	const waiting = frontierState((s) => (s.policies[2].status = "running"));
	const failed = frontierState((s) => (s.policies[2].status = "rejected"));
	const { options, sleeps } = clock([waiting, waiting, failed]);
	assert.equal(await watch({ ...options, minutes: 30, interval: 60 }), 0);
	assert.equal(sleeps.length, 2);
});
