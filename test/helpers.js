import { spawn } from 'node:child_process';
import { createServer } from 'node:net';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('../', import.meta.url));

function freePort() {
  return new Promise((resolve, reject) => {
    const probe = createServer();
    probe.on('error', reject);
    probe.listen(0, () => {
      const { port } = probe.address();
      probe.close(() => resolve(port));
    });
  });
}

// Each run gets its own database and its own port, so tests never see each other's
// rooms and can run against a real HTTP server rather than a mocked one.
export async function startServer(env = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'chip-test-'));
  const dbPath = join(dir, 'test.db');
  const port = await freePort();

  const child = spawn('node', ['--disable-warning=ExperimentalWarning', 'server.js'], {
    cwd: ROOT,
    env: {
      ...process.env,
      PORT: String(port),
      CHIP_DB: dbPath,
      // Rate limiting is exercised deliberately in its own tests; everywhere else it
      // would just throttle the suite against its own single source address.
      CHIP_RATE_CREATE: '10000',
      CHIP_RATE_WRITE: '10000',
      ...env,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  const errors = [];
  child.stderr.on('data', (chunk) => errors.push(String(chunk)));

  const base = `http://127.0.0.1:${port}`;
  const deadline = Date.now() + 10_000;
  for (;;) {
    if (child.exitCode !== null) throw new Error(`server exited: ${errors.join('')}`);
    try {
      await fetch(`${base}/`);
      break;
    } catch {
      if (Date.now() > deadline) throw new Error(`server never came up: ${errors.join('')}`);
      await new Promise((r) => setTimeout(r, 100));
    }
  }

  return {
    base,
    dbPath,
    async get(path) {
      const res = await fetch(base + path);
      return { status: res.status, body: await res.json().catch(() => null) };
    },
    async post(path, body) {
      const res = await fetch(base + path, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
      });
      return { status: res.status, body: await res.json().catch(() => null) };
    },
    async stop() {
      child.kill();
      await rm(dir, { recursive: true, force: true });
    },
  };
}

export async function createGiftRoom(server, { title = 'Leaving gift', size = 4 } = {}) {
  const { body } = await server.post('/api/room', { title, size, kind: 'gift' });
  return body;
}
