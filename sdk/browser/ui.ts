import { BrowserClient } from './client.ts';
import type { ComputeMode, Job, State } from '../../runtime/protocol.ts';

interface ListedWorkload {
  kind: string;
  label: string;
  params: Job['params'];
}

const computeModes: ComputeMode[] = ['cpu'];
const client = new BrowserClient({
  computeModes,
  createWorker: () => new Worker(new URL('./worker.js', import.meta.url), { type: 'module' }),
  async loadWorkerInit() {
    const response = await fetch('/sdk/kernels.json');
    if (!response.ok) throw new Error('Unable to load browser kernels');
    const manifest = await response.json() as { kinds: string[]; gpuKinds: string[] };
    computeModes.length = 1;
    if (manifest.gpuKinds.length) computeModes.push('device', 'webgpu');
    return manifest;
  },
});

const select = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;
const title = select('title');
const description = select('description');
const version = select('version');
const connection = select('connection');
const error = select('error');
const reconnect = select<HTMLButtonElement>('rejoin');
const leave = select<HTMLButtonElement>('leave');
const controls = select('controls');
const invite = select('invite');
const hostPanels = select('host-panels');
const interfacePanel = select('interfaces');
const interfaceList = select<HTMLSelectElement>('interface');
const qrLink = select<HTMLAnchorElement>('qr-link');
const qr = select<HTMLImageElement>('qr');
const joinUrl = select<HTMLAnchorElement>('join-url');
const form = select<HTMLFormElement>('workload-form');
const workload = select<HTMLSelectElement>('workload');
const paramsInput = select<HTMLTextAreaElement>('params');
const mode = select<HTMLSelectElement>('mode');
const start = select<HTMLButtonElement>('start');
const pause = select<HTMLButtonElement>('pause');
const stop = select<HTMLButtonElement>('stop');
const runSection = select('run');
const runTitle = select('run-title');
const status = select('run-status');
const job = select('job');
const runError = select('run-error');
const progress = select<HTMLProgressElement>('progress');
const counts = select('counts');
const details = select('run-details');
const devices = select<HTMLTableSectionElement>('devices');

const workloads = new Map<string, ListedWorkload>();
let setupToken: string | undefined;
let qrUrl: string | undefined;
let qrFetch: AbortController | undefined;
let sending = false;

title.textContent = client.host ? 'Swarm console' : 'Swarm worker';
document.title = title.textContent;
description.textContent = client.host
  ? 'Run a workload with the browsers in your cluster.'
  : 'Keep this page open to contribute compute to the cluster.';

function showError(value?: unknown) {
  error.hidden = value === undefined;
  error.textContent = value === undefined ? '' : value instanceof Error ? value.message : String(value);
}

function showDefaults() {
  const defaults = workloads.get(workload.value)?.params ?? {};
  paramsInput.value = JSON.stringify(defaults, null, 2);
}

async function showInvitation() {
  const current = client.get().setup;
  if (!current) return;
  const index = Number(interfaceList.value);
  const choice = current.invites[index];
  qrLink.href = joinUrl.href = choice.url;
  joinUrl.textContent = new URL(choice.url).host;
  qrFetch?.abort();
  const fetchRequest = new AbortController();
  qrFetch = fetchRequest;
  qr.hidden = true;
  try {
    const response = await client.api('/api/qr?invite=' + index, { signal: fetchRequest.signal });
    const image = await response.blob();
    if (qrFetch !== fetchRequest) return;
    if (qrUrl) URL.revokeObjectURL(qrUrl);
    qrUrl = URL.createObjectURL(image);
    qr.src = qrUrl;
    qr.hidden = false;
  } catch (cause) {
    if (!fetchRequest.signal.aborted) showError(cause);
  }
}

async function loadHost(setup: NonNullable<ReturnType<typeof client.get>['setup']>) {
  setupToken = setup.token;
  version.textContent = 'v' + setup.version;
  interfaceList.replaceChildren(
    ...setup.invites.map(
      (entry, index) => new Option(entry.name + ' · ' + new URL(entry.url).hostname, String(index)),
    ),
  );
  interfacePanel.hidden = setup.invites.length < 2;
  invite.hidden = false;
  void showInvitation();

  workloads.clear();
  workload.replaceChildren();
  try {
    const response = await client.api('/api/workloads');
    const payload = (await response.json()) as { workloads: ListedWorkload[] };
    if (setupToken !== setup.token) return;
    for (const item of payload.workloads) {
      workloads.set(item.kind, item);
      workload.add(new Option(item.label, item.kind));
    }
    showDefaults();
  } catch (cause) {
    if (setupToken === setup.token) showError(cause);
  }
  render();
}

