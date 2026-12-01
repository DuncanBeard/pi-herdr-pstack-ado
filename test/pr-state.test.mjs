import assert from "node:assert/strict";
import test from "node:test";
import {
	classify,
	watch,
} from "../skills/babysit-ado/scripts/pr-state.mjs";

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
		[(s) => (s.policies[0] = build({ status: "queued", buildId: 7, isExpired: true })), /needs a new run/],
		[(s) => (s.policies[0] = build({ status: "queued", buildId: null })), /needs a new run/],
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

test("threads are listed for triage with automation, iteration and unrecognized status", () => {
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
	assert.deepEqual(
		result.openThreads.map(({ id, automation, filedOnOlderIteration }) => [id, automation, filedOnOlderIteration]),
		[[1, true, true], [2, false, false]],
	);
	assert.equal(result.automationPasses, 2);
	assert.deepEqual(result.unrecognizedThreadStatuses, [{ id: 5, status: "novel" }]);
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

test("the watch returns as soon as the frontier leaves waiting on checks", async () => {
	const waiting = frontierState((s) => (s.policies[2].status = "running"));
	const failed = frontierState((s) => (s.policies[2].status = "rejected"));
	const { options, sleeps } = clock([waiting, waiting, failed]);
	assert.equal(await watch({ ...options, minutes: 30, interval: 60 }), 0);
	assert.equal(sleeps.length, 2);
});
