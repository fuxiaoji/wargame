import * as fs from 'node:fs'
import * as path from 'node:path'
import { fileURLToPath } from 'node:url'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { WebSocketServer, type WebSocket } from 'ws'
import { RoomManager } from './rooms'
import type { ClientMessage, ServerMessage } from './protocol'
import type { ShipSide } from '../src/engine/types'
import { BotController } from './neural-bot'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const ROOT = path.resolve(__dirname, '..')
const PORT = parseInt(process.env.PORT || process.env.BISMARCK_ONLINE_PORT || '4174', 10)
const DATA_DIR = process.env.BISMARCK_ROOM_DIR || path.join(ROOT, 'server-data', 'rooms')
const DIST_DIR = process.env.BISMARCK_DIST_DIR || path.join(ROOT, 'dist')
const ALLOWED_ORIGINS = (process.env.BISMARCK_ALLOWED_ORIGINS || '').split(',').map(s => s.trim()).filter(Boolean)
const BASE_PATH = normalizeBasePath(process.env.BISMARCK_BASE_PATH || process.env.BASE_PATH || '/')
const WS_PATH = `${BASE_PATH === '/' ? '' : BASE_PATH.slice(0, -1)}/ws`

const bot = new BotController()
await bot.start()
const rooms = new RoomManager(DATA_DIR, bot)
const clients = new Map<WebSocket, { roomCode: string; side: ShipSide; token: string }>()

const server = createServer((req, res) => {
  setCors(req, res)
  const routedUrl = routeUrl(req.url || '/')
  if (req.method === 'OPTIONS') {
    res.writeHead(204)
    res.end()
    return
  }
  if (routedUrl === null) {
    sendNotFound(res)
    return
  }
  if (routedUrl === '/api/health') {
    sendJson(res, 200, { ok: true, service: 'bismarck-online', time: Date.now(), ai: publicBotStatus() })
    return
  }
  serveStatic(routedUrl, res)
})

const wss = new WebSocketServer({
  server,
  path: WS_PATH,
  maxPayload: 64 * 1024,
  verifyClient: ({ origin }, done) => {
    if (isAllowedOrigin(origin)) done(true)
    else done(false, 403, 'origin not allowed')
  },
})

wss.on('connection', ws => {
  ws.on('message', async raw => {
    try {
      const msg = JSON.parse(raw.toString()) as ClientMessage
      await handleMessage(ws, msg)
    } catch (error) {
      send(ws, { type: 'error', message: error instanceof Error ? error.message : '消息格式错误' })
    }
  })

  ws.on('close', () => {
    const meta = clients.get(ws)
    clients.delete(ws)
    if (meta) {
      rooms.markOffline(meta.roomCode, meta.side, meta.token)
      broadcastRoom(meta.roomCode)
    }
  })
})

async function handleMessage(ws: WebSocket, msg: ClientMessage) {
  if (msg.type === 'ping') {
    send(ws, { type: 'pong' })
    return
  }

  if (msg.type === 'create-room') {
    const { room, token } = await rooms.create(msg.mode, msg.side, msg.botSide)
    clients.set(ws, { roomCode: room.code, side: msg.side, token })
    send(ws, { type: 'created', roomCode: room.code, side: msg.side, token, view: rooms.view(room, msg.side) })
    broadcastRoom(room.code)
    return
  }

  if (msg.type === 'join-room') {
    const { room, token } = rooms.join(msg.roomCode, msg.side, msg.token)
    clients.set(ws, { roomCode: room.code, side: msg.side, token })
    send(ws, { type: 'joined', roomCode: room.code, side: msg.side, token, view: rooms.view(room, msg.side) })
    broadcastRoom(room.code)
    return
  }

  if (msg.type === 'rejoin') {
    const room = rooms.rejoin(msg.roomCode, msg.side, msg.token)
    clients.set(ws, { roomCode: room.code, side: msg.side, token: msg.token })
    send(ws, { type: 'joined', roomCode: room.code, side: msg.side, token: msg.token, view: rooms.view(room, msg.side) })
    broadcastRoom(room.code)
    return
  }

  if (msg.type === 'submit-action') {
    const room = await rooms.submit(msg.roomCode, msg.side, msg.token, msg.action)
    broadcastRoom(room.code)
  }
}

