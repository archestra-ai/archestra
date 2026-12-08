/**
 * The two Python programs a pod sandbox runs. Both are stdlib-only and handed
 * to `python3 -c`, never written into the pod: sandboxed code runs as the same
 * user as these programs, so a copy on disk could be rewritten to drop the
 * limits of every later command.
 */

/** Where a pod keeps its journal, lock, heartbeat and PYTHONPATH entries. */
const STATE_DIR = "/tmp/.archestra-sandbox";

/**
 * What the driver and the restore program share: the directories a sandbox
 * can write to, and how a snapshot records their state.
 *
 * A snapshot layer is what one request changed, as Dagger keeps a layer per
 * command: the files whose status changed since the last layer (by their
 * change time, which a command cannot set back), and the paths that are gone.
 * Layers wait in LAYERS until the platform has copied them to the namespace's
 * snapshot store. A new pod for the sandbox applies them in order and runs
 * only the commands after the last one, so no command runs twice.
 */
const SNAPSHOT_PY = String.raw`
import io, json, marshal, os, shutil, stat, subprocess, tarfile, time

STATE = "${STATE_DIR}"
JOURNAL = STATE + "/journal"
PYTHONPATH_FILE = STATE + "/pythonpath"
HEARTBEAT = STATE + "/heartbeat"
INDEX = STATE + "/index"
LAYERS = STATE + "/layers"
ROOTS = ("/home/sandbox", "/skills", "/tmp")
LAYER_META = ".archestra-layer.json"


def read_lines(path):
    try:
        with open(path) as fp:
            return [line.strip() for line in fp if line.strip()]
    except FileNotFoundError:
        return []


def write_lines(path, lines):
    tmp = path + ".tmp"
    with open(tmp, "w") as fp:
        fp.write("".join(line + "\n" for line in lines))
    os.replace(tmp, path)


def skipped(path):
    return path == STATE or path.startswith(STATE + "/")


def inside(path):
    return not skipped(path) and any(path == root or path.startswith(root + "/") for root in ROOTS)


def scan():
    # find stats in C, several times faster than os.scandir here. NUL ends
    # each field, so any file name is safe.
    output = subprocess.run(
        ["/usr/bin/find", *ROOTS, "-xdev", "(", "-path", STATE, "-prune", ")", "-o",
         "-printf", "%p\\0%y %m %s %T@ %C@\\0"],
        stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, check=False,
    ).stdout.split(b"\0")
    found = {}
    for index in range(0, len(output) - 1, 2):
        found[os.fsdecode(output[index])] = output[index + 1].decode()
    return found


def is_file(entry):
    return entry.startswith("f ")


def entry_size(entry):
    return int(entry.split(" ")[2])


def load_index():
    try:
        with open(INDEX, "rb") as fp:
            return marshal.load(fp)
    except (OSError, ValueError, EOFError, TypeError):
        return None


def save_index(count, head, files):
    tmp = INDEX + ".tmp"
    with open(tmp, "wb") as fp:
        marshal.dump({"count": count, "head": head, "files": files}, fp)
    os.replace(tmp, INDEX)


def touch_heartbeat():
    try:
        with open(HEARTBEAT, "a"):
            os.utime(HEARTBEAT, None)
    except OSError:
        pass
`;

/**
 * The interpreter every program in a sandbox pod runs under, by absolute path:
 * the sandbox's own virtualenv comes first on its PATH and is the sandbox
 * user's to rewrite.
 */
// Root-owned, and present in every image: the Dockerfile links it to the
// distribution's interpreter.
export const SANDBOX_PYTHON = "/usr/local/bin/python3";

/**
 * PID 1 of a sandbox pod. It holds the pod open and reaps orphaned processes.
 * A spare waits for as long as the pod may live. Once a sandbox has taken the
 * pod, the driver records an idle limit, and the pod ends when no command has
 * run for that long: an idle sandbox frees its CPU and memory without a
 * controller watching it.
 */
export const POD_INIT_PY = `
import os, signal, sys, time
state = "${STATE_DIR}"
os.makedirs(state, exist_ok=True)
heartbeat = state + "/heartbeat"
open(heartbeat, "a").close()
def reap(*_):
    try:
        while os.waitpid(-1, os.WNOHANG)[0] > 0:
            pass
    except ChildProcessError:
        pass
signal.signal(signal.SIGTERM, lambda *_: sys.exit(0))
signal.signal(signal.SIGCHLD, reap)
while True:
    time.sleep(5)
    reap()
    try:
        with open(state + "/ttl") as fp:
            ttl = int(fp.read())
        idle = time.time() - os.stat(heartbeat).st_mtime
    except (OSError, ValueError):
        continue
    if idle > ttl:
        sys.exit(0)
`;

