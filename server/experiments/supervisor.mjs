// Record late observations for diagnosis without granting a second launch.
// Node offsets include pipe delivery. Python and Rust durations are local.
export function supervisorReader(report, mark, elapsed, permit) {
  const timing = report.readiness;
  return line => {
    if (line === 'supervisor=entered' && timing.supervisor_entry_ms === undefined) {
      timing.supervisor_entry_ms = elapsed();
      mark('supervisor_entered');
      return;
    }
    const prepared = /^supervisor=prepared (\d{1,9})$/.exec(line);
    if (prepared && timing.supervisor_ms === undefined) {
      timing.supervisor_ms = elapsed();
      timing.init_ms = Number(prepared[1]);
      mark('supervisor_prepared');
      permit();
      return;
    }
    const phase = /^room_phase=(entered|runtime_ready|signal_ready|bind_start|bound|interrupted|signal_closed) (\d{1,9})$/.exec(line);
    if (phase) {
      report.room_ms ??= {};
      report.room_ms[phase[1]] = Number(phase[2]);
      if (phase[1] === 'entered') mark('room_entered');
      if (phase[1] === 'signal_ready' || phase[1] === 'runtime_ready') mark(phase[1]);
      return;
    }
    const status = /^supervisor=room_exit (-?\d{1,10})$/.exec(line);
    if (status) {
      report.room_exit = Number(status[1]);
      return;
    }
    const metric = /^supervisor=(permit_ms|popen_ms|room_entry_ms|signal_ms|first_line_ms) (\d{1,9})$/.exec(line);
    if (metric) {
      timing[metric[1]] = Number(metric[2]);
      const stage = { permit_ms: 'popen_start', popen_ms: 'popen_returned', first_line_ms: 'first_line' }[metric[1]];
      if (stage) mark(stage);
      return;
    }
    const failure = /^supervisor=interrupt_failed (console_attach_failed|console_list_failed|console_members_mismatch|console_handler_failed|signal_send_failed|signal_os_error)$/.exec(line);
    if (failure) {
      report.interrupt_failure = failure[1];
      mark('interrupt_failed');
      return;
    }
    const tag = /^supervisor=(spawn_skipped|waiting_signal|signal_unconfirmed|stop_timeout|sent_interrupt|child_exit)$/.exec(line)?.[1];
    if (tag) mark(tag);
    else report.supervisorError = true;
  };
}
