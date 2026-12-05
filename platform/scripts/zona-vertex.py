#!/usr/bin/env python3
"""Vertex AI in the zona VM without a key (IS_ZONA_USED, see zona/). Runs on
the Mac, with Apple's Python and the standard library only.

The VM has no gcloud login, and service account keys are blocked
organization-wide. This mints a one-hour token of the dev-vm-vertex service
account with your gcloud login, puts it in the VM through `zona run`, and keeps
a new one coming every 45 minutes from the background. That account can call
Vertex AI models and nothing else; every @archestra.ai account may mint its
tokens (archestra-ai/infra, gcp/dev-vm-vertex.tf). The stand-in metadata
server zona/gcp-metadata-server.py, one for the whole VM on port 8970, hands
the token to Application Default Credentials, so the backend needs no key file.

  1. Signed in to gcloud as @archestra.ai, in a started zona worktree:
     platform/scripts/zona-vertex.py
  2. In platform/.env: GCE_METADATA_HOST=127.0.0.1:8970, next to your
     ARCHESTRA_*_VERTEX_AI_* settings and with no *_CREDENTIALS_FILE.
  3. zona env, then: zona run 'tilt trigger pnpm-dev-backend'

  zona-vertex.py status   the refresher, and the minutes left on the VM's token
  zona-vertex.py stop     stops it and deletes the VM's token

"no current Vertex AI token" from Vertex calls: run it again (the Mac slept
past the hour, or gcloud wants a new login).
"""
import json
import os
import shutil
import subprocess
import sys
import time

ACCOUNT = os.environ.get(
    "ARCHESTRA_DEV_VM_VERTEX_ACCOUNT", "dev-vm-vertex@friendly-path-465518-r6.iam.gserviceaccount.com")
PROJECT = ACCOUNT.split("@")[1].split(".")[0]
TOKEN_SECONDS = 3600
REFRESH_SECONDS = 45 * 60
METADATA_HOST = "127.0.0.1:8970"
# The checkout this script is in: `zona run` works on its VM copy.
TOP = os.path.dirname(os.path.dirname(os.path.dirname(os.path.realpath(__file__))))
STATE = os.path.expanduser("~/.cache/archestra-zona-vertex")
USAGE = "Usage: platform/scripts/zona-vertex.py [stop|status]"

# In the VM: copies this checkout's metadata server next to the token, and
# (re)starts it in tmux (gcp-metadata) when it isn't running or changed.
SERVER = (
    'umask 077 && mkdir -p ~/.archestra-gcp && cd ~/.archestra-gcp'
    ' && cp "$ZONA_DIR/gcp-metadata-server.py" metadata-server.py.new'
    ' && if cmp -s metadata-server.py.new metadata-server.py; then rm metadata-server.py.new;'
    ' else mv metadata-server.py.new metadata-server.py; tmux kill-session -t gcp-metadata 2>/dev/null; fi;'
    ' tmux has-session -t gcp-metadata 2>/dev/null'
    ' || tmux new-session -d -s gcp-metadata "python3 -I $HOME/.archestra-gcp/metadata-server.py"'
)
EXPIRY = (
    "python3 -I -c 'import json, os, time;"
    " t = json.load(open(os.path.expanduser(\"~/.archestra-gcp/token.json\")));"
    " print(int((t[\"expires_at\"] - time.time()) // 60))' 2>/dev/null || echo none"
)


def zona(command, data=None):
    """Runs a command line in this checkout's VM copy; returns its output."""
    done = subprocess.run(["zona", "run", command], cwd=TOP, input=data,
                          stdout=subprocess.PIPE, stderr=subprocess.PIPE)
    if done.returncode != 0:
        lines = done.stderr.decode(errors="replace").strip().splitlines()
        raise RuntimeError(lines[-1] if lines else "zona run failed")
    return done.stdout.decode(errors="replace")


