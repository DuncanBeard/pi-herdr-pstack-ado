# pi-herdr-pstack-ado

A Pi package for people who use [pi-herdr-pstack](https://www.npmjs.com/package/pi-herdr-pstack) and keep code in Azure DevOps Repos. It ships pi-herdr-pstack unchanged, plus two skills: `babysit-ado`, which drives an Azure DevOps pull request to merge-ready through the az CLI, and `ado-boards`, which reads and writes Azure Boards work items. Install it in place of `npm:pi-herdr-pstack`.

This release bundles `pi-herdr-pstack@1.1.0`.

## What you get

- Everything in pi-herdr-pstack: the `/poteto-mode` and `/setup-pstack` commands and its 80 skills. They load from the bundled copy at `node_modules/pi-herdr-pstack/`, unchanged.
- `babysit-ado`: the Babysit playbook from pstack, with every `gh` read and write replaced by `az repos`, `az pipelines` and `az devops invoke`. It reads merge status, draft state, policy evaluations, reviewer votes, auto-complete and review threads, and triages the PR Assistant bot skeptically.
- `ado-boards`: one script for Azure Boards work items on the az CLI's sign-in. It reads items and trees, creates child items without duplicates, changes state, assignee and tags, comments, manages Predecessor links, inserts lines into description sections, and lists a frontier, with every write revision-checked.

That is 82 skills from this package. pi-herdr-agents adds its own.

## Install

pi-herdr-agents is a peer dependency. Pi does not activate it for you, so install it yourself.

1. Remove `npm:pi-herdr-pstack` from every scope that lists it. Pi identifies npm packages by name, so keeping both loads `/poteto-mode` and `/setup-pstack` twice and every pstack skill twice.

	```bash
	pi remove npm:pi-herdr-pstack        # personal settings
	cd <project> && pi remove -l npm:pi-herdr-pstack   # each project whose .pi/settings.json lists it
	```

2. Install the host and this package:

	```bash
	pi install npm:pi-herdr-agents
	pi install npm:@duncanbeard/pi-herdr-pstack-ado
	```

## Use babysit-ado

`babysit-ado` needs the az CLI with the `azure-devops` extension, signed in with `az login`. Start Pi in a checkout of the pull request's repository. The skill reads the organization from that checkout's git remote and the project and repository from the pull request, so nothing is configured per repository.

```text
/skill:babysit-ado check 123
```

The modes are `check`, `threads-only`, `background` and `drive`, as in pstack's Babysit playbook. Without your explicit authorization, the skill makes no Azure DevOps write: no thread replies or resolutions, votes, build re-queues, auto-complete changes or completions. When it needs one, it asks once and shows the command.

If the repository's work items live in another organization, record that organization in the repository's `docs/agents/issue-tracker.md`. The skill reads it before any `az boards` call.

## Use ado-boards

`ado-boards` needs the az CLI signed in with `az login`. Record the work-item organization and project in the repository's `docs/agents/issue-tracker.md`; the skill reads them from there and passes them on every call.

```bash
node <skill>/scripts/boards.mjs frontier <map-id> --org <url> --project <name> --tag-prefix wayfinder:
```

It writes only the items the invoking flow is for, such as a wayfinder ticket or the tickets `to-tickets` produces. Any other work-item write needs your explicit authorization.

## Upgrade the bundled pi-herdr-pstack

The bundled version is an exact pin in `package.json`. To move it:

1. Install the new version as an exact pin:

	```bash
	npm install --save-exact pi-herdr-pstack@<version>
	```

2. Run the checks:

	```bash
	npm run check
	```

	Any failure points at what to update:
	- If upstream changed its `pi` manifest or `peerDependencies`, copy the new values into `package.json`.
	- If upstream changed `skills/pstack/poteto-mode/playbooks/babysit.md`, read the change and port what applies into `skills/babysit-ado/SKILL.md`. Then record the new sha256 in `THIRD_PARTY_NOTICES.md`.
	- Replace the old version string in this README, `THIRD_PARTY_NOTICES.md` and `CHANGELOG.md`.

3. Pack the package and load it in an isolated Pi:

	```bash
	npm pack --pack-destination /tmp
	npm run verify:pi -- --package /tmp/<tarball>.tgz
	```

4. Bump this package's own version. It is semver on its own line, independent of upstream's. Pick the increment by what changes for users:

	```bash
	npm version minor --no-git-tag-version
	```

5. Add a `CHANGELOG.md` entry that names the new bundled version. Then commit and push to `main`. The release workflow publishes the new version.

## Develop

```bash
npm ci
npm run check
npm pack --dry-run
```

`npm run check` validates the skill frontmatter and checks for name collisions with upstream. It also checks that the `pi` manifest matches upstream's, that the tarball holds the bundled upstream and excludes the host packages, and that no tracked file leaks an organization, email or GUID. To add names of your own to the leak check without committing them, list them one per line in `.git/info/leak-denylist`.

`npm run verify:pi -- --package <dir, .tgz or npm:spec>` installs pi-herdr-agents and the package into a temporary Pi agent directory, loads them over RPC, and checks the startup diagnostics, the commands and the skill count.

The `.npmrc` keeps peers out of `node_modules`, so they can never be bundled. It also keeps registry URLs out of `package-lock.json`.

## Release

`.github/workflows/publish.yml` runs when the version in `package.json` changes on `main`. It runs `npm ci`, `npm run check` and `npm pack --dry-run`. It then publishes with `npm publish --provenance` through npm trusted publishing, creates the `vX.Y.Z` tag and creates a GitHub Release. It refuses to publish with an `NPM_TOKEN`.

npm lets you configure a trusted publisher only for a package that already exists. So the first publish is manual:

1. Publish a bootstrap prerelease from a clean checkout. A manual publish carries no provenance, so keep it off the `latest` tag:

	```bash
	npm ci
	npm login --registry https://registry.npmjs.org/
	npm version 0.1.0-bootstrap.0 --no-git-tag-version
	npm publish --access public --tag bootstrap --registry https://registry.npmjs.org/
	git checkout package.json package-lock.json
	```

2. On npmjs.com, open the package's **Settings**, and add a trusted publisher. Choose GitHub Actions with owner `DuncanBeard`, repository `pi-herdr-pstack-ado` and workflow `publish.yml`.
3. In GitHub, run **Actions > Release > Run workflow** on `main`. It publishes `0.1.0` with provenance, then tags and releases it.

## License

MIT. `LICENSE` is pi-herdr-pstack's license, unchanged. `THIRD_PARTY_NOTICES.md` records where `babysit-ado` comes from and the notices it carries.
