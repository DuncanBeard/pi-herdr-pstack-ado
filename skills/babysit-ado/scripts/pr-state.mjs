#!/usr/bin/env node
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { delimiter, join } from "node:path";
import { pathToFileURL } from "node:url";

const USAGE =
	"usage: node pr-state.mjs <pr-id> [--org <url>] [--watch <minutes> [--interval <seconds>]]";

const QUERY = {
	pr: "{id:pullRequestId, status:status, isDraft:isDraft, mergeStatus:mergeStatus, mergeFailureMessage:mergeFailureMessage, source:sourceRefName, target:targetRefName, head:lastMergeSourceCommit.commitId, closedDate:closedDate, autoCompleteSetBy:autoCompleteSetBy.displayName, completion:completionOptions.{mergeStrategy:mergeStrategy, deleteSourceBranch:deleteSourceBranch, bypassPolicy:bypassPolicy}, reviewers:reviewers[].{name:displayName, vote:vote, isRequired:isRequired, hasDeclined:hasDeclined, isContainer:isContainer}, projectId:repository.project.id, repositoryId:repository.id}",
	policies:
		"[?configuration.isEnabled].{evaluationId:evaluationId, status:status, blocking:configuration.isBlocking, type:configuration.type.displayName, buildDefinitionId:configuration.settings.buildDefinitionId, statusName:configuration.settings.statusName, minimumApproverCount:configuration.settings.minimumApproverCount, displayName:configuration.settings.displayName, buildId:context.buildId, buildDefinitionName:context.buildDefinitionName, isExpired:context.isExpired, buildIsNotCurrent:context.buildIsNotCurrent, buildStartedUtc:context.buildStartedUtc}",
	threads:
		"value[?!isDeleted && comments[0].commentType!='system'].{id:id, status:status, file:threadContext.filePath, line:threadContext.rightFileStart.line, iteration:pullRequestThreadContext.iterationContext.secondComparingIteration, extension:properties.ExtensionName.\"$value\", severity:properties.CommentSeverity.\"$value\", author:comments[0].author.displayName, authorUniqueName:comments[0].author.uniqueName, rootCommentId:comments[0].id, comments:length(comments), text:status!='closed' && comments[].{id:id, author:author.displayName, content:content} || null}",
	iteration: "value[-1].id",
};

/** Reviewer vote values, as the azure-devops extension maps its `--vote` names. */
export const VOTES = {
	10: "approved",
	5: "approved with suggestions",
	0: "no vote",
	[-5]: "waiting for author",
	[-10]: "rejected",
};

/** The settings field a policy configuration carries decides its kind. */
const POLICY_KINDS = [
	["buildDefinitionId", "build"],
	["statusName", "status"],
	["minimumApproverCount", "reviewers"],
];

export function policyKind(policy) {
	return POLICY_KINDS.find(([field]) => policy[field] != null)?.[1] ?? "other";
}

export function policyName(policy) {
	return (
		policy.displayName ??
		policy.statusName ??
		policy.buildDefinitionName ??
		policy.type
	);
}

/** pass | checks | human | requeue | fail | unknown */
export function policyVerdict(policy) {
	const kind = policyKind(policy);
	switch (policy.status) {
		case "approved":
			return "pass";
		case "rejected":
			return "fail";
		case "running":
			return "checks";
		case "queued":
			if (kind === "reviewers" || kind === "other") return "human";
			if (kind === "status") return "checks";
			return policy.buildId != null &&
				policy.isExpired !== true &&
				policy.buildIsNotCurrent !== true
				? "checks"
				: "requeue";
		default:
			return "unknown";
	}
}

const OPEN_THREAD = "active";
const RESOLVED_THREAD = "closed";

export function isAutomation(thread) {
	return thread.extension != null;
}

/**
 * The frontier from the PR record and its policy evaluations. Thread triage is
 * the caller's: an open thread triaged fix or ask makes the frontier blocked.
 */
