import Peer from 'peerjs';
import QRCode from 'qrcode';
import { Coordinator } from '../runtime/coordinator.ts';
import { HEADER } from '../runtime/wire.ts';
import { width, height, tw, th, tiles, bytes, position, kind, scenes, valid } from './scene.js';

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
const channel = 'swarm-playground-v2';
const newWorker = () => new Worker(new URL('./worker.js', import.meta.url), { type: 'module' });
const invitation = location.hash.slice(1);
const number = (n) => n.toLocaleString('en-US');

function display({ run, devices }, self, stale = false) {
  const percent = Math.floor(((run?.units ?? 0) * 100) / tiles);
  $('progress').value = percent;
  text('percent', percent + '%');
  text('tiles', number(run?.units ?? 0) + ' / ' + number(tiles));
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
            : d.assigned
              ? 'Working'
              : 'Ready';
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
  let worker;
  function close() {
    worker?.terminate();
    worker = undefined;
  }
  function receive(m) {
    if (m.type === 'cancel') return close();
    if (m.type !== 'work') return;
    const { scene, level, cpuOnly } = m.job?.params ?? {};
    if (
      !valid(scene, level) ||
      typeof cpuOnly !== 'boolean' ||
      !Number.isSafeInteger(m.run) ||
      !Array.isArray(m.units) ||
      m.units.length > 16
    )
      return failed();
    if (!worker) {
      worker = newWorker();
      worker.onmessage = (e) => send(e.data);
      worker.onerror = failed;
    }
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
      worker.postMessage({ run: m.run, task, lease, count, scene, level, cpuOnly });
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
        ' samples per pixel.',
    );
    text('spec', spp + ' SPP');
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
  const local = executor(
    (buffer) => coord.result(me, new DataView(buffer)),
    () => {
      coord.drop(me, 4002);
      text('message', 'Local worker stopped. Reload to start a new session.');
      $('start').disabled = true;
    },
  );
  const me = coord.join(
    { ...registration, host: true, name: 'Host', identity: 'host' },
    { send: local.receive, close: local.close },
  );

  function reduce(first, count, data) {
    for (let i = 0; i < count; i++) {
      const rgba = new Uint8ClampedArray(data.buffer, data.byteOffset + i * bytes, bytes);
      ctx.putImageData(new ImageData(rgba, tw, th), ...position(first + i));
    }
    return true;
  }
  function refresh() {
    const state = coord.state();
    if (showPreview) {
      state.run = null;
      for (const d of state.devices) d.units = d.gpuSamples = 0;
    }
    display(state, me.id);
    const { run, devices } = state;
    const snapshot = {
      type: 'snapshot',
      config: settings(),
      run: run && {
        units: run.units,
        elapsedMs: run.elapsedMs,
        finished: run.finished,
        stopped: run.stopped,
      },
      devices: devices.map(({ id, name, assigned, online, units, gpuSamples }) => ({
        id,
        name,
        assigned,
        online,
        units,
        gpuSamples,
      })),
    };
    for (const p of coord.peers.values()) if (p !== me) p.link?.send(snapshot);
  }
  coord.onTerminal = refresh;
  $('start').onclick = () => {
    showPreview = false;
    ctx.fillStyle = '#14181d';
    ctx.fillRect(0, 0, width, height);
    coord.start(
      {
        count: tiles,
        totalCost: tiles,
        job: { kind, params: settings() },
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
  };
  $('stop').onclick = () => coord.stop(coord.run.id);
  select(scene);
  setInterval(() => {
    me.lastSeen = performance.now();
    coord.tick();
    if (coord.run?.end === null || coord.peers.size > 1) refresh();
  }, 500);

  const id = token(),
    key = token();
  const url = location.origin + location.pathname + '#join=' + id + '.' + key;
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
  peer.on('disconnected', offline);
  peer.on('error', (e) => {
    if (e.type !== 'webrtc' && e.type !== 'peer-unavailable') offline();
  });
  peer.on('connection', (conn) => {
    if (conn.label !== channel || conn.serialization !== 'raw') return conn.close();
    let p;
    const authTimeout = setTimeout(() => conn.close(), 10000);
    const lost = () => {
      clearTimeout(authTimeout);
      if (p?.link) coord.drop(p, 4001);
    };
    conn.on('close', lost);
    conn.on('error', lost);
    conn.on('data', (data) => {
      if (!p) {
        if (data !== key || coord.peers.size >= 32) return conn.close();
        clearTimeout(authTimeout);
        p = coord.join(
          { ...registration, host: false, identity: token(), name: 'Device ' + (coord.peers.size + 1) },
          {
            send: (m) => {
              if (conn.open) conn.send(JSON.stringify(m));
            },
            close: () => conn.close(),
          },
        );
        refresh();
        return;
      }
      if (!p.link) return;
      p.lastSeen = performance.now();
      if (data === 'alive') return;
      if (data === 'leave') return coord.drop(p);
      if (!(data instanceof ArrayBuffer) || data.byteLength > HEADER + 2 * bytes) return coord.drop(p, 4003);
      coord.result(p, new DataView(data));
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
  $('join').onclick = () => {
    $('join').hidden = true;
    $('leave').hidden = false;
    text('status', 'Joining…');
    text('message', '');
    const peer = new Peer(token(), options);
    let conn,
      self,
      last,
      ended = false,
      seen = performance.now();
    const local = executor(
      (data) => {
        if (conn.open) conn.send(data);
      },
      () => end('Compute worker stopped.'),
    );
    const heartbeat = setInterval(() => {
      if (performance.now() - seen > 15000)
        return end('Host unreachable. Check the invitation and Wi-Fi, then try again.');
      if (self && conn.open) conn.send('alive');
    }, 1000);
    function end(reason) {
      if (ended) return;
      ended = true;
      local.close();
      clearInterval(heartbeat);
      peer.destroy();
      if (last) display(last, self, true);
      $('join').hidden = false;
      $('leave').hidden = true;
      text('status', 'Disconnected');
      text('message', reason);
    }
    $('leave').onclick = () => {
      if (conn?.open) conn.send('leave');
      end('You left the swarm.');
    };
    peer.on('error', () => {
      if (!self) end('Could not reach the host. Check the invitation and try again.');
    });
    peer.on('connection', (c) => c.close());
    peer.on('open', () => {
      conn = peer.connect(id, { label: channel, serialization: 'raw', reliable: true });
      conn.on('open', () => conn.send(key));
      conn.on('close', () => end('Host connection closed.'));
      conn.on('error', () => end('Connection lost. Join again to reconnect.'));
      conn.on('data', (data) => {
        if (ended || typeof data !== 'string' || data.length > 16384) return;
        let m;
        try {
          m = JSON.parse(data);
        } catch {
          return end('Invalid host message.');
        }
        seen = performance.now();
        if (m?.type === 'welcome') {
          self = m.id;
          text('status', 'Connected');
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
              ' samples per pixel. Keep this tab open to contribute.',
          );
          last = m;
          display(m, self);
          text(
            'status',
            !m.run ? 'Connected' : m.run.stopped ? 'Stopped' : m.run.finished ? 'Complete' : 'Computing',
          );
        } else if (self && m) local.receive(m);
      });
    });
  };
  window.addEventListener('pagehide', () => $('leave').click(), { once: true });
}
window.addEventListener('hashchange', () => location.reload());
window.addEventListener('pageshow', (e) => {
  if (e.persisted) location.reload();
});
if (invitation) guest();
else host();
