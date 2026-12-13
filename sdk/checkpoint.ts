import { createHash, randomUUID, timingSafeEqual } from 'node:crypto';
import { mkdir, open, rename, rm } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import type { RunProgress } from '../runtime/coordinator.ts';
import type { Job, Mode, Scope } from '../runtime/protocol.ts';

const magic = Buffer.from('SWRMSDK1');
const digestSize = 32;
const headerSize = magic.length + 4;
const metadataLimit = 2 * 1024 * 1024;

export interface Snapshot {
  job: Job;
  params: Job['params'];
  mode: Mode;
  scope: Scope;
  executorAware: boolean;
  codec: string;
  artifacts: string;
  count: number;
  totalCost: number;
  progress: RunProgress;
  parts: readonly Uint8Array[];
}

function checkProgress({ count, progress }: Pick<Snapshot, 'count' | 'progress'>) {
  if (!progress || !Number.isSafeInteger(count) || count < 1 || count > 0xffffffff ||
      !Number.isSafeInteger(progress.next) || progress.next < 0 || progress.next > count ||
      !Number.isFinite(progress.completed) || progress.completed < 0 ||
      !Array.isArray(progress.pending) || progress.units !== progress.next - progress.pending.length ||
      progress.pending.some((id, i, ids) => !Number.isSafeInteger(id) || id < 0 ||
        id >= progress.next || (i > 0 && ids[i - 1] >= id)))
    throw new Error('Invalid checkpoint coverage');
}

async function checkDestination(path: string) {
  let existing;
  try {
    existing = await open(path, 'r');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
    throw error;
  }
  try {
    const prefix = Buffer.alloc(magic.length);
    await existing.read(prefix);
    if (!prefix.equals(magic)) throw new Error('Refusing to replace a non-Swarm checkpoint');
  } finally {
    await existing.close();
  }
}

export async function saveSnapshot(file: string, { parts, ...state }: Snapshot) {
  checkProgress(state);
  if (!Array.isArray(parts) || !parts.every(part => part instanceof Uint8Array))
    throw new TypeError('Checkpoint save() must return an array of Uint8Array views');
  const json = Buffer.from(JSON.stringify({ ...state, sizes: parts.map(part => part.byteLength) }));
  if (json.length > metadataLimit) throw new RangeError('Checkpoint metadata exceeds 2 MiB');
  const header = Buffer.alloc(headerSize);
  magic.copy(header);
  header.writeUInt32LE(json.length, magic.length);
  // Copy before yielding so later reductions cannot change the snapshot being written.
  const blocks = [header, json, ...parts.map(part => Buffer.from(part))];
  const path = resolve(file);
  await mkdir(dirname(path), { recursive: true });
  await checkDestination(path);
  const temp = path + '.' + randomUUID() + '.tmp';
  const handle = await open(temp, 'wx', 0o600);
  try {
    try {
      const hash = createHash('sha256');
      for (const bytes of blocks) {
        hash.update(bytes);
        await handle.writeFile(bytes);
      }
      await handle.writeFile(hash.digest());
      await handle.sync();
    } finally {
      await handle.close();
    }
    await rename(temp, path);
  } catch (error) {
    await rm(temp, { force: true });
    throw error;
  }
}

export async function loadSnapshot(file: string): Promise<Snapshot> {
  const handle = await open(file, 'r');
  try {
    const hash = createHash('sha256');
    async function read(length: number, hashed = true) {
      const bytes = Buffer.allocUnsafe(length);
      for (let offset = 0; offset < length;) {
        const { bytesRead } = await handle.read(bytes, offset, length - offset);
        if (!bytesRead) throw new Error('Truncated checkpoint');
        offset += bytesRead;
      }
      if (hashed) hash.update(bytes);
      return bytes;
    }
    const header = await read(headerSize);
    if (!header.subarray(0, magic.length).equals(magic)) throw new Error('Unsupported checkpoint format or version');
    const length = header.readUInt32LE(magic.length);
    if (!length || length > metadataLimit) throw new Error('Invalid checkpoint metadata length');
    const data = JSON.parse((await read(length)).toString('utf8'));
    const { size } = await handle.stat();
    if (!Array.isArray(data?.sizes) ||
        !data.sizes.every((n: number) => Number.isSafeInteger(n) && n >= 0) ||
        headerSize + length + data.sizes.reduce((n: number, m: number) => n + m, 0) + digestSize !== size)
      throw new Error('Invalid checkpoint length');
    const parts: Uint8Array[] = [];
    for (const n of data.sizes) parts.push(await read(n));
    if (!timingSafeEqual(hash.digest(), await read(digestSize, false))) throw new Error('Checkpoint checksum mismatch');
    checkProgress(data);
    if (typeof data.job?.kind !== 'string' || typeof data.codec !== 'string' ||
        typeof data.artifacts !== 'string' || typeof data.executorAware !== 'boolean' ||
        typeof data.mode !== 'string' || typeof data.scope !== 'string' || !data.params)
      throw new Error('Invalid checkpoint metadata');
    return { ...data, parts };
  } finally {
    await handle.close();
  }
}