function broadcastRoom(roomCode: string) {
  const room = rooms.get(roomCode)
  if (!room) return
  for (const [ws, meta] of clients) {
    if (meta.roomCode !== room.code || ws.readyState !== ws.OPEN) continue
    send(ws, { type: 'state', view: rooms.view(room, meta.side) })
  }
}

function send(ws: WebSocket, msg: ServerMessage) {
  if (ws.readyState === ws.OPEN) ws.send(JSON.stringify(msg))
}

function sendJson(res: ServerResponse, status: number, data: unknown) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' })
  res.end(JSON.stringify(data))
}

function setCors(req: IncomingMessage, res: ServerResponse) {
  const origin = req.headers.origin
  if (!origin) return
  if (isAllowedOrigin(origin)) {
    res.setHeader('Access-Control-Allow-Origin', origin)
    res.setHeader('Vary', 'Origin')
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type')
    res.setHeader('Access-Control-Allow-Methods', 'GET,POST,OPTIONS')
  }
}

function isAllowedOrigin(origin?: string) {
  return !origin || ALLOWED_ORIGINS.length === 0 || ALLOWED_ORIGINS.includes(origin)
}

function publicBotStatus() {
  const status = bot.status
  return {
    ...status,
    checkpoint: status.checkpoint ? path.basename(status.checkpoint) : null,
    error: status.error ? 'unavailable; inspect server logs' : null,
  }
}

function routeUrl(rawUrl: string) {
  const url = new URL(rawUrl, 'http://localhost')
  if (BASE_PATH === '/') return `${url.pathname}${url.search}`
  const baseNoSlash = BASE_PATH.slice(0, -1)
  if (url.pathname === baseNoSlash) return '/'
  if (!url.pathname.startsWith(BASE_PATH)) return null
  return `${url.pathname.slice(baseNoSlash.length) || '/'}${url.search}`
}

function serveStatic(routedUrl: string, res: ServerResponse) {
  const url = new URL(routedUrl, 'http://localhost')
  const rel = decodeURIComponent(url.pathname === '/' ? '/index.html' : url.pathname)
  const root = path.resolve(DIST_DIR)
  const candidate = path.resolve(root, `.${rel}`)
  if (candidate !== root && !candidate.startsWith(`${root}${path.sep}`)) {
    res.writeHead(403)
    res.end('forbidden')
    return
  }

  const filePath = fs.existsSync(candidate) && fs.statSync(candidate).isFile()
    ? candidate
    : path.join(DIST_DIR, 'index.html')

  if (!fs.existsSync(filePath)) {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' })
    res.end('<h1>Bismarck Online</h1><p>请先运行 npm run build，或开发时运行 npm run dev。</p>')
    return
  }

  res.writeHead(200, { 'Content-Type': contentType(filePath) })
  fs.createReadStream(filePath).pipe(res)
}

function sendNotFound(res: ServerResponse) {
  res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' })
  res.end('not found')
}

function normalizeBasePath(value: string) {
  if (!value || value === '/') return '/'
  return `/${value.replace(/^\/+|\/+$/g, '')}/`
}

function contentType(filePath: string) {
  const ext = path.extname(filePath)
  if (ext === '.html') return 'text/html; charset=utf-8'
  if (ext === '.js') return 'text/javascript; charset=utf-8'
  if (ext === '.css') return 'text/css; charset=utf-8'
  if (ext === '.jpg' || ext === '.jpeg') return 'image/jpeg'
  if (ext === '.png') return 'image/png'
  if (ext === '.svg') return 'image/svg+xml'
  return 'application/octet-stream'
}

server.listen(PORT, '0.0.0.0', () => {
  console.log(`Bismarck Online listening on http://0.0.0.0:${PORT}`)
  console.log(`Base path: ${BASE_PATH}`)
  console.log(`WebSocket path: ${WS_PATH}`)
  console.log(`Room data: ${DATA_DIR}`)
})

let shuttingDown = false
function shutdown() {
  if (shuttingDown) return
  shuttingDown = true
  bot.close()
  for (const ws of wss.clients) ws.terminate()
  wss.close()
  server.close(() => process.exit(0))
  setTimeout(() => process.exit(1), 5000).unref()
}

process.on('SIGINT', shutdown)
process.on('SIGTERM', shutdown)
