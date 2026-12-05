# Vendored pstack skills

A small, project-scoped copy of selected [pstack](https://github.com/cursor/plugins/tree/main/pstack) skills so T3 Code (Codex on brighid and Pyra) and Claude Code can load them from this repository. Nothing is added to anyone's global dotfiles.

## Source

- Plugin: pstack 0.15.51 (MIT), Copyright (c) 2026 Lauren Tan
- Upstream: https://github.com/cursor/plugins/tree/main/pstack
- The plugin `LICENSE` is included beside this file. Keep it when you copy or update skills.

Skill bodies under each `*/SKILL.md` (including YAML frontmatter) and the Comment Sicko prompt are verbatim copies from that plugin version.

## Layout

Canonical copies live under `.agents/skills/<name>/SKILL.md`, which is the repository-scoped path Codex scans from the working directory up to the repo root. See [Build skills](https://learn.chatgpt.com/docs/build-skills).

Claude Code project skills live at `.claude/skills/<name>/SKILL.md`. Each entry there is a git symlink (`120000`) to the canonical copy, so there is one source of truth. Both Codex and Claude Code follow symlinked skill folders. See [Extend Claude with skills](https://code.claude.com/docs/en/skills).

The Comment Sicko subagent prompt is at `.agents/agents/comment-sicko.md`, with a git symlink at `.claude/agents/comment-sicko.md` so Claude Code can load it as a project subagent. See [Create custom subagents](https://code.claude.com/docs/en/sub-agents).

## Skills included

- `correct`
- `blast-radius`
- `no-prose`
- `no-comments`

Also included because the skills above link to them:

- `.agents/skills/poteto-mode/playbooks/eval.md` — the eval playbook that `no-prose` links to as `../poteto-mode/playbooks/eval.md`. This is not a complete `poteto-mode` skill (there is no `SKILL.md` here).
- `.agents/agents/comment-sicko.md` — the subagent prompt that `no-comments` spawns.

## Intentionally left out

These skills refer to other pstack skills that are not vendored, to keep the set small:

- `no-prose` asks you to apply `principle-encode-lessons-in-structure` before ablating prose. The eval playbook also refers to `arena` and to the Subagents section of `poteto-mode`.
- `no-comments` refers to the Subagents section of `poteto-mode`, `/architect`, `/why`, `principle-fix-root-causes`, and `principle-redesign-from-first-principles`.
- `blast-radius` is a companion to `how` and `why`, and asks you to write the result through `unslop` and to use `arena` for wide changes.
- `comment-sicko` refers to `/why`.
- Codex / T3 Code may not register a `comment-sicko` subagent type. In those sessions, read `.agents/agents/comment-sicko.md` and follow it directly.

## Adding another skill later

1. Copy the skill directory from the pstack plugin (`SKILL.md` plus any helper files it references) into `.agents/skills/<name>/`.
2. Add a git symlink at `.claude/skills/<name>` pointing at `../../.agents/skills/<name>` (mode `120000`, relative target, no trailing slash or newline).
3. If the skill needs another file (a playbook, a subagent prompt), vendor that file too, or record the gap in this README.
4. Refresh the `LICENSE` if you update to a newer plugin version, and note the version here.

Do not vendor the entire plugin. Only add skills you actually want T3 Code or Claude Code to load in this repo.
