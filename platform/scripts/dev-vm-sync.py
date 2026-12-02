#!/usr/bin/env python3
"""Edit on the Mac, run in the dev VM (see platform/dev/vm/README.md).

Mutagen keeps a one-way copy of this checkout in the VM: every file the
repo's .gitignore files don't ignore, plus platform/.env. Nothing the VM writes comes back, and what it changes in the
copied files is undone, except through `pull`.

Git's data goes the same one way, by git push: before each command, this
checkout's HEAD, what it stages and archestra's main (as origin/main) go to a
repo in the VM (~/git/archestra.git) that only receives. The VM copy reads
them, so its git commands (the commit check, the migration checks) answer as
here. Nothing committed in the VM comes back.

Usage, from inside the checkout:
  dev-vm-sync.py start
      Copy this checkout to ~/sync/<folder name> in the VM and keep it up to
      date. Writes platform/.env with the VM's settings if there is none,
      with ports of its own, so its stack runs next to the other checkouts'.
  dev-vm-sync.py run [<command>]
      Run a command in the VM copy, in the same subfolder you are in; without
      a command, open a shell there. Waits until the VM copy has every edit.
  dev-vm-sync.py pull '<command>'
      Like run, for a command that writes source files (pnpm db:generate,
      pnpm add, pnpm codegen, pnpm lint:fix): copies the files it changed back
      here. Review them with git diff.
      Only code, migrations and dependency files in platform/ and the files
      codegen writes come back, never from platform/scripts/, platform/dev/ or
      a folder starting with a dot: change anything else on the Mac.
  dev-vm-sync.py tilt
      Start this checkout's Tilt in the VM, in a tmux session of its own
      (tilt-<folder name>); does nothing if it already runs. Prints the URLs.
  dev-vm-sync.py tilt stop
      Stop it. Its pods and database stay, as after Ctrl+C.
  dev-vm-sync.py commit-check
      Run pnpm commit:check in the VM on what this checkout stages: the
      pre-commit hook's check. Fails when the VM can't get the staged files.

Usage, from anywhere:
  dev-vm-sync.py status
      Every synced checkout: its URLs, whether its Tilt runs, whether the
      checkout still exists. Also what is left over without a sync.
  dev-vm-sync.py prune
      Remove the stacks of checkouts that no longer exist: their Tilt, sync,
      VM copy and Kubernetes namespace (their database too). Also removes
      VM copies, tilt-* tmux sessions and archestra-dev-* namespaces that
      belong to no sync. Never the first stack's namespace, archestra-dev.
  dev-vm-sync.py vertex [stop|status]
      Vertex AI in the VM without a key: mints a one-hour token of the
      dev-vm-vertex service account with your gcloud login, puts it in the
      VM, and keeps a new one coming every 45 minutes from the background.
      The VM's stand-in metadata server (dev/vm/gcp-metadata-server.py)
      hands it to Application Default Credentials. Needs
      GCE_METADATA_HOST=127.0.0.1:8970 in platform/.env. stop ends it and
      deletes the VM's token.

Env: ARCHESTRA_DEV_VM (VM name, default archestra-dev).
"""
import io
import json
import os
import re
import shutil
import subprocess
import sys
import tarfile
import tempfile
import time

VM = os.environ.get("ARCHESTRA_DEV_VM", "archestra-dev")
HOST = "lima-" + VM
SSH = ["ssh", "-F", os.path.expanduser("~/.lima/%s/ssh.config" % VM), "-o", "BatchMode=yes", HOST]
# Stacks that can run at once; archestra-dev.yaml forwards their ports. The
# first uses Tilt's defaults; stack N (1 to 9) uses app 13000+N, API 19000+N
# and Tilt 20350+N, the same in the VM and on the Mac.
STACKS = 10
# The VM's repo of git data, in its home; outside ~/sync, where prune removes
# what has no sync. One for every checkout: they share the history.
GIT_STORE = "git/archestra.git"
# Runs in the VM for the push: makes the repo on the first one. A shallow clone
# pushes shallow history, which a repo refuses unless told otherwise.
RECEIVE_PACK = ('f() { [ -d "$1" ] || { mkdir -p "$(dirname "$1")" && git init -q --bare "$1"'
                ' && git --git-dir="$1" config receive.shallowUpdate true; } || exit 1;'
                ' exec git-receive-pack "$1"; }; f')
# The commit that holds what the checkout stages: the same content gives the
# same commit, so a run that changed nothing adds no object.
STAGED_COMMIT_ENV = {"GIT_AUTHOR_NAME": "dev-vm-sync", "GIT_AUTHOR_EMAIL": "dev-vm-sync@localhost",
                     "GIT_AUTHOR_DATE": "@0 +0000", "GIT_COMMITTER_NAME": "dev-vm-sync",
                     "GIT_COMMITTER_EMAIL": "dev-vm-sync@localhost", "GIT_COMMITTER_DATE": "@0 +0000"}

