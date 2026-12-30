"""Send a real CTRL_C_EVENT only to a dedicated hidden sgl-room console."""
import time

entered = time.perf_counter_ns()
import os
import sys

isolated = "SGL_QUIC_ISOLATION" in os.environ
ordinary_trace = not isolated and os.environ.get("SGL_S6_STARTUP_TRACE") == "1"
observed_room = isolated or ordinary_trace
if observed_room:
    # Separate interpreter/script startup from the remaining imports.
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


# Same-host offsets from Node's spawn request. Older Windows Python builds
# use a coarse system clock for time.time_ns(). Use the precise FILETIME
# variant there. Keep all deadlines and existing durations monotonic.
stamp = os.environ.get("SGL_SPAWN_MS", "") if observed_room else ""
origin = int(stamp) if re.fullmatch(r"[0-9]{13}", stamp) else None


def offset():
    if not origin:
        return None
    if windows:
        ticks = ctypes.c_ulonglong()
        kernel.GetSystemTimePreciseAsFileTime(ctypes.byref(ticks))
        now = ticks.value // 10000 - 11644473600000
    else:
        now = time.time_ns() // 1000000
    return now - origin


def point(name, value):
    if value is not None:
        diagnostic(f"supervisor=clock {name} {value}")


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
if observed_room:
    prepared = time.perf_counter_ns()
    diagnostic(f"supervisor=prepared {(prepared - entered) // 1000000}")
    signal_ready = threading.Event()
if isolated:
    # Only the isolated launcher has a one-byte permit handshake.
    if os.read(sys.stdin.fileno(), 1) != b"1":
        diagnostic("supervisor=spawn_skipped")
        sys.exit(1)
    diagnostic(f"supervisor=permit_ms {(time.perf_counter_ns() - prepared) // 1000000}")
creating = offset()
started = time.perf_counter_ns()
with subprocess.Popen(
    [os.path.abspath(binary), *sys.argv[1:]], **options,
    stdin=subprocess.DEVNULL, stdout=subprocess.PIPE,
    stderr=subprocess.PIPE if observed_room else subprocess.DEVNULL,
) as room:
    spawned = time.perf_counter_ns()
    returned = offset()
    timing = observed_room
    if timing:
        point("popen_start", creating)
        point("popen_return", returned)
        diagnostic(f"supervisor=popen_ms {(spawned - started) // 1000000}")

        def phases():
            for record in room.stderr:
                observed = time.perf_counter_ns()
                if record.startswith(b"room_phase=entered "):
                    entry_read = offset()
                write = re.fullmatch(rb"room_entry_write=(\d{1,9}) (\d{1,9})\r?\n", record)
                if write:
                    point("rust_before", int(write[1]))
                    point("rust_after", int(write[2]))
                    continue
                if ordinary_trace and record.startswith(b"room_clock="):
                    clock = re.fullmatch(
                        rb"room_clock=(prepare_start|prepared|ready_before|ready_after) (\d{1,9})\r?\n", record)
                    if clock:
                        point(clock[1].decode("ascii"), int(clock[2]))
                    continue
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
                elapsed = (observed - spawned) // 1000000
                if phase[1] == b"entered":
                    point("entry_read", entry_read)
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
                if observed_room and windows and not signal_ready.is_set():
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
        final_ready = ordinary_trace and line.startswith(b"event=ready ")
        if final_ready:
            point("ready_read", offset())
        if timing:
            first = time.perf_counter_ns()
            point("stdout_read", offset())
            diagnostic(f"supervisor=first_line_ms {(first - spawned) // 1000000}")
            timing = False
            # Older ordinary binaries have no phase pipe. Their initial
            # configuration record also follows listener registration.
            if ordinary_trace and line.startswith((b"event=room_config ", b"event=room_listen ")):
                signal_ready.set()
        sys.stdout.buffer.write(line)
        sys.stdout.buffer.flush()
        if final_ready:
            point("ready_forwarded", offset())
    code = room.wait()
    if observed_room:
        reader.join()
        diagnostic(f"supervisor=room_exit {code}")
    diagnostic("supervisor=child_exit")
    # Windows Popen returns unsigned DWORDs. Python 3.12 sys.exit expects
    # a signed C long and otherwise collapses high-bit statuses to 0xffffffff.
    sys.exit(ctypes.c_int32(code).value if windows else code)
