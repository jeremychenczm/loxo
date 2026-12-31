#!/usr/bin/env node
// Builds the Loxo images here and starts them on a server over SSH; see deploy/README.md.
// Settings come from the environment or deploy/.env.local:
//   LOXO_DEPLOY_SSH  user@host to log in as (a member of the docker group)
//   LOXO_DEPLOY_KEY  private key for that login (optional)
//   LOXO_DEPLOY_DIR  project directory on the server, e.g. /srv/loxo
//   LOXO_DEPLOY_URL  the address people and agents use, e.g. https://loxo.example.com
// Usage: node deploy/deploy.mjs [--skip-build]
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createGzip } from 'node:zlib';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const IMAGES = ['loxo-api:latest', 'loxo-web:latest'];

function loadSettings() {
  const file = path.join(ROOT, 'deploy', '.env.local');
  const fromFile = {};
  if (fs.existsSync(file)) {
    for (const line of fs.readFileSync(file, 'utf8').split(/\r?\n/)) {
      const match = line.match(/^\s*([A-Z_]+)\s*=\s*(.*?)\s*$/);
      if (match) fromFile[match[1]] = match[2];
    }
  }
  const read = (name, required = true) => {
    const value = process.env[name] ?? fromFile[name];
    if (!value && required) throw new Error(`Set ${name} in the environment or in deploy/.env.local`);
    return value;
  };
  const key = read('LOXO_DEPLOY_KEY', false);
  const url = read('LOXO_DEPLOY_URL').replace(/\/+$/, '');
  const dir = read('LOXO_DEPLOY_DIR');
  if (!/^https:\/\/[a-z0-9.-]+$/i.test(url)) throw new Error('LOXO_DEPLOY_URL must be https://<host> with no path');
  if (!/^\/[\w./-]+$/.test(dir)) throw new Error('LOXO_DEPLOY_DIR must be an absolute path of plain characters');
  return {
    ssh: read('LOXO_DEPLOY_SSH'),
    key: key ? key.replace(/^~(?=[\\/])/, os.homedir()) : null,
    dir,
    url,
  };
}

function run(command, args, { input, quiet = false } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { stdio: [input ? 'pipe' : 'ignore', 'pipe', 'inherit'] });
    let out = '';
    child.stdout.on('data', (chunk) => {
      out += chunk;
      if (!quiet) process.stdout.write(chunk);
    });
    child.on('error', reject);
    child.on('close', (code) => (code === 0 ? resolve(out) : reject(new Error(`${command} ${args[0]} exited with ${code}`))));
    if (input) input(child.stdin);
  });
}

const settings = loadSettings();
const sshArgs = [...(settings.key ? ['-i', settings.key] : []), '-o', 'BatchMode=yes', settings.ssh];
const remote = (script, options) => run('ssh', [...sshArgs, script], options);
const step = (text) => console.log(`\n== ${text}`);

if (!process.argv.includes('--skip-build')) {
  for (const target of ['api', 'web']) {
    step(`Building loxo-${target}`);
    await run('docker', ['build', '-f', 'deploy/Dockerfile', '--target', target, '-t', `loxo-${target}:latest`, ROOT]);
  }
}

step('Sending the images');
await new Promise((resolve, reject) => {
  const save = spawn('docker', ['save', ...IMAGES], { stdio: ['ignore', 'pipe', 'inherit'] });
  const load = spawn('ssh', [...sshArgs, 'gunzip | docker load'], { stdio: ['pipe', 'inherit', 'inherit'] });
  save.stdout.pipe(createGzip()).pipe(load.stdin);
  save.on('error', reject);
  load.on('error', reject);
  load.on('close', (code) => (code === 0 ? resolve() : reject(new Error(`docker load exited with ${code}`))));
});

step('Writing compose.yml and, on the first run, .env.local');
const dir = `'${settings.dir}'`;
await remote(`mkdir -p ${dir}/data && cat > ${dir}/compose.yml`, {
  input: (stdin) => fs.createReadStream(path.join(ROOT, 'deploy', 'compose.yml')).pipe(stdin),
});
await remote(
  [
    `cd ${dir}`,
    'umask 077',
    'if [ ! -f .env.local ]; then',
    '  pw=$(openssl rand -hex 24)',
    '  {',
    '    echo "POSTGRES_PASSWORD=$pw"',
    '    echo "DATABASE_URL=postgres://loxo:$pw@db:5432/loxo"',
    '    echo "JWT_SECRET=$(openssl rand -hex 32)"',
    '    echo "SECRETS_KEY=$(openssl rand -base64 32)"',
    `    echo "CORS_ORIGIN=${settings.url}"`,
    `    echo "LOXO_PUBLIC_URL=${settings.url}"`,
    '    echo "LOXO_SIGNUP=invite"',
    '  } > .env.local',
    '  echo "Created .env.local with new secrets"',
    'fi',
  ].join('\n')
);

step('Migrating and starting');
await remote(
  [
    'set -e',
    `cd ${dir}`,
    'docker compose up -d --wait db',
    'docker compose run --rm --no-deps api node migrate.mjs',
    'docker compose up -d api web',
    'for i in $(seq 1 30); do',
    '  if docker compose exec -T api node -e "fetch(\'http://127.0.0.1:4000/health\').then((r) => process.exit(r.ok ? 0 : 1), () => process.exit(1))"; then echo "api is up"; break; fi',
    '  sleep 1',
    'done',
    'docker image prune -f > /dev/null',
    'docker compose ps --format "table {{.Service}}\\t{{.Status}}"',
  ].join('\n')
);

const logs = await remote(`cd ${dir} && docker compose logs api 2>&1 | tail -n 50`, { quiet: true });
const token = logs.match(/One-time setup token \(valid \d+ h\): (\S+)/g)?.at(-1);
if (token) console.log(`\nNo account exists yet. ${token}\nCreate the first account at ${settings.url}/setup with it.`);
console.log(`\nDone: ${settings.url}`);