export function classify({ pr, policies, threads = [], latestIteration = null }) {
	const reasons = [];
	const evaluated = policies.map((policy) => ({
		name: policyName(policy),
		kind: policyKind(policy),
		blocking: policy.blocking === true,
		status: policy.status,
		verdict: policyVerdict(policy),
		evaluationId: policy.evaluationId,
		buildId: policy.buildId ?? null,
	}));
	const gating = evaluated.filter((policy) => policy.blocking);
	const has = (verdict) => gating.filter((policy) => policy.verdict === verdict);

	const openThreads = threads.filter((thread) => thread.status === OPEN_THREAD);
	const unrecognizedThreads = threads.filter(
		(thread) =>
			thread.status !== OPEN_THREAD && thread.status !== RESOLVED_THREAD,
	);
	const automationPasses = new Set(
		threads
			.filter((thread) => isAutomation(thread) && thread.iteration != null)
			.map((thread) => thread.iteration),
	).size;
	const olderIteration = (thread) =>
		latestIteration != null &&
		thread.iteration != null &&
		thread.iteration < latestIteration;
	const summary = {
		policies: evaluated,
		reviewers: (pr.reviewers ?? []).map((reviewer) => ({
			...reviewer,
			voteMeaning: VOTES[reviewer.vote] ?? `unrecognized vote ${reviewer.vote}`,
		})),
		autoComplete: pr.autoCompleteSetBy
			? { setBy: pr.autoCompleteSetBy, ...pr.completion }
			: null,
		latestIteration,
		automationPasses,
		openThreads: openThreads.map((thread) => ({
			id: thread.id,
			automation: isAutomation(thread),
			severity: thread.severity ?? null,
			file: thread.file ?? null,
			line: thread.line ?? null,
			iteration: thread.iteration ?? null,
			filedOnOlderIteration: olderIteration(thread),
		})),
		unrecognizedThreadStatuses: unrecognizedThreads.map((thread) => ({
			id: thread.id,
			status: thread.status,
		})),
	};
	const result = (frontier) => ({ frontier, reasons, ...summary });

	if (pr.status === "completed") {
		reasons.push(`completed at ${pr.closedDate}`);
		return result("advanced");
	}
	if (pr.status === "abandoned") {
		reasons.push(`abandoned at ${pr.closedDate}`);
		return result("abandoned");
	}
	if (pr.status !== "active") {
		reasons.push(`unrecognized PR status ${pr.status}`);
		return result("unknown");
	}

	if (pr.mergeStatus === "conflicts")
		reasons.push(`merge conflicts into ${pr.target}`);
	for (const policy of has("fail"))
		reasons.push(`blocking policy rejected: ${policy.name}`);
	for (const policy of has("requeue"))
		reasons.push(`build needs a new run (CI trigger): ${policy.name}`);
	for (const reviewer of pr.reviewers ?? []) {
		if (reviewer.vote === -10) reasons.push(`rejected by ${reviewer.name}`);
		if (reviewer.vote === -5)
			reasons.push(`waiting for author: ${reviewer.name}`);
	}
	if (reasons.length > 0) return result("blocked");

	if (pr.mergeStatus !== "succeeded")
		reasons.push(`merge status ${pr.mergeStatus} (not computed or unrecognized)`);
	for (const policy of has("unknown"))
		reasons.push(`unrecognized policy status ${policy.status}: ${policy.name}`);
	if (reasons.length > 0) return result("unknown");

	for (const policy of has("checks"))
		reasons.push(`${policy.status}: ${policy.name}`);
	if (reasons.length > 0) return result("waiting-on-checks");

	if (pr.isDraft) reasons.push("draft");
	for (const policy of has("human"))
		reasons.push(`${policy.status}: ${policy.name}`);
	for (const reviewer of pr.reviewers ?? [])
		if (reviewer.isRequired && reviewer.vote === 0 && !reviewer.hasDeclined)
			reasons.push(`required reviewer has not voted: ${reviewer.name}`);
	if (reasons.length > 0) return result("waiting-on-human");

	return result("merge-ready");
}

function azInvocation() {
	if (process.platform !== "win32") return { command: "az", prefix: [], env: {} };
	for (const dir of (process.env.PATH ?? "").split(delimiter)) {
		if (!existsSync(join(dir, "az.cmd"))) continue;
		const python = join(dir, "..", "python.exe");
		if (existsSync(python))
			return {
				command: python,
				prefix: ["-IBm", "azure.cli"],
				env: { AZ_INSTALLER: "MSI" },
			};
	}
	throw new Error("az.cmd with its bundled python.exe was not found on PATH");
}

