"""Send a real CTRL_C_EVENT only to a dedicated hidden sgl-room console."""
import ctypes
import os
import signal
import subprocess
import sys
import threading

windows = os.name == "nt"
if windows:
    kernel = ctypes.WinDLL("kernel32", use_last_error=True)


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
with subprocess.Popen(
    [os.path.abspath(binary), *sys.argv[1:]], **options,
    stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
) as room:
    print("room_pid=" + str(room.pid), flush=True)

    def watch():
        # Also clean up if the parent disappears.
        os.read(sys.stdin.fileno(), 1)
        if room.poll() is None:
            try:
                interrupt(room.pid)
                print("supervisor=sent_interrupt", file=sys.stderr, flush=True)
                room.wait(timeout=6)
            except (OSError, RuntimeError, subprocess.TimeoutExpired) as error:
                reason = "stop_timeout" if isinstance(error, subprocess.TimeoutExpired) else "interrupt_failed"
                print("supervisor=" + reason, file=sys.stderr, flush=True)
                print("event=forced", flush=True)
                room.kill()

    threading.Thread(target=watch, daemon=True).start()
    for line in room.stdout:
        sys.stdout.buffer.write(line)
        sys.stdout.buffer.flush()
    code = room.wait()
    print("supervisor=child_exit", file=sys.stderr, flush=True)
    sys.exit(code)
