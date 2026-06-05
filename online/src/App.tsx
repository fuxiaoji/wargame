import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type React from 'react'
import { HexMap } from './ui/components/HexMap'
import type { ShipSide } from './engine/types'
import type { ClientAction, PlayerView } from './engine/serialization'
import { reviveWireState } from './engine/serialization'
import { GERMAN_START_HEXES, hexToLabel } from './engine/map'
import { getBritishReachableLabels, getGermanReachableLabels, getShipSpeed } from './engine/movement'
import { getAirSearchTargets } from './engine/search'
import { getTransportAttackers } from './engine/transport'
import { canMoveBeforeDetection } from './engine/units'

type ConnectionState = 'idle' | 'connecting' | 'connected' | 'offline'

interface Session {
  roomCode: string
  side: ShipSide
  token: string
}

const SESSION_KEY = 'bismarck-online-session'
const BASE_PATH = import.meta.env.BASE_URL || '/'

export default function App() {
  const wsRef = useRef<WebSocket | null>(null)
  const [connection, setConnection] = useState<ConnectionState>('idle')
  const [view, setView] = useState<PlayerView | null>(null)
  const [session, setSession] = useState<Session | null>(() => loadSession())
  const [error, setError] = useState('')
  const [roomCodeInput, setRoomCodeInput] = useState('')
  const [selectedSide, setSelectedSide] = useState<ShipSide>('german')

  const connect = useCallback(() => {
    if (wsRef.current?.readyState === WebSocket.OPEN || wsRef.current?.readyState === WebSocket.CONNECTING) return wsRef.current
    setConnection('connecting')
    const proto = location.protocol === 'https:' ? 'wss' : 'ws'
    const ws = new WebSocket(`${proto}://${location.host}${BASE_PATH}ws`)
    wsRef.current = ws

    ws.onopen = () => {
      setConnection('connected')
      const saved = loadSession()
      if (saved) ws.send(JSON.stringify({ type: 'rejoin', ...saved }))
    }
    ws.onclose = () => setConnection('offline')
    ws.onerror = () => setConnection('offline')
    ws.onmessage = event => {
      const msg = JSON.parse(event.data)
      if (msg.type === 'error') {
        setError(msg.message)
        setTimeout(() => setError(''), 3500)
        return
      }
      if (msg.type === 'created' || msg.type === 'joined') {
        const next = { roomCode: msg.roomCode, side: msg.side, token: msg.token }
        saveSession(next)
        setSession(next)
        setView(msg.view)
      }
      if (msg.type === 'state') setView(msg.view)
    }
    return ws
  }, [])

  useEffect(() => {
    connect()
    return () => wsRef.current?.close()
  }, [connect])

  const send = useCallback((payload: object) => {
    const ws = connect()
    if (!ws) return
    const raw = JSON.stringify(payload)
    if (ws.readyState === WebSocket.OPEN) ws.send(raw)
    else ws.addEventListener('open', () => ws.send(raw), { once: true })
  }, [connect])

  const submit = useCallback((action: ClientAction) => {
    if (!session) return
    send({ type: 'submit-action', ...session, action })
  }, [send, session])

  const createRoom = (mode: 'pvp' | 'bot', side: ShipSide) => {
    clearSession()
    setSession(null)
    setView(null)
    send({ type: 'create-room', mode, side, botSide: mode === 'bot' ? oppositeSide(side) : undefined })
  }

  const joinRoom = () => {
    if (!roomCodeInput.trim()) return
    clearSession()
    setSession(null)
    setView(null)
    send({ type: 'join-room', roomCode: roomCodeInput.trim().toUpperCase(), side: selectedSide })
  }

  const leave = () => {
    clearSession()
    setSession(null)
    setView(null)
  }

  if (!view || !session) {
    return (
      <main className="app-shell home">
        <section className="hero">
          <div>
            <p className="eyebrow">Sink the Bismarck Online</p>
            <h1>击沉俾斯麦号</h1>
            <p className="subtitle">公网房间码联机，或直接和服务器 AI 对战。</p>
          </div>
          <ConnectionBadge state={connection} />
        </section>

        {error && <div className="banner error">{error}</div>}

        <section className="home-grid">
          <div className="panel">
            <h2>创建真人房间</h2>
            <p>创建后把房间码发给另一名玩家。</p>
            <SidePicker value={selectedSide} onChange={setSelectedSide} />
            <button className="primary" onClick={() => createRoom('pvp', selectedSide)}>创建房间</button>
          </div>

          <div className="panel">
            <h2>加入房间</h2>
            <p>输入对方给你的房间码并选择阵营。</p>
            <input value={roomCodeInput} onChange={e => setRoomCodeInput(e.target.value.toUpperCase())} placeholder="房间码" />
            <SidePicker value={selectedSide} onChange={setSelectedSide} />
            <button className="primary" onClick={joinRoom}>加入</button>
          </div>

          <div className="panel">
            <h2>人机对战</h2>
            <p>服务器使用训练好的 V3 神经网络，异常时自动回退规则 AI。</p>
            <SidePicker value={selectedSide} onChange={setSelectedSide} />
            <button className="primary" onClick={() => createRoom('bot', selectedSide)}>开始人机</button>
          </div>
        </section>
      </main>
    )
  }

  return <GameRoom view={view} session={session} connection={connection} error={error} onSubmit={submit} onLeave={leave} />
}

