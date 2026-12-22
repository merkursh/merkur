---
name: close-the-loop
description: Sweep Merkur's prose for drift after a code change - run check:docs and doc-drift, then re-read the docs the change implicates. Use before reporting work done, when asked to update docs, sweep for drift, close the loop on documentation, or when a rename, moved file, changed constant, script, env var, or invariant needs its prose updated.
---

# Closing the loop on documentation

Prose is part of the cutover, not a follow-up: a change that leaves the docs describing
the old behaviour is unfinished, and stale guidance is worse than none because the next
agent trusts it. Sweep once the code is written, before
reporting the work done.

1. `bun run check:docs`: every backticked repo path and `bun run` script must resolve,
   markdown links must resolve, pinned facts (codec version, loss threshold, wrap flag,
   token TTL bounds) must match their source, the
   generated tables (`GENERATED_BLOCKS` in `scripts/generate-docs.ts`) must equal
   `bun run generate:docs` output, the README workspace table must list every manifest member, and the harness files must
   keep their shape.
2. `bun run scripts/doc-drift.ts --since <base>`: lists identifiers, paths, script names,
   env vars and literal values your diff removed or changed that prose still mentions.
   Every line is a judgement call; fix the ones your change invalidated.
3. Re-read what the change implicates:

| You changed | Re-read |
| --- | --- |
| An architecture boundary, an invariant, a directory's purpose | `AGENTS.md` (map, index, principles) and the matching `.claude/rules/*.md` |
| Transport, NAT, or direct-path behaviour | `docs/transport.md` |
| Display encoding, ACK, presentation, compression | `docs/display-invariants.md` |
| Any crypto, gate, token, or trust boundary | `docs/security.md` |
| Daemon or box process lifecycle and supervision | `docs/processes.md` |
| A hot-path design, plus every benchmark you ran | `docs/performance.md` for the design; the outcome is a dated record, which this tree does not hold |
| Health states, signal formats, metric names, redaction, exporters | `docs/observability.md` |
| Release, signing, or rollout mechanics | `docs/releases.md` |
| A `package.json` script, its behaviour, or its cost | `.claude/skills/verify/references/gates.md` |

Dated records, open items and unbuilt designs are not kept in this repository. Reference
docs under `docs/` stay undated, hold no results, and never mention or link such a record;
`check:docs` refuses a bare date there.

## A new model

The instructions are written against what a model gets wrong, so a new one makes some of them
dead weight and others wrong. When the owner asks for the audit:

1. Collect: `/doctor`, `/skill-doctor`, `/context`, and `/claude-api prompt-audit` over
   `AGENTS.md`, `CLAUDE.md`, `.claude/rules` and `.claude/skills`. Read Anthropic's current page
   on prompting that model and the Claude Code pages on memory, skills and hooks.
2. Fix first what the repository contradicts: a path, a command, a gate or a hook's behaviour
   the text describes wrongly, and two files that disagree (the newer decision wins).
3. Then what the model no longer needs: emphasis, rituals, a rule the code or a gate already
   enforces. Keep the reason behind each rule, the safety and approval gates, and any fact the
   code cannot tell. Length alone removes nothing: split by path or into a skill's `references/`.
4. Add the model to `AUDITED_MODELS` in `scripts/agent-hooks/session-start.ts` and say which
   edits are unmeasured: an audit reads instructions, it does not show what a change does.

Two failure modes. Do not rewrite prose your change did not invalidate; an unrelated doc
edit is scope creep. And do not paper over a contradiction between a doc and the code:
say so, because one of the two is a bug.
