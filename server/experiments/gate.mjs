import { uuid } from '../../prototypes/quic-echo/evidence/records.mjs';

export const business = scenario => ['duplicate_request', 'forged_value'].includes(scenario);

// One pipe, one exact sequence. Neither room_init nor the transport binding
// alone publishes anything. C announces the actual room port after bind.
export function roomGate({ scenario, fixture, run_id }, page, fingerprint, seen) {
  const fixed = business(scenario);
  const identity = fixed ? 'scenario=' + scenario + ' experiment_run=' + run_id :
    'scenario=normal experiment_run=none';
  const prefix = 'event=isolation run_id=' + run_id + ' scenario=' + scenario +
    ' fixture=' + fixture + ' page_port=' + page + ' udp_port=';
  let pid, port, instance, step = 0, failed = false;
  function check(ok) {
    if (!ok || failed) {
      failed = true;
      throw new Error('隔离启动记录不匹配');
    }
  }
  function observe(line) {
    switch (step++) {
      case 0:
        pid = Number(/^room_pid=([1-9]\d*)$/.exec(line)?.[1]);
        check(Number.isSafeInteger(pid));
        break;
      case 1: check(line === 'event=room_config ' + identity + ' fixture=' + (fixed ? 'F-NORMAL' : 'none')); break;
      case 2: check(line === 'event=room_init rooms=' + Number(fixed)); break;
      case 3:
        port = Number(/ udp_port=(\d+) /.exec(line)?.[1]);
        check(Number.isInteger(port) && port > 0 && port <= 65535 && port !== 443 &&
          line === prefix + port + ' sha256=' + fingerprint);
        break;
      case 4: check(line === 'event=room_ready port=' + port + ' ' + identity); break;
      case 5:
        instance = /^event=instance server_instance_id=(\S+)$/.exec(line)?.[1];
        check(uuid(instance) && !seen.has(instance));
        seen.add(instance);
        break;
      case 6:
        check(line === 'event=policy tls=1.3 suite=TLS_AES_256_GCM_SHA384 group=X25519 early_data=0');
        break;
      case 7:
        check(line === 'event=ready url=https://localhost:' + port + '/game');
        return true;
      default: check(false);
    }
    return false;
  }
  function confirm(child) {
    check(step++ === 8 && child.exitCode === null && child.signalCode === null &&
      !child.stdout.readableEnded && !child.killed);
    return { pid, instance, udpPort: port };
  }
  return { observe, confirm };
}
