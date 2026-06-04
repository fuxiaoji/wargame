import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import * as fs from 'node:fs'
import * as path from 'node:path'
import * as readline from 'node:readline'
import { fileURLToPath } from 'node:url'
import { BismarckEnv, type GameAction, type GameObservation } from '../src/engine/env'
import type { BismarckGame } from '../src/engine/game'
import type { ClientAction } from '../src/engine/serialization'
import type { ShipSide } from '../src/engine/types'
import { chooseRuleBotAction } from './bot'
import { actionToIndex, buildActionMask, encodeObservationV3 } from './tensor-v3'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const ONLINE_ROOT = path.resolve(__dirname, '..')

interface PolicyResponse {
  id?: number
  action?: number
  prob?: number
  value?: number
  error?: string
}

export interface BotStatus {
  requested: 'v3' | 'rule'
  active: 'v3' | 'rule'
  ready: boolean
  checkpoint: string | null
  device: string | null
  error: string | null
}

export class BotController {
  private proc: ChildProcessWithoutNullStreams | null = null
  private nextId = 1
  private pending = new Map<number, { resolve: (value: PolicyResponse) => void; timer: ReturnType<typeof setTimeout> }>()
  private timeoutMs = parseInt(process.env.BISMARCK_AI_TIMEOUT_MS || '10000', 10)
  private statusValue: BotStatus

  constructor() {
    const requested = process.env.BISMARCK_AI_MODE === 'rule' ? 'rule' : 'v3'
    this.statusValue = {
      requested,
      active: 'rule',
      ready: requested === 'rule',
      checkpoint: process.env.BISMARCK_AI_CHECKPOINT || null,
      device: null,
      error: null,
    }
  }

  get status(): BotStatus {
    return { ...this.statusValue }
  }

  async start() {
    if (this.statusValue.requested === 'rule') return

    const checkpoint = this.resolveCheckpoint()
    if (!checkpoint) {
      this.statusValue.error = 'V3 checkpoint 未配置或不存在，使用规则 AI'
      console.warn(this.statusValue.error)
      return
    }

    const python = process.env.BISMARCK_AI_PYTHON || defaultPython()
    const device = process.env.BISMARCK_AI_DEVICE || 'cpu'
    const script = path.join(ONLINE_ROOT, 'ai', 'policy_server.py')
    this.statusValue.checkpoint = checkpoint

    await new Promise<void>((resolve) => {
      let settled = false
      const finish = () => {
        if (settled) return
        settled = true
        resolve()
      }

      try {
        const proc = spawn(python, [script, '--checkpoint', checkpoint, '--device', device], {
          cwd: path.join(ONLINE_ROOT, 'ai'),
          stdio: ['pipe', 'pipe', 'pipe'],
        })
        this.proc = proc
        const lines = readline.createInterface({ input: proc.stdout })
        lines.on('line', line => this.handleLine(line, finish))
        proc.stderr.on('data', data => console.error(`[V3 AI] ${String(data).trimEnd()}`))
        proc.on('error', error => {
          this.fail(`无法启动 V3 AI: ${error.message}`)
          finish()
        })
        proc.on('exit', (code, signal) => {
          this.proc = null
          this.fail(`V3 AI 退出: code=${code} signal=${signal}`)
          finish()
        })
        setTimeout(() => {
          if (!this.statusValue.ready) this.fail('V3 AI 启动超时，使用规则 AI')
          finish()
        }, this.timeoutMs)
      } catch (error) {
        this.fail(`无法启动 V3 AI: ${error instanceof Error ? error.message : String(error)}`)
        finish()
      }
    })
  }

  async chooseAction(game: BismarckGame, side: ShipSide, roomCode: string): Promise<{ action: ClientAction | null; engine: 'v3' | 'rule' }> {
    if (game.state.phase === 'setup-british' || !this.statusValue.ready || !this.proc) {
      return { action: chooseRuleBotAction(game, side), engine: 'rule' }
    }

    try {
      const env = new BismarckEnv()
      env.game = game
      const observation = env.getObservation()
      if (observation.activePlayer !== side || observation.actions.length === 0) {
        return { action: chooseRuleBotAction(game, side), engine: 'rule' }
      }
      const response = await this.request(roomCode, observation)
      if (response.error || response.action === undefined) throw new Error(response.error || 'V3 AI 未返回动作')
      const picked = observation.actions.find(action => actionToIndex(action) === response.action) ?? observation.actions[0]
      return { action: toClientAction(observation, picked), engine: 'v3' }
    } catch (error) {
      console.warn(`[V3 AI] 房间 ${roomCode} 推理失败，回退规则 AI: ${error instanceof Error ? error.message : String(error)}`)
      return { action: chooseRuleBotAction(game, side), engine: 'rule' }
    }
  }

