import Peer from 'peerjs';
import QRCode from 'qrcode';
import { Coordinator } from '../runtime/coordinator.ts';
import { HEADER } from '../runtime/wire.ts';
import {
  width,
  height,
  tw,
  th,
  tiles,
  bytes,
  position,
  kind,
  scenes,
  valid,
  endurance,
  duration,
} from './scene.js';

const $ = (id) => document.getElementById(id);
const text = (id, value) => {
  $(id).textContent = value;
  if (id === 'status')
    $('status').toggleAttribute(
      'data-live',
      ['Connected', 'Computing', 'Hosting', 'Complete'].includes(value),
    );
};
const token = () =>
  Array.from(crypto.getRandomValues(new Uint8Array(16)), (b) => b.toString(16).padStart(2, '0')).join('');
const options = { secure: true, config: { iceServers: [{ urls: 'stun:stun.l.google.com:19302' }] } };
const channel = 'swarm-playground-v4';
const newWorker = () =>
  new Worker(new URL('./worker.js' + new URL(import.meta.url).search, import.meta.url), { type: 'module' });
const invitation = location.hash.slice(1);
const number = (n) => n.toLocaleString('en-US');

function display({ run, devices, config }, self, stale = false) {
  const timed = config.level === endurance;
  const units = run?.units ?? 0;
  const done = run?.finished && !run.stopped && !run.error;
  const ms = run?.elapsedMs ?? 0;
  const percent = timed
    ? done
      ? 100
      : Math.min(99, Math.floor((ms * 100) / duration))
    : Math.floor((units * 100) / tiles);
  $('progress').value = percent;
  text('percent', percent + '%');
  text('tileLabel', timed ? 'Tiles accepted' : 'Tiles');
  text('tiles', number(units) + (timed ? '' : ' / ' + number(tiles)));
  const spp = scenes[config.scene].levels[config.level];
  text(
    'passes',
    !timed
      ? ''
      : !run
        ? 'Runs for at least 60 seconds, then finishes the current pass.'
        : (run.finished
            ? done
              ? 'Complete'
              : 'Stopped'
            : ms >= duration
              ? 'Finishing this pass'
              : 'Sampling') +
          ' · ' +
          Math.floor(units / tiles) +
          ' full passes · ' +
          number(Math.floor(units / tiles) * spp) +
          ' SPP across the frame',
  );
  $('timing').hidden = !run;
  $('rates').replaceChildren(
    ...devices
      .filter((d) => d.online || d.units)
      .map((d) => {
        const row = document.createElement('tr');
        const values = [
          d.name,
          d.setup ?? '—',
          d.rtt == null ? '—' : Number(d.rtt).toFixed(1),
          d.units ? (d.workMs / d.units).toFixed(2) : '—',
          ms ? ((d.units * 1000) / ms).toFixed(1) : '—',
        ];
        for (const value of values) row.insertCell().textContent = String(value);
        return row;
      }),
  );
  const seconds = Math.floor((run?.elapsedMs ?? 0) / 1000);
  text('elapsed', [Math.floor(seconds / 60), seconds % 60].map((n) => String(n).padStart(2, '0')).join(':'));
  text('count', stale ? 'Last snapshot' : devices.filter((d) => d.online).length + ' online');
  $('devices').replaceChildren(
    ...devices.map((d) => {
      const row = document.createElement('tr');
      const status =
        !d.online || (stale && d.id === self)
          ? 'Offline'
          : stale
            ? 'Last seen'
            : d.workerState || (d.assigned ? 'Working' : 'Ready');
      const engine = d.gpuSamples ? (d.units > d.gpuSamples ? 'GPU + CPU' : 'WebGPU') : d.units ? 'CPU' : '—';
      for (const cell of [d.name + (d.id === self ? ' (you)' : ''), status, engine, number(d.units)]) {
        row.insertCell().textContent = cell;
      }
      return row;
    }),
  );
  if (!invitation) {
    const busy = !!run && !run.finished;
    $('start').hidden = busy;
    $('start').disabled = !devices.some((d) => d.online && !d.workerState);
    $('stop').hidden = !busy;
    text(
      'imageLabel',
      !run ? 'Preview' : run.error ? 'Failed' : run.stopped ? 'Stopped' : busy ? 'Rendering' : 'Complete',
    );
    for (const el of document.querySelectorAll('[data-scene],select')) el.disabled = busy;
    if (run?.error) text('message', run.error);
  }
}

