const phases = new Set([
  'entered', 'signal_ready', 'runtime_build_start', 'runtime_ready',
  'config_start', 'fixture_start', 'fixture_read', 'config_ready', 'bind_start',
  'isolation_start', 'cert_load_start', 'key_load_start', 'isolation_ready',
  'v4_config_start', 'v4_bind_start', 'v4_bound', 'v6_config_start', 'v6_bind_start', 'v6_bound',
  'bound', 'startup_stopping', 'interrupted', 'signal_closed',
]);

// Record late observations for diagnosis without granting a second launch.
// Node offsets include pipe delivery. Python and Rust durations are local.
export function supervisorReader(report, mark, elapsed, permit, received = () => {}) {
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
    // An ephemeral IPv4 socket can exist even if IPv6 never binds. Record
    // it for release checks only. Endpoint publication still requires stdout.
    const socket = /^room_udp_port=([1-9]\d{0,4})$/.exec(line);
    if (socket && +socket[1] <= 65535 && report.boundUdpPort === undefined) {
      report.boundUdpPort = Number(socket[1]);
      return;
    }
    // Only fixed names and bounded relative offsets. Late diagnostics cannot
    // advance readiness or grant another permit.
    const point = /^supervisor=clock (popen_start|popen_return|rust_before|rust_after|entry_read|stdout_read|prepare_start|prepared|ready_before|ready_after|ready_read|ready_forwarded) (\d{1,9})$/.exec(line);
    if (point) {
      report.startup_ms ??= {};
      if (report.startup_ms[point[1]] === undefined) report.startup_ms[point[1]] = Number(point[2]);
      else report.supervisorError = true;
      return;
    }
    const phase = /^room_phase=([a-z0-9_]+) (\d{1,9})$/.exec(line);
    if (phase && phases.has(phase[1]) && report.room_ms?.[phase[1]] === undefined) {
      if (phase[1] === 'entered') received('entry_received');
      report.room_ms ??= {};
      report.room_ms[phase[1]] = Number(phase[2]);
      mark(phase[1] === 'entered' ? 'room_entered' : phase[1]);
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
