---
name: ado-boards
description: Azure Boards work items through one script on the az CLI's sign-in. Reads one item or a whole tree, creates child items without duplicates, changes state, assignee and tags, posts comments, adds or removes Predecessor links, inserts a line under a heading in a description, and lists the frontier of open, unassigned, unblocked items. Use for any work-item read or write when the repository's docs/agents/issue-tracker.md names an Azure DevOps tracker, including wayfinder, triage and to-tickets operations.
---

# Azure Boards

**One script for every work-item read and write.** `scripts/boards.mjs` calls the Azure Boards REST API with a token from your `az login`, checks the revision on every write, and prints JSON. Run it with this skill's directory as `<skill>`:

```bash
node <skill>/scripts/boards.mjs <command> --org <url> --project <name> [options]
```

## Before the first call

Read the organization URL and project from the consuming repository's `docs/agents/issue-tracker.md`, and pass them on every call. The work-item organization often differs from the one hosting the code. If the file names neither, ask the user. Done when you have both values from the file or the user.

## Commands

| Command | What it does |
| --- | --- |
| `get <id> [--description]` | One item as compact JSON: type, title, state, assignee, tags, parent, children, predecessors, successors. `--description` adds the description as plain text. |
| `children <id> [--recursive]` | Its child items; `--recursive` walks the whole tree. |
| `frontier <root-id> [--tag-prefix <p>]` | Open, unassigned descendants whose predecessors are all done, earliest ID first. `--tag-prefix wayfinder:` keeps only wayfinder tickets. |
| `create --parent <id> --type <type> --title <title> ...` | A child item. Area and iteration default to the parent's. Also takes `--tags`, `--area`, `--iteration`, `--assign <name>` or `--assign-me`, and `--description-file`. |
| `update <id> ...` | Any of `--state`, `--assign <name>`, `--assign-me`, `--unassign`, `--tags "<a; b>"` (the whole value), `--add-tag`, `--remove-tag`, `--description-file` and `--comment-file`, in one write. |
| `link <blocked-id> <blocker-id>` / `unlink` | Adds or removes `<blocker-id>` as a Predecessor of `<blocked-id>`. |
| `insert <id> --heading <text> --html-file <file>` | Inserts the file's HTML before the first `</ul>` after `<text>` in the description, for example a new line under a map's "Decisions so far". |

Descriptions and comments are HTML. Write them to a file and pass the path, so the shell never touches the markup.

## Behaviour to rely on

- **Writes are revision-checked.** Each write carries a test on the item's revision, so a concurrent edit fails it rather than being overwritten. `insert` re-reads and retries up to five times.
- **Reruns are safe.** `create` returns the existing child when one with the same title is already under the parent, and `link` is a no-op when the link exists.
- **Tags change exactly.** `update` computes the full tag value and writes it with a JSON-patch `replace`. `az boards work-item update --fields "System.Tags=..."` merges, so it can add a tag but never remove one.
- **Sign-in.** The token stays in memory. An expired token makes Azure DevOps answer with an HTML sign-in page (often HTTP 203) instead of a 401. The script refreshes once on either, then stops and asks for `az login`.
- **Use this script for work-item writes.** `az devops invoke` fails on a work-item PATCH with `KeyError: 'type'`.

## Authorization

Write the items the invoking flow is for, such as a wayfinder session's ticket, comment and map line, or the tickets `to-tickets` produces. Any other write, and any state change, link or assignment on an item the flow didn't create, needs explicit authorization under `../../node_modules/pi-herdr-pstack/skills/pstack/poteto-mode/references/authorization.md`.