  close() {
    this.proc?.stdin.write('__quit__\n')
    this.proc?.kill()
    this.proc = null
  }

  private request(roomCode: string, observation: GameObservation): Promise<PolicyResponse> {
    const id = this.nextId++
    const payload = {
      id,
      roomId: roomCode,
      state: Array.from(encodeObservationV3(observation)),
      mask: Array.from(buildActionMask(observation.actions)),
    }
    return new Promise((resolve, reject) => {
      if (!this.proc) {
        reject(new Error('V3 AI 未运行'))
        return
      }
      const timer = setTimeout(() => {
        this.pending.delete(id)
        reject(new Error(`V3 AI 推理超时 (${this.timeoutMs}ms)`))
      }, this.timeoutMs)
      this.pending.set(id, { resolve, timer })
      this.proc.stdin.write(`${JSON.stringify(payload)}\n`)
    })
  }

  private handleLine(line: string, onReady: () => void) {
    try {
      const message = JSON.parse(line) as PolicyResponse & { ready?: boolean; checkpoint?: string; device?: string }
      if (message.ready) {
        this.statusValue.active = 'v3'
        this.statusValue.ready = true
        this.statusValue.checkpoint = message.checkpoint ?? this.statusValue.checkpoint
        this.statusValue.device = message.device ?? null
        this.statusValue.error = null
        console.log(`V3 neural AI ready: device=${message.device} checkpoint=${message.checkpoint}`)
        onReady()
        return
      }
      if (message.id === undefined) return
      const pending = this.pending.get(message.id)
      if (!pending) return
      clearTimeout(pending.timer)
      this.pending.delete(message.id)
      pending.resolve(message)
    } catch (error) {
      console.warn(`[V3 AI] 无法解析响应: ${line}`, error)
    }
  }

  private resolveCheckpoint() {
    const configured = process.env.BISMARCK_AI_CHECKPOINT
    if (configured) {
      const resolved = path.resolve(configured)
      return fs.existsSync(resolved) ? resolved : null
    }
    const localDeploymentCopy = path.resolve(ONLINE_ROOT, 'models', 'transformer_policy_stage2e_v3.pt')
    return fs.existsSync(localDeploymentCopy) ? localDeploymentCopy : null
  }

  private fail(message: string) {
    this.statusValue.active = 'rule'
    this.statusValue.ready = false
    this.statusValue.error = message
    console.warn(message)
  }
}

function defaultPython() {
  const windowsPython = path.join(ONLINE_ROOT, '.venv', 'Scripts', 'python.exe')
  const linuxPython = path.join(ONLINE_ROOT, '.venv', 'bin', 'python')
  if (fs.existsSync(windowsPython)) return windowsPython
  if (fs.existsSync(linuxPython)) return linuxPython
  return process.platform === 'win32' ? 'python' : 'python3'
}

function toClientAction(observation: GameObservation, action: GameAction): ClientAction {
  if (observation.phase === 'setup-german' && action.params?.targetLabel) {
    return { type: 'setup-german', label: action.params.targetLabel }
  }
  if (action.type === 'move' && action.params?.shipId && action.params?.targetLabel) {
    return { type: 'move', shipId: action.params.shipId, targetLabel: action.params.targetLabel }
  }
  if (action.type === 'air-search' && action.params?.targetLabel) {
    return { type: 'air-search', label: action.params.targetLabel }
  }
  if (action.type === 'combat') return { type: 'combat' }
  if (action.type === 'transport' && action.params?.shipId) return { type: 'transport', shipId: action.params.shipId }
  if (action.type === 'finish-phase') {
    if (observation.phase === 'german-move') return { type: 'finish-german-move' }
    if (observation.phase === 'british-move') return { type: 'finish-british-move' }
    if (observation.phase === 'british-search') return { type: 'finish-search' }
    if (observation.phase === 'transport-attack') return { type: 'skip-transport' }
    if (observation.phase === 'setup-british') return { type: 'finish-setup' }
  }
  throw new Error(`无法转换 V3 动作: phase=${observation.phase} type=${action.type}`)
}
