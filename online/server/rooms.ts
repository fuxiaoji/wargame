import * as fs from 'node:fs'
import * as path from 'node:path'
import { randomBytes } from 'node:crypto'
import { BismarckGame } from '../src/engine/game'
import type { ShipSide } from '../src/engine/types'
import {
  activeSideForPhase,
  createPlayerWireState,
  fromWireState,
  toWireState,
  type ClientAction,
  type PlayerView,
  type WireGameState,
} from '../src/engine/serialization'
import type { RoomMode } from './protocol'
import { BotController } from './neural-bot'

interface SeatState {
  token: string | null
  online: boolean
}

interface SavedRoom {
  code: string
  mode: RoomMode
  botSide: ShipSide | null
  createdAt: number
  updatedAt: number
  state: WireGameState
  seats: Record<ShipSide, SeatState>
  events: string[]
  botEngine?: 'v3' | 'rule'
}

export interface Room {
  code: string
  mode: RoomMode
  botSide: ShipSide | null
  createdAt: number
  updatedAt: number
  game: BismarckGame
  seats: Record<ShipSide, SeatState>
  events: string[]
  botEngine: 'v3' | 'rule'
}

export class RoomManager {
  private rooms = new Map<string, Room>()
  private dataDir: string
  private bot: BotController
  private queues = new Map<string, Promise<unknown>>()

  constructor(dataDir: string, bot: BotController) {
    this.dataDir = dataDir
    this.bot = bot
    fs.mkdirSync(dataDir, { recursive: true })
    this.loadAll()
  }

  async create(mode: RoomMode, requestedSide: ShipSide, botSide?: ShipSide) {
    const code = this.createCode()
    const game = new BismarckGame()
    const room: Room = {
      code,
      mode,
      botSide: mode === 'bot' ? (botSide ?? oppositeSide(requestedSide)) : null,
      createdAt: Date.now(),
      updatedAt: Date.now(),
      game,
      seats: {
        german: { token: null, online: false },
        british: { token: null, online: false },
      },
      events: ['房间已创建'],
      botEngine: 'rule',
    }
    this.rooms.set(code, room)
    const token = this.claimSeat(room, requestedSide)
    if (room.mode === 'bot' && room.botSide) {
      room.seats[room.botSide] = { token: 'bot', online: true }
      room.events.push(`${sideName(room.botSide)}由 AI 托管`)
    }
    this.save(room)
    await this.runBotTurns(room)
    return { room, token }
  }

  join(codeRaw: string, side: ShipSide, token?: string) {
    const room = this.get(codeRaw)
    if (!room) throw new Error('房间不存在')
    if (room.mode === 'bot' && room.botSide === side) throw new Error('该阵营由 AI 托管')

    const seat = room.seats[side]
    if (seat.token && token && seat.token === token) {
      seat.online = true
      room.events.push(`${sideName(side)}重连`)
      this.save(room)
      return { room, token }
    }
    if (seat.token) throw new Error(`${sideName(side)}席位已被占用`)

    const newToken = this.claimSeat(room, side)
    this.save(room)
    return { room, token: newToken }
  }

  rejoin(codeRaw: string, side: ShipSide, token: string) {
    const room = this.get(codeRaw)
    if (!room) throw new Error('房间不存在')
    const seat = room.seats[side]
    if (!seat.token || seat.token !== token) throw new Error('席位凭证无效')
    seat.online = true
    room.updatedAt = Date.now()
    this.save(room)
    return room
  }

  markOffline(codeRaw: string, side: ShipSide, token: string) {
    const room = this.get(codeRaw)
    if (!room) return
    const seat = room.seats[side]
    if (seat.token === token) {
      seat.online = false
      room.updatedAt = Date.now()
      this.save(room)
    }
  }

  get(codeRaw: string) {
    return this.rooms.get(codeRaw.trim().toUpperCase())
  }

  view(room: Room, side: ShipSide, message?: string): PlayerView {
    const activeSide = activeSideForPhase(room.game.state.phase)
    return {
      side,
      state: createPlayerWireState(room.game.state, side),
      activeSide,
      canAct: activeSide === side && !(room.mode === 'bot' && room.botSide === side),
      actions: [],
      message,
      roomCode: room.code,
      mode: room.mode,
      botEngine: room.botEngine,
      seats: {
        german: !!room.seats.german.token,
        british: !!room.seats.british.token,
        germanOnline: room.seats.german.online || room.botSide === 'german',
        britishOnline: room.seats.british.online || room.botSide === 'british',
      },
    }
  }

  async submit(codeRaw: string, side: ShipSide, token: string, action: ClientAction) {
    const room = this.get(codeRaw)
    if (!room) throw new Error('房间不存在')
    return this.withRoomLock(room.code, async () => {
      const seat = room.seats[side]
      if (!seat.token || seat.token !== token) throw new Error('席位凭证无效')
      this.applyPlayerAction(room, side, action)
      await this.runBotTurns(room)
      return room
    })
  }

  private applyPlayerAction(room: Room, side: ShipSide, action: ClientAction, fromBot = false) {
    const active = activeSideForPhase(room.game.state.phase)
    if (active !== side) throw new Error(`当前轮到${active ? sideName(active) : '无人'}行动`)
    if (!fromBot && room.mode === 'bot' && room.botSide === side) throw new Error('该阵营由 AI 托管')

    const result = applyActionToGame(room.game, action)
    if (!result.ok) throw new Error(result.error)
    room.events.push(result.message)
    room.updatedAt = Date.now()
    this.save(room)
  }