# What `pull` takes back from the VM; everything else stays out.
CODE = (".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs", ".rs", ".css", ".sql")
MIGRATIONS = "platform/backend/src/database/migrations/"
DEPENDENCY_FILES = {"package.json", "pnpm-lock.yaml", "cargo.toml", "cargo.lock"}
# The Mac runs scripts from these (dev-vm-sync.py, dev-vm.sh, the Lima config).
MAC_RUNS = ("platform/scripts/", "platform/dev/")
# What `pnpm codegen` writes besides code; CI checks these are up to date. A
# file, or a folder (ends with /) and the ending of the files in it.
GENERATED = (
    ("docs/openapi.json", ""),
    ("docs/pages/reference/permissions.md", ""),
    ("docs/pages/reference/archestra-mcp-server/", ".md"),
    ("platform/backend/src/skills/", ".generated.md"),
    ("platform/backend/src/archestra-mcp-server/search-texts.generated.json", ""),
    ("platform/dev/grafana/dashboards/", ".json"),
)
# Vertex AI for the VM (`vertex`). The account can call Vertex AI models and
# nothing else; every @archestra.ai account may mint its tokens
# (archestra-ai/infra, gcp/dev-vm-vertex.tf). Keys are blocked organization-
# wide, so the VM gets one-hour tokens instead.
VERTEX_ACCOUNT = os.environ.get(
    "ARCHESTRA_DEV_VM_VERTEX_ACCOUNT", "dev-vm-vertex@friendly-path-465518-r6.iam.gserviceaccount.com")
VERTEX_PROJECT = VERTEX_ACCOUNT.split("@")[1].split(".")[0]
VERTEX_TOKEN_SECONDS = 3600
VERTEX_REFRESH_SECONDS = 45 * 60
VERTEX_METADATA_HOST = "127.0.0.1:8970"
VERTEX_FILES = os.path.expanduser("~/.lima/%s/vertex-refresh" % VM)
METADATA_SERVER = os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "dev", "vm",
                               "gcp-metadata-server.py")

# Never worth listing: git ignores them, and they are large.
PRUNED = ["node_modules", ".next", "target", "dist", ".git"]


def die(message):
    sys.exit("dev-vm-sync.py: " + message)


def run(cmd, **kwargs):
    return subprocess.run(cmd, check=True, **kwargs)


def git(*args, data=None):
    return run(["git", "-C", TOP, *args], input=data, stdout=subprocess.PIPE).stdout


def ssh(command, data=None):
    return run(SSH + [command], input=data, stdout=subprocess.PIPE).stdout


def mutagen(*args, quiet=True):
    out = subprocess.DEVNULL if quiet else None
    sys.stdout.flush()
    return subprocess.run(["mutagen", "sync", *args], stdout=out, stderr=out).returncode


def in_vm_copy(command, before=""):
    """Runs a command line in a login shell in the VM copy, in the subfolder
    the caller is in, after the shell lines `before`. Returns its exit code.
    TILT_PORT points tilt commands at this checkout's Tilt."""
    folder = "~/%s/%s" % (VM_DIR, os.path.relpath(os.getcwd(), TOP))
    tilt = "export TILT_PORT=%d && " % ports(stack_of(TOP))["tilt_vm"]
    return subprocess.run(["limactl", "shell", "--workdir", "/", VM, "--", "bash", "-lc",
                           "%s%scd %s && %s" % (before, tilt, folder, command)]).returncode


def git_out(*args, env=None):
    """A git command's output here, stripped; None when it fails."""
    done = subprocess.run(["git", "-C", TOP, *args], stdout=subprocess.PIPE,
                          stderr=subprocess.DEVNULL, text=True, env=env)
    return done.stdout.strip() if done.returncode == 0 else None


def main_ref():
    """The commit of archestra's main here: <remote>/main of the remote that
    is the GitHub repo, else origin/main."""
    for remote in (git_out("remote") or "").split():
        url = git_out("remote", "get-url", remote) or ""
        if re.search(r"[:/]archestra-ai/archestra(\.git)?$", url):
            found = git_out("rev-parse", "--verify", "-q", "refs/remotes/%s/main^{commit}" % remote)
            if found:
                return found
    return git_out("rev-parse", "--verify", "-q", "refs/remotes/origin/main^{commit}")


def push_git():
    """Pushes this checkout's git state to the VM's repo: HEAD, a commit of
    what it stages (with HEAD as parent) and main as origin/main. Moves no
    ref and writes no index here. Returns the shell lines that point the VM
    copy at it, or None when that failed."""
    head = git_out("rev-parse", "--verify", "-q", "HEAD^{commit}")
    if not head:
        return None
    env = dict(os.environ)
    tree = git_out("write-tree", env=env)  # fails while a merge conflict is open
    env.update(STAGED_COMMIT_ENV)
    staged = tree and git_out("commit-tree", tree, "-p", head, "-m", "dev-vm-sync: staged", env=env)
    if not staged:
        return None
    refs = ["%s:refs/dev-vm/%s/head" % (head, NAME), "%s:refs/dev-vm/%s/staged" % (staged, NAME)]
    main = main_ref()
    if main:
        refs.append("%s:refs/remotes/origin/main" % main)
    ssh_command = " ".join("'%s'" % a for a in SSH[:-1])
    push = ["git", "-C", TOP, "-c", "push.recurseSubmodules=no", "push", "--quiet", "--force",
            "--no-verify", "--receive-pack=" + RECEIVE_PACK, "%s:%s" % (HOST, GIT_STORE)] + refs
    for _ in range(2):  # once more: a push next to another one can lose a ref lock
        if subprocess.run(push, env=dict(os.environ, GIT_SSH_COMMAND=ssh_command),
                          stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL).returncode == 0:
            break
    else:
        return None
    # The VM copy as a worktree of the VM's repo, with its own HEAD and index:
    # what git worktree add makes. Its index is reset only when the staged
    # commit changed, so git keeps the file stats it saved.
    return ("store=$HOME/%(store)s; wt=$store/worktrees/%(name)s; copy=$HOME/%(dir)s; "
            "mkdir -p \"$wt\" && echo ../.. > \"$wt/commondir\" && echo \"$copy/.git\" > \"$wt/gitdir\" && "
            "echo \"gitdir: $wt\" > \"$copy/.git\" && "
            "{ [ \"$(cat \"$wt/HEAD\" 2>/dev/null)\" = %(head)s ] || echo %(head)s > \"$wt/HEAD\"; } && "
            "{ [ \"$(cat \"$wt/dev-vm-staged\" 2>/dev/null)\" = %(staged)s ] || "
            "{ git -C \"$copy\" read-tree %(staged)s && echo %(staged)s > \"$wt/dev-vm-staged\"; }; } && "
            "[ \"$(git -C \"$copy\" write-tree)\" = %(tree)s ]"
            % {"store": GIT_STORE, "name": NAME, "dir": VM_DIR, "head": head, "staged": staged, "tree": tree})