/**
 * One exec's worth of work. Reads a length-prefixed JSON request on stdin (the
 * Kubernetes exec protocol cannot signal end of input on every cluster), and
 * prints one JSON response line on stdout.
 *
 * The request names the journal state the caller believes the pod is in. When
 * the pod disagrees, the driver changes nothing and reports its real state, so
 * the caller can send exactly the missing steps. Each applied step is appended
 * to the journal as it finishes, so an exec that loses its connection leaves a
 * state the next one resumes from.
 *
 * Commands run as the Dagger backend's supervisor ran them: `bash -c` in its
 * own session, under RLIMIT_CPU and RLIMIT_AS, with a wall-clock timeout and a
 * cap on each output stream. A pod outlives its commands, where a Dagger
 * container did not, so the driver also kills whatever a command left running.
 */
export const POD_DRIVER_PY = String.raw`
import base64, fcntl, py_compile, resource, signal, subprocess, sys, threading
${SNAPSHOT_PY}
ID_ENV = "ARCHESTRA_SANDBOX_COMMAND_ID"


def read_request():
    stdin = sys.stdin.buffer
    size = int(stdin.readline())
    data = bytearray()
    while len(data) < size:
        chunk = stdin.read(size - len(data))
        if not chunk:
            raise RuntimeError("request ended early")
        data.extend(chunk)
    return json.loads(bytes(data))


def keep_alive(stop):
    while not stop.wait(10):
        touch_heartbeat()


def append_line(path, value):
    with open(path, "a") as fp:
        fp.write(value + "\n")


def parents():
    table = {}
    for name in os.listdir("/proc"):
        if not name.isdigit():
            continue
        try:
            with open("/proc/" + name + "/stat", "rb") as fp:
                stat_line = fp.read()
        except OSError:
            continue
        # The name may hold spaces or parentheses: fields follow the last ")".
        table[int(name)] = int(stat_line[stat_line.rindex(b")") + 2 :].split()[1])
    return table


def exec_root(pid, table):
    # Every process an exec starts has parent 0 in the pod; one a command left
    # behind is under its driver or, orphaned, under PID 1. A command cannot
    # change its parent, so this holds where an environment marker would not.
    seen = set()
    while pid in table and pid not in seen:
        seen.add(pid)
        if table[pid] == 0:
            return pid
        pid = table[pid]
    return None


def kill_leftovers(pgid):
    try:
        os.killpg(pgid, signal.SIGKILL)
    except (ProcessLookupError, PermissionError):
        pass
    me = os.getpid()
    for _ in range(5):
        table = parents()
        mine = exec_root(me, table)
        ancestors = set()
        pid = me
        while pid in table and pid not in ancestors:
            ancestors.add(pid)
            pid = table[pid]
        # This driver's descendants and PID 1's orphans; other execs (another
        # request waiting on the lock, a snapshot transfer) are left alone.
        victims = [
            pid
            for pid in table
            if pid != 1 and pid not in ancestors and exec_root(pid, table) in (1, mine)
        ]
        if not victims:
            return
        for pid in victims:
            try:
                os.kill(pid, signal.SIGKILL)
            except (ProcessLookupError, PermissionError):
                pass
        time.sleep(0.05)


def run_command(spec, limits, extra_env=None, stdin_text=None):
    cwd = spec["cwd"]
    os.makedirs(cwd, exist_ok=True)
    env = dict(os.environ)
    entries = read_lines(PYTHONPATH_FILE)
    if entries:
        env["PYTHONPATH"] = ":".join(entries)
    env[ID_ENV] = spec["id"]
    env.update(extra_env or {})
    cpu, mem, cap = limits["cpuSeconds"], limits["memoryBytes"], limits["outputBytesLimit"]
    timeout = spec["timeoutSeconds"]

    def preexec():
        os.setsid()
        if cpu > 0:
            resource.setrlimit(resource.RLIMIT_CPU, (cpu, cpu))
        if mem > 0:
            resource.setrlimit(resource.RLIMIT_AS, (mem, mem))

    streams = {}

    def drain(name, fp):
        # Kept as it is read, so a reply sent before the pipe closes has it.
        buf = bytearray()
        seen = streams[name] = [buf, 0]
        while True:
            chunk = fp.read(65536)
            if not chunk:
                break
            seen[1] += len(chunk)
            if len(buf) < cap:
                buf.extend(chunk[: cap - len(buf)])

    def feed(fp, data):
        try:
            fp.write(data)
        except OSError:
            pass
        finally:
            try:
                fp.close()
            except OSError:
                pass

    start = time.monotonic()
    proc = subprocess.Popen(
        ["/bin/bash", "-c", spec["command"]],
        cwd=cwd,
        env=env,
        stdin=subprocess.PIPE if stdin_text is not None else subprocess.DEVNULL,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        preexec_fn=preexec,
    )
    threads = [
        threading.Thread(target=drain, args=("out", proc.stdout), daemon=True),
        threading.Thread(target=drain, args=("err", proc.stderr), daemon=True),
    ]
    if stdin_text is not None:
        threads.append(
            threading.Thread(target=feed, args=(proc.stdin, stdin_text.encode()), daemon=True)
        )
    for thread in threads:
        thread.start()
    timed_out = False
    try:
        proc.wait(timeout=timeout)
    except subprocess.TimeoutExpired:
        timed_out = True
    # Whatever the command left behind would hold the output pipes open and
    # keep running in the pod; a Dagger container took it down on exit.
    kill_leftovers(proc.pid)
    proc.wait()
    # Nothing should hold the pipes now; if something still does, the reply
    # goes without the rest of its output rather than never.
    for thread in threads:
        thread.join(timeout=5)
    duration_ms = int((time.monotonic() - start) * 1000)
    out_buf, out_total = streams.get("out", (b"", 0))
    err_buf, err_total = streams.get("err", (b"", 0))
    out_bytes, out_trunc = bytes(out_buf), out_total > cap
    err_bytes, err_trunc = bytes(err_buf), err_total > cap
    rc = proc.returncode
    if timed_out:
        exit_code = 124
    elif rc is not None and rc < 0:
        exit_code = 128 - rc
    else:
        exit_code = rc if rc is not None else 0
    return {
        "stdout": out_bytes.decode("utf-8", "replace"),
        "stderr": err_bytes.decode("utf-8", "replace"),
        "exitCode": exit_code,
        "timedOut": timed_out,
        "stdoutTruncated": out_trunc,
        "stderrTruncated": err_trunc,
        "durationMs": duration_ms,
    }


def decode(encoding, content):
    if encoding == "utf8":
        return content.encode()
    if encoding == "base64":
        return base64.b64decode(content)
    raise RuntimeError("unsupported encoding: " + str(encoding))


def write_file(path, data):
    parent = os.path.dirname(path)
    if parent:
        os.makedirs(parent, exist_ok=True)
    with open(path, "wb") as fp:
        fp.write(data)
    os.chmod(path, 0o644)


def mount_skill(step):
    root = step["root"]
    py_files = []
    for file in step["files"]:
        target = root + "/" + file["path"]
        write_file(target, decode(file["encoding"], file["content"]))
        if target.endswith(".py"):
            py_files.append(target)
    # Best effort, as under Dagger: a file that does not compile still mounts.
    for target in py_files:
        try:
            py_compile.compile(
                target,
                doraise=True,
                invalidation_mode=py_compile.PycInvalidationMode.CHECKED_HASH,
            )
        except Exception:
            pass
    if root not in read_lines(PYTHONPATH_FILE):
        append_line(PYTHONPATH_FILE, root)


def apply_step(step, limits):
    kind = step["kind"]
    if kind == "command":
        run_command(step, limits)
    elif kind == "file":
        write_file(step["path"], decode(step["encoding"], step["content"]))
    elif kind == "skill_mount":
        mount_skill(step)
    else:
        raise RuntimeError("unknown step kind: " + str(kind))


def read_artifact(spec):
    path = spec["path"]
    limit = spec["maxBytes"]
    try:
        info = os.stat(path)
    except OSError:
        return {"status": "artifact_not_found"}
    # Only a file's bytes: a device or a pipe would never end or never start.
    if not stat.S_ISREG(info.st_mode):
        return {"status": "artifact_not_found"}
    if info.st_size > limit:
        return {"status": "artifact_too_large"}
    with open(path, "rb") as fp:
        data = fp.read(limit + 1)
    if len(data) > limit:
        return {"status": "artifact_too_large"}
    return {
        "status": "ok",
        "artifact": {"dataBase64": base64.b64encode(data).decode(), "sizeBytes": len(data)},
    }


def snapshot(count, head, max_bytes):
    index = load_index()
    files = scan()
    if index is not None and index["count"] < count:
        old = index["files"]
        changed = sorted(path for path, entry in files.items() if old.get(path) != entry)
        deleted = sorted((path for path in old if path not in files), reverse=True)
        size = sum(entry_size(files[path]) for path in changed if is_file(files[path]))
        # Larger than a layer may be: none is kept, and the index stays where
        # the last kept layer left it, so the next layer holds this request's
        # changes too and the chain of layers stays whole.
        if size > max_bytes:
            return
        os.makedirs(LAYERS, exist_ok=True)
        name = "%d-%s-%d.layer" % (count, head, index["count"])
        tmp = LAYERS + "/." + name
        meta = json.dumps({"deleted": deleted, "pythonpath": read_lines(PYTHONPATH_FILE)}).encode()
        with tarfile.open(tmp, "w:zst") as tar:
            info = tarfile.TarInfo(LAYER_META)
            info.size = len(meta)
            tar.addfile(info, io.BytesIO(meta))
            for path in changed:
                try:
                    tar.add(path, arcname=path.lstrip("/"), recursive=False)
                except OSError:
                    pass
        os.replace(tmp, LAYERS + "/" + name)
    save_index(count, head, files)


def pending_layers(uploaded, max_bytes, inline_bytes):
    for name in uploaded:
        if "/" not in name:
            try:
                os.unlink(LAYERS + "/" + name)
            except OSError:
                pass
    try:
        names = [name for name in os.listdir(LAYERS) if not name.startswith(".")]
    except FileNotFoundError:
        return []
    names.sort(key=lambda name: int(name.split("-")[0]))
    layers = [[name, os.path.getsize(LAYERS + "/" + name)] for name in names]
    # While the store cannot take them, the oldest give way to keep the pod's
    # disk bounded.
    while layers and sum(size for _, size in layers) > max_bytes:
        os.unlink(LAYERS + "/" + layers.pop(0)[0])
    # Small layers ride along in the reply, so most commands cost no transfer
    # of their own.
    budget = inline_bytes
    for layer in layers:
        if layer[1] > budget:
            break
        with open(LAYERS + "/" + layer[0], "rb") as fp:
            layer.append(base64.b64encode(fp.read()).decode())
        budget -= layer[1]
    return layers


def handle(request):
    os.makedirs(STATE, exist_ok=True)
    touch_heartbeat()
    with open(STATE + "/ttl", "w") as fp:
        fp.write(str(int(request["idleTtlSeconds"])))
    with open(STATE + "/lock", "w") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        journal = read_lines(JOURNAL)
        count = len(journal)
        head = journal[-1] if journal else ""
        base = request["base"]
        if count != base["count"] or head != base["head"]:
            return {"status": "stale", "count": count, "head": head}
        snap = request.get("snapshot")
        if snap is not None and not os.path.exists(INDEX):
            # What the pod holds before its first request: what layers build on.
            save_index(count, head, scan())
        limits = request["limits"]
        advanced = False
        for step in request["steps"]:
            apply_step(step, limits)
            append_line(JOURNAL, step["hash"])
            count, head, advanced = count + 1, step["hash"], True
        response = {"status": "ok"}
        live = request.get("live")
        artifact = request.get("artifact")
        if live is not None:
            secrets = live.get("secretEnv") or {}
            result = run_command(live, limits, secrets, live.get("stdin"))
            for value in secrets.values():
                if value:
                    result["stdout"] = result["stdout"].replace(value, "***")
                    result["stderr"] = result["stderr"].replace(value, "***")
            append_line(JOURNAL, live["hash"])
            count, head, advanced = count + 1, live["hash"], True
            response = {"status": "ok", "result": result}
        elif artifact is not None:
            response = read_artifact(artifact)
        if snap is not None:
            # A snapshot that fails costs a replay later, never the command.
            if advanced:
                try:
                    snapshot(count, head, snap["maxLayerBytes"])
                except Exception as error:
                    response["snapshotError"] = type(error).__name__ + ": " + str(error)
            response["layers"] = pending_layers(
                snap.get("uploaded") or [], snap["maxPendingBytes"], snap["inlineBytes"]
            )
        return response


def main():
    stop = threading.Event()
    threading.Thread(target=keep_alive, args=(stop,), daemon=True).start()
    try:
        response = handle(read_request())
    except Exception as error:
        response = {"status": "error", "message": type(error).__name__ + ": " + str(error)}
    stop.set()
    touch_heartbeat()
    sys.stdout.write(json.dumps(response) + "\n")
    sys.stdout.flush()


main()
`;

