"""Runs a program on a terminal of its own and types for it. Unix only.

    pty_drive.py <seconds> <steps file> <program> <arguments...>

The steps file is a JSON list of `{"expect": "<text>", "send": "<keys>"}`.
When the text of a step shows on the terminal (after the text of the step
before it), its keys are typed. The program is stopped when the seconds are
over.

The result goes to stdout as one JSON object: `status` (the exit status, or
the negative number of the signal that ended the program), `output` (all
that the terminal showed), `sent` (how many steps were typed) and `timedOut`.
"""

import fcntl
import json
import os
import pty
import select
import signal
import struct
import sys
import termios
import time

ROWS, COLUMNS = 40, 120


def main():
    limit = float(sys.argv[1])
    with open(sys.argv[2], encoding="utf-8") as file:
        steps = json.load(file)
    command = sys.argv[3:]

    pid, master = pty.fork()
    if pid == 0:
        try:
            fcntl.ioctl(0, termios.TIOCSWINSZ, struct.pack("HHHH", ROWS, COLUMNS, 0, 0))
            os.execv(command[0], command)
        finally:
            os._exit(127)

    deadline = time.monotonic() + limit
    output = b""
    cursor = 0
    sent = 0
    timed_out = False
    status = None
    while True:
        while sent < len(steps):
            wanted = steps[sent]["expect"].encode("utf-8")
            at = output.find(wanted, cursor)
            if at < 0:
                break
            cursor = at + len(wanted)
            os.write(master, steps[sent]["send"].encode("utf-8"))
            sent += 1
        left = deadline - time.monotonic()
        if left <= 0:
            timed_out = True
            try:
                os.killpg(pid, signal.SIGKILL)
            except OSError:
                pass
            break
        ready, _, _ = select.select([master], [], [], min(left, 0.2))
        if ready:
            try:
                chunk = os.read(master, 65536)
            except OSError:
                # Linux: the terminal has no program left.
                chunk = b""
            if not chunk:
                break
            output += chunk
        elif status is None:
            ended, code = os.waitpid(pid, os.WNOHANG)
            if ended:
                # Read what is left, then stop.
                status = code
                deadline = min(deadline, time.monotonic() + 0.5)
        else:
            break

    if status is None:
        _, status = os.waitpid(pid, 0)
    if os.WIFEXITED(status):
        code = os.WEXITSTATUS(status)
    else:
        code = -os.WTERMSIG(status)
    json.dump(
        {
            "status": code,
            "output": output.decode("utf-8", "replace"),
            "sent": sent,
            "timedOut": timed_out,
        },
        sys.stdout,
    )


if __name__ == "__main__":
    main()