function GameRoom({
  view,
  session,
  connection,
  error,
  onSubmit,
  onLeave,
}: {
  view: PlayerView
  session: Session
  connection: ConnectionState
  error: string
  onSubmit: (action: ClientAction) => void
  onLeave: () => void
}) {
  const gameState = useMemo(() => reviveWireState(view.state), [view.state])
  const [selectedHex, setSelectedHex] = useState<string | null>(null)
  const [selectedShip, setSelectedShip] = useState<string | null>(null)
  const [selectedBritishToken, setSelectedBritishToken] = useState<string | null>(null)
  const [highlighted, setHighlighted] = useState<Set<string>>(new Set())
  const [hoveredHex, setHoveredHex] = useState<string | null>(null)
  const [mapZoom, setMapZoom] = useState(() => parseFloat(localStorage.getItem('bismarck_online_map_zoom') || '0.72'))
  const [tokenScale, setTokenScale] = useState(() => parseFloat(localStorage.getItem('bismarck_online_token_scale') || '1'))
  const [displayMode, setDisplayMode] = useState<'token' | 'sprite'>(() => (localStorage.getItem('bismarck_online_display_mode') as 'token' | 'sprite') || 'token')

  const isMyTurn = view.canAct
  const showGermanPositions = session.side === 'german' || gameState.germanPositionPublic || gameState.phase === 'combat' || gameState.phase === 'game-over'

  const selectShip = (shipId: string) => {
    setSelectedShip(shipId)
    setSelectedHex(null)
    const ship = [...gameState.germanShips, ...gameState.britishShips].find(s => s.def.id === shipId)
    if (!ship) return
    const pos = ship.def.side === 'german' ? gameState.germanPositions.get(shipId) : gameState.britishPositions.get(shipId)
    if (!pos) return
    const labels = ship.def.side === 'german'
      ? getGermanReachableLabels(ship, pos)
      : getBritishReachableLabels(gameState, ship, pos)
    setHighlighted(new Set(labels))
  }

  const onHexClick = (label: string) => {
    setSelectedHex(label)
    if (gameState.phase === 'setup-german' && isMyTurn && session.side === 'german') {
      onSubmit({ type: 'setup-german', label })
      return
    }
    if (selectedShip && highlighted.has(label) && isMyTurn) {
      onSubmit({ type: 'move', shipId: selectedShip, targetLabel: label })
      setSelectedShip(null)
      setSelectedHex(null)
      setHighlighted(new Set())
    }
  }

  const copyInvite = async () => {
    await navigator.clipboard?.writeText(`${location.origin}${BASE_PATH} 房间码 ${session.roomCode}`)
  }

  return (
    <main className="app-shell game">
      <header className="topbar">
        <div>
          <div className="room-line">
            <strong>房间 {session.roomCode}</strong>
            <button className="ghost" onClick={copyInvite}>复制邀请</button>
          </div>
          <div className="muted">
            你是{sideName(session.side)} · {view.mode === 'bot' ? `人机对战 · ${view.botEngine === 'v3' ? 'V3 神经网络' : '规则 AI'}` : '真人联机'} · {phaseName(gameState.phase)}
          </div>
        </div>
        <div className="top-actions">
          <ConnectionBadge state={connection} />
          <span className={view.seats.germanOnline ? 'online' : 'offline'}>德</span>
          <span className={view.seats.britishOnline ? 'online' : 'offline'}>英</span>
          <button className="ghost" onClick={onLeave}>退出</button>
        </div>
      </header>

      {error && <div className="banner error">{error}</div>}
      {view.message && <div className="banner">{view.message}</div>}

      <section className="score-strip">
        <span>回合 {gameState.turn}/18</span>
        <span className="red">德军 VP {gameState.vp.german}</span>
        <span className="blue">英军 VP {gameState.vp.british}</span>
        <span>{isMyTurn ? '轮到你行动' : view.activeSide ? `等待${sideName(view.activeSide)}` : '对局结束'}</span>
      </section>

      <section className="board-layout">
        <section className="map-column">
          <MapToolbar
            mapZoom={mapZoom}
            tokenScale={tokenScale}
            displayMode={displayMode}
            onZoomChange={value => {
              setMapZoom(value)
              localStorage.setItem('bismarck_online_map_zoom', String(value))
            }}
            onTokenScaleChange={value => {
              setTokenScale(value)
              localStorage.setItem('bismarck_online_token_scale', String(value))
            }}
            onDisplayModeChange={value => {
              setDisplayMode(value)
              localStorage.setItem('bismarck_online_display_mode', value)
            }}
          />
          <MapInfoPanel
            gameState={gameState}
            side={session.side}
            selectedHex={selectedHex}
            hoveredHex={hoveredHex}
            selectedShip={selectedShip}
            showGermanPositions={showGermanPositions}
          />
          <HexMap
            gameState={gameState}
            highlightedHexes={highlighted}
            selectedHex={selectedHex}
            showGermanPositions={showGermanPositions}
            transportRevealedHex={gameState.transportRevealedHex}
            onHexClick={onHexClick}
            onHexHover={setHoveredHex}
            mapScale={0.92}
            mapOffX={-52}
            mapOffY={-41}
            tokenScale={tokenScale}
            zoom={mapZoom}
            selectedShip={selectedShip}
            displayMode={displayMode}
          />
        </section>
        <aside className="side-panel">
          {!isMyTurn && !gameState.gameOver && <div className="panel wait">等待对手行动...</div>}
          {gameState.gameOver && <VictoryPanel winner={gameState.winner} reason={gameState.victoryReason} />}
          {isMyTurn && gameState.phase === 'setup-german' && (
            <Panel title="德军初始布置">
              <div className="button-row">{GERMAN_START_HEXES.map(label => <button key={label} onClick={() => onSubmit({ type: 'setup-german', label })}>{label}</button>)}</div>
            </Panel>
          )}
          {isMyTurn && gameState.phase === 'setup-british' && (
            <BritishSetupPanel
              selected={selectedBritishToken}
              selectedHex={selectedHex}
              onSelect={setSelectedBritishToken}
              onPlace={(shipId: string, label: string) => {
                onSubmit({ type: 'place-british', shipId, label })
                setSelectedBritishToken(null)
              }}
              onFinish={() => onSubmit({ type: 'finish-setup' })}
              gameState={gameState}
            />
          )}
          {isMyTurn && gameState.phase === 'german-move' && session.side === 'german' && (
            <MovePanel side="german" gameState={gameState} selectedShip={selectedShip} selectedHex={selectedHex} onSelect={selectShip} onFinish={() => onSubmit({ type: 'finish-german-move' })} />
          )}
          {isMyTurn && gameState.phase === 'british-move' && session.side === 'british' && (
            <MovePanel side="british" gameState={gameState} selectedShip={selectedShip} selectedHex={selectedHex} onSelect={selectShip} onFinish={() => onSubmit({ type: 'finish-british-move' })} />
          )}
          {isMyTurn && gameState.phase === 'british-search' && (
            <SearchPanel gameState={gameState} onSubmit={onSubmit} />
          )}
          {isMyTurn && gameState.phase === 'combat' && (
            <Panel title="战斗">
              <p>双方接触，必须结算战斗。</p>
              <button className="danger" onClick={() => onSubmit({ type: 'combat' })}>结算战斗</button>
            </Panel>
          )}
          {isMyTurn && gameState.phase === 'transport-attack' && (
            <TransportPanel gameState={gameState} onSubmit={onSubmit} />
          )}
        </aside>
      </section>
    </main>
  )
}