function renderRun(run: State['run'], online: boolean) {
  runSection.hidden = !run;
  if (!run) return;
  runTitle.textContent = online ? 'Current run' : 'Last run snapshot';
  job.textContent = (workloads.get(run.job.kind)?.label ?? run.job.kind) + ' · Run ' + run.id;
  status.textContent = run.error ? 'Failed' : run.stopped ? 'Stopped' : run.finished ? 'Complete' :
    run.paused ? (online ? 'Paused' : 'Last seen paused') : (online ? 'Running' : 'Last seen running');
  runError.textContent = run.error ?? (run.checkpointError ? 'Checkpoint failed · ' + run.checkpointError : '');
  runError.hidden = !runError.textContent;
  progress.max = Math.max(1, run.total);
  progress.value = run.finished && !run.error && !run.stopped ? run.total : run.completed;
  counts.textContent =
    run.units.toLocaleString() +
    ' / ' +
    run.totalUnits.toLocaleString() +
    ' units · ' +
    run.completed.toLocaleString() +
    ' / ' +
    run.total.toLocaleString() +
    ' total cost';
  details.replaceChildren(
    ...Object.entries(run.details).flatMap(([key, value]) => {
      const name = document.createElement('dt');
      const result = document.createElement('dd');
      name.textContent = key;
      result.textContent = String(value);
      return [name, result];
    }),
  );
}

function renderDevices(state: State, id: number, online: boolean) {
  devices.replaceChildren(
    ...state.devices.map((peer) => {
      const row = document.createElement('tr');
      for (const value of [
        peer.name + (peer.host ? ' (host)' : peer.id === id ? ' (you)' : ''),
        !peer.online || (!online && peer.id === id) ? 'Offline' :
          !online ? 'Last seen' :
          peer.assigned ? 'Working' :
          peer.threads ? 'Ready' : peer.computeError ? 'Unavailable' : 'Initializing',
        peer.threads,
        peer.units.toLocaleString(),
      ]) {
        row.insertCell().textContent = String(value);
      }
      return row;
    }),
  );
}

function render() {
  const view = client.get();
  const online = view.status === 'online';
  const busy = !!view.state.run && !view.state.run.finished;
  const self = view.state.devices.find((peer) => peer.id === view.id);
  let message = self ? 'Connected as ' + self.name : 'Connected';
  if (view.computeError) message += ' · ' + view.computeError;
  else if (view.computeMode !== 'cpu' && (!self?.executor || self.executor.kind === 'cpu'))
    message += ' · Initializing WebGPU…';
  connection.textContent = online ? message : view.message;
  leave.hidden = client.host || !online;
  reconnect.hidden = !['error', 'left'].includes(view.status);
  hostPanels.hidden = !client.host;
  controls.hidden = !client.host;
  start.hidden = busy;
  start.disabled = !online || sending || !workloads.size;
  stop.hidden = !busy;
  stop.disabled = !online || !view.setup || sending;
  pause.hidden = !busy;
  pause.disabled = stop.disabled;
  pause.textContent = view.state.run?.paused ? 'Resume' : 'Pause';
  renderRun(view.state.run, online);
  renderDevices(view.state, view.id, online);
  if (view.setup && view.setup.token !== setupToken) void loadHost(view.setup);
}

function readParams(): Job['params'] {
  const parsed = JSON.parse(paramsInput.value);
  if (
    !parsed ||
    typeof parsed !== 'object' ||
    Array.isArray(parsed) ||
    !Object.values(parsed).every(
      (value) => typeof value === 'string' || (typeof value === 'number' && Number.isFinite(value)),
    )
  ) {
    throw new Error('Parameters must be a JSON object with string or finite number values');
  }
  return parsed as Job['params'];
}

async function command(action: () => Promise<void>) {
  if (sending) return;
  sending = true;
  showError();
  render();
  try {
    await action();
  } catch (cause) {
    showError(cause);
  } finally {
    sending = false;
    render();
  }
}

client.subscribe(render);
form.addEventListener('submit', (event) => {
  event.preventDefault();
  const executorAware = mode.value === 'executor-aware';
  void command(() =>
    client.start({ kind: workload.value, params: readParams(), mode: executorAware ? 'elastic' : mode.value,
      executorAware, scope: 'all' }),
  );
});
pause.addEventListener('click', () => {
  const run = client.get().state.run;
  if (run && !run.finished) void command(async () => {
    await client.api('/api/' + (run.paused ? 'resume' : 'pause') + '?run=' + run.id, { method: 'POST' });
  });
});
stop.addEventListener('click', () => {
  const run = client.get().state.run;
  if (run && !run.finished) void command(() => client.stop(run.id));
});
workload.addEventListener('change', showDefaults);
interfaceList.addEventListener('change', () => void showInvitation());
leave.addEventListener('click', () => client.leave());
reconnect.addEventListener('click', () => {
  showError();
  void client.connect();
});
render();
void client.connect();