function shown(args) {
	return `$ az ${args
		.map((arg) =>
			/^[\w./:=@-]+$/.test(arg) ? arg : `'${arg.replaceAll("'", "'\\''")}'`,
		)
		.join(" ")}`;
}

function makeAz(org, quiet) {
	const { command, prefix, env: launcherEnv } = azInvocation();
	const env = { ...process.env, ...launcherEnv, PYTHONIOENCODING: "utf-8" };
	return (args) => {
		const full = [
			...args,
			...(org ? ["--org", org] : []),
			"--only-show-errors",
			"-o",
			"json",
		];
		const stdout = execFileSync(command, [...prefix, ...full], {
			encoding: "utf8",
			env,
			maxBuffer: 64 * 1024 * 1024,
			stdio: ["ignore", "pipe", "pipe"],
		});
		if (!quiet) console.log(`${shown(full)}\n${stdout.trim()}\n`);
		return JSON.parse(stdout);
	};
}

const GUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function read(az, prId, { withThreads }) {
	const pr = az(["repos", "pr", "show", "--id", prId, "--query", QUERY.pr]);
	const policies = az([
		"repos",
		"pr",
		"policy",
		"list",
		"--id",
		prId,
		"--query",
		QUERY.policies,
	]);
	if (!withThreads) return { pr, policies };
	if (!GUID.test(pr.projectId ?? "") || !GUID.test(pr.repositoryId ?? ""))
		throw new Error("the PR record has no project or repository id");
	const route = [
		"--route-parameters",
		`project=${pr.projectId}`,
		`repositoryId=${pr.repositoryId}`,
		`pullRequestId=${prId}`,
		"--api-version",
		"7.1",
	];
	const invoke = (resource, query) =>
		az(["devops", "invoke", "--area", "git", "--resource", resource, ...route, "--query", query]);
	const threads = invoke("pullRequestThreads", QUERY.threads);
	const latestIteration = invoke("pullRequestIterations", QUERY.iteration);
	return { pr, policies, threads, latestIteration };
}

function parseArgs(argv) {
	const options = { org: undefined, watch: undefined, interval: 60 };
	const rest = [];
	for (let i = 0; i < argv.length; i += 1) {
		const arg = argv[i];
		if (arg === "--org") options.org = argv[++i];
		else if (arg === "--watch") options.watch = Number(argv[++i]);
		else if (arg === "--interval") options.interval = Number(argv[++i]);
		else rest.push(arg);
	}
	const [prId] = rest;
	if (
		rest.length !== 1 ||
		!/^\d+$/.test(prId) ||
		(options.watch !== undefined && !(options.watch > 0)) ||
		!(options.interval >= 15)
	)
		throw new Error(USAGE);
	return { prId, ...options };
}

/**
 * The bounded wait. Polls until the frontier leaves waiting-on-checks (0) or
 * the next poll would pass the bound (3), then prints one full read.
 */
export async function watch({
	poll,
	finalRead,
	minutes,
	interval,
	sleep = (ms) => new Promise((wake) => setTimeout(wake, ms)),
	now = Date.now,
	log = console.log,
}) {
	const deadline = now() + minutes * 60_000;
	for (;;) {
		const verdict = classify(poll());
		const stamp = new Date(now()).toISOString().slice(11, 19);
		log(`[${stamp}] ${verdict.frontier}: ${verdict.reasons.join("; ")}`);
		const waiting = verdict.frontier === "waiting-on-checks";
		if (!waiting || now() + interval * 1000 > deadline) {
			log(JSON.stringify(classify(finalRead()), null, 2));
			return waiting ? 3 : 0;
		}
		await sleep(interval * 1000);
	}
}

async function main() {
	const { prId, org, watch: minutes, interval } = parseArgs(
		process.argv.slice(2),
	);
	const finalRead = () =>
		read(makeAz(org, false), prId, { withThreads: true });
	if (minutes === undefined) {
		console.log(JSON.stringify(classify(finalRead()), null, 2));
		return 0;
	}
	const quietAz = makeAz(org, true);
	return watch({
		poll: () => read(quietAz, prId, { withThreads: false }),
		finalRead,
		minutes,
		interval,
	});
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
	main().then(
		(code) => process.exit(code),
		(error) => {
			console.error(error.stderr?.toString().trim() || error.message);
			process.exit(1);
		},
	);
}
