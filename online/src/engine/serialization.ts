import type { GameState, HexCoord, ShipSide, ShipState } from './types'

export type WireMap<T> = Array<[string, T]>

export interface WireGameState extends Omit<GameState,
  'germanPositions' | 'britishPositions' | 'movedThisTurn' | 'failedDummies'
> {
  germanPositions: WireMap<HexCoord>
  britishPositions: WireMap<HexCoord>
  movedThisTurn: string[]
  failedDummies: string[]
}

export interface PlayerView {
  side: ShipSide
  state: WireGameState
  activeSide: ShipSide | null
  canAct: boolean
  actions: ClientAction[]
  message?: string
  roomCode: string
  mode: 'pvp' | 'bot'
  botEngine?: 'v3' | 'rule'
  seats: {
    german: boolean
    british: boolean
    germanOnline: boolean
    britishOnline: boolean
  }
}

export type ClientAction =
  | { type: 'setup-german'; label: string }
  | { type: 'place-british'; shipId: string; label: string }
  | { type: 'finish-setup' }
  | { type: 'move'; shipId: string; targetLabel: string }
  | { type: 'finish-german-move' }
  | { type: 'finish-british-move' }
  | { type: 'do-search' }
  | { type: 'air-search'; label: string }
  | { type: 'finish-search' }
  | { type: 'combat' }
  | { type: 'transport'; shipId: string }
  | { type: 'skip-transport' }
  | { type: 'undo'; shipId: string }

export function toWireState(state: GameState): WireGameState {
  return {
    ...state,
    germanShips: state.germanShips.map(cloneShip),
    britishShips: state.britishShips.map(cloneShip),
    germanPositions: Array.from(state.germanPositions.entries()).map(([k, v]) => [k, { ...v }]),
    britishPositions: Array.from(state.britishPositions.entries()).map(([k, v]) => [k, { ...v }]),
    movedThisTurn: Array.from(state.movedThisTurn),
    failedDummies: Array.from(state.failedDummies),
    vp: { ...state.vp },
  }
}

export function fromWireState(wire: WireGameState): GameState {
  return {
    ...wire,
    germanShips: wire.germanShips.map(cloneShip),
    britishShips: wire.britishShips.map(cloneShip),
    germanPositions: new Map(wire.germanPositions.map(([k, v]) => [k, { ...v }])),
    britishPositions: new Map(wire.britishPositions.map(([k, v]) => [k, { ...v }])),
    movedThisTurn: new Set(wire.movedThisTurn),
    failedDummies: new Set(wire.failedDummies),
    vp: { ...wire.vp },
  }
}

export function reviveWireState(wire: WireGameState): GameState {
  return fromWireState(wire)
}

export function activeSideForPhase(phase: GameState['phase']): ShipSide | null {
  switch (phase) {
    case 'setup-german':
    case 'german-move':
    case 'transport-attack':
      return 'german'
    case 'setup-british':
    case 'british-move':
    case 'british-search':
    case 'combat':
      return 'british'
    default:
      return null
  }
}

export function createPlayerWireState(state: GameState, side: ShipSide): WireGameState {
  const wire = toWireState(state)

  if (side === 'german') {
    const hiddenPositions: WireMap<HexCoord> = []
    wire.britishShips = wire.britishShips.map((ship, index) => {
      if (ship.revealed || ship.steps <= 0) return ship
      const hiddenId = `hidden-british-${index}`
      const pos = wire.britishPositions.find(([id]) => id === ship.def.id)?.[1]
      if (pos) hiddenPositions.push([hiddenId, pos])
      return {
        ...ship,
        def: {
          ...ship.def,
          id: hiddenId,
          name: '背面算子',
          attack: 0,
          defense: 0,
          maxSteps: 1,
          isCarrier: false,
          isDummy: true,
        },
      }
    })
    const revealedPositions = wire.britishPositions.filter(([id]) => {
      const ship = state.britishShips.find(s => s.def.id === id)
      return ship?.revealed || (ship?.steps ?? 0) <= 0
    })
    wire.britishPositions = [...revealedPositions, ...hiddenPositions]
    return wire
  }

  if (!state.germanPositionPublic && state.phase !== 'combat' && state.phase !== 'game-over') {
    wire.germanPositions = []
  }
  return wire
}

function cloneShip(ship: ShipState): ShipState {
  return {
    ...ship,
    def: { ...ship.def },
    moveTarget: ship.moveTarget ? { ...ship.moveTarget } : null,
    _prevPos: ship._prevPos ? { ...ship._prevPos } : undefined,
  }
}