function MapToolbar({
  mapZoom,
  tokenScale,
  displayMode,
  onZoomChange,
  onTokenScaleChange,
  onDisplayModeChange,
}: {
  mapZoom: number
  tokenScale: number
  displayMode: 'token' | 'sprite'
  onZoomChange: (value: number) => void
  onTokenScaleChange: (value: number) => void
  onDisplayModeChange: (value: 'token' | 'sprite') => void
}) {
  return (
    <div className="map-toolbar">
      <label>
        <span>地图 {Math.round(mapZoom * 100)}%</span>
        <input type="range" min="0.45" max="1.4" step="0.05" value={mapZoom} onChange={e => onZoomChange(parseFloat(e.target.value))} />
      </label>
      <label>
        <span>算子 {Math.round(tokenScale * 100)}%</span>
        <input type="range" min="0.7" max="1.5" step="0.05" value={tokenScale} onChange={e => onTokenScaleChange(parseFloat(e.target.value))} />
      </label>
      <div className="mode-toggle">
        <button className={displayMode === 'token' ? 'active' : ''} onClick={() => onDisplayModeChange('token')}>方块</button>
        <button className={displayMode === 'sprite' ? 'active' : ''} onClick={() => onDisplayModeChange('sprite')}>素材</button>
      </div>
    </div>
  )
}