def push():
    """Mints a token with the Mac's gcloud login and puts it in the VM. It goes
    over zona's stdin, never on a command line or the Mac's disk."""
    minted = subprocess.run(["gcloud", "auth", "print-access-token", "--quiet",
                             "--impersonate-service-account=" + ACCOUNT],
                            stdout=subprocess.PIPE, stderr=subprocess.PIPE, universal_newlines=True)
    token = minted.stdout.strip()
    if minted.returncode != 0 or not token:
        lines = minted.stderr.strip().splitlines()
        raise RuntimeError(lines[-1] if lines else "gcloud could not mint a token")
    body = json.dumps({"access_token": token, "email": ACCOUNT, "project_id": PROJECT,
                       # A little short of the hour, so it is never handed out spent.
                       "expires_at": time.time() + TOKEN_SECONDS - 120})
    zona("umask 077 && mkdir -p ~/.archestra-gcp && cat > ~/.archestra-gcp/token.json.new"
         " && mv ~/.archestra-gcp/token.json.new ~/.archestra-gcp/token.json", data=body.encode())


def refresher():
    """The process id of the background refresher, or None."""
    try:
        with open(os.path.join(STATE, "pid")) as source:
            pid = int(source.read())
    except (OSError, ValueError):
        return None
    ps = subprocess.run(["ps", "-p", str(pid), "-o", "command="], stdout=subprocess.PIPE,
                        universal_newlines=True)
    return pid if "zona-vertex.py --refresh-loop" in ps.stdout else None


def refresh_loop():
    """In the background: a new token every 45 minutes. Counts wall time, so a
    Mac that slept past the hour sends one within a minute of waking."""
    pushed = time.time()
    while True:
        time.sleep(60)
        if time.time() - pushed < REFRESH_SECONDS:
            continue
        stamp = time.strftime("%Y-%m-%d %H:%M:%S")
        try:
            zona(SERVER)
            push()
            pushed = time.time()
            print("%s pushed a new token" % stamp, flush=True)
        except (RuntimeError, OSError) as error:
            # Try again in five minutes: gcloud may want a new login, the VM may be off.
            pushed = time.time() - REFRESH_SECONDS + 300
            print("%s no token: %s" % (stamp, error), flush=True)


def main(argv):
    action = argv[0] if argv else "start"
    if action == "--refresh-loop":
        return refresh_loop()
    if action not in ("start", "stop", "status") or len(argv) > 1:
        sys.exit(USAGE)
    if not shutil.which("zona"):
        sys.exit("zona is not on PATH (see zona/ and the archestra-ai/zona repo)")
    if action == "stop":
        pid = refresher()
        if pid:
            os.kill(pid, 15)
        if os.path.exists(os.path.join(STATE, "pid")):
            os.remove(os.path.join(STATE, "pid"))
        zona("rm -f ~/.archestra-gcp/token.json; tmux kill-session -t gcp-metadata 2>/dev/null; true")
        print("Stopped. The VM's token is deleted.")
        return
    if action == "status":
        pid = refresher()
        log = os.path.join(STATE, "log")
        print("refresher: %s" % ("running (process %d), log %s" % (pid, log) if pid else "not running"))
        # Reads the expiry in the VM: the token itself never leaves it.
        left = zona(EXPIRY).strip().splitlines()[-1:] or ["none"]
        left = left[0]
        print("token in the VM: %s" % ("%s minutes left" % left if left.lstrip("-").isdigit() else "none"))
        return
    if not shutil.which("gcloud"):
        sys.exit("Install the gcloud CLI and sign in first: gcloud auth login")
    try:
        zona(SERVER)
        push()
    except RuntimeError as error:
        sys.exit("Could not put a token for %s in the VM: %s\n"
                 "  Signed in with your @archestra.ai account (gcloud auth login)? Worktree started (zona start)?"
                 % (ACCOUNT, error))
    if not refresher():
        os.makedirs(STATE, exist_ok=True)
        with open(os.path.join(STATE, "log"), "a") as log:
            process = subprocess.Popen([sys.executable, os.path.realpath(__file__), "--refresh-loop"],
                                       stdin=subprocess.DEVNULL, stdout=log, stderr=subprocess.STDOUT,
                                       start_new_session=True)
        with open(os.path.join(STATE, "pid"), "w") as out:
            out.write(str(process.pid))
    print("Vertex AI token is in the VM; a new one follows every 45 minutes (stop: zona-vertex.py stop).")
    print("The backend needs GCE_METADATA_HOST=%s in platform/.env, then: zona env && "
          "zona run 'tilt trigger pnpm-dev-backend'" % METADATA_HOST)


if __name__ == "__main__":
    main(sys.argv[1:])
