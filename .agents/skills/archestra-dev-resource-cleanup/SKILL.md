---
name: archestra-dev-resource-cleanup
description: Use when your work is finished (your PR merged or closed) to tear down the worktree, dev stack and local branch you created for it, and to reclaim unused Archestra development worktrees, local branches, processes, and OrbStack Kubernetes resources while preserving the active Tilt stack and unfinished work.
---

# Reclaim development resources

Run commands from `platform/`. First identify the active worktree and the Tilt-owned ports, processes, and Kubernetes resources. Keep those running. Inventory other worktrees with `git worktree list --porcelain`, check each status and live process working directories, and preserve any uncommitted files before removal. Prune stale worktree registrations. Delete local branches only when their work is available in a remote branch or another retained ref; never push or delete remote branches as part of cleanup.

For orphan processes, verify their working directory and listener before stopping them. For OrbStack, inspect the current Kubernetes context, namespace, labels, owners, and active app references before deleting resources. Keep shared dependencies such as the Tilt PostgreSQL instance, active agent runtimes, and their volumes. Recheck the intended local ports and Tilt health after cleanup, then report what was removed and what was retained.

## Tear down your own work when it is finished

When the work you created resources for is finished, remove them in the same
turn, without being asked. Finished means GitHub confirms the PR merged or
closed, or the user says the work is done. An open PR, a queued PR, or a
pushed branch waiting on review is not finished.

Remove only what you created in this session for that work:

1. **Dev stack.** In the worktree's `platform/`: `pnpm dev:stack:down` for a
   parallel stack on the Mac. With the dev VM (`ARCHESTRA_DEV_MODE=2`), the
   stack goes with the worktree in step 4; see `archestra-dev-vm`.
2. **Worktree.** Check `git status` in it first. Uncommitted or unpushed work
   that is not in the merged PR stops the teardown: report it instead. Then
   `git worktree remove ../<folder>` from another checkout.
3. **Local branch.** `git branch -d <branch>`. After a squash merge `-d`
   refuses; use `-D` only once GitHub shows the PR merged and the local branch
   has no commits beyond the PR head. Leave the remote branch alone.
4. **Dev VM slot.** Run `platform/scripts/dev-vm-sync.py status`, then
   `platform/scripts/dev-vm-sync.py prune`. `prune` also removes other
   checkouts' leftovers, so run it only when `status` lists nothing gone or
   left over except your worktree; otherwise report what else it would remove.

Leave everything else: the main checkout, worktrees, branches and stacks that
you did not create or that other sessions use, and any stack whose Tilt is
running for another checkout. If you started the dev VM for this work, stop it
(`platform/scripts/dev-vm.sh stop`) only when no other checkout's Tilt runs in
it; otherwise leave it running and say so. Report what you removed and what
you kept.
