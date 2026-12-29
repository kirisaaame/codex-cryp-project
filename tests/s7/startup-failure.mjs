import { check, released } from './check.mjs';

// A supervisor can time out before producing any stdout. An error from a
// different stage or an arbitrary substring is not an instance identity.
export function failureAlias(error, current) {
  const alias = error?.alias ?? /^(?:隔离启动超时|隔离启动或运行失败) (B17-[a-f0-9]{20})$/.exec(error?.message)?.[1];
  const valid = value => typeof value === 'string' && /^B17-[a-f0-9]{20}$/.test(value);
  if (valid(alias)) return alias;
  if (error?.code === 'ROOM_READY_TIMEOUT') return 'unknown';
  return valid(current) ? current : 'unknown';
}

// Only an observed, typed startup error can pass the negative fixture test.
export async function expectStartupFailure(probe, reason, observation, lifecycle) {
  let failure;
  try {
    await probe.start('normal');
  } catch (error) {
    if (error.code === 'ROOM_READY_TIMEOUT') throw error;
    failure = error;
  } finally {
    await probe.stop();
  }
  const { alias, lines } = observation;
  if (!failure || !alias || failureAlias(failure) !== alias) {
    throw failure ?? new Error('S7: unexpected room startup');
  }
  const result = await lifecycle(alias);
  check(result.alias === alias && result.readiness.outcome === 'failed' && result.readiness.last === reason &&
    result.exit === 1 && !result.published && !result.forced && !result.stopped && lines.length === 4 &&
    lines.at(-1) === 'event=startup_error reason=' + reason, 'startup class');
  await released(result);
  return alias;
}
