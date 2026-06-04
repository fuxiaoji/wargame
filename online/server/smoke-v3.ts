import WebSocket from 'ws'

const BASE_URL = process.env.BISMARCK_SMOKE_URL || 'http://127.0.0.1:4174'
const WS_URL = BASE_URL.replace(/^http/, 'ws') + '/ws'

interface Message {
  type: string
  roomCode?: string
  side?: 'german' | 'british'
  token?: string
  view?: {
    activeSide: 'german' | 'british' | null
    botEngine?: 'v3' | 'rule'
    state: {
      phase: string
      turn: number
      germanPositions: unknown[]
      britishShips: Array<{ def: { id: string } }>
    }
  }
  message?: string
}

async function main() {
  const health = await fetch(`${BASE_URL}/api/health`).then(response => response.json()) as {
    ok: boolean
    ai: { active: string; ready: boolean; device: string }
  }
  assert(health.ok, 'health endpoint is not ready')
  assert(health.ai.active === 'v3' && health.ai.ready, `expected V3 AI, got ${JSON.stringify(health.ai)}`)
  assert(health.ai.device === 'cpu', `smoke test must use CPU, got ${health.ai.device}`)

  const german = await connect()
  german.send({ type: 'create-room', mode: 'bot', side: 'german', botSide: 'british' })
  const createdGerman = await german.waitFor(message => message.type === 'created')
  assert(createdGerman.roomCode && createdGerman.token, 'German room was not created')
  german.send({
    type: 'submit-action',
    roomCode: createdGerman.roomCode,
    side: 'german',
    token: createdGerman.token,
    action: { type: 'setup-german', label: 'B7' },
  })
  const afterBritishSetup = await german.waitFor(message =>
    message.type === 'state' && message.view?.activeSide === 'german' && message.view?.state.phase === 'german-move',
  )
  assert(afterBritishSetup.view?.botEngine === 'rule', 'British setup should use the deterministic rule fallback')

  german.send({
    type: 'submit-action',
    roomCode: createdGerman.roomCode,
    side: 'german',
    token: createdGerman.token,
    action: { type: 'finish-german-move' },
  })
  const afterBritishTurn = await german.waitFor(message =>
    message.type === 'state'
      && ((message.view?.activeSide === 'german' && message.view?.state.phase === 'german-move' && message.view?.state.turn >= 2)
        || message.view?.state.phase === 'game-over'),
  )
  assert(afterBritishTurn.view?.botEngine === 'v3', 'British normal turn did not use V3')
  german.close()

  const british = await connect()
  british.send({ type: 'create-room', mode: 'bot', side: 'british', botSide: 'german' })
  const createdBritish = await british.waitFor(message => message.type === 'created')
  assert(createdBritish.view?.state.phase === 'setup-british', 'German V3 setup did not hand control to British player')
  assert(createdBritish.view?.botEngine === 'v3', 'German setup did not use V3')
  assert(createdBritish.view?.state.germanPositions.length === 0, 'German hidden position leaked to British player')
  british.close()

  const pvpGerman = await connect()
  const pvpBritish = await connect()
  pvpGerman.send({ type: 'create-room', mode: 'pvp', side: 'german' })
  const pvpCreated = await pvpGerman.waitFor(message => message.type === 'created')
  assert(pvpCreated.roomCode && pvpCreated.token, 'PvP German room was not created')
  pvpBritish.send({ type: 'join-room', roomCode: pvpCreated.roomCode, side: 'british' })
  const pvpJoined = await pvpBritish.waitFor(message => message.type === 'joined')
  assert(pvpJoined.token, 'PvP British player did not receive a seat token')

  pvpGerman.send({
    type: 'submit-action',
    roomCode: pvpCreated.roomCode,
    side: 'german',
    token: pvpCreated.token,
    action: { type: 'setup-german', label: 'B7' },
  })
  const germanSetupView = await pvpGerman.waitFor(message =>
    message.type === 'state' && message.view?.state.phase === 'setup-british' && message.view.state.germanPositions.length > 0,
  )
  const britishSetupView = await pvpBritish.waitFor(message =>
    message.type === 'state' && message.view?.state.phase === 'setup-british',
  )
  assert(germanSetupView.view?.state.germanPositions.length, 'German player cannot see its own setup')
  assert(britishSetupView.view?.state.germanPositions.length === 0, 'PvP German position leaked to British player')

  pvpBritish.send({
    type: 'submit-action',
    roomCode: pvpCreated.roomCode,
    side: 'british',
    token: pvpJoined.token,
    action: { type: 'place-british', shipId: 'hood', label: 'E7' },
  })
  const hiddenBritishView = await pvpGerman.waitFor(message =>
    message.type === 'state' && !!message.view?.state.britishShips.some(ship => ship.def.id.startsWith('hidden-british-')),
  )
  assert(!hiddenBritishView.view?.state.britishShips.some(ship => ship.def.id === 'hood'), 'British hidden identity leaked to German player')
  pvpGerman.close()
  pvpBritish.close()

  console.log(`Online smoke passed: V3 rooms ${createdGerman.roomCode}/${createdBritish.roomCode}, PvP room ${pvpCreated.roomCode}`)
}

async function connect() {
  const ws = new WebSocket(WS_URL)
  const queue: Message[] = []
  const waiters: Array<{ predicate: (message: Message) => boolean; resolve: (message: Message) => void }> = []

  ws.on('message', raw => {
    const message = JSON.parse(raw.toString()) as Message
    const waiterIndex = waiters.findIndex(waiter => waiter.predicate(message))
    if (waiterIndex >= 0) {
      waiters.splice(waiterIndex, 1)[0].resolve(message)
    } else {
      queue.push(message)
    }
  })
  await new Promise<void>((resolve, reject) => {
    ws.once('open', resolve)
    ws.once('error', reject)
  })

  return {
    send(message: object) {
      ws.send(JSON.stringify(message))
    },
    waitFor(predicate: (message: Message) => boolean) {
      const queuedIndex = queue.findIndex(predicate)
      if (queuedIndex >= 0) return Promise.resolve(queue.splice(queuedIndex, 1)[0])
      return new Promise<Message>((resolve, reject) => {
        const waiter = { predicate, resolve }
        waiters.push(waiter)
        setTimeout(() => {
          const index = waiters.indexOf(waiter)
          if (index >= 0) waiters.splice(index, 1)
          reject(new Error('timed out waiting for WebSocket state'))
        }, 30000)
      })
    },
    close() {
      ws.close()
    },
  }
}

function assert(value: unknown, message: string): asserts value {
  if (!value) throw new Error(message)
}

main().catch(error => {
  console.error(error)
  process.exitCode = 1
})