function MapInfoPanel({
  gameState,
  side,
  selectedHex,
  hoveredHex,
  selectedShip,
  showGermanPositions,
}: {
  gameState: any
  side: ShipSide
  selectedHex: string | null
  hoveredHex: string | null
  selectedShip: string | null
  showGermanPositions: boolean
}) {
  const focusHex = selectedHex || hoveredHex
  const visibleShips = [
    ...visibleShipRows(gameState.germanShips, gameState.germanPositions, showGermanPositions),
    ...visibleShipRows(gameState.britishShips, gameState.britishPositions, true),
  ].filter(row => !focusHex || row.label === focusHex)
  const selected = [...gameState.germanShips, ...gameState.britishShips].find((ship: any) => ship.def.id === selectedShip)

  return (
    <div className="map-info">
      <div>
        <strong>{focusHex ? `格位 ${focusHex}` : '地图信息'}</strong>
        <span>{selected ? `已选 ${selected.def.name}` : side === 'german' ? '德军视角' : '英军视角'}</span>
      </div>
      <div className="map-tags">
        <span>起点 A5/A6/B7</span>
        <span>斯卡帕 D8</span>
        <span>布雷斯特 F7</span>
        <span>航线 D2-D3-C4-C5 / E4-E5</span>
        <span>陆地 D7/E6</span>
      </div>
      <div className="position-list">
        {visibleShips.length > 0
          ? visibleShips.map(row => <span key={row.key}>{row.name} · {row.label} · Step {row.steps}</span>)
          : <span>{focusHex ? '该格暂无可见算子' : '点击或悬停地图格查看可见算子'}</span>}
      </div>
    </div>
  )
}

function visibleShipRows(ships: any[], positions: Map<string, any>, visible: boolean) {
  if (!visible) return []
  return ships
    .filter(ship => ship.steps > 0)
    .map(ship => {
      const pos = positions.get(ship.def.id)
      const label = pos ? hexToLabel(pos) : null
      return label ? {
        key: ship.def.id,
        name: ship.def.name,
        label,
        steps: `${ship.steps}/${ship.def.maxSteps}`,
      } : null
    })
    .filter(Boolean) as Array<{ key: string; name: string; label: string; steps: string }>
}

function BritishSetupPanel({ gameState, selected, selectedHex, onSelect, onPlace, onFinish }: any) {
  const unplaced = gameState.britishShips.filter((s: any) => !gameState.britishPositions.has(s.def.id))
  return (
    <Panel title="英军初始布置">
      <div className="ship-grid">
        {unplaced.map((ship: any) => (
          <button key={ship.def.id} className={selected === ship.def.id ? 'selected' : ''} onClick={() => onSelect(ship.def.id)}>{ship.def.name}</button>
        ))}
      </div>
      {selected && selectedHex && <button className="primary" onClick={() => onPlace(selected, selectedHex)}>放置到 {selectedHex}</button>}
      <button disabled={unplaced.length > 0} onClick={onFinish}>布阵完成</button>
      <p className="muted">剩余 {unplaced.length} 个算子。先选算子，再点地图格。</p>
    </Panel>
  )
}

