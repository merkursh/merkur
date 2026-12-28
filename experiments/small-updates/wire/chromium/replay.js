// replay.js PROBE PLAN: count the UDP packets a real Chromium and the edge's transport exchange
// while both ends send the messages PLAN holds, each at its time. DELAY is one way, in ms.
const dgram = require('node:dgram');
const fs = require('node:fs');
const http = require('node:http');
const { spawn } = require('node:child_process');
const { chromium } = require('playwright');

const [, , probe, planPath] = process.argv;
const delay = Number(process.env.DELAY ?? 18.5);
const plan = JSON.parse(fs.readFileSync(planPath, 'utf8'));
const port = 20000 + Math.floor(Math.random() * 10000);
const [behind, web] = [port + 1, port + 2];
/** An acknowledgement alone: a header, an ACK frame and a tag. */
const BARE_BYTES = 45;

let counting = false;
const total = () => ({ packets: 0, udp: 0, bare: 0 });
const counted = { down: total(), up: total() };
function count(way, bytes) {
  if (!counting) return;
  way.packets += 1;
  way.udp += bytes;
  if (bytes <= BARE_BYTES) way.bare += 1;
}

const front = dgram.createSocket('udp4');
const backs = new Map();
function backOf(remote) {
  const known = backs.get(remote.port);
  if (known) return known;
  const back = dgram.createSocket('udp4');
  backs.set(remote.port, back);
  back.on('message', (packet) => {
    count(counted.down, packet.length);
    setTimeout(() => front.send(packet, remote.port, remote.address), delay);
  });
  return back;
}
front.on('message', (packet, remote) => {
  count(counted.up, packet.length);
  setTimeout(() => backOf(remote).send(packet, behind, '127.0.0.1'), delay);
});

/** Runs in the page: three connections, as a session has, playing the page's half of the plan. */
async function play([hash, origin, rows, end]) {
  const sleep = (ms) => new Promise((done) => setTimeout(done, ms));
  const drain = async (readable, each) => {
    const reader = readable.getReader();
    for (;;) {
      const { value, done } = await reader.read();
      if (done) return;
      each?.(value);
    }
  };
  const lanes = [];
  for (const index of [1, 2, 3]) {
    const session = new WebTransport(`${origin}/${index}`, {
      serverCertificateHashes: [{ algorithm: 'sha-256', value: new Uint8Array(hash) }],
    });
    await session.ready;
    void drain(session.datagrams.readable);
    void drain(session.incomingUnidirectionalStreams, (stream) => void drain(stream));
    lanes[index] = {
      S: (await session.createUnidirectionalStream()).getWriter(),
      D: session.datagrams.writable.getWriter(),
    };
  }
  await sleep(2500);
  await window.count(true);
  for (const lane of lanes.slice(1)) lane.S.write(new Uint8Array(1));
  const zero = performance.now();
  for (const [at, index, kind, bytes] of rows) {
    const wait = zero + at - performance.now();
    if (wait > 0) await sleep(wait);
    lanes[index][kind].write(new Uint8Array(bytes));
  }
  await sleep(zero + end - performance.now());
  await window.count(false);
}

async function main() {
  const server = spawn(probe, [String(behind), planPath], {
    stdio: ['ignore', 'pipe', 'inherit'],
  });
  const hash = await new Promise((done) => {
    server.stdout.once('data', (line) => done(JSON.parse(String(line))));
  });
  const browser = await chromium.launch();
  const page = await browser.newPage();
  await page.exposeFunction('count', (on) => {
    counting = on;
  });
  await page.goto(`http://127.0.0.1:${web}/`);
  await page.evaluate(play, [hash, `https://127.0.0.1:${port}`, plan.page, plan.end]);
  for (const way of Object.values(counted)) way.ip = way.udp + 28 * way.packets;
  process.stdout.write(`${JSON.stringify(counted)}\n`);
  await browser.close();
  server.kill();
  process.exit(0);
}

http
  .createServer((_, response) => {
    response.setHeader('content-type', 'text/html');
    response.end('<!doctype html>');
  })
  .listen(web, '127.0.0.1');
front.bind(port, '127.0.0.1', () => void main());