/**
 * Writes the layers it is sent to the standard output, each as a
 * `<sandbox> <name> <size>` line followed by its bytes, then `end`: what the
 * snapshot store takes. Reads a length-prefixed JSON request naming them.
 */
export const POD_EMIT_LAYERS_PY = String.raw`
import json, os, re, sys
${SNAPSHOT_PY}
stdin = sys.stdin.buffer
request = json.loads(stdin.read(int(stdin.readline())))
claim = request["claim"]
out = sys.stdout.buffer
for name in request["names"]:
    if not re.fullmatch(r"[0-9]+-[0-9a-f]+-[0-9]+[.]layer", name):
        raise SystemExit("bad layer name")
    path = LAYERS + "/" + name
    with open(path, "rb") as fp:
        out.write(("%s %s %d\n" % (claim, name, os.fstat(fp.fileno()).st_size)).encode())
        shutil.copyfileobj(fp, out, 1 << 20)
out.write(b"end\n")
out.flush()
`;

/**
 * Prints "free" when no request holds the pod's lock, without waiting for it
 * or keeping it.
 */
export const POD_BUSY_PY = `
import fcntl, os
try:
    with open("${STATE_DIR}/lock", "a") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
    print("free")
except BlockingIOError:
    print("busy")
`;

/**
 * Builds a new pod's files from a sandbox's layers, before it runs anything.
 * Reads a length-prefixed JSON header (the journal the layers bring the pod
 * to), then the layers as the store sends them. Applies each in order, writes
 * the journal and the index the next layer builds on, and prints one JSON
 * line. A pod that has already applied anything is left as it is, and
 * answers "stale".
 */
