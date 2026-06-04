import type { ShipSide } from '../src/engine/types'
import type { ClientAction, PlayerView } from '../src/engine/serialization'

export type RoomMode = 'pvp' | 'bot'

export interface ClientHello {
  type: 'create-room'
  side: ShipSide
  mode: RoomMode
  botSide?: ShipSide
}

export interface ClientJoin {
  type: 'join-room'
  roomCode: string
  side: ShipSide
  token?: string
}

export interface ClientRejoin {
  type: 'rejoin'
  roomCode: string
  side: ShipSide
  token: string
}

export interface ClientSubmitAction {
  type: 'submit-action'
  roomCode: string
  side: ShipSide
  token: string
  action: ClientAction
}

export type ClientMessage =
  | ClientHello
  | ClientJoin
  | ClientRejoin
  | ClientSubmitAction
  | { type: 'ping' }

export type ServerMessage =
  | { type: 'created'; roomCode: string; side: ShipSide; token: string; view: PlayerView }
  | { type: 'joined'; roomCode: string; side: ShipSide; token: string; view: PlayerView }
  | { type: 'state'; view: PlayerView }
  | { type: 'error'; message: string }
  | { type: 'pong' }
