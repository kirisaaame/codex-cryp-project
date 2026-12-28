import { uuid } from './evidence/records.mjs';

// One gate per child stdout pipe. Room initialization is not a UDP binding.
// The ordinary room path is for the integration test only, never a fallback.
export function startup({ config, page, udp, seen = new Set() }) {
  let port, instance, failure, complete = false;
  function fail(reason = 'Rust 启动配置不匹配。') {
    failure ??= new Error(reason);
    throw failure;
  }
  function observe(line) {
    if (failure) throw failure;
    const event = /^event=(\w+)/.exec(line)?.[1];
    if (event === 'startup_error' || event === 'stopped') {
      const reason = /^event=startup_error reason=(port_in_use|certificate_io|io_error|invalid_pem|key_mismatch)$/.exec(line)?.[1];
      fail('Rust 启动失败 · ' + (reason ?? 'unknown'));
    }
    if (event === 'isolation' || event === 'room_listen') {
      const prefix = config
        ? 'event=isolation run_id=' + config.run_id + ' scenario=' + config.scenario +
          ' fixture=' + config.fixture + ' page_port=' + page + ' udp_port='
        : 'event=room_listen port=';
      const bound = Number(line.slice(prefix.length));
      if (port || line !== prefix + bound || !Number.isInteger(bound) || bound < 1 ||
          bound > 65535 || bound === 443 || (udp && udp !== bound)) fail();
      port = bound;
    }
    if (event === 'instance') {
      const id = /^event=instance server_instance_id=(\S+)$/.exec(line)?.[1];
      if (!port || instance || !uuid(id) || seen.has(id)) fail();
      seen.add(id);
      instance = id;
    }
    if (event === 'ready') {
      if (!instance || complete || line !== 'event=ready url=https://localhost:' + port + '/game') fail();
      complete = true;
      return port;
    }
  }
  function confirm(child) {
    if (failure || !complete || child.exitCode !== null || child.signalCode !== null || child.stdout.readableEnded) fail();
    return instance;
  }
  return { observe, confirm };
}
