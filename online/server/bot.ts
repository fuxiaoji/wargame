import type { BismarckGame } from '../src/engine/game'
import type { ClientAction } from '../src/engine/serialization'
import type { ShipSide } from '../src/engine/types'
import { BismarckEnv } from '../src/engine/env'
import { BRITISH_FIXED_POSITIONS } from '../src/engine/setup'
import { GERMAN_START_HEXES, hexToLabel } from '../src/engine/map'

const BRITISH_SETUP = ['E7', 'E5', 'D5', 'C7', 'B6', 'F6', 'F5', 'F3', 'E3', 'D1', 'C1', 'F2']
const ROUTES = ['F7', 'E7', 'D8', 'E5', 'E4', 'D5', 'C4', 'D3']

export function chooseRuleBotAction(game: BismarckGame, side: ShipSide): ClientAction | null {
  const active = game.getActivePlayer()
  if (active !== side || game.state.gameOver) return null

  if (game.state.phase === 'setup-british') {
    return placeBritishSetup(game)
  }

  const env = new BismarckEnv()
  env.game = game
  const actions = env.getActions()
  if (actions.length === 0) return null

  if (game.state.phase === 'setup-german') {
    return { type: 'setup-german', label: 'B7' }
  }

  if (game.state.phase === 'german-move') {
    const move = actions.find(a => a.type === 'move')
    const shipId = move?.params?.shipId
    if (!shipId) return { type: 'finish-german-move' }
    for (const label of ROUTES) {
      const picked = actions.find(a => a.type === 'move' && a.params?.shipId === shipId && a.params.targetLabel === label)
      if (picked?.params?.targetLabel) return { type: 'move', shipId, targetLabel: picked.params.targetLabel }
    }
    if (move.params?.targetLabel) return { type: 'move', shipId, targetLabel: move.params.targetLabel }
  }

  if (game.state.phase === 'british-move') {
    const move = actions.find(a => a.type === 'move')
    const shipId = move?.params?.shipId
    if (!shipId) return { type: 'finish-british-move' }
    const current = currentLabel(game, shipId, 'british')
    const preferred = game.state.bismarckFound ? ['F7', 'F6', 'E7', 'D8', 'E5', 'D5'] : ['D3', 'C4', 'E5', 'F7', 'D8']
    for (const label of preferred) {
      const picked = actions.find(a => a.type === 'move' && a.params?.shipId === shipId && a.params.targetLabel === label)
      if (picked?.params?.targetLabel) return { type: 'move', shipId, targetLabel: picked.params.targetLabel }
    }
    if (current) {
      const stay = actions.find(a => a.type === 'move' && a.params?.shipId === shipId && a.params.targetLabel === current)
      if (stay?.params?.targetLabel) return { type: 'move', shipId, targetLabel: stay.params.targetLabel }
    }
    if (move.params?.targetLabel) return { type: 'move', shipId, targetLabel: move.params.targetLabel }
  }

  if (game.state.phase === 'british-search') {
    for (const label of ['F7', 'F6', 'E7', 'D8', 'E5']) {
      const air = actions.find(a => a.type === 'air-search' && a.params?.targetLabel === label)
      if (air?.params?.targetLabel) return { type: 'air-search', label: air.params.targetLabel }
    }
    if (game.state.airSearchDone || !actions.some(a => a.type === 'air-search')) return { type: 'finish-search' }
    const air = actions.find(a => a.type === 'air-search')
    if (air?.params?.targetLabel) return { type: 'air-search', label: air.params.targetLabel }
  }

  if (game.state.phase === 'combat') return { type: 'combat' }

  if (game.state.phase === 'transport-attack') {
    const transport = actions.find(a => a.type === 'transport')
    if (transport?.params?.shipId) return { type: 'transport', shipId: transport.params.shipId }
    return { type: 'skip-transport' }
  }

  return null
}

function placeBritishSetup(game: BismarckGame): ClientAction {
  for (const [label, shipIds] of Object.entries(BRITISH_FIXED_POSITIONS)) {
    for (const shipId of shipIds) {
      if (!game.state.britishPositions.has(shipId)) return { type: 'place-british', shipId, label }
    }
  }

  const used = new Set(GERMAN_START_HEXES)
  const ship = game.state.britishShips.find(s => !game.state.britishPositions.has(s.def.id))
  if (!ship) return { type: 'finish-setup' }

  for (const label of BRITISH_SETUP) {
    if (!used.has(label)) return { type: 'place-british', shipId: ship.def.id, label }
  }
  return { type: 'place-british', shipId: ship.def.id, label: 'E5' }
}

function currentLabel(game: BismarckGame, shipId: string, side: ShipSide) {
  const pos = side === 'german' ? game.state.germanPositions.get(shipId) : game.state.britishPositions.get(shipId)
  return pos ? hexToLabel(pos) : null
}