export const POD_RESTORE_PY = String.raw`
import fcntl, re, sys
${SNAPSHOT_PY}


class Exact:
    """Exactly one layer's bytes of the input."""

    def __init__(self, source, size):
        self.source, self.left = source, size

    def read(self, n=-1):
        if self.left <= 0:
            return b""
        if n is None or n < 0 or n > self.left:
            n = self.left
        data = self.source.read(n)
        if not data:
            raise RuntimeError("a layer ended early")
        self.left -= len(data)
        return data

    def drain(self):
        while self.read(1 << 20):
            pass


def clear(path, keep_directory):
    try:
        st = os.lstat(path)
    except FileNotFoundError:
        return
    if stat.S_ISDIR(st.st_mode):
        if not keep_directory:
            shutil.rmtree(path)
    else:
        os.unlink(path)


def apply_layer(stream):
    pythonpath = None
    directories = []
    with tarfile.open(fileobj=stream, mode="r|zst") as tar:
        for member in tar:
            if member.name == LAYER_META:
                meta = json.loads(tar.extractfile(member).read())
                for path in meta["deleted"]:
                    if inside(path):
                        clear(path, False)
                pythonpath = meta["pythonpath"]
                continue
            path = "/" + member.name
            if not inside(path):
                continue
            clear(path, member.isdir())
            if member.isdir():
                # A directory's mode and time are set once what it holds is in.
                os.makedirs(path, exist_ok=True)
                directories.append(member)
            else:
                tar.extract(member, "/", set_attrs=True, filter="tar")
    for member in reversed(directories):
        path = "/" + member.name
        try:
            os.chmod(path, member.mode & 0o7777)
            os.utime(path, (member.mtime, member.mtime))
        except OSError:
            pass
    return pythonpath


def main():
    stdin = sys.stdin.buffer
    header = json.loads(stdin.read(int(stdin.readline())))
    os.makedirs(STATE, exist_ok=True)
    with open(STATE + "/lock", "w") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        # Another request restored this pod or ran on it first. The layers
        # are still read off, so the store's side of the transfer ends.
        stale = bool(read_lines(JOURNAL))
        pythonpath = []
        while True:
            line = stdin.readline().decode().strip()
            if line == "end":
                break
            name, size = line.split(" ")
            if not re.fullmatch(r"[0-9]+-[0-9a-f]+-[0-9]+[.]layer", name):
                raise RuntimeError("bad layer name")
            stream = Exact(stdin, int(size))
            restored = None if stale else apply_layer(stream)
            stream.drain()
            if restored is not None:
                pythonpath = restored
        if stale:
            return {"status": "stale"}
        journal = header["journal"]
        write_lines(PYTHONPATH_FILE, pythonpath)
        save_index(len(journal), journal[-1] if journal else "", scan())
        write_lines(JOURNAL, journal)
        touch_heartbeat()
        return {"status": "ok"}


try:
    response = main()
except Exception as error:
    response = {"status": "error", "message": type(error).__name__ + ": " + str(error)}
sys.stdout.write(json.dumps(response) + "\n")
sys.stdout.flush()
`;
