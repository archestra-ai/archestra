---
name: archestra-dev-resource-cleanup
description: Use when your work is finished (your PR merged or closed) to tear down the worktree, dev stack and local branch you created for it, and to reclaim unused Archestra development worktrees, local branches, processes, and OrbStack Kubernetes resources while preserving the active Tilt stack and unfinished work.
---

# Reclaim development resources

Run commands from `platform/`. First identify the active worktree and the Tilt-owned ports, processes, and Kubernetes resources. Keep those running. Inventory other worktrees with `git worktree list --porcelain`, check each status and live process working directories, and preserve any uncommitted files before removal. Prune stale worktree registrations. Delete local branches only when their work is available in a remote branch or another retained ref; never push or delete remote branches as part of cleanup.

For orphan processes, verify their working directory and listener before stopping them. For OrbStack, inspect the current Kubernetes context, namespace, labels, owners, and active app references before deleting resources. Keep shared dependencies such as the Tilt PostgreSQL instance, active agent runtimes, and their volumes. Recheck the intended local ports and Tilt health after cleanup, then report what was removed and what was retained.

## Tear down your own work when it is finished

When the work is finished, remove what was set up for it in the same turn.
Finished means GitHub confirms every PR from the branch merged or closed, or
the user says the work is done. An open PR, a queued PR, or a pushed branch
waiting on review is not finished.

The developers have given standing permission for this teardown, including
deleting the local branch and the stack's database. Do not ask them to
confirm it. Stop and ask only when:

- the worktree has uncommitted, untracked or unpushed work that is not in a
  merged PR;
- a PR from the branch is still open or queued;
- another running session works in the checkout (its working directory is
  inside it).

What was set up for the work counts whether this session or an earlier one
created it, or the user created the worktree for the task:

1. **Dev stack.** In the worktree's `platform/`: `pnpm dev:stack:down` for a
   parallel stack on the Mac. With zona (`IS_ZONA_USED=1`, see `zona/`),
   `zona tilt stop` in the worktree instead; the rest goes in step 4.
2. **Worktree.** Check `git status` in it first. Uncommitted or unpushed work
   that is not in the merged PR stops the teardown: report it instead. Then
   `git worktree remove ../<folder>` from another checkout. For the main
   checkout, keep the folder: switch it to `main` and fast-forward it instead.
3. **Local branch.** `git branch -d <branch>`. After a squash merge `-d`
   refuses; use `-D` only once GitHub shows the PR merged and the local branch
   has no commits beyond the PR head. Leave the remote branch alone.
4. **zona.** After removing the worktree, run `zona status`, then
   `zona cleanup`. `cleanup` handles only worktrees whose Mac folder is gone,
   so other checkouts' leftovers it finds are garbage too: run it and list
   them in your report. For the main checkout, keep its zona worktree: only
   `zona tilt stop`.

Leave everything else: worktrees, branches and stacks of other work or that
other sessions use, and any stack whose Tilt is running for another checkout.
If you started the zona VM for this work, stop it (`zona vm stop`) only when
no other worktree runs anything in it (`zona status`); otherwise leave it
running and say so. Report what you removed and what
you kept.
