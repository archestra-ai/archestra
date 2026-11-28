/**
 * The two Python programs a pod sandbox runs. Both are stdlib-only and handed
 * to `python3 -c`, never written into the pod: sandboxed code runs as the same
 * user as these programs, so a copy on disk could be rewritten to drop the
 * limits of every later command.
 */

/** Where a pod keeps its journal, lock, heartbeat and PYTHONPATH entries. */
const STATE_DIR = "/tmp/.archestra-sandbox";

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
import base64, fcntl, json, os, py_compile, resource, signal, subprocess, sys, threading, time

STATE = "${STATE_DIR}"
JOURNAL = STATE + "/journal"
PYTHONPATH_FILE = STATE + "/pythonpath"
HEARTBEAT = STATE + "/heartbeat"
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


def touch_heartbeat():
    try:
        with open(HEARTBEAT, "a"):
            os.utime(HEARTBEAT, None)
    except OSError:
        pass


def keep_alive(stop):
    while not stop.wait(10):
        touch_heartbeat()


def read_lines(path):
    try:
        with open(path) as fp:
            return [line.strip() for line in fp if line.strip()]
    except FileNotFoundError:
        return []


def append_line(path, value):
    with open(path, "a") as fp:
        fp.write(value + "\n")


def kill_leftovers(pgid, command_id):
    try:
        os.killpg(pgid, signal.SIGKILL)
    except (ProcessLookupError, PermissionError):
        pass
    marker = (ID_ENV + "=" + command_id).encode()
    me = os.getpid()
    for _ in range(3):
        found = False
        for name in os.listdir("/proc"):
            if not name.isdigit() or int(name) in (1, me):
                continue
            try:
                with open("/proc/" + name + "/environ", "rb") as fp:
                    env = fp.read().split(b"\0")
            except OSError:
                continue
            if marker in env:
                found = True
                try:
                    os.kill(int(name), signal.SIGKILL)
                except (ProcessLookupError, PermissionError):
                    pass
        if not found:
            return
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
        buf = bytearray()
        total = 0
        while True:
            chunk = fp.read(65536)
            if not chunk:
                break
            total += len(chunk)
            if len(buf) < cap:
                buf.extend(chunk[: cap - len(buf)])
        streams[name] = (bytes(buf), total > cap)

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
        ["bash", "-c", spec["command"]],
        cwd=cwd,
        env=env,
        stdin=subprocess.PIPE if stdin_text is not None else subprocess.DEVNULL,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        preexec_fn=preexec,
    )
    threads = [
        threading.Thread(target=drain, args=("out", proc.stdout)),
        threading.Thread(target=drain, args=("err", proc.stderr)),
    ]
    if stdin_text is not None:
        threads.append(threading.Thread(target=feed, args=(proc.stdin, stdin_text.encode())))
    for thread in threads:
        thread.start()
    timed_out = False
    try:
        proc.wait(timeout=timeout)
    except subprocess.TimeoutExpired:
        timed_out = True
    # Whatever the command left behind would hold the output pipes open and
    # keep running in the pod; a Dagger container took it down on exit.
    kill_leftovers(proc.pid, spec["id"])
    proc.wait()
    for thread in threads:
        thread.join()
    duration_ms = int((time.monotonic() - start) * 1000)
    out_bytes, out_trunc = streams.get("out", (b"", False))
    err_bytes, err_trunc = streams.get("err", (b"", False))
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
    if not os.path.exists(path):
        return {"status": "artifact_not_found"}
    if os.path.getsize(path) > spec["maxBytes"]:
        return {"status": "artifact_too_large"}
    with open(path, "rb") as fp:
        data = fp.read()
    return {
        "status": "ok",
        "artifact": {"dataBase64": base64.b64encode(data).decode(), "sizeBytes": len(data)},
    }


def handle(request):
    os.makedirs(STATE, exist_ok=True)
    touch_heartbeat()
    with open(STATE + "/ttl", "w") as fp:
        fp.write(str(int(request["idleTtlSeconds"])))
    with open(STATE + "/lock", "w") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        journal = read_lines(JOURNAL)
        head = journal[-1] if journal else ""
        base = request["base"]
        if len(journal) != base["count"] or head != base["head"]:
            return {"status": "stale", "count": len(journal), "head": head}
        limits = request["limits"]
        for step in request["steps"]:
            apply_step(step, limits)
            append_line(JOURNAL, step["hash"])
        live = request.get("live")
        if live is not None:
            secrets = live.get("secretEnv") or {}
            result = run_command(live, limits, secrets, live.get("stdin"))
            for value in secrets.values():
                if value:
                    result["stdout"] = result["stdout"].replace(value, "***")
                    result["stderr"] = result["stderr"].replace(value, "***")
            append_line(JOURNAL, live["hash"])
            return {"status": "ok", "result": result}
        artifact = request.get("artifact")
        if artifact is not None:
            return read_artifact(artifact)
        return {"status": "ok"}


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