// Only allow the bundled kernels and bounded load presets.
function executor(send, failed) {
  let worker,
    startup,
    forceCpu = false;
  function close() {
    clearTimeout(startup);
    if (!worker) return;
    worker.onmessage = worker.onerror = null;
    worker.terminate();
    worker = undefined;
  }
  function open() {
    worker = newWorker();
    const onFailure = () => {
      close();
      failed();
    };
    startup = setTimeout(onFailure, 10000);
    worker.onmessage = (e) => {
      if (e.data === 'ready') clearTimeout(startup);
      send(e.data);
    };
    worker.onerror = onFailure;
  }
  function receive(m) {
    if (m.type === 'cancel') return close();
    if (m.type === 'prepare') {
      close();
      forceCpu = m.cpuOnly;
      open();
      return;
    }
    if (m.type !== 'work') return;
    const { scene, level, cpuOnly, pass } = m.job?.params ?? {};
    if (
      !valid(scene, level) ||
      typeof cpuOnly !== 'boolean' ||
      !Number.isSafeInteger(pass) ||
      pass < 0 ||
      pass > 1_000_000 ||
      !Number.isSafeInteger(m.run) ||
      !Array.isArray(m.units) ||
      m.units.length > 16
    )
      return failed();
    if (!worker) open();
    for (const unit of m.units) {
      const { task, lease, count = 1 } = unit ?? {};
      if (
        ![task, lease, count].every(Number.isSafeInteger) ||
        task < 0 ||
        count < 1 ||
        count > 2 ||
        task + count > tiles
      )
        return failed();
      worker.postMessage({
        run: m.run,
        task,
        lease,
        count,
        scene,
        level,
        cpuOnly: cpuOnly || forceCpu,
        pass,
      });
    }
  }
  return { receive, close };
}

