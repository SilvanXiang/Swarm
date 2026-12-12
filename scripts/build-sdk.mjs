import { execFileSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const project = JSON.parse(readFileSync('package.json', 'utf8'));
const lock = JSON.parse(readFileSync('package-lock.json', 'utf8'));
const git = (...args) => execFileSync('git', args, { encoding: 'utf8' }).trim();
const gitHead = existsSync('.git') && !git('status', '--porcelain') ? git('rev-parse', 'HEAD') : undefined;
execFileSync(process.execPath, [require.resolve('typescript/bin/tsc'), '-p', 'tsconfig.json'], {
  stdio: 'inherit',
});
const output = 'dist-sdk';
// The compiler rewrites JS imports. Declarations must also reference the packed .js modules.
for (const file of readdirSync(output, { recursive: true })) {
  if (!file.endsWith('.d.ts')) continue;
  const path = join(output, file);
  const declaration = readFileSync(path, 'utf8');
  writeFileSync(path, declaration.replace(/(['"])(\.\.?\/[^'"]+)\.ts\1/g, '$1$2.js$1'));
}
const manifest = {
  name: '@computerization/swarm',
  version: project.version,
  gitHead,
  description:
    'An open-source, developer-friendly distributed computing SDK that turns multiple devices into one temporary computing cluster.',
  license: 'MIT',
  private: true,
  type: 'module',
  engines: project.engines,
  exports: { '.': { types: './sdk/index.d.ts', import: './sdk/index.js' } },
  dependencies: {
    qrcode: lock.packages['node_modules/qrcode'].version,
    ws: lock.packages['node_modules/ws'].version,
  },
  files: [
    'sdk',
    'runtime',
    'server/backend.*',
    'server/socket-app.*',
    'LICENSE',
    'README.md',
    'THIRD_PARTY_NOTICES.md',
  ],
};
for (const f of ['index.html', 'ui.css']) copyFileSync('sdk/browser/' + f, output + '/sdk/browser/' + f);
for (const f of ['LICENSE', 'README.md', 'THIRD_PARTY_NOTICES.md']) copyFileSync(f, output + '/' + f);
writeFileSync(output + '/package.json', JSON.stringify(manifest, null, 2) + '\n');
if (process.argv.includes('--pack')) {
  mkdirSync('release-artifacts', { recursive: true });
  execFileSync(
    process.execPath,
    [process.env.npm_execpath, 'pack', './' + output, '--pack-destination', 'release-artifacts'],
    { stdio: 'inherit' },
  );
}