  private async runBotTurns(room: Room) {
    if (room.mode !== 'bot' || !room.botSide) return
    let guard = 0
    while (!room.game.state.gameOver && activeSideForPhase(room.game.state.phase) === room.botSide && guard < 80) {
      const selected = await this.bot.chooseAction(room.game, room.botSide, room.code)
      const action = selected.action
      if (!action) break
      room.botEngine = selected.engine
      this.applyPlayerAction(room, room.botSide, action, true)
      guard++
    }
  }

  private claimSeat(room: Room, side: ShipSide) {
    const token = randomBytes(24).toString('base64url')
    room.seats[side] = { token, online: true }
    room.events.push(`${sideName(side)}加入房间`)
    return token
  }

  private createCode() {
    for (;;) {
      const code = randomBytes(3).toString('hex').toUpperCase()
      if (!this.rooms.has(code)) return code
    }
  }

  private save(room: Room) {
    room.updatedAt = Date.now()
    const saved: SavedRoom = {
      code: room.code,
      mode: room.mode,
      botSide: room.botSide,
      createdAt: room.createdAt,
      updatedAt: room.updatedAt,
      state: toWireState(room.game.state),
      seats: room.seats,
      events: room.events.slice(-200),
      botEngine: room.botEngine,
    }
    fs.writeFileSync(this.roomPath(room.code), JSON.stringify(saved, null, 2), 'utf8')
  }

  private loadAll() {
    for (const file of fs.readdirSync(this.dataDir)) {
      if (!file.endsWith('.json')) continue
      try {
        const saved = JSON.parse(fs.readFileSync(path.join(this.dataDir, file), 'utf8')) as SavedRoom
        const game = new BismarckGame()
        game.state = fromWireState(saved.state)
        const room: Room = {
          code: saved.code,
          mode: saved.mode,
          botSide: saved.botSide,
          createdAt: saved.createdAt,
          updatedAt: saved.updatedAt,
          game,
          seats: {
            german: { ...saved.seats.german, online: false },
            british: { ...saved.seats.british, online: false },
          },
          events: saved.events ?? [],
          botEngine: saved.botEngine ?? 'rule',
        }
        this.rooms.set(room.code, room)
      } catch (error) {
        console.warn(`无法读取房间存档 ${file}:`, error)
      }
    }
  }

  private roomPath(code: string) {
    return path.join(this.dataDir, `${code}.json`)
  }

  private async withRoomLock<T>(code: string, task: () => Promise<T>): Promise<T> {
    const previous = this.queues.get(code) ?? Promise.resolve()
    const next = previous.catch(() => undefined).then(task)
    this.queues.set(code, next)
    try {
      return await next
    } finally {
      if (this.queues.get(code) === next) this.queues.delete(code)
    }
  }
}

function applyActionToGame(game: BismarckGame, action: ClientAction): { ok: boolean; error: string; message: string } {
  switch (action.type) {
    case 'setup-german': {
      const r = game.setGermanStart(action.label)
      return result(r.ok, r.error, `德军选择起始格 ${action.label}`)
    }
    case 'place-british': {
      const r = game.placeBritishToken(action.shipId, action.label)
      const ship = game.state.britishShips.find(s => s.def.id === action.shipId)
      return result(r.ok, r.error, `英军放置 ${ship?.def.name ?? action.shipId} 到 ${action.label}`)
    }
    case 'finish-setup': {
      const r = game.finishSetup()
      return result(r.ok, r.error, '英军布阵完成')
    }
    case 'move': {
      const active = game.getActivePlayer()
      const r = active === 'german'
        ? game.germanMove(action.shipId, action.targetLabel)
        : game.britishMove(action.shipId, action.targetLabel)
      return result(r.ok, r.error, `${sideName(active)}移动到 ${action.targetLabel}`)
    }
    case 'finish-german-move': {
      const r = game.finishGermanMove()
      return result(r.ok, r.error, '德军移动完成')
    }
    case 'finish-british-move': {
      const r = game.finishBritishMove()
      return result(r.ok, r.error, '英军移动完成')
    }
    case 'do-search': {
      const r = game.doSearch()
      return result(true, undefined, r.type === 'co-locate' ? `同格索敌发现德军 ${r.germanLabel}` : '同格索敌未发现')
    }
    case 'air-search': {
      const r = game.doAirSearch(action.label)
      game.state.airSearchDone = true
      return result(true, undefined, r.foundShips.length > 0 ? `航空索敌发现 ${action.label}` : `航空索敌 ${action.label} 未发现`)
    }
    case 'finish-search': {
      if (!game.state.combatPending) game.doSearch()
      const r = game.finishSearch()
      return result(r.ok, r.error, '索敌阶段完成')
    }
    case 'combat': {
      const r = game.doCombat()
      return result(true, undefined, `战斗结算：德+${r.germanVpGained}VP 英+${r.britishVpGained}VP`)
    }
    case 'transport': {
      const r = game.doTransportAttack(action.shipId)
      return result(true, undefined, r.description)
    }
    case 'skip-transport': {
      game.skipTransportAttack()
      return result(true, undefined, '德军跳过运输攻击')
    }
    case 'undo': {
      const r = game.undoLastMove(action.shipId)
      return result(r.ok, r.error, '撤销移动')
    }
  }
}

function result(ok: boolean, error: string | undefined, message: string) {
  return { ok, error: error ?? '', message }
}

function oppositeSide(side: ShipSide): ShipSide {
  return side === 'german' ? 'british' : 'german'
}

function sideName(side: ShipSide) {
  return side === 'german' ? '德军' : '英军'
}
