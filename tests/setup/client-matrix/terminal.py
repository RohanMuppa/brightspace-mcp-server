"""Run the built setup program on a real PTY, answering only visible prompts."""
import errno
import json
import os
import pty
import select
import signal
import sys
import time

script = json.load(sys.stdin)
prompts = [(prompt.encode(), reply.encode()) for prompt, reply in script["prompts"]]
redirect = script.get("redirectStdout", False)

# forkpty attaches all three streams. Restore only stdout to the caller's pipe.
if redirect:
    stdout_pipe = os.dup(1)
pid, master = pty.fork()
if pid == 0:
    if redirect:
        os.dup2(stdout_pipe, 1)
    os.execv(sys.argv[1], sys.argv[1:])

if redirect:
    os.close(stdout_pipe)
transcript = sys.stderr.buffer if redirect else sys.stdout.buffer
deadline = time.monotonic() + 8
pending = b""
try:
    while True:
        remaining = deadline - time.monotonic()
        if remaining <= 0 or not select.select([master], [], [], remaining)[0]:
            raise TimeoutError("setup stopped responding")
        try:
            chunk = os.read(master, 8192)
        except OSError as error:
            if error.errno == errno.EIO:
                break
            raise
        if not chunk:
            break
        transcript.write(chunk)
        transcript.flush()
        pending += chunk
        if prompts and prompts[0][0] in pending:
            _, reply = prompts.pop(0)
            pending = b""
            os.write(master, reply)
except BaseException:
    os.killpg(pid, signal.SIGKILL)
    raise
finally:
    os.close(master)
    _, status = os.waitpid(pid, 0)
if prompts:
    sys.exit(f"setup exited before asking {prompts[0][0].decode()!r}")
sys.exit(os.waitstatus_to_exitcode(status))
