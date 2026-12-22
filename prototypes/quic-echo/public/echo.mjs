import { probe } from './probe.mjs';

const form = document.querySelector('form');
const input = document.querySelector('#id');
const status = document.querySelector('#status');
const rows = document.querySelector('tbody');
let active;

window.addEventListener('pagehide', () => active?.abort());
form.addEventListener('submit', async event => {
  event.preventDefault();
  if (active || !form.reportValidity()) return;
  active = new AbortController();
  const id = input.valueAsNumber;
  const started = performance.now();
  const row = rows.insertRow(0);
  if (rows.rows.length > 16) rows.deleteRow(-1);
  for (const value of [id, '—', '—', '连接中']) row.insertCell().textContent = value;
  const [, received, elapsed, result] = row.cells;
  form.querySelector('button').disabled = input.disabled = true;
  status.dataset.state = 'busy';
  try {
    const reply = await probe(id, stage => { status.textContent = stage + '…'; }, active.signal);
    received.textContent = reply;
    result.textContent = '一致';
    row.dataset.state = status.dataset.state = 'ok';
    status.textContent = '收到相同编号，已发起关闭。';
    input.value = (id + 1) >>> 0;
  } catch (error) {
    result.textContent = '失败';
    row.dataset.state = status.dataset.state = 'error';
    status.textContent = error.message;
  } finally {
    elapsed.textContent = (performance.now() - started).toFixed(1);
    form.querySelector('button').disabled = input.disabled = false;
    active = null;
  }
});