def git_lines(strict):
    """The shell lines that give the VM copy this checkout's git state, to
    run before a command. Without strict, a failure only warns."""
    lines = push_git()
    if strict:
        if not lines:
            die("couldn't send this checkout's git state to the VM (is a merge conflict open?)")
        return "{ %s; } || { echo 'dev-vm-sync.py: the VM copy has not got the staged files' >&2; exit 1; }; " % lines
    warning = "echo 'dev-vm-sync.py: git in the VM copy may not match this checkout' >&2"
    if not lines:
        print(warning.split("'")[1], file=sys.stderr)
        return ""
    return "{ %s; } >/dev/null 2>&1 || %s; " % (lines, warning)


def nul_list(data):
    return [p for p in data.decode().split("\0") if p]


def ignore_rules():
    """Mutagen ignore rules that leave out what git ignores."""
    rules = []
    files = nul_list(git("ls-files", "-z", "--", ".gitignore", "**/.gitignore"))
    for path in sorted(files, key=lambda f: f.count("/")):  # root first; deeper files override
        base = os.path.dirname(path)
        with open(os.path.join(TOP, path)) as f:
            for line in f:
                p = line.strip()
                if not p or p.startswith("#"):
                    continue
                negated, p = p.startswith("!"), p.lstrip("!")
                anchored = "/" in p.rstrip("/")  # a slash other than a trailing one
                p = p.lstrip("/")
                if base:
                    p = "/%s/%s" % (base, p) if anchored else "/%s/**/%s" % (base, p)
                elif anchored:
                    p = "/" + p
                rules.append(("!" if negated else "") + p)
    # A worktree's .git is a file; husky generates this folder in each checkout.
    rules += ["/.git", "/platform/.husky/_/"]
    # Files git tracks although a rule ignores them, and the VM's settings.
    keep = nul_list(git("ls-files", "-z", "-ci", "--exclude-standard")) + ["platform/.env"]
    for path in keep:
        parts = path.split("/")
        for i in range(1, len(parts) + 1):  # each parent folder, then the file
            rule = "!/" + "/".join(parts[:i])
            if rule not in rules:
                rules.append(rule)
    return rules


def ports(stack):
    """A stack's ports in the VM, and the ones the Mac reaches them on."""
    if stack == 0:
        return {"app": 3000, "api": 9000, "tilt_vm": 10350, "app_mac": 13000, "api_mac": 19000, "tilt_mac": 20350}
    return {"app": 13000 + stack, "api": 19000 + stack, "tilt_vm": 20350 + stack,
            "app_mac": 13000 + stack, "api_mac": 19000 + stack, "tilt_mac": 20350 + stack,
            "int_tests": 13010 + stack, "metrics": 19050 + stack,
            "postgres": 15432 + stack, "postgres_metrics": 19187 + stack}


def read_env(env, key):
    """A key's value in a .env file, or None."""
    try:
        with open(env) as f:
            for line in f:
                name, _, value = line.strip().partition("=")
                if name == key:
                    return value.strip().strip("\"'")
    except OSError:
        pass
    return None


def stack_of(top):
    """The stack a checkout's platform/.env sets up: 0 without ports of its own."""
    port = read_env(os.path.join(top, "platform", ".env"), "ARCHESTRA_TILT_PORT") or ""
    return int(port) - 20350 if port.isdigit() and 20351 <= int(port) < 20350 + STACKS else 0


def syncs():
    """The Mutagen sessions into this VM: {name: Mac checkout}. Dies when
    Mutagen can't list them: an empty list would make every stack look
    unused."""
    listed = subprocess.run(["mutagen", "sync", "list", "--template",
                             '{{range .}}{{.Name}}\t{{.Beta.Host}}\t{{.Alpha.Path}}{{"\\n"}}{{end}}'],
                            stdout=subprocess.PIPE, text=True)
    if listed.returncode != 0:
        die("mutagen sync list failed; is the Mutagen daemon running? (mutagen daemon start)")
    out = listed.stdout
    found = {}
    for line in out.splitlines():
        name, host, top = (line.split("\t") + ["", ""])[:3]
        if host == HOST and re.fullmatch(r"[A-Za-z0-9._-]+", name):
            found[name] = top
    return found


