import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import * as fs from 'node:fs'
import * as path from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const REPO_ROOT = path.resolve(ROOT, '..')
const CHECKPOINT = process.env.BISMARCK_AI_CHECKPOINT
  || path.join(REPO_ROOT, 'deeplearn', 'checkpoints', 'transformer_policy_stage2e_v3.pt')
const PYTHON = process.env.BISMARCK_AI_PYTHON
  || path.join(REPO_ROOT, '.venv', 'Scripts', 'python.exe')
const BASE_PATH = normalizeBasePath(process.env.BISMARCK_BASE_PATH || process.env.BASE_PATH || '/')

async function main() {
  assert(fs.existsSync(CHECKPOINT), `stable V3 checkpoint not found: ${CHECKPOINT}`)
  assert(fs.existsSync(PYTHON), `Python environment not found: ${PYTHON}`)

  const v3 = startServer(4185, CHECKPOINT)
  try {
    await waitForHealth(4185, status => status.ai.ready && status.ai.active === 'v3')
    await runSmokeClient(4185)
  } finally {
    await stopServer(v3)
  }

  const fallback = startServer(4186, path.join(ROOT, 'models', 'missing-v3.pt'))
  try {
    const health = await waitForHealth(4186, status => status.ai.active === 'rule')
    assert(!health.ai.ready && !!health.ai.error, 'missing checkpoint did not report rule fallback')
    console.log('Rule fallback smoke passed')
  } finally {
    await stopServer(fallback)
  }
}

function startServer(port: number, checkpoint: string) {
  const child = spawn(process.execPath, ['node_modules/tsx/dist/cli.mjs', 'server/server.ts'], {
    cwd: ROOT,
    env: {
      ...process.env,
      PORT: String(port),
      BISMARCK_AI_MODE: 'v3',
      BISMARCK_AI_CHECKPOINT: checkpoint,
      BISMARCK_AI_PYTHON: PYTHON,
      BISMARCK_AI_DEVICE: 'cpu',
      BISMARCK_AI_TIMEOUT_MS: '30000',
      BISMARCK_ROOM_DIR: path.join(ROOT, 'server-data', 'rooms'),
    },
    stdio: ['pipe', 'pipe', 'pipe'],
  })
  child.stdout.on('data', data => process.stdout.write(`[server:${port}] ${data}`))
  child.stderr.on('data', data => process.stderr.write(`[server:${port}] ${data}`))
  return child
}

async function runSmokeClient(port: number) {
  const baseUrl = `http://127.0.0.1:${port}${BASE_PATH === '/' ? '' : BASE_PATH.slice(0, -1)}`
  await run(process.execPath, ['node_modules/tsx/dist/cli.mjs', 'server/smoke-v3.ts'], {
    BISMARCK_SMOKE_URL: baseUrl,
  })
}

function run(command: string, args: string[], extraEnv: Record<string, string>) {
  return new Promise<void>((resolve, reject) => {
    const child = spawn(command, args, {
      cwd: ROOT,
      env: { ...process.env, ...extraEnv },
      stdio: 'inherit',
    })
    child.on('exit', code => code === 0 ? resolve() : reject(new Error(`smoke client exited with ${code}`)))
    child.on('error', reject)
  })
}

async function waitForHealth(
  port: number,
  predicate: (status: Health) => boolean,
): Promise<Health> {
  const deadline = Date.now() + 45000
  while (Date.now() < deadline) {
    try {
      const base = BASE_PATH === '/' ? '' : BASE_PATH.slice(0, -1)
      const response = await fetch(`http://127.0.0.1:${port}${base}/api/health`)
      const health = await response.json() as Health
      if (predicate(health)) return health
    } catch {
      // Server may still be loading the model.
    }
    await new Promise(resolve => setTimeout(resolve, 250))
  }
  throw new Error(`server on port ${port} did not reach expected health state`)
}

async function stopServer(child: ChildProcessWithoutNullStreams) {
  if (child.exitCode !== null) return
  child.kill('SIGTERM')
  await Promise.race([
    new Promise(resolve => child.once('exit', resolve)),
    new Promise(resolve => setTimeout(resolve, 5000)),
  ])
  if (child.exitCode === null) child.kill('SIGKILL')
}

interface Health {
  ai: {
    active: 'v3' | 'rule'
    ready: boolean
    error: string | null
  }
}

function assert(value: unknown, message: string): asserts value {
  if (!value) throw new Error(message)
}

function normalizeBasePath(value: string) {
  if (!value || value === '/') return '/'
  return `/${value.replace(/^\/+|\/+$/g, '')}/`
}

main().catch(error => {
  console.error(error)
  process.exitCode = 1
})
