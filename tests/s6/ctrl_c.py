"""Send a real CTRL_C_EVENT only to a dedicated hidden sgl-room console."""
import ctypes
import os
import subprocess
import sys
import threading

kernel = ctypes.WinDLL("kernel32", use_last_error=True)


def interrupt(pid):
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


info = subprocess.STARTUPINFO()
info.dwFlags |= subprocess.STARTF_USESHOWWINDOW
info.wShowWindow = subprocess.SW_HIDE
with subprocess.Popen(
    [os.path.abspath("target/debug/sgl-room.exe")],
    creationflags=subprocess.CREATE_NEW_CONSOLE, startupinfo=info,
    stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
) as room:
    print("room_pid=" + str(room.pid), flush=True)

    def watch():
        # Also clean up if the parent disappears.
        sys.stdin.buffer.readline()
        if room.poll() is None:
            try:
                interrupt(room.pid)
                room.wait(timeout=6)
            except (OSError, RuntimeError, subprocess.TimeoutExpired):
                room.kill()

    threading.Thread(target=watch, daemon=True).start()
    for line in room.stdout:
        sys.stdout.buffer.write(line)
        sys.stdout.buffer.flush()
    sys.exit(room.wait())