function host() {
  const coord = new Coordinator();
  const canvas = $('canvas'),
    ctx = canvas.getContext('2d', { alpha: false });

  let scene = new URL(location.href).searchParams.get('scene') === 'studio' ? 'studio' : 'fractal';
  let showPreview = true;
  function settings() {
    const level = Number($('load').value);
    return { scene, level, cpuOnly: scene === 'fractal' || $('engine').value === 'cpu' };
  }
  function select(next) {
    if (coord.run?.end === null) return;
    scene = next;
    const url = new URL(location.href);
    url.searchParams.set('scene', scene);
    history.replaceState(null, '', url);
    for (const b of document.querySelectorAll('[data-scene]'))
      b.setAttribute('aria-pressed', String(b.dataset.scene === scene));
    $('engineField').hidden = scene !== 'studio';
    const config = scenes[scene];
    const spp = config.levels[settings().level];
    text(
      'description',
      (scene === 'studio' && settings().cpuOnly
        ? 'Trace the same scene on CPU only to compare execution times.'
        : config.description) +
        ' 1920 × 1080 · ' +
        spp +
        (settings().level === endurance ? ' samples per pixel per pass.' : ' samples per pixel.'),
    );
    text('spec', spp + (settings().level === endurance ? ' SPP / pass' : ' SPP'));
    showPreview = true;
    const img = document.querySelector('[data-scene="' + scene + '"] img');
    const draw = () => {
      if (showPreview && next === scene) ctx.drawImage(img, 0, 0, width, height);
    };
    if (img.naturalWidth) draw();
    else img.addEventListener('load', draw, { once: true });
    refresh();
  }
  for (const b of document.querySelectorAll('[data-scene]')) b.onclick = () => select(b.dataset.scene);
  $('load').onchange = $('engine').onchange = () => select(scene);
  const registration = { kernels: [kind], threads: 1, agent: 'Browser' };
  const setup = new Map();
  // Returning work and closing a WebRTC channel are independent operations.
  const cpuFallback = new Set();
  const parked = new Set();
  function recover(p) {
    if (!p.link || parked.has(p.id)) return;
    coord.updateCompute(p, { threads: 0, kernels: [kind] });
    for (const [task, lease] of p.leases) coord.release(p, coord.run.id, task, lease.token);
    if (!cpuFallback.has(p.id)) {
      cpuFallback.add(p.id);
      p.link.send({ type: 'prepare', cpuOnly: true });
    } else {
      parked.add(p.id);
      p.link.send({ type: 'cancel' });
      if (p === me) text('message', 'Local worker stalled. Other devices can continue.');
      if (![...coord.peers.values()].some((peer) => peer.link && peer.threads) && coord.run?.end === null) {
        coord.stop(coord.run.id);
        text('message', 'No working devices remain. Rejoin or reload the page.');
      }
    }
    refresh();
  }
  function accept(peer, data) {
    if (data === 'ready') {
      if (!peer.threads && !parked.has(peer.id)) {
        coord.updateCompute(peer, { threads: 1, kernels: [kind] });
        peer.lastProgress = performance.now();
        refresh();
      }
      return;
    }
    if (data === 'failed') return recover(peer);
    if (typeof data === 'string' && /^setup:\d{1,7}$/.test(data)) {
      setup.set(peer.id, Number(data.slice(6)));
      return;
    }
    if (!(data instanceof ArrayBuffer) || data.byteLength > HEADER + 2 * bytes) return coord.drop(peer, 4003);
    coord.result(peer, new DataView(data));
  }
  const local = executor(
    (data) => accept(me, data),
    () => recover(me),
  );
  const me = coord.join(
    { ...registration, host: true, name: 'Host', identity: 'host' },
    { send: local.receive, close: local.close },
  );

  coord.latency(me, 0);
  let pass = 0,
    started = 0,
    ended,
    sums;
  const previous = new Map();
  const finalRtt = new Map();
  function reduce(first, count, data) {
    for (let i = 0; i < count; i++) {
      const rgba = new Uint8ClampedArray(data.buffer, data.byteOffset + i * bytes, bytes);
      if (sums) {
        const offset = (first + i) * bytes;
        for (let k = 0; k < bytes; k++) {
          sums[offset + k] += rgba[k];
          rgba[k] = sums[offset + k] / (pass + 1);
        }
      }
      ctx.putImageData(new ImageData(rgba, tw, th), ...position(first + i));
    }
    return true;
  }
  function totals(p) {
    const old = previous.get(p.id);
    return {
      units: (old?.units ?? 0) + p.units,
      gpuSamples: (old?.gpuSamples ?? 0) + p.gpuSamples,
      workMs: (old?.workMs ?? 0) + p.cpu.stats.computeMs + p.webgpu.stats.computeMs,
    };
  }
  function refresh() {
    const config = settings();
    const state = coord.state();
    const run = showPreview ? null : state.run;
    const peers = new Map([...coord.peers.values()].map((p) => [p.id, p]));
    const devices = state.devices.map(({ id, name, assigned, online, rtt, host }) => ({
      id,
      name,
      assigned,
      online,
      workerState: peers.get(id).threads
        ? ''
        : parked.has(id)
          ? 'Stalled'
          : cpuFallback.has(id)
            ? 'Restarting'
            : 'Starting',
      fallback: cpuFallback.has(id),
      rtt: host ? null : run?.finished ? finalRtt.get(id) : rtt,
      setup: setup.get(id),
      ...(run ? totals(peers.get(id)) : { units: 0, gpuSamples: 0, workMs: 0 }),
    }));
    const snapshot = {
      type: 'snapshot',
      config,
      devices,
      run: run && {
        units: pass * tiles + run.units,
        elapsedMs: (ended ?? performance.now()) - started,
        finished: run.finished,
        stopped: run.stopped,
        error: run.error,
      },
    };
    display(snapshot, me.id);
    for (const p of peers.values()) if (p !== me) p.link?.send(snapshot);
  }
  function startPass() {
    coord.start(
      {
        count: tiles,
        totalCost: tiles,
        job: { kind, params: { ...settings(), pass } },
        unit: () => ({ cost: 1, bytes }),
        merge: (task, data) => reduce(task, 1, data),
        range: { maxUnits: () => 2, measure: (_, n) => ({ cost: n, bytes: n * bytes }), merge: reduce },
        finish: () => kind,
        details: () => ({}),
      },
      'elastic',
      'all',
    );
    refresh();
  }
  coord.onTerminal = () => {
    const run = coord.run;
    const now = performance.now();
    // Finish whole frames so every pixel gets the same number of samples.
    if (sums && !run.error && !run.stopped && now - started < duration) {
      for (const p of coord.peers.values()) previous.set(p.id, totals(p));
      pass++;
      startPass();
      return;
    }
    for (const p of coord.peers.values()) finalRtt.set(p.id, p.rtt);
    ended = now;
    sums = undefined;
    refresh();
  };
  $('start').onclick = () => {
    showPreview = false;
    ctx.fillStyle = '#14181d';
    ctx.fillRect(0, 0, width, height);
    pass = 0;
    previous.clear();
    finalRtt.clear();
    setup.clear();
    sums = settings().level === endurance ? new Uint32Array(tiles * bytes) : undefined;
    ended = undefined;
    started = performance.now();
    startPass();
  };
  $('stop').onclick = () => coord.stop(coord.run.id);
  select(scene);
  setInterval(() => {
    const now = performance.now();
    me.lastSeen = now;
    for (const p of coord.peers.values()) {
      if (!p.link || !p.outstanding || now - p.lastSeen >= 6000) continue;
      const oldest = p.leases.values().next().value;
      if (now - Math.max(p.lastProgress, oldest.issued) > 3500 + Math.min(2000, 4 * (p.rtt ?? 0))) recover(p);
    }
    coord.tick();
    if (coord.run?.end === null || coord.peers.size > 1) refresh();
  }, 500);

  const id = token(),
    key = token();
  const url =
    location.origin + location.pathname + new URL(import.meta.url).search + '#join=' + id + '.' + key;
  $('copy').disabled = true;
  text('status', 'Hosting · Connecting…');
  const peer = new Peer(id, options);
  const offline = () => {
    text('status', 'Hosting · Invitations offline');
    text('message', 'Invitations are unavailable. You can still render on this device.');
    $('qr').removeAttribute('src');
    $('invite').value = '';
    $('copy').disabled = false;
    text('copy', 'Retry connection');
    $('copy').onclick = () => {
      if (peer.disconnected && !peer.destroyed) peer.reconnect();
      else location.reload();
    };
  };
  const timeout = setTimeout(offline, 15000);
  peer.on('open', async () => {
    clearTimeout(timeout);
    text('status', 'Hosting');
    text('message', '');
    $('invite').value = url;
    $('copy').disabled = false;
    text('copy', 'Copy link');
    $('copy').onclick = async () => {
      try {
        await navigator.clipboard.writeText(url);
        text('copy', 'Copied');
        setTimeout(() => text('copy', 'Copy link'), 1800);
      } catch {
        $('invite').select();
        text('message', 'Copy the selected invitation link.');
      }
    };
    $('qr').src = await QRCode.toDataURL(url, { margin: 4, width: 360 });
  });
  peer.on('disconnected', () => {
    if (peer.destroyed) return;
    offline();
    setTimeout(() => {
      if (peer.disconnected && !peer.destroyed) peer.reconnect();
    }, 1500);
  });
  peer.on('error', (e) => {
    if (e.type !== 'webrtc' && e.type !== 'peer-unavailable') offline();
  });
  peer.on('connection', (conn) => {
    if (conn.label !== channel || conn.serialization !== 'raw') return conn.close();
    let p, pingAt, heartbeat;
    function ping() {
      if (!conn.open || pingAt !== undefined) return;
      pingAt = performance.now();
      conn.send('ping');
    }
    const authTimeout = setTimeout(() => conn.close(), 10000);
    const link = {
      send: (m) => {
        if (conn.open) conn.send(JSON.stringify(m));
      },
      close: (code, reason) => {
        clearInterval(heartbeat);
        if (conn.open && code !== 1000) {
          link.send({ type: 'closed', code, reason });
          setTimeout(() => conn.close(), 150);
        } else conn.close();
      },
    };
    const lost = () => {
      clearTimeout(authTimeout);
      clearInterval(heartbeat);
      if (p?.link === link) coord.drop(p, 4001, 'Connection interrupted');
    };
    conn.on('close', lost);
    conn.on('error', lost);
    conn.on('data', (data) => {
      if (!p) {
        if (typeof data !== 'string' || data.length !== 65 || !data.startsWith(key + '.'))
          return conn.close();
        const identity = data.slice(33);
        const known = coord.peers.get(identity);
        if (!/^[0-9a-f]{32}$/.test(identity) || (!known && coord.peers.size >= 32)) return conn.close();
        clearTimeout(authTimeout);
        p = coord.join(
          {
            ...registration,
            threads: 0,
            host: false,
            identity,
            name: known?.info.name ?? 'Device ' + (coord.peers.size + 1),
          },
          link,
        );
        parked.delete(p.id);
        link.send({ type: 'prepare', cpuOnly: cpuFallback.has(p.id) });
        ping();
        heartbeat = setInterval(ping, 1500);
        refresh();
        return;
      }
      if (p.link !== link) return;
      p.lastSeen = performance.now();
      if (data === 'pong' && pingAt !== undefined) {
        coord.latency(p, p.lastSeen - pingAt);
        pingAt = undefined;
        return;
      }
      if (data === 'alive') return;
      if (data === 'leave') return coord.drop(p);
      accept(p, data);
    });
  });
  window.addEventListener('pagehide', () => peer.destroy(), { once: true });
}

