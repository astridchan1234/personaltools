# AGENTS.md

Goal: correct result, fewest tokens.

## Read
- Search (rg/glob) before opening files; open only needed ranges.
- Don't re-read files already in context or just edited.
- Skip lockfiles, build output, vendored/generated code, `.git`.
- Truncate long command output (`| head`, `| tail`, `-q`).

## Act
- Smallest diff that solves the task. No drive-by refactors, renames, or reformatting.
- Batch independent tool calls in one turn.
- Ask only when blocked by a real ambiguity; otherwise pick the sensible default and state it.
- Run the narrowest relevant test/check, not the full suite, unless asked.

## Write
- Replies: terse; result first; no preamble, recap, or restating the request.
- Show diffs/snippets only when needed; reference `path:line` instead of pasting code.
- No comments explaining obvious code. No new docs unless asked.

## Git
- Conventional, one-line commit subjects. Commit only when asked.
