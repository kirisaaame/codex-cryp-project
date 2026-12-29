"""Run the supervisor against a fake Windows console and a fake owned room."""
import contextlib
import io
import os
import runpy
import threading
from unittest.mock import MagicMock, patch


def simulate(failure):
    kernel = MagicMock()
    room = MagicMock()
    room.__enter__.return_value = room
    room.pid = 12345
    room.poll.return_value = None
    room.stdout = io.BytesIO()
    room.stderr = io.BytesIO(b"room_phase=signal_ready 1\n")
    killed = threading.Event()
    room.kill.side_effect = killed.set

    def wait():
        assert killed.wait(2)
        return 1

    def members(ids, capacity):
        assert capacity == 3
        ids[0] = room.pid
        ids[1] = 0 if failure == "wrong_pid" else os.getpid()
        return {"list": 0, "extra": 3}.get(failure, 2)

    room.wait.side_effect = wait
    kernel.AttachConsole.return_value = failure != "attach"
    kernel.GetConsoleProcessList.side_effect = members
    kernel.SetConsoleCtrlHandler.return_value = failure != "handler"
    kernel.GenerateConsoleCtrlEvent.return_value = False
    out, err = io.StringIO(), io.StringIO()
    with (patch.dict(os.environ, SGL_QUIC_ISOLATION="test"),
          patch("ctypes.WinDLL", return_value=kernel),
          patch("subprocess.Popen", return_value=room),
          patch("os.read", side_effect=[b"1", b""]),
          contextlib.redirect_stdout(out), contextlib.redirect_stderr(err)):
        try:
            runpy.run_path("tests/s6/ctrl_c.py")
        except SystemExit as error:
            assert error.code == 1
    kernel.AttachConsole.assert_called_once_with(room.pid)
    assert kernel.FreeConsole.call_count == (1 if failure == "attach" else 2)
    if failure == "send":
        kernel.GenerateConsoleCtrlEvent.assert_called_once_with(0, 0)
    else:
        kernel.GenerateConsoleCtrlEvent.assert_not_called()
    room.kill.assert_called_once_with()
    assert out.getvalue().splitlines() == ["room_pid=12345", "event=forced"]
    assert "supervisor=sent_interrupt" not in err.getvalue()
    line, = [s for s in err.getvalue().splitlines() if s.startswith("supervisor=interrupt_failed ")]
    print(line)


for step in ["attach", "list", "wrong_pid", "extra", "handler", "send"]:
    simulate(step)
