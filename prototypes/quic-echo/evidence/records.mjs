// Only scalar values of the declared type may cross either boundary
// (process output -> recorder, saved records -> portable export).
const oneOf = (...values) => v => values.includes(v);
const matches = pattern => v => typeof v === 'string' && pattern.test(v);
export const uuid = matches(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
const count = v => Number.isSafeInteger(v) && v >= 0;
const positive = v => count(v) && v > 0;
const port = v => positive(v) && v <= 65535;
const flag = v => typeof v === 'boolean';
const command = v => uuid(v) || v === null;
const version = matches(/^\d+\.\d+\.\d+(?:\.\d+)?$/);
const hash = matches(/^[a-f0-9]{64}$/);
const tls = { tls: oneOf('1.3'), suite: oneOf('TLS_AES_256_GCM_SHA384'), group: oneOf('X25519') };
const code = oneOf('HelloAck', 'UNSUPPORTED_VERSION', 'UNKNOWN_FIELD', 'MALFORMED_MESSAGE',
  'UNEXPECTED_MESSAGE', 'HELLO_REQUIRED', 'INSTANCE_MISMATCH', 'EXPERIMENT_MISMATCH',
  'RATE_LIMITED', 'NOT_JOINED', 'SERVER_BUSY', 'JoinRoomResult', 'LeaveRoomResult',
  'CommandResult', 'StateUpdate', 'RoomClosed', 'ControlResult', 'CertificateResult');
const session = { session: positive };
const connection = { connection_id: uuid };
const request = { ...connection, command_id: command };
const observations = {
  isolation: {}, instance: { server_instance_id: uuid }, policy: { ...tls, early_data: oneOf(0) },
  ready: {}, stopped: {},
  startup_error: { reason: oneOf('port_in_use', 'io_error', 'certificate_io', 'key_mismatch', 'invalid_pem', 'undetermined') },
  incoming: { ...session, port }, server_hello: { ...tls, selected_psk: flag },
  accepted: { ...session, alpn: oneOf('h3') }, stream: { ...session, ...connection, early: oneOf(false) },
  decode: { ...request, result: v => v === 'passed' || code(v) }, handled: request,
  queued: { ...session, command_id: command, code, fatal: flag },
  written: session, write_timeout: session, fin: { ...session, write_seq: count },
  drained: { elapsed_ms: count, cancelled: count }, endpoint_idle: { elapsed_ms: count, timeout: flag },
  disconnected: connection, error: session, timeout: session, closed: session,
  rejected: { ...session, field: oneOf('origin', 'path', 'authority', 'uni', 'datagram', 'second_bi') },
  frame_error: { ...session, kind: oneOf('InvalidData', 'UnexpectedEof', 'TimedOut', 'BrokenPipe', 'Other') },
  udp: { ...session, port, rx: positive, tx: positive, rx_bytes: positive, tx_bytes: positive },
  unrecognized: {},
};
const lifecycle = {
  preparing: {}, https: { tcpPort: port },
  running: { tcpPort: port, udpPort: port, pid: positive, fingerprint: matches(/^(?:[0-9A-F]{2}:){31}[0-9A-F]{2}$/) },
  closed: { expected: flag, forced: flag, stopped: flag, code: v => v === null || count(v) },
  aborted: {}, failed: {},
};

function pick(input, shape) {
  const result = {};
  for (const [key, validate] of Object.entries(shape)) {
    const value = input[key];
    if (!validate(value)) throw new Error('Invalid evidence field: ' + key);
    result[key] = value;
  }
  return result;
}

function observation(input) {
  const name = input.observation;
  if (typeof name !== 'string' || !Object.hasOwn(observations, name)) throw new Error('Unknown observation');
  let shape = observations[name];
  if (['queued', 'written', 'write_timeout'].includes(name)) {
    // Old B-08 archives called the writer's ordinal message_seq. Preserve their byte projection.
    const field = Object.hasOwn(input, 'write_seq') ? 'write_seq' : 'message_seq';
    shape = { ...session, [field]: positive, ...shape };
  }
  if (name === 'disconnected' && Object.hasOwn(input, 'session')) shape = session;
  return { observation: name, ...pick(input, shape) };
}

export function parseObservation(line) {
  const data = Object.create(null);
  for (const part of line.split(' ')) {
    const [key, value] = part.split('=');
    if (Object.hasOwn(data, key)) return { observation: 'unrecognized' };
    data[key] = /^\d+$/.test(value) ? Number(value) : value === 'true' ? true : value === 'false' ? false : value;
  }
  data.observation = data.event;
  data.write_seq = data.seq;
  if (data.event === 'queued') data.command_id = data.id;
  if (data.command_id === 'null') data.command_id = null;
  try { return observation(data); }
  catch { return { observation: 'unrecognized' }; }
}

export function projectRecord(input) {
  const header = pick(input, {
    run_id: uuid, at: matches(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/), elapsed_us: count,
  });
  const { event } = input;
  if (event === 'rust') return { ...header, event, ...pick(input, { pid: positive }), ...observation(input) };
  if (typeof event !== 'string' || !Object.hasOwn(lifecycle, event)) throw new Error('Unknown launcher event');
  return { ...header, event, ...pick(input, lifecycle[event]) };
}

export function projectEnvironment(input) {
  return pick(input, {
    run_id: uuid, scenario: oneOf('normal', 'duplicate_request', 'forged_value', 'cert_untrusted', 'cert_hostname'),
    fixture: oneOf('trusted', 'untrusted', 'hostname'), launcher_pid: positive,
    platform: oneOf('win32', 'linux', 'darwin', 'freebsd'), arch: oneOf('x64', 'arm64', 'ia32', 'arm'),
    node: version, firefox: v => v === null || version(v), playwright: version,
    protocol: oneOf(1), ruleset: oneOf('coop-demo-v1'), provider: oneOf('ring'),
    cargo_lock_sha256: hash, npm_lock_sha256: hash, source_sha256: hash,
  });
}