function guest() {
  $('host').hidden = $('preview').hidden = true;
  $('guest').hidden = false;
  document.querySelector('main').classList.add('joining');
  text('title', 'Join a swarm');
  text('status', 'Invited');
  const match = /^join=([0-9a-f]{32})\.([0-9a-f]{32})$/.exec(invitation);
  if (!match) {
    $('join').disabled = true;
    return text('message', 'Invalid invitation. Scan the code on the host again.');
  }
  const [, id, key] = match;
  const identity = token();
  let retry,
    attempts = 0,
    last,
    self,
    disconnect;
  function leave() {
    clearTimeout(retry);
    disconnect?.('You left the swarm.');
    text('status', 'Disconnected');
    text('message', 'You left the swarm.');
    $('join').hidden = false;
    $('leave').hidden = true;
  }
  $('leave').onclick = leave;
  $('join').onclick = () => {
    attempts = 0;
    connect();
  };
  function connect() {
    $('join').hidden = true;
    $('leave').hidden = false;
    if (!attempts) {
      text('status', 'Joining…');
      text('message', '');
    }
    const connectedAt = performance.now();
    const peer = new Peer(token(), options);
    let conn,
      ended = false,
      seen = performance.now(),
      welcomed = false;
    const local = executor(
      (data) => {
        if (!ended && conn.open) conn.send(data);
      },
      () => {
        if (!ended && conn.open) conn.send('failed');
      },
    );
    const heartbeat = setInterval(() => {
      if (performance.now() - seen > 15000) return end('Host did not respond.', true);
      if (welcomed && conn.open) conn.send('alive');
    }, 1000);
    function end(reason, reconnect = false) {
      if (ended) return;
      ended = true;
      local.close();
      clearInterval(heartbeat);
      peer.destroy();
      if (last) display(last, self, true);
      if (reconnect && attempts < 5) {
        const delay = Math.min(8000, 750 * 2 ** attempts++);
        text('status', 'Reconnecting…');
        text('message', reason + ' Retrying (' + attempts + '/5).');
        retry = setTimeout(connect, delay);
        return;
      }
      $('join').hidden = false;
      $('leave').hidden = true;
      text('status', 'Disconnected');
      text('message', reason + (reconnect ? ' Check the host tab and scan its current code.' : ''));
    }
    disconnect = (reason) => {
      if (conn?.open) conn.send('leave');
      end(reason);
    };
    peer.on('error', () => {
      if (!welcomed) end('Could not reach the host.', true);
    });
    peer.on('connection', (c) => c.close());
    peer.on('open', () => {
      if (ended) return;
      conn = peer.connect(id, { label: channel, serialization: 'raw', reliable: true });
      conn.on('open', () => conn.send(key + '.' + identity));
      conn.on('close', () => end('WebRTC connection interrupted.', true));
      conn.on('error', () => end('WebRTC transport error.', true));
      conn.on('data', (data) => {
        if (ended || typeof data !== 'string' || data.length > 16384) return;
        seen = performance.now();
        if (data === 'ping') return conn.send('pong');
        let m;
        try {
          m = JSON.parse(data);
        } catch {
          return end('Invalid host message.');
        }
        if (m?.type === 'closed') return end(m.reason, [4001, 4002].includes(m.code));
        if (m?.type === 'welcome') {
          self = m.id;
          welcomed = true;
          text('status', 'Connected');
          text('message', '');
        } else if (self && m?.type === 'snapshot' && Array.isArray(m.devices)) {
          const { scene, level, cpuOnly } = m.config ?? {};
          if (
            !valid(scene, level) ||
            m.devices.length > 32 ||
            m.devices.some((d) => !d || !Number.isInteger(d.units))
          )
            return end('Invalid session.');
          const config = scenes[scene];
          text('title', config.name);
          text(
            'guestInfo',
            (cpuOnly ? 'CPU' : config.engine) +
              ' · ' +
              config.levels[level] +
              (level === endurance ? ' samples per pixel per pass · 60s+ run.' : ' samples per pixel.') +
              ' Keep this tab open to contribute.',
          );
          if (performance.now() - connectedAt > 5000) attempts = 0;
          const mine = m.devices.find((d) => d.id === self);
          text(
            'message',
            mine?.workerState === 'Stalled'
              ? 'Worker stalled. Leave and rejoin to restart it.'
              : mine?.fallback
                ? 'Worker restarted in CPU mode.'
                : '',
          );
          last = m;
          display(m, self);
          text(
            'status',
            mine?.workerState ||
              (!m.run ? 'Connected' : m.run.stopped ? 'Stopped' : m.run.finished ? 'Complete' : 'Computing'),
          );
        } else if (self && m) local.receive(m);
      });
    });
  }
  window.addEventListener('pagehide', leave, { once: true });
}
window.addEventListener('hashchange', () => location.reload());
window.addEventListener('pageshow', (e) => {
  if (e.persisted) location.reload();
});
if (invitation) guest();
else host();
