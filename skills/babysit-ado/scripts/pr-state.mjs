#!/usr/bin/env node
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { delimiter, join } from "node:path";
import { performance } from "node:perf_hooks";
import { pathToFileURL } from "node:url";

const USAGE = [
	"usage: node pr-state.mjs <pr-id> [--org <url>] [--watch <minutes> [--interval <seconds>]]",
	"       node pr-state.mjs az <az arguments...>",
].join("\n");

/** Seconds any single az call may take before it counts as an I/O failure. */
const AZ_CALL_SECONDS = 90;

const QUERY = {
	pr: "{id:pullRequestId, status:status, isDraft:isDraft, mergeStatus:mergeStatus, mergeFailureMessage:mergeFailureMessage, source:sourceRefName, target:targetRefName, head:lastMergeSourceCommit.commitId, closedDate:closedDate, autoCompleteSetBy:autoCompleteSetBy.displayName, completion:completionOptions.{mergeStrategy:mergeStrategy, deleteSourceBranch:deleteSourceBranch, bypassPolicy:bypassPolicy}, reviewers:reviewers[].{name:displayName, vote:vote, isRequired:isRequired, hasDeclined:hasDeclined, isContainer:isContainer}, repository:repository.name, projectId:repository.project.id, repositoryId:repository.id}",
	policies:
		"[?configuration.isEnabled].{evaluationId:evaluationId, status:status, blocking:configuration.isBlocking, type:configuration.type.displayName, buildDefinitionId:configuration.settings.buildDefinitionId, statusName:configuration.settings.statusName, minimumApproverCount:configuration.settings.minimumApproverCount, displayName:configuration.settings.displayName, buildId:context.buildId, buildDefinitionName:context.buildDefinitionName, isExpired:context.isExpired, buildIsNotCurrent:context.buildIsNotCurrent, buildStartedUtc:context.buildStartedUtc, latestStatusId:context.latestStatusId}",
	threads:
		"value[?!isDeleted && comments[0].commentType!='system'].{id:id, status:status, file:threadContext.filePath, line:threadContext.rightFileStart.line, iteration:pullRequestThreadContext.iterationContext.secondComparingIteration, extension:properties.ExtensionName.\"$value\", severity:properties.CommentSeverity.\"$value\", author:comments[0].author.displayName, authorUniqueName:comments[0].author.uniqueName, rootCommentId:comments[0].id, comments:length(comments), text:status!='closed' && comments[].{id:id, author:author.displayName, content:content} || null}",
	statuses:
		"value[].{id:id, state:state, description:description, targetUrl:targetUrl, genre:context.genre, name:context.name}",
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

function buildVerdict(policy) {
	if (policy.buildId == null) return "requeue";
	if (policy.isExpired === true || policy.buildIsNotCurrent === true)
		return "requeue";
	if (policy.isExpired === false && policy.buildIsNotCurrent === false)
		return "checks";
	return "unknown";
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
			return buildVerdict(policy);
		default:
			return "unknown";
	}
}

const RESOLVED_THREAD = "closed";

export function isAutomation(thread) {
	return thread.extension != null;
}

/** Distinct iterations each review extension commented on: a lower bound on its passes. */
function passesByExtension(threads) {
	const iterations = new Map();
	for (const thread of threads) {
		if (!isAutomation(thread) || thread.iteration == null) continue;
		const seen = iterations.get(thread.extension) ?? new Set();
		seen.add(thread.iteration);
		iterations.set(thread.extension, seen);
	}
	return Object.fromEntries(
		[...iterations].map(([extension, seen]) => [extension, seen.size]),
	);
}

/**
 * The frontier from the PR record and its policy evaluations. Thread triage is
 * the caller's: an open thread triaged fix or ask makes the frontier blocked.
 */
