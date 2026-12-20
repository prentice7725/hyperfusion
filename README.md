# HyperFusion

[한국어](README.ko.md)

![HyperFusion](assets/hero.png)

A Claude Code skill that lets the lead model (Opus) hand a whole coding task to a worker CLI you already pay for: Codex (Terra, Luna), Grok, Sonnet or Haiku. The lead writes a short brief with a failing acceptance test and reviews the diff once. The goal is to spend less of the Claude subscription limit on implementation, without losing quality, and at most 3× the solo time.

## How a task runs

1. The lead writes a brief: the task, the acceptance commands, the protected test files, the scope and a time limit.
2. `hf.mjs run` checks that the acceptance commands fail before any change (red-first).
3. It picks the first available worker in team order. If that worker's CLI is missing or at its usage limit, it moves to the next.
4. It masks personal data in the task, runs the worker with a time limit, and supervises its process tree.
5. It checks that the protected tests are unchanged, runs the acceptance commands itself, and reports the diff.
6. The lead reviews the diff once. It can send the task back once, which resumes the same worker session. After that, the lead finishes the task itself.

## Install

Node 24+, Git, and at least one of `codex`, `grok` or `claude` installed and logged in.

```powershell
git clone https://github.com/prentice7725/hyperfusion "$env:USERPROFILE\.claude\skills\hyperfusion"
node "$env:USERPROFILE\.claude\skills\hyperfusion\scripts\hf.mjs" doctor
```

Then ask Claude Code to use HyperFusion for a task. The procedure is in [SKILL.md](SKILL.md).

## Commands

| Command | What it does |
|---|---|
| `hf.mjs doctor` | Installed CLIs and the worker list |
| `hf.mjs team` | Workers in order, and why any are off |
| `hf.mjs team set NAME on\|off [--until DATE]` | Turn a worker on or off, optionally until a date |
| `hf.mjs team lead MODEL\|default` | Lead swap. Under a Claude Fable lead, Opus can work. |
| `hf.mjs run REPO BRIEF.json [--worker NAME]` | Run a task |
| `hf.mjs run REPO --continue RUN --feedback FILE` | Send a task back once |
| `hf.mjs memory recall\|remember\|list\|forget REPO …` | Notes kept per repository, masked before they are stored |

## Why 1.0 is a rewrite

Versions up to 0.36 (tag `v0.36.0-legacy`) used a 13-state controller with review seats, redo rounds and recovery. The last measurement, on two large tasks, showed it was no longer worth it:

| | HyperFusion 0.36 | Opus alone |
|---|---|---|
| Lead tokens (input-equivalent) | 947K | 960K |
| Time | 187 min | 9 min |

In the same task set, single workers with one round and no reviewer passed the hidden tests: Terra 15/15, Sonnet 15/15, Grok 13/15. Version 1.0 keeps the parts that protect a run and drops the rest:

- kept: process supervision, protected tests and red-first acceptance, masking, the team file and memory;
- size: scripts went from 99 files and 14,015 lines to 11 files.

1.0 has not been measured yet. The results table will be filled in after the first runs.

## Limits

- Worker permissions are cooperative controls, not an OS sandbox. Claude and Grok workers may run only test-shaped shell commands. Codex uses its `workspace-write` sandbox.
- Workers and acceptance commands get a filtered environment, without the lead's secrets.
- Nothing is committed or pushed unless you ask.

MIT License.