def free_stack():
    """The first stack no other synced checkout uses. Read from the Mac side:
    the Mutagen sessions into this VM and their checkouts' .env."""
    taken = {stack_of(top) for top in syncs().values()
             if os.path.realpath(top) != os.path.realpath(TOP)}
    forwarded = forwarded_stacks()
    free = [n for n in range(forwarded) if n not in taken]
    if not free and forwarded < STACKS:
        die("all %d stacks this VM forwards ports for are taken; it can have %d "
            "(platform/dev/vm/README.md, Several stacks at once)" % (forwarded, STACKS))
    if not free:
        die("all %d stacks are taken by other synced checkouts (mutagen sync list)" % STACKS)
    return free[0]


def forwarded_stacks():
    """How many stacks the VM forwards ports for. A VM keeps the port ranges it
    was created with, so one made when there were fewer stacks has fewer."""
    try:
        config = open(os.path.expanduser("~/.lima/%s/lima.yaml" % VM)).read()
    except OSError:
        return STACKS
    last = re.search(r"hostPortRange:\s*\[\s*13001\s*,\s*(\d+)\s*\]", config)
    return min(STACKS, int(last.group(1)) - 13000 + 1) if last else STACKS


def namespace(name):
    """A checkout's Kubernetes namespace, from its folder name, as
    scripts/dev-stack.sh makes one from the branch name. The first stack
    uses the default one, archestra-dev, which is never removed."""
    part = re.sub(r"[^a-z0-9-]", "", name.lower().replace("_", "-"))[:49].rstrip("-")
    return "archestra-dev-" + (part or "auto")


def session(name):
    """The tmux session that runs a checkout's Tilt (tmux turns dots into _)."""
    return "tilt-" + name.replace(".", "_")


def vm_state():
    """What is in the VM, in one round trip: tmux sessions, listening ports,
    copies in ~/sync, namespaces not already being deleted, and the folder
    each Tilt runs in. Checked
    here, since the VM is not trusted."""
    out = ssh("tmux ls -F '#S' 2>/dev/null; echo ---; ss -Hltn | awk '{print $4}'; echo ---; "
              "ls ~/sync 2>/dev/null; echo ---; kubectl get ns --no-headers 2>/dev/null | awk '$2 == \"Active\" {print \"namespace/\" $1}'; echo ---; "
              "for p in $(pgrep -x tilt); do echo \"$p $(readlink /proc/$p/cwd)\"; done").decode()
    parts = (out.split("---\n") + [""] * 5)[:5]
    lines = [[x for x in part.splitlines() if x.strip()] for part in parts]
    plain = r"[A-Za-z0-9._-]+"
    tilts = {}
    for line in lines[4]:
        pid, _, cwd = line.partition(" ")
        m = re.fullmatch(r"/home/[^/]+/sync/(%s)(/.*)?" % plain, cwd)
        if pid.isdigit() and m:
            tilts.setdefault(m.group(1), []).append(pid)
    return {
        "sessions": {s for s in lines[0] if re.fullmatch(plain, s)},
        "ports": {x.rsplit(":", 1)[-1] for x in lines[1]},
        "copies": {c for c in lines[2] if re.fullmatch(plain, c)},
        "namespaces": {n[len("namespace/"):] for n in lines[3]
                       if re.fullmatch(r"namespace/archestra-dev-[a-z0-9-]+", n)},
        "tilts": tilts,  # copy name -> pids of Tilts running in it
    }


def vm_settings(stack):
    """The settings the stack needs in the VM, on top of .env.example."""
    gateway = ssh("/usr/local/sbin/archestra-kind-backend-bridge gateway").decode().strip()
    if not re.fullmatch(r"\d{1,3}(\.\d{1,3}){3}", gateway):
        die("no kind network in the VM: dev-vm.sh create")
    p = ports(stack)
    settings = {}
    if stack:
        # The keys scripts/dev-stack.sh writes for a stack next to another:
        # its own ports, Kubernetes namespace (database, MCP servers, Agent
        # Runtime pods) and login cookies.
        ns = namespace(NAME)
        settings = {
            "ARCHESTRA_DATABASE_URL": "postgresql://archestra:archestra_dev_password@localhost:%d/archestra_dev?schema=public" % p["postgres"],
            "ARCHESTRA_INTERNAL_API_BASE_URL": "http://localhost:%d" % p["api"],
            "ARCHESTRA_METRICS_PORT": str(p["metrics"]),
            "ARCHESTRA_K8S_NAMESPACE": ns,
            "ARCHESTRA_ORCHESTRATOR_K8S_NAMESPACE": ns,
            "ARCHESTRA_POSTGRES_HOST_PORT": str(p["postgres"]),
            "ARCHESTRA_POSTGRES_METRICS_HOST_PORT": str(p["postgres_metrics"]),
            "ARCHESTRA_FRONTEND_PORT": str(p["app"]),
            "ARCHESTRA_FRONTEND_INT_TESTS_PORT": str(p["int_tests"]),
            "ARCHESTRA_TILT_PORT": str(p["tilt_vm"]),
            "ARCHESTRA_AUTH_COOKIE_PREFIX": ns,
        }
    settings.update({
        # The Mac reaches the VM's frontend and API on these forwarded ports
        # (archestra-dev.yaml), and auth trusts only the origin in
        # ARCHESTRA_FRONTEND_URL.
        "ARCHESTRA_FRONTEND_URL": "http://localhost:%d" % p["app_mac"],
        "ARCHESTRA_API_BASE_URL": "http://localhost:%d" % p["api_mac"],
        # Tilt builds the OpenAPPA addon only with ARCHESTRA_BETA=true; without
        # it the backend's /ready stays 503 and the login page says it can't
        # reach the server.
        "ARCHESTRA_BETA": "true",
        # Agent Runtime pods reach the backend through the bridge (setup-vm.sh).
        # Setting the URL is also what turns Agent Runtime on in Tilt for kind.
        "ARCHESTRA_AGENT_RUNTIME_PLATFORM_BASE_URL": "http://%s:%d" % (gateway, p["api"]),
        # No spare Agent Runtime pod: a spare holds its full size (8 GiB for
        # tier M) while idle, and Tilt's default with Agent Runtime on is 1.
        "ARCHESTRA_AGENT_RUNTIME_WARM_POOL_SIZE": "0",
    })
    return settings