export function classify({
	pr,
	policies,
	threads = [],
	statuses = [],
	latestIteration = null,
}) {
	const reasons = [];
	const statusById = new Map(statuses.map((status) => [status.id, status]));
	const evaluated = policies.map((policy) => {
		const status = statusById.get(policy.latestStatusId);
		return {
			name: policyName(policy),
			kind: policyKind(policy),
			blocking: policy.blocking === true,
			status: policy.status,
			verdict: policyVerdict(policy),
			evaluationId: policy.evaluationId,
			buildId: policy.buildId ?? null,
			...(status && {
				latestStatus: {
					state: status.state,
					description: status.description,
					targetUrl: status.targetUrl,
				},
			}),
		};
	});
	const gating = evaluated.filter((policy) => policy.blocking);
	const has = (verdict) => gating.filter((policy) => policy.verdict === verdict);
	const reviewers = pr.reviewers ?? [];

	const openThreads = threads.filter(
		(thread) => thread.status !== RESOLVED_THREAD,
	);
	const summary = {
		repository: pr.repository ?? null,
		policies: evaluated,
		reviewers: reviewers.map((reviewer) => ({
			...reviewer,
			voteMeaning: VOTES[reviewer.vote] ?? `unrecognized vote ${reviewer.vote}`,
		})),
		autoComplete: pr.autoCompleteSetBy
			? { setBy: pr.autoCompleteSetBy, ...pr.completion }
			: null,
		latestIteration,
		automationPasses: passesByExtension(threads),
		openThreads: openThreads.map((thread) => ({
			id: thread.id,
			status: thread.status,
			automation: isAutomation(thread),
			extension: thread.extension ?? null,
			severity: thread.severity ?? null,
			file: thread.file ?? null,
			line: thread.line ?? null,
			iteration: thread.iteration ?? null,
			filedOnOlderIteration:
				latestIteration != null &&
				thread.iteration != null &&
				thread.iteration < latestIteration,
		})),
	};
	const result = (frontier) => {
		if (openThreads.length > 0)
			reasons.push(`${openThreads.length} open thread(s) await triage`);
		return { frontier, reasons, ...summary };
	};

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
		reasons.push(`build needs a run (CI trigger): ${policy.name}`);
	for (const reviewer of reviewers) {
		if (reviewer.vote === -10) reasons.push(`rejected by ${reviewer.name}`);
		if (reviewer.vote === -5)
			reasons.push(`waiting for author: ${reviewer.name}`);
	}
	if (reasons.length > 0) return result("blocked");

	if (pr.mergeStatus !== "succeeded")
		reasons.push(`merge status ${pr.mergeStatus} (not computed or unrecognized)`);
	for (const policy of has("unknown"))
		reasons.push(`unrecognized policy state ${policy.status}: ${policy.name}`);
	for (const reviewer of reviewers)
		if (!(reviewer.vote in VOTES))
			reasons.push(`unrecognized vote ${reviewer.vote}: ${reviewer.name}`);
	if (reasons.length > 0) return result("unknown");

	for (const policy of has("checks"))
		reasons.push(`${policy.status}: ${policy.name}`);
	if (reasons.length > 0) return result("waiting-on-checks");

	if (pr.isDraft) reasons.push("draft");
	for (const policy of has("human"))
		reasons.push(`${policy.status}: ${policy.name}`);
	for (const reviewer of reviewers)
		if (reviewer.isRequired && reviewer.vote === 0)
			reasons.push(`required reviewer has not voted: ${reviewer.name}`);
	if (reasons.length > 0) return result("waiting-on-human");

	return result("merge-ready");
}

/** A watcher keeps waiting while any blocking check is pending and nothing blocks. */
export function isWaiting(verdict) {
	if (verdict.frontier === "waiting-on-checks") return true;
	return (
		verdict.frontier === "unknown" &&
		verdict.policies.some(
			(policy) => policy.blocking && policy.verdict === "checks",
		)
	);
}