function MovePanel({ side, gameState, selectedShip, selectedHex, onSelect, onFinish }: any) {
  const ships = side === 'german' ? gameState.germanShips : gameState.britishShips
  return (
    <Panel title={`${sideName(side)}移动`}>
      <div className="ship-list">
        {ships.filter((s: any) => s.steps > 0).map((ship: any) => {
          const movable = side === 'german' || gameState.bismarckFound || canMoveBeforeDetection(ship.def)
          const pos = side === 'german' ? gameState.germanPositions.get(ship.def.id) : gameState.britishPositions.get(ship.def.id)
          return (
            <button key={ship.def.id} disabled={!movable} className={selectedShip === ship.def.id ? 'selected ship-card' : 'ship-card'} onClick={() => movable && onSelect(ship.def.id)}>
              <strong>{ship.def.name}</strong>
              <span>Step {ship.steps}/{ship.def.maxSteps} · 速 {getShipSpeed(ship)} · {pos ? hexToLabel(pos) : '?'}</span>
              {selectedShip === ship.def.id && selectedHex && <span className="target">目标 {selectedHex}</span>}
            </button>
          )
        })}
      </div>
      <button className="primary" onClick={onFinish}>移动完成</button>
    </Panel>
  )
}

function SearchPanel({ gameState, onSubmit }: { gameState: any; onSubmit: (action: ClientAction) => void }) {
  const ark = gameState.britishShips.find((s: any) => s.def.id === 'ark-royal' && s.steps > 0)
  const pos = ark ? gameState.britishPositions.get('ark-royal') : null
  const targets: string[] = pos && !gameState.airSearchDone ? getAirSearchTargets(gameState, pos) : []
  return (
    <Panel title="英军索敌">
      {targets.length > 0 && (
        <>
          <p>皇家方舟号可航空索敌。</p>
          <div className="button-row">{targets.map(label => <button key={label} onClick={() => onSubmit({ type: 'air-search', label })}>{label}</button>)}</div>
        </>
      )}
      <button className="primary" onClick={() => onSubmit({ type: 'finish-search' })}>同格索敌并结束</button>
    </Panel>
  )
}

function TransportPanel({ gameState, onSubmit }: { gameState: any; onSubmit: (action: ClientAction) => void }) {
  const attackers = getTransportAttackers(gameState)
  return (
    <Panel title="攻击运输舰队">
      {attackers.map(ship => <button key={ship.def.id} onClick={() => onSubmit({ type: 'transport', shipId: ship.def.id })}>{ship.def.name} 攻击</button>)}
      <button onClick={() => onSubmit({ type: 'skip-transport' })}>跳过</button>
    </Panel>
  )
}

function VictoryPanel({ winner, reason }: { winner: ShipSide | null; reason: string }) {
  return <Panel title="对局结束"><h3>{winner ? `${sideName(winner)}胜利` : '无胜者'}</h3><p>{reason}</p></Panel>
}

function Panel({ title, children }: { title: string; children: React.ReactNode }) {
  return <div className="panel"><h2>{title}</h2>{children}</div>
}

function SidePicker({ value, onChange }: { value: ShipSide; onChange: (side: ShipSide) => void }) {
  return (
    <div className="segmented">
      <button className={value === 'german' ? 'active' : ''} onClick={() => onChange('german')}>德军</button>
      <button className={value === 'british' ? 'active' : ''} onClick={() => onChange('british')}>英军</button>
    </div>
  )
}

function ConnectionBadge({ state }: { state: ConnectionState }) {
  return <span className={`conn ${state}`}>{state === 'connected' ? '已连接' : state === 'connecting' ? '连接中' : state === 'offline' ? '离线' : '待连接'}</span>
}

function loadSession(): Session | null {
  try {
    const raw = localStorage.getItem(SESSION_KEY)
    return raw ? JSON.parse(raw) : null
  } catch { return null }
}

function saveSession(session: Session) {
  localStorage.setItem(SESSION_KEY, JSON.stringify(session))
}

function clearSession() {
  localStorage.removeItem(SESSION_KEY)
}

function oppositeSide(side: ShipSide): ShipSide {
  return side === 'german' ? 'british' : 'german'
}

function sideName(side: ShipSide) {
  return side === 'german' ? '德军' : '英军'
}

function phaseName(phase: string) {
  const names: Record<string, string> = {
    'setup-german': '德军布置',
    'setup-british': '英军布置',
    'german-move': '德军移动',
    'british-move': '英军移动',
    'british-search': '英军索敌',
    combat: '战斗',
    'transport-attack': '运输攻击',
    'game-over': '结束',
  }
  return names[phase] ?? phase
}