def write_env():
    """Writes platform/.env from .env.example and the VM's settings, with the
    first free stack's ports, unless there is one."""
    env = os.path.join(TOP, "platform", ".env")
    if os.path.islink(env):
        print("Note: platform/.env is a link, which is not copied. Replace it with a file to give the VM its settings.")
    if os.path.lexists(env):
        return
    settings = vm_settings(free_stack())
    with open(env + ".example") as f:
        kept = [line for line in f if line.split("=")[0] not in settings]
    with open(env, "w") as f:
        f.write("".join(kept) + "".join("%s=%s\n" % item for item in settings.items()))
    print("Wrote platform/.env with the VM's settings. It is copied into the VM, with anything you add to it.")


def start():
    write_env()
    if mutagen("list", NAME) == 0:
        print("Already syncing %s -> %s:~/%s" % (TOP, VM, VM_DIR))
        mutagen("list", NAME, quiet=False)
        print_urls()
        return
    config = [
        "sync:", "  defaults:", "    mode: one-way-replica",
        "    permissions:", "      defaultFileMode: 0644", "      defaultDirectoryMode: 0755",
        "    ignore:", "      vcs: true", "      paths:",
    ] + ["        - " + json.dumps(rule) for rule in ignore_rules()]
    ssh("mkdir -p ~/sync")
    with tempfile.NamedTemporaryFile("w", suffix=".yml") as f:
        f.write("\n".join(config) + "\n")
        f.flush()
        # Mutagen uses your own ssh: `dev-vm.sh create` adds the VM to ~/.ssh/config.
        run(["mutagen", "sync", "create", "--name", NAME, "-c", f.name, TOP, "%s:%s" % (HOST, VM_DIR)])
    mutagen("flush", NAME)
    print("Sending the git history to the VM (the first checkout takes a minute)...")
    lines = push_git()
    if not lines or subprocess.run(SSH + [lines], stdout=subprocess.DEVNULL).returncode != 0:
        print("dev-vm-sync.py: couldn't; the next run tries again", file=sys.stderr)
    print("Syncing %s -> %s:~/%s. Next: dev-vm-sync.py tilt starts its stack." % (TOP, VM, VM_DIR))
    print_urls()


def tilt_up():
    state = vm_state()
    p = ports(stack_of(TOP))
    if session(NAME) in state["sessions"] or NAME in state["tilts"]:
        print("This checkout's Tilt already runs.")
        print_urls()
        return
    if str(p["tilt_vm"]) in state["ports"]:
        die("another Tilt listens on this checkout's port %d: dev-vm-sync.py status" % p["tilt_vm"])
    ssh(git_lines(strict=False) + "true")  # Tilt's git commands (husky-hooks) get the VM's repo
    ssh("tmux new-session -d -s %s -e TILT_PORT=%d -c \"$HOME/%s/platform\" \"bash -lc 'tilt up'\""
        % (session(NAME), p["tilt_vm"], VM_DIR))
    print("Started Tilt in the VM's tmux session %s. Logs: dev-vm-sync.py run 'tilt logs <resource>'." % session(NAME))
    print_urls()


def tilt_stop():
    state = vm_state()
    if session(NAME) not in state["sessions"]:
        if NAME in state["tilts"]:
            die("this checkout's Tilt runs in a terminal, not in tmux: stop it there (Ctrl+C)")
        print("This checkout's Tilt doesn't run.")
        return
    ssh("tmux kill-session -t =%s" % session(NAME))
    port = str(ports(stack_of(TOP))["tilt_vm"])
    for _ in range(30):  # so a `tilt` right after finds the port free
        if port not in vm_state()["ports"]:
            break
        time.sleep(1)
    print("Stopped this checkout's Tilt. Its pods and database stay.")


def status():
    state = vm_state()
    found = syncs()
    for name, top in sorted(found.items()):
        if not os.path.isdir(top):
            print("%-24s checkout gone (%s): dev-vm-sync.py prune" % (name, top))
            continue
        p = ports(stack_of(top))
        running = session(name) in state["sessions"] or name in state["tilts"]
        print("%-24s app http://localhost:%d  Tilt http://localhost:%d  %s  %s"
              % (name, p["app_mac"], p["tilt_mac"], "running" if running else "stopped", top))
    if not found:
        print("No checkout is synced into the VM.")
    left = leftovers(state, found)
    if left:
        print("\nLeft over without a sync (dev-vm-sync.py prune removes them):")
        for line in left:
            print("  " + line)


def used_namespaces(found):
    """Namespaces synced checkouts use: the one from the folder name, and the
    one their .env names."""
    used = set()
    for name, top in found.items():
        used.add(namespace(name))
        ns = read_env(os.path.join(top, "platform", ".env"), "ARCHESTRA_K8S_NAMESPACE")
        if ns:
            used.add(ns)
    return used


