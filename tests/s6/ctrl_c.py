"""Send a real CTRL_C_EVENT only to a dedicated hidden sgl-room console."""
import time

entered = time.monotonic_ns()
import os
import sys

isolated = "SGL_QUIC_ISOLATION" in os.environ
if isolated:
    # Separate interpreter/script startup from the remaining imports. No
    # permit or process creation until the later prepared handshake.
    print("supervisor=entered", file=sys.stderr, flush=True)

import ctypes
import re
import signal
import subprocess
import threading

windows = os.name == "nt"
diagnostic_lock = threading.Lock()
if windows:
    kernel = ctypes.WinDLL("kernel32", use_last_error=True)


def diagnostic(line):
    # The phase reader, interrupt watcher and stdout relay share one pipe.
    with diagnostic_lock:
        print(line, file=sys.stderr, flush=True)


class InterruptFailure(RuntimeError):
    """Only fixed codes may cross the diagnostic pipe."""


def interrupt(pid):
    if not windows:
        os.kill(pid, signal.SIGINT)
        return
    kernel.FreeConsole()
    if not kernel.AttachConsole(pid):
        raise InterruptFailure("console_attach_failed")
    try:
        ids = (ctypes.c_ulong * 3)()
        count = kernel.GetConsoleProcessList(ids, 3)
        if not count:
            raise InterruptFailure("console_list_failed")
        if count != 2 or set(ids[:2]) != {pid, os.getpid()}:
            raise InterruptFailure("console_members_mismatch")
        if not kernel.SetConsoleCtrlHandler(None, True):
            raise InterruptFailure("console_handler_failed")
        if not kernel.GenerateConsoleCtrlEvent(0, 0):
            raise InterruptFailure("signal_send_failed")
    finally:
        kernel.FreeConsole()


options = dict(start_new_session=True)
if windows:
    info = subprocess.STARTUPINFO()
    info.dwFlags |= subprocess.STARTF_USESHOWWINDOW
    info.wShowWindow = subprocess.SW_HIDE
    options = dict(creationflags=subprocess.CREATE_NEW_CONSOLE, startupinfo=info)
binary = "target/debug/sgl-room" + (".exe" if windows else "")
if isolated:
    # One byte authorizes Popen. If Node timed out or disappeared during
    # interpreter startup, EOF must not create a room just to kill it.
    prepared = time.monotonic_ns()
    diagnostic(f"supervisor=prepared {(prepared - entered) // 1000000}")
    if os.read(sys.stdin.fileno(), 1) != b"1":
        diagnostic("supervisor=spawn_skipped")
        sys.exit(1)
    diagnostic(f"supervisor=permit_ms {(time.monotonic_ns() - prepared) // 1000000}")
    signal_ready = threading.Event()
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
                port = re.fullmatch(rb"room_udp_port=([1-9][0-9]{0,4})\r?\n", record)
                if port and int(port[1]) <= 65535:
                    diagnostic(record.rstrip().decode("ascii"))
                    continue
                phase = re.fullmatch(
                    rb"room_phase=(entered|signal_ready|runtime_build_start|runtime_ready|"
                    rb"config_start|fixture_start|fixture_read|config_ready|bind_start|"
                    rb"isolation_start|cert_load_start|key_load_start|isolation_ready|"
                    rb"v4_config_start|v4_bind_start|v4_bound|v6_config_start|v6_bind_start|v6_bound|"
                    rb"bound|startup_stopping|interrupted|signal_closed) [0-9]{1,9}\r?\n", record)
                if not phase:
                    continue
                # Local offsets from Popen return include pipe delivery and
                # reader scheduling. Never subtract a Rust or Node timestamp.
                elapsed = (time.monotonic_ns() - spawned) // 1000000
                if phase[1] == b"entered":
                    diagnostic(f"supervisor=room_entry_ms {elapsed}")
                if phase[1] == b"signal_ready":
                    diagnostic(f"supervisor=signal_ms {elapsed}")
                diagnostic(record.rstrip().decode("ascii"))
                if phase[1] == b"signal_ready":
                    signal_ready.set()

        reader = threading.Thread(target=phases)
        reader.start()
    print("room_pid=" + str(room.pid), flush=True)

    def watch():
        # Also clean up if the parent disappears.
        os.read(sys.stdin.fileno(), 1)
        budget = 3 if isolated else 6
        deadline = time.monotonic() + budget
        if room.poll() is None:
            try:
                # A PID is not proof that the child handles Ctrl+C. Never
                # signal an unconfirmed console. Registration and draining
                # share one deadline; neither phase restarts the clock.
                if isolated and windows and not signal_ready.is_set():
                    diagnostic("supervisor=waiting_signal")
                    if not signal_ready.wait(max(0, deadline - time.monotonic())):
                        diagnostic("supervisor=signal_unconfirmed")
                        raise subprocess.TimeoutExpired(binary, budget)
                    if room.poll() is not None:
                        return
                if time.monotonic() >= deadline:
                    raise subprocess.TimeoutExpired(binary, budget)
                interrupt(room.pid)
                diagnostic("supervisor=sent_interrupt")
                room.wait(timeout=max(0, deadline - time.monotonic()))
                return
            except subprocess.TimeoutExpired:
                diagnostic("supervisor=stop_timeout")
            except (OSError, InterruptFailure) as error:
                code = str(error) if isinstance(error, InterruptFailure) else "signal_os_error"
                diagnostic("supervisor=interrupt_failed " + code)
            if room.poll() is None:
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
