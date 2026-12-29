"""Send a real CTRL_C_EVENT only to a dedicated hidden sgl-room console."""
import ctypes
import os
import re
import signal
import subprocess
import sys
import threading
import time

windows = os.name == "nt"
diagnostic_lock = threading.Lock()
if windows:
    kernel = ctypes.WinDLL("kernel32", use_last_error=True)


def diagnostic(line):
    # The phase reader, interrupt watcher and stdout relay share one pipe.
    with diagnostic_lock:
        print(line, file=sys.stderr, flush=True)


def interrupt(pid):
    if not windows:
        os.kill(pid, signal.SIGINT)
        return
    kernel.FreeConsole()
    if not kernel.AttachConsole(pid):
        raise ctypes.WinError(ctypes.get_last_error())
    try:
        ids = (ctypes.c_ulong * 3)()
        if (kernel.GetConsoleProcessList(ids, 3) != 2
                or set(ids[:2]) != {pid, os.getpid()}
                or not kernel.SetConsoleCtrlHandler(None, True)
                or not kernel.GenerateConsoleCtrlEvent(0, 0)):
            raise RuntimeError("Cannot safely send Ctrl+C")
    finally:
        kernel.FreeConsole()


options = dict(start_new_session=True)
if windows:
    info = subprocess.STARTUPINFO()
    info.dwFlags |= subprocess.STARTF_USESHOWWINDOW
    info.wShowWindow = subprocess.SW_HIDE
    options = dict(creationflags=subprocess.CREATE_NEW_CONSOLE, startupinfo=info)
binary = "target/debug/sgl-room" + (".exe" if windows else "")
isolated = "SGL_QUIC_ISOLATION" in os.environ
started = time.monotonic_ns()
with subprocess.Popen(
    [os.path.abspath(binary), *sys.argv[1:]], **options,
    stdin=subprocess.DEVNULL, stdout=subprocess.PIPE,
    stderr=subprocess.PIPE if isolated else subprocess.DEVNULL,
) as room:
    spawned = time.monotonic_ns()
    timing = isolated
    if timing:
        diagnostic(f"supervisor=popen_ms {(spawned - started) // 1000000}")

        def phases():
            for record in room.stderr:
                if re.fullmatch(rb"room_phase=(entered|signal_ready|bind_start|bound|interrupted) [0-9]{1,9}\r?\n", record):
                    diagnostic(record.rstrip().decode("ascii"))

        reader = threading.Thread(target=phases)
        reader.start()
    print("room_pid=" + str(room.pid), flush=True)

    def watch():
        # Also clean up if the parent disappears.
        os.read(sys.stdin.fileno(), 1)
        if room.poll() is None:
            try:
                interrupt(room.pid)
                diagnostic("supervisor=sent_interrupt")
                room.wait(timeout=6)
            except (OSError, RuntimeError, subprocess.TimeoutExpired) as error:
                reason = "stop_timeout" if isinstance(error, subprocess.TimeoutExpired) else "interrupt_failed"
                diagnostic("supervisor=" + reason)
                print("event=forced", flush=True)
                room.kill()

    threading.Thread(target=watch, daemon=True).start()
    for line in room.stdout:
        if timing:
            diagnostic(f"supervisor=first_line_ms {(time.monotonic_ns() - spawned) // 1000000}")
            timing = False
        sys.stdout.buffer.write(line)
        sys.stdout.buffer.flush()
    code = room.wait()
    if isolated:
        reader.join()
        diagnostic(f"supervisor=room_exit {code}")
    diagnostic("supervisor=child_exit")
    # Windows Popen returns unsigned DWORDs. Python 3.12 sys.exit expects
    # a signed C long and otherwise collapses high-bit statuses to 0xffffffff.
    sys.exit(ctypes.c_int32(code).value if windows else code)
