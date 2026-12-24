export const ports = { trusted: 4433, untrusted: 4434, hostname: 4435, expired: 4436, future: 4437 };
export const verifyCodes = { trusted: 0, untrusted: 20, hostname: 62, expired: 10, future: 9, mismatch: 0 };
export const startupErrors = { corrupt: 'invalid_pem', mismatch: 'key_mismatch' };
export const negotiated = 'event=server_hello tls=1.3 suite=TLS_AES_256_GCM_SHA384 group=X25519 selected_psk=';

export function startupReason(kind, exitCode, lines) {
  const expected = startupErrors[kind];
  return expected && exitCode === 1 && lines.length === 1 && lines[0] === 'event=startup_error reason=' + expected
    ? expected : 'undetermined';
}

export function countMessages(lines) {
  const count = event => lines.filter(line => line.includes(' event=' + event + ' ')).length;
  return { accepted: count('accepted'), streams: count('stream'), processed: count('received'), sent: count('sent') };
}

// Firefox does not identify the certificate defect. Only correlate one fresh
// handshake in an isolated process with a separately verified leaf fixture.
export function classifyFailure(kind, { stages, outcome }, lines, code) {
  if (outcome === 'timeout' || lines.some(line => line.endsWith(' event=timeout'))) return 'network_timeout';
  const events = lines.filter(line => line.startsWith('session=') || line.startsWith('event=server_hello '));
  if (outcome === 'WebTransportError' && !stages.length && code > 0 && code === verifyCodes[kind]
      && events.length === 4 && events[0].startsWith('session=1 event=incoming port=' + ports[kind] + ' peer=')
      && events[1] === negotiated + 'false' && events[2] === 'session=1 event=error'
      && events[3] === 'session=1 event=closed') return 'handshake_failure';
  return 'undetermined';
}