def leftovers(state, found):
    known = set(found)
    return (["copy ~/sync/%s" % c for c in sorted(state["copies"] - known)]
            + ["tmux session %s" % s for s in sorted(state["sessions"])
               if s.startswith("tilt-") and s not in {session(n) for n in known}]
            + ["namespace %s" % n for n in sorted(state["namespaces"] - used_namespaces(found))])


def prune():
    state = vm_state()
    found = syncs()
    gone = sorted(name for name, top in found.items() if not os.path.isdir(top))
    live = set(found) - set(gone)
    removed = []
    for name in gone:
        mutagen("terminate", name)
        removed.append("sync %s" % name)
    names = sorted(set(gone) | (state["copies"] - live))
    for name in names:
        if session(name) in state["sessions"]:
            ssh("tmux kill-session -t =%s" % session(name))
            removed.append("Tilt (tmux session %s)" % session(name))
        for pid in state["tilts"].get(name, []):
            # Gone already when it ran in the tmux session just stopped.
            if ssh("kill %s 2>/dev/null && echo stopped || true" % pid).strip():
                removed.append("Tilt (process %s in ~/sync/%s)" % (pid, name))
        if name in state["copies"]:
            ssh("rm -rf ~/sync/%s" % name)
            removed.append("copy ~/sync/%s" % name)
        # Its git state in the VM's repo: the worktree entry and the refs pushed for it.
        ssh("s=~/%s; [ -d $s ] && { rm -rf $s/worktrees/%s; git --git-dir=$s for-each-ref"
            " --format='delete %%(refname)' refs/dev-vm/%s/ | git --git-dir=$s update-ref --stdin; } || true"
            % (GIT_STORE, name, name))
    for s in sorted(state["sessions"]):
        if s.startswith("tilt-") and s not in {session(n) for n in live | set(names)}:
            ssh("tmux kill-session -t =%s" % s)
            removed.append("tmux session %s" % s)
    for ns in sorted(state["namespaces"] - used_namespaces({n: found[n] for n in live})):
        ssh("kubectl delete namespace %s --wait=false >/dev/null" % ns)
        removed.append("namespace %s (with its database)" % ns)
    print("Removed:\n  " + "\n  ".join(removed) if removed else "Nothing to remove.")


def print_urls():
    p = ports(stack_of(TOP))
    print("This checkout's stack: app http://localhost:%d, Tilt http://localhost:%d" % (p["app_mac"], p["tilt_mac"]))


def is_plain(path):
    parts = path.split("/")
    return not any(part in ("", ".", "..") for part in parts) and not re.search(r"[\x00-\x1f]", path)


def is_allowed(path):
    """Code, migrations and dependency files in platform/, outside the folders
    the Mac runs scripts from, and the files codegen writes. Never a folder or
    file starting with a dot (git hooks, agent and editor settings)."""
    if not path.isascii():
        return False
    path = path.lower()  # a Mac disk ignores case: Platform/Scripts is platform/scripts there
    parts = path.split("/")
    if any(p.startswith(".") for p in parts):
        return False
    for place, ending in GENERATED:
        if path == place or (place.endswith("/") and path.startswith(place) and path.endswith(ending)):
            return True
    if parts[0] != "platform" or path.startswith(MAC_RUNS):
        return False
    return path.startswith(MIGRATIONS) or path.endswith(CODE) or parts[-1] in DEPENDENCY_FILES


VERTEX_EXPIRY_PY = b"""import json, os, time
token = json.load(open(os.path.expanduser("~/.archestra-gcp/token.json")))
print(int((token["expires_at"] - time.time()) // 60))
"""


def vertex_server():
    """Puts the stand-in metadata server in the VM and starts it in tmux
    (gcp-metadata), restarting it when the script changed."""
    with open(METADATA_SERVER, "rb") as source:
        script = source.read()
    ssh('umask 077 && mkdir -p ~/.archestra-gcp && cd ~/.archestra-gcp'
        ' && cat > metadata-server.py.new'
        ' && if cmp -s metadata-server.py.new metadata-server.py; then rm metadata-server.py.new;'
        ' else mv metadata-server.py.new metadata-server.py; tmux kill-session -t gcp-metadata 2>/dev/null; fi;'
        ' tmux has-session -t gcp-metadata 2>/dev/null'
        ' || tmux new-session -d -s gcp-metadata "python3 -I $HOME/.archestra-gcp/metadata-server.py"',
        data=script)


def vertex_push():
    """Mints a token with the Mac's gcloud login and puts it in the VM. It
    goes over ssh's stdin, never on a command line or the Mac's disk."""
    minted = subprocess.run(["gcloud", "auth", "print-access-token", "--quiet",
                             "--impersonate-service-account=" + VERTEX_ACCOUNT],
                            stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True)
    token = minted.stdout.strip()
    if minted.returncode != 0 or not token:
        lines = minted.stderr.strip().splitlines()
        raise RuntimeError(lines[-1] if lines else "gcloud could not mint a token")
    body = json.dumps({"access_token": token, "email": VERTEX_ACCOUNT, "project_id": VERTEX_PROJECT,
                       # A little short of the hour, so it is never handed out spent.
                       "expires_at": time.time() + VERTEX_TOKEN_SECONDS - 120})
    ssh("umask 077 && mkdir -p ~/.archestra-gcp && cat > ~/.archestra-gcp/token.json.new"
        " && mv ~/.archestra-gcp/token.json.new ~/.archestra-gcp/token.json", data=body.encode())


