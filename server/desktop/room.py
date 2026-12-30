"""Windows-only Release room. Scope the console and lifetime to this launcher."""
import ctypes as ct
from ctypes import wintypes as win
import os
from pathlib import Path
import subprocess
import sys
import threading


kernel = ct.WinDLL("kernel32", use_last_error=True)


def check(ok):
    if not ok:
        raise ct.WinError(ct.get_last_error())


def own_job():
    # Windows x64 JOBOBJECT_EXTENDED_LIMIT_INFORMATION. The only handle stays
    # in this process. Even a killed supervisor cannot leave its room behind.
    class Basic(ct.Structure):
        _fields_ = [("times", ct.c_longlong * 2), ("flags", win.DWORD),
                    ("working_set", ct.c_size_t * 2), ("count", win.DWORD),
                    ("affinity", ct.c_size_t), ("priority", win.DWORD * 2)]

    class Limits(ct.Structure):
        _fields_ = [("basic", Basic), ("io", ct.c_ulonglong * 6),
                    ("memory", ct.c_size_t * 4)]

    kernel.CreateJobObjectW.restype = win.HANDLE
    job = win.HANDLE(kernel.CreateJobObjectW(None, None))
    check(job)
    limits = Limits()
    limits.basic.flags = 0x2000  # JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE
    check(kernel.SetInformationJobObject(job, 9, ct.byref(limits), ct.sizeof(limits)))
    check(kernel.AssignProcessToJobObject(job, win.HANDLE(-1)))


def interrupt(pid):
    # Match the S6 guard. Never broadcast to a console with a third process.
    kernel.FreeConsole()
    check(kernel.AttachConsole(pid))
    try:
        ids = (win.DWORD * 3)()
        if kernel.GetConsoleProcessList(ids, 3) != 2 or set(ids[:2]) != {pid, os.getpid()}:
            raise OSError("unexpected console")
        check(kernel.SetConsoleCtrlHandler(None, True))
        check(kernel.GenerateConsoleCtrlEvent(0, 0))
    finally:
        kernel.FreeConsole()


def run():
    own_job()
    info = subprocess.STARTUPINFO()
    info.dwFlags |= subprocess.STARTF_USESHOWWINDOW
    info.wShowWindow = subprocess.SW_HIDE
    binary = Path(__file__).resolve().parents[2] / "target/release/sgl-room.exe"
    args = [str(binary)]
    if len(sys.argv) > 1:
        if sys.argv[1:] not in (["trusted"], ["untrusted"]):
            raise ValueError("unsupported test fixture")
        args.extend(["--certs", "local-data/certs/quic-s2-v2/" + sys.argv[1]])
    with subprocess.Popen(args, creationflags=subprocess.CREATE_NEW_CONSOLE,
                          startupinfo=info, stdin=subprocess.DEVNULL,
                          stdout=sys.stdout, stderr=subprocess.DEVNULL) as room:
        def stop():
            # EOF includes a launcher crash. Only act on the held child handle.
            os.read(sys.stdin.fileno(), 1)
            if room.poll() is None:
                try:
                    interrupt(room.pid)
                    room.wait(timeout=6)
                except (OSError, subprocess.TimeoutExpired):
                    if room.poll() is None:
                        room.kill()

        threading.Thread(target=stop, daemon=True).start()
        return room.wait()


if __name__ == "__main__":
    sys.exit(run())
