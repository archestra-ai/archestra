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
   parallel stack on the Mac. With the dev VM (`IS_DEV_VM_USED=1`, see
   `dev-vm/`), `dev-vm run tilt down` if its Tilt ran, then
   `dev-vm run ../dev-vm/cleanup.sh` (it stops the lite stack and drops the
   stack's database) and `dev-vm sync stop`, all before the worktree's folder
   is removed. The
   sync's end leaves the worktree's copy in the VM: note its name from
   `dev-vm status` first (`~/code/<folder>-<6 characters>`), and after
   `dev-vm sync stop` delete the copy and its git state:
   `echo 'rm -rf ~/code/<name> ~/git/<name>' | dev-vm ssh`. Never delete in a
   copy whose sync still runs: the sync is two-way and deletes on the Mac too.
2. **Worktree.** Check `git status` in it first. Uncommitted or unpushed work
   that is not in the merged PR stops the teardown: report it instead. Then
   `git worktree remove ../<folder>` from another checkout. For the main
   checkout, keep the folder: switch it to `main` and fast-forward it instead.
3. **Local branch.** `git branch -d <branch>`. After a squash merge `-d`
   refuses; use `-D` only once GitHub shows the PR merged and the local branch
   has no commits beyond the PR head. Leave the remote branch alone.

Leave everything else: worktrees, branches and stacks of other work or that
other sessions use, and any stack whose Tilt is running for another checkout.
With the dev VM, leave the VM itself running: other worktrees use it.
Report what you removed and what
you kept.

## The dev VM is one machine for every worktree

Every worktree's stack, and every check a session runs, share the dev VM's
memory (16 GB by default, and as much swap). Short of memory it does not
fail: it slows down for every session at once, and the Mac shows the VM at
several hundred percent CPU. A lite stack (`scripts/dev-lite.sh up`) holds
about 0.6 GiB, and 0.5 GiB more while a browser has its pages open; a Tilt
stack about 3 GiB while its Tilt runs. A stack's database and namespace stay
until `cleanup.sh`.

- Run the lite stack unless the work needs Kubernetes. The idle watcher
  (`dev-vm/idle-watch.sh`, log in `~/.archestra-dev-vm/idle-watch.log`) stops
  the servers of a lite stack nobody uses; it never stops a Tilt stack.

- Before `dev-vm run tilt up` or a full check run, look:
  `echo 'free -m; uptime; cat ~/.archestra-dev-vm/stacks' | dev-vm ssh`. Under
  about 4 GiB available, free a finished stack first. `start.sh` refuses a new
  stack below that, and on main a check that no longer fits is refused with
  what it needs (`scripts/heavy-lane.ts`).
- Run `tilt down` as soon as you stop using a stack, not only at teardown. A
  merged PR's stack is the first to go.
- A release branch without `platform/scripts/heavy-lane.ts` (`release/1.4`)
  runs every package's type check, knip and linter at once, about 9 GiB
  together, in its commit hook and in `pnpm preflight`. Run those checks one
  at a time first (`pnpm exec turbo check:commit --concurrency=1`), and start
  the preflight only with 9 GiB available.
- A check or stack that was killed for memory is not retried as it was: find
  what holds the memory first.

To sweep what earlier work left in the VM: a line in
`~/.archestra-dev-vm/stacks`, an `archestra-dev-*` namespace
(`kubectl --context kind-archestra get ns`), or a folder in `~/code` or
`~/git` whose worktree is gone from `git worktree list` and from
`dev-vm status`. Check that no process runs in it (`pgrep -f code/<name>/`)
before you remove it.