def vertex_refresher():
    """The process id of the background refresher, or None."""
    try:
        with open(VERTEX_FILES + ".pid") as source:
            pid = int(source.read())
    except (OSError, ValueError):
        return None
    ps = subprocess.run(["ps", "-p", str(pid), "-o", "command="], stdout=subprocess.PIPE, text=True)
    return pid if "vertex --refresh-loop" in ps.stdout else None


def vertex_refresh_loop():
    """In the background: a new token every 45 minutes. Counts wall time, so a
    Mac that slept past the hour sends one within a minute of waking."""
    pushed = time.time()
    while True:
        time.sleep(60)
        if time.time() - pushed < VERTEX_REFRESH_SECONDS:
            continue
        stamp = time.strftime("%Y-%m-%d %H:%M:%S")
        try:
            vertex_server()
            vertex_push()
            pushed = time.time()
            print("%s pushed a new token" % stamp, flush=True)
        except (RuntimeError, OSError, subprocess.CalledProcessError) as error:
            # Try again in five minutes: gcloud may want a new login, the VM may be off.
            pushed = time.time() - VERTEX_REFRESH_SECONDS + 300
            print("%s no token: %s" % (stamp, error), flush=True)


def vertex(action):
    if action == "stop":
        pid = vertex_refresher()
        if pid:
            os.kill(pid, 15)
        if os.path.exists(VERTEX_FILES + ".pid"):
            os.remove(VERTEX_FILES + ".pid")
        ssh("rm -f ~/.archestra-gcp/token.json; tmux kill-session -t gcp-metadata 2>/dev/null; true")
        print("Stopped. The VM's token is deleted.")
        return
    if action == "status":
        pid = vertex_refresher()
        print("refresher: %s" % ("running (process %d), log %s.log" % (pid, VERTEX_FILES) if pid else "not running"))
        # Reads the expiry in the VM: the token itself never leaves it.
        left = ssh("python3 -I - 2>/dev/null || echo none", data=VERTEX_EXPIRY_PY).decode().strip()
        print("token in the VM: %s" % ("%s minutes left" % left if left.lstrip("-").isdigit() else "none"))
        return
    if not shutil.which("gcloud"):
        die("install the gcloud CLI and sign in first: gcloud auth login")
    vertex_server()
    try:
        vertex_push()
    except RuntimeError as error:
        die("could not mint a token for %s: %s\n  Signed in with your @archestra.ai account? gcloud auth login"
            % (VERTEX_ACCOUNT, error))
    if not vertex_refresher():
        with open(VERTEX_FILES + ".log", "a") as log:
            process = subprocess.Popen([sys.executable, os.path.abspath(__file__), "vertex", "--refresh-loop"],
                                       stdin=subprocess.DEVNULL, stdout=log, stderr=subprocess.STDOUT,
                                       start_new_session=True)
        with open(VERTEX_FILES + ".pid", "w") as out:
            out.write(str(process.pid))
    print("Vertex AI token is in the VM; a new one follows every 45 minutes (stop: dev-vm-sync.py vertex stop).")
    print("The backend needs GCE_METADATA_HOST=%s in platform/.env, then: dev-vm-sync.py run 'tilt trigger"
          " pnpm-dev-backend'" % VERTEX_METADATA_HOST)


def pull(command):
    marker = "/tmp/dev-vm-pull-%d" % os.getpid()
    prune = " -o ".join("-name " + name for name in PRUNED)
    mutagen("flush", NAME)  # the VM has every Mac edit
    mutagen("pause", NAME)  # ...and keeps what the command writes
    try:
        # The sleep: a write in the marker's own clock tick would not count as newer.
        ssh("touch %s && sleep 0.2" % marker)
        status = in_vm_copy(command, git_lines(strict=False))
        changed = nul_list(ssh(
            "cd ~/%s && find . \\( %s \\) -prune -o -type f \\( -newer %s -o -cnewer %s \\) -print0; rm -f %s"
            % (VM_DIR, prune, marker, marker, marker)))
        changed = [p[2:] if p.startswith("./") else p for p in changed]
        tracked = git("ls-files", "-z")
        deleted = nul_list(ssh(
            "cd ~/%s && while IFS= read -r -d '' f; do [ -e \"$f\" ] || printf '%%s\\0' \"$f\"; done" % VM_DIR,
            data=tracked))

        # The VM is not trusted: this side decides which paths it takes.
        odd = [p for p in changed if not is_plain(p)]
        changed = [p for p in changed if is_plain(p)]
        # Only files git tracks here can be deleted: git can bring those back.
        deleted = sorted(set(deleted) & set(nul_list(tracked)))
        ignored = set()
        if changed:
            found = subprocess.run(["git", "-C", TOP, "check-ignore", "-z", "--stdin"],
                                   input="\0".join(changed).encode(), stdout=subprocess.PIPE)
            ignored = set(nul_list(found.stdout))
        ignored = sorted(ignored)
        changed = [p for p in changed if p not in ignored]
        refused = [p for p in changed + deleted if not is_allowed(p)]
        changed = [p for p in changed if is_allowed(p)]
        deleted = [p for p in deleted if is_allowed(p)]

        copied = copy_from_vm(changed)
        for path in deleted:
            target = os.path.join(TOP, path)
            if os.path.isfile(target) or os.path.islink(target):
                os.remove(target)
    finally:
        mutagen("resume", NAME)
        mutagen("flush", NAME)  # undoes whatever was not taken

    for title, paths in (("Copied to the Mac", copied), ("Deleted on the Mac", deleted),
                         ("Left out, pull takes only code, migrations, dependency files and codegen output (change these on the Mac)", refused),
                         ("Left out, git ignores these", ignored),
                         ("Left out, not a plain path or not a regular file", odd + sorted(set(changed) - set(copied)))):
        if paths:
            print("\n%s:" % title)
            for path in paths:
                print("  " + path)
    if not (copied or deleted or refused or ignored or odd):
        print("\nThe command changed no source files.")
    print("\nReview with: git status, git diff")
    sys.exit(status)


