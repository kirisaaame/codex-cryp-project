import { uuid } from './evidence/records.mjs';

// One gate per child stdout pipe. Room initialization is not a UDP binding.
// The ordinary room path is for the integration test only, never a fallback.
export function startup({ config, page, udp, seen = new Set() }) {
  let port, instance, failure, complete = false, confirmed = false;
  let roomStage = 'initial';
  const ordinary = 'scenario=normal experiment_run=none';
  function fail(reason = 'Rust 启动配置不匹配。') {
    failure ??= new Error(reason);
    throw failure;
  }

  function bind(value) {
    const bound = Number(value);
    if (port || String(bound) !== value || !Number.isInteger(bound) || bound < 1 ||
        bound > 65535 || bound === 443 || (udp && udp !== bound)) fail();
    port = bound;
  }

  function observeRoom(event, line) {
    // Older CLI versions log the actor count asynchronously, even after bind.
    // Neither legacy marker can complete a partially observed new sequence.
    if (event === 'room_listen' || line === 'event=room_ready rooms=0' ||
        line === 'event=room_ready ' + ordinary) {
      if (roomStage !== 'initial' && roomStage !== 'legacy') fail();
      roomStage = 'legacy';
      if (event === 'room_listen') bind(/^event=room_listen port=(\d+)$/.exec(line)?.[1]);
    } else if (event === 'room_config') {
      if (roomStage !== 'initial' || line !== 'event=room_config ' + ordinary + ' fixture=none') fail();
      roomStage = 'configured';
    } else if (event === 'room_init') {
      if (roomStage !== 'configured' || line !== 'event=room_init rooms=0') fail();
      roomStage = 'initialized';
    } else if (event === 'room_ready') {
      const match = /^event=room_ready port=(\d+) (.+)$/.exec(line);
      if (roomStage !== 'initialized' || match?.[2] !== ordinary) fail();
      bind(match[1]);
      roomStage = 'bound';
    }
  }

  function observe(line) {
    if (failure) throw failure;
    const event = /^event=(\w+)/.exec(line)?.[1];
    if (event === 'startup_error' || event === 'stopped') {
      const reason = /^event=startup_error reason=(port_in_use|certificate_io|io_error|invalid_pem|key_mismatch)$/.exec(line)?.[1];
      fail('Rust 启动失败 · ' + (reason ?? 'unknown'));
    }
    if (event === 'isolation') {
      if (!config) fail();
      const prefix = 'event=isolation run_id=' + config.run_id + ' scenario=' + config.scenario +
        ' fixture=' + config.fixture + ' page_port=' + page + ' udp_port=';
      if (!line.startsWith(prefix)) fail();
      bind(line.slice(prefix.length));
    } else if (!config) {
      observeRoom(event, line);
    } else if (event === 'room_listen' || line.startsWith('event=room_ready port=')) {
      // A normal room cannot attest the isolated page origin or certificate.
      fail();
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
    if (failure || !complete || confirmed || child.exitCode !== null || child.signalCode !== null ||
        child.stdout.readableEnded || child.killed) fail();
    confirmed = true;
    return instance;
  }
  return { observe, confirm };
}
