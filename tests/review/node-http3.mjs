// Optional transport comparison. Run from a separate npm directory with the reviewed B checkout.
// Never falls back to HTTP/2 or WS. Only per-port UDP traffic totals are available here.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { Http3Server } from '@fails-components/webtransport';

assert.ok(process.argv[2], 'Pass the path to the reviewed dev_B checkout.');
const repo = pathToFileURL(resolve(process.argv[2]) + '/');
const fromB = file => import(new URL(file, repo));
const { serve, origin, labCerts } = await fromB('prototypes/quic-echo/serve.mjs');
const { withFirefox } = await fromB('prototypes/quic-echo/firefox.mjs');
const { encodeFrame, createDecoder } = await fromB('web/transport/frame.mjs');
const { GameService } = await fromB('server/room/game.mjs');
const servers = [], runs = [], errors = [];
const fixtures = { trusted: 4433, untrusted: 4434, hostname: 4435 };
function guard(ms, label) {
  return new Promise((_, reject) => setTimeout(() => reject(Error(label)), ms).unref());
}
async function accept(session, stats) {
  await session.ready;
  stats.sessions++;
  const streams = session.incomingBidirectionalStreams.getReader();
  const { value: stream } = await Promise.race([streams.read(), guard(5000, 'stream deadline')]);
  if (!stream) return;
  const writer = stream.writable.getWriter();
  const reader = stream.readable.getReader();
  const first = await Promise.race([reader.read(), guard(5000, 'first message deadline')]);
  if (first.done) return;
  if (first.value.length === 4 && first.value[0] === 7) {
    await writer.write(first.value);
    await writer.close();
    return;
  }
  const game = new GameService();
  const replies = [];
  const client = game.register(m => replies.push(encodeFrame(JSON.stringify(m))));
  const decoder = createDecoder(text => game.receive(client, text), () => session.close());
  try {
    let block = first;
    while (!block.done) {
      decoder.push(block.value);
      while (replies.length) await writer.write(replies.shift());
      block = await reader.read();
    }
    decoder.end();
    await writer.close();
  } finally { decoder.close(); game.close(); }
}
async function listen(kind, port, host) {
  const pem = name => readFileSync(new URL('../' + kind + '/' + name + '.pem', labCerts), 'utf8');
  const endpoint = new Http3Server({
    host, port, secret: randomBytes(32).toString('hex'), cert: pem('server'), privKey: pem('server-key'),
  });
  const queue = endpoint.sessionStream('/game').getReader();
  endpoint.setRequestCallback(async ({ header }) => ({
    status: header.origin === origin && header[':path'] === '/game' ? 200 : 403, path: '/game',
  }));
  endpoint.startServer();
  servers.push(endpoint);
  await Promise.race([endpoint.ready, guard(5000,'UDP bind ' + host)]);
  const udp = endpoint.transportInt.socket.socketInt;
  const stats = { kind, host, port, rx: 0, tx: 0, sessions: 0 };
  runs.push(stats);
  udp.on('message', msg => { stats.rx += msg.length; });
  const send = udp.send.bind(udp);
  udp.send = (data, offset, length, ...args) => { stats.tx += length; return send(data,offset,length,...args); };
  (async () => {
    for (;;) {
      const next = await queue.read();
      if (next.done) break;
      const session = next.value;
      Promise.race([accept(session, stats), guard(10000, 'session deadline')]).catch(error => {
        errors.push(error.message);
        session.close();
      });
    }
  })().catch(e => errors.push(e.message));
}
async function check(page, port, mode) {
  return page.evaluate(async ({ port, mode }) => {
    const session = new WebTransport('https://localhost:' + port + '/game', { allowPooling: false, requireUnreliable: true });
    const state = [];
    session.closed.catch(() => {});
    async function exchange() {
      await session.ready;
      state.push('ready');
      if (mode === 'deny') return 'unexpected';
      const stream = await session.createBidirectionalStream();
      const w = stream.writable.getWriter(), r = stream.readable.getReader();
      if (mode === 'echo') {
        await w.write(Uint8Array.of(7, 0, 0, 21));
        await w.close();
        const bytes = [];
        while(bytes.length < 4) { const {value,done} = await r.read(); if(done) break; bytes.push(...value); }
        return bytes;
      }
      const { encodeFrame, createDecoder } = await import('/transport/frame.mjs');
      const replies = [];
      const decoder = createDecoder(text => replies.push(JSON.parse(text)), () => session.close());
      const receive = async count => { while(replies.length < count) { const b=await r.read(); if(b.done) throw Error('eof'); decoder.push(b.value); } };
      const req = { protocol_version:1, command_id: crypto.randomUUID(), type:'Hello', payload:{client_version:'probe'}, server_instance_id:null, room_id:null, battle_id:null, round:null };
      const bytes = encodeFrame(JSON.stringify(req));
      await w.write(bytes.slice(0,2)); await w.write(bytes.slice(2)); await receive(1);
      req.server_instance_id = replies[0].server_instance_id;
      req.type = 'JoinRoom';
      req.payload = {mode:'create', target_room_id:null, display_name:'星河', experiment_run_id:null};
      const join = encodeFrame(JSON.stringify({...req,command_id:crypto.randomUUID()}));
      const wrong = encodeFrame(JSON.stringify({...req,command_id:crypto.randomUUID(),extra:7}));
      await w.write(new Uint8Array([...wrong,...join])); await w.close(); await receive(3);
      decoder.close();
      return replies.map(m=>[m.message_seq,m.payload.code ?? m.type]);
    }
    let timer;
    try {return {state, result:await Promise.race([exchange(),new Promise(resolve=>{timer=setTimeout(()=>resolve('timeout'),7500)})])};}
    catch(e) {return {state,result:e.name, reason:e.message};}
    finally {clearTimeout(timer);session.close();}
  },{port,mode});
}
let stop;
try {
  stop=await serve({lab:true});
  for (const [kind, port] of Object.entries(fixtures)) for(const ip of ['127.0.0.1','::1']) await listen(kind,port,ip);
  await withFirefox(async browser => {
    const page=await browser.newPage();
    const ws=[];
    page.on('websocket',socket=>ws.push(socket.url()));
    const response=await page.goto(origin,{timeout:11000});
    console.log('browser',browser.version(),response.status());
    for (const [kind,port] of Object.entries(fixtures)) {
      const r=await check(page,port,kind==='trusted'?'echo':'deny');
      console.log(kind,r);
      if(kind==='trusted') assert.deepEqual(r.result,[7,0,0,21]);
      else {assert.deepEqual(r.state,[]); assert.equal(r.result,'WebTransportError');}
    }
    assert.equal((await page.reload()).status(), 200);
    const frames=await check(page,4433,'frames');
    console.log('frames',frames);
    assert.deepEqual(frames.result,[[1,'HelloAck'],[2,'UNKNOWN_FIELD'],[3,'JoinRoomResult']]);
    assert.deepEqual(ws,[]);
    for (const kind of Object.keys(fixtures)) {
      const flow=runs.filter(r=>r.kind===kind);
      assert.ok(flow.some(r=>r.rx>0 && r.tx>0));
      assert.equal(flow.reduce((n,r)=>n+r.sessions,0),kind==='trusted'?2:0);
    }
    assert.deepEqual(errors,[]);
    console.log('Checked browser echo, negative certificate controls, UDP traffic and split/coalesced frames.');
  },{dir:labCerts});
} finally {
  console.log(JSON.stringify({runs,errors}));
  for(const endpoint of servers)endpoint.stopServer();
  await stop?.();
}