def copy_from_vm(paths):
    """Writes the VM's content of these files into the checkout. Reads the
    VM's tar stream entry by entry and never extracts it as an archive."""
    if not paths:
        return []
    wanted, copied, top = set(paths), [], os.path.realpath(TOP)
    data = ssh("cd ~/%s && tar -cf - --null -T -" % VM_DIR, data="\0".join(paths).encode())
    with tarfile.open(fileobj=io.BytesIO(data), mode="r:") as archive:
        for member in archive:
            path = member.name[2:] if member.name.startswith("./") else member.name
            target = os.path.join(TOP, path)
            folder = os.path.dirname(target)
            if path not in wanted or not member.isreg() or os.path.islink(target):
                continue
            # Before creating anything: a symlinked folder that leads out of the checkout.
            if os.path.realpath(folder) != top and not os.path.realpath(folder).startswith(top + os.sep):
                continue
            os.makedirs(folder, exist_ok=True)
            with tempfile.NamedTemporaryFile(dir=folder, delete=False) as out:
                shutil.copyfileobj(archive.extractfile(member), out)
            os.chmod(out.name, 0o755 if member.mode & 0o100 else 0o644)
            os.replace(out.name, target)
            copied.append(path)
    return copied


if __name__ == "__main__":
    # In the pre-commit hook git names the index this commit is made from. In
    # a main checkout the path is relative (.git/index) to the folder the hook
    # starts in, so make it absolute before anything changes folder.
    if os.environ.get("GIT_INDEX_FILE"):
        os.environ["GIT_INDEX_FILE"] = os.path.abspath(os.environ["GIT_INDEX_FILE"])
    args = sys.argv[1:]
    if not args or args[0] not in ("start", "run", "pull", "tilt", "commit-check", "status", "prune", "vertex"):
        print(__doc__.strip())
        sys.exit(1 if args else 0)
    if args[0] == "vertex":
        # Of the VM, not of a checkout: runs from anywhere and needs no sync.
        if args[1:] == ["--refresh-loop"]:
            vertex_refresh_loop()
        if args[1:] not in ([], ["stop"], ["status"]):
            die("usage: dev-vm-sync.py vertex [stop|status]")
        vertex(args[1] if args[1:] else "start")
        sys.exit(0)
    if not shutil.which("mutagen"):
        die("install Mutagen first: brew install mutagen-io/mutagen/mutagen")
    if args[0] in ("status", "prune"):
        if len(args) != 1:
            die("%s takes no arguments" % args[0])
        status() if args[0] == "status" else prune()
        sys.exit(0)
    top = subprocess.run(["git", "rev-parse", "--show-toplevel"], stdout=subprocess.PIPE, text=True)
    if top.returncode != 0:
        die("run this inside the checkout you want in the VM")
    TOP = top.stdout.strip()
    NAME = os.path.basename(TOP)
    if not re.fullmatch(r"[A-Za-z0-9._-]+", NAME):
        die("the checkout's folder name must be a plain name: " + NAME)
    VM_DIR = "sync/" + NAME
    if args[0] == "start":
        start()
    elif args[0] == "tilt":
        if args[1:] not in ([], ["stop"]):
            die("usage: dev-vm-sync.py tilt [stop]")
        if mutagen("list", NAME) != 0:
            die("no sync for this checkout yet: dev-vm-sync.py start")
        tilt_stop() if args[1:] else tilt_up()
    elif args[0] == "commit-check":
        # The pre-commit hook: fails closed, since a check that can't see the
        # staged files would pass by checking nothing.
        if len(args) != 1:
            die("commit-check takes no arguments")
        if mutagen("list", NAME) != 0:
            die("no sync for this checkout, so no commit check: dev-vm-sync.py start"
                " (or skip the check once: HUSKY=0 git commit)")
        if mutagen("flush", NAME) != 0:
            die("the sync didn't catch up, so the check would see old files (mutagen sync list %s)" % NAME)
        os.chdir(os.path.join(TOP, "platform"))
        sys.exit(in_vm_copy("pnpm commit:check", git_lines(strict=True)))
    elif len(args) > 2 or (args[0] == "pull" and len(args) != 2):
        die("give the command as one quoted string")
    elif mutagen("list", NAME) != 0:
        die("no sync for this checkout yet: dev-vm-sync.py start")
    elif args[0] == "run":
        # The VM must have every Mac edit first, or the command runs old code.
        if mutagen("flush", NAME) != 0:
            print("dev-vm-sync.py: the sync didn't catch up (see mutagen sync list %s);"
                  " running on the VM copy as it is" % NAME, file=sys.stderr)
        sys.exit(in_vm_copy(args[1] if len(args) == 2 else "exec bash -l", git_lines(strict=False)))
    else:
        pull(args[1])