/** The repository name a git remote URL points at, for https `_git/` and ssh `v3/` forms. */
export function repositoryFromRemote(url) {
	const trimmed = url.trim().replace(/\/+$/, "").replace(/\.git$/, "");
	const https = /\/_git\/([^/?#]+)$/.exec(trimmed);
	const ssh = /:v3\/[^/]+\/[^/]+\/([^/?#]+)$/.exec(trimmed);
	const name = (https ?? ssh)?.[1];
	return name === undefined ? null : decodeURIComponent(name);
}

function checkoutRepository() {
	let url;
	try {
		url = execFileSync("git", ["remote", "get-url", "origin"], {
			encoding: "utf8",
			stdio: ["ignore", "pipe", "ignore"],
		});
	} catch {
		return null;
	}
	return repositoryFromRemote(url);
}

function azInvocation() {
	if (process.platform !== "win32") return { command: "az", prefix: [], env: {} };
	for (const dir of (process.env.PATH ?? "").split(delimiter)) {
		if (!existsSync(join(dir, "az.cmd"))) continue;
		const python = join(dir, "..", "python.exe");
		if (existsSync(python))
			return {
				command: python,
				prefix: ["-X", "utf8", "-IBm", "azure.cli"],
				env: { AZ_INSTALLER: "MSI" },
			};
	}
	throw new Error(
		"az.cmd with its bundled python.exe was not found on PATH; this script supports the Azure CLI MSI layout on Windows",
	);
}

function shown(args) {
	return `$ az ${args
		.map((arg) =>
			/^[\w./:=@-]+$/.test(arg) ? arg : `'${arg.replaceAll("'", "'\\''")}'`,
		)
		.join(" ")}`;
}

function runAz(args) {
	const { command, prefix, env } = azInvocation();
	return execFileSync(command, [...prefix, ...args], {
		encoding: "utf8",
		env: { ...process.env, ...env, PYTHONIOENCODING: "utf-8" },
		maxBuffer: 64 * 1024 * 1024,
		stdio: ["ignore", "pipe", "pipe"],
		timeout: AZ_CALL_SECONDS * 1000,
		killSignal: "SIGKILL",
	});
}

function makeAz(org, quiet) {
	return (args) => {
		const full = [
			...args,
			...(org ? ["--org", org] : []),
			"--only-show-errors",
			"-o",
			"json",
		];
		const stdout = runAz(full);
		if (!quiet) console.log(`${shown(full)}\n${stdout.trim()}\n`);
		return JSON.parse(stdout);
	};
}

const GUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function read(az, prId, { full }) {
	const pr = az(["repos", "pr", "show", "--id", prId, "--query", QUERY.pr]);
	const checkout = checkoutRepository();
	if (checkout === null)
		throw new Error(
			"run this from a checkout of the PR's repository: no Azure DevOps origin remote here",
		);
	if (checkout.toLowerCase() !== String(pr.repository).toLowerCase())
		throw new Error(
			`PR ${prId} belongs to repository ${pr.repository}, but this checkout's origin is ${checkout}; stop and confirm the target`,
		);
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
	if (!full) return { pr, policies };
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
	return {
		pr,
		policies,
		threads: invoke("pullRequestThreads", QUERY.threads),
		statuses: invoke("pullRequestStatuses", QUERY.statuses),
		latestIteration: invoke("pullRequestIterations", QUERY.iteration),
	};
}

/**
 * The bounded wait. Polls until no blocking check is pending (0) or the next
 * poll would pass the bound (3), then delivers one full read whose verdict
 * decides the exit code. An az failure or timeout delivers the last complete
 * verdict and exits 1.
 */
export async function watch({
	poll,
	finalRead,
	minutes,
	interval,
	sleep = (ms) => new Promise((wake) => setTimeout(wake, ms)),
	now = () => performance.now(),
	log = console.log,
}) {
	const deadline = now() + minutes * 60_000;
	let last;
	const deliver = (verdict) => {
		log(JSON.stringify(verdict, null, 2));
		return isWaiting(verdict) ? 3 : 0;
	};
	try {
		for (;;) {
			last = classify(poll());
			log(`[${new Date().toISOString().slice(11, 19)}] ${last.frontier}: ${last.reasons.join("; ")}`);
			if (!isWaiting(last) || now() + interval * 1000 > deadline) break;
			await sleep(interval * 1000);
		}
		return deliver(classify(finalRead()));
	} catch (error) {
		log(`az read failed: ${error.stderr?.toString().trim() || error.message}`);
		if (last) log(`last complete verdict:\n${JSON.stringify(last, null, 2)}`);
		return 1;
	}
}

export function parseArgs(argv) {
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
	const finite = (value) => Number.isFinite(value) && value > 0;
	if (
		rest.length !== 1 ||
		!/^\d+$/.test(prId) ||
		(options.org !== undefined && !/^https:\/\/\S+$/.test(options.org)) ||
		(options.watch !== undefined && !(finite(options.watch) && options.watch <= 120)) ||
		!(finite(options.interval) && options.interval >= 15 && options.interval <= 600)
	)
		throw new Error(USAGE);
	return { prId, ...options };
}

async function main(argv) {
	if (argv[0] === "az") {
		process.stdout.write(runAz(argv.slice(1)));
		return 0;
	}
	const { prId, org, watch: minutes, interval } = parseArgs(argv);
	if (minutes === undefined) {
		const state = read(makeAz(org, false), prId, { full: true });
		console.log(JSON.stringify(classify(state), null, 2));
		return 0;
	}
	const quietAz = makeAz(org, true);
	return watch({
		poll: () => read(quietAz, prId, { full: false }),
		finalRead: () => read(makeAz(org, false), prId, { full: true }),
		minutes,
		interval,
	});
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
	main(process.argv.slice(2)).then(
		(code) => {
			process.exitCode = code;
		},
		(error) => {
			console.error(error.stderr?.toString().trim() || error.message);
			process.exitCode = 1;
		},
	);
}
