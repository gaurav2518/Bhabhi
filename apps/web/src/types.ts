import type { Card, GameEvent, PublicGameState, Seat, Suit, TrickPlay } from '@bhabhi/engine';

export interface RoomPlayer {
  seat: Seat;
  name: string;
  isBot: boolean;
  connected: boolean;
}

export interface RoomState {
  code: string;
  hostSeat: Seat;
  status: 'waiting' | 'playing' | 'finished';
  turnTimerSeconds?: number;
  players: RoomPlayer[];
  /** Our own current seat (sent per-socket; seats renumber when someone leaves the lobby). */
  yourSeat?: Seat;
}

export interface GameOverData {
  bhabhiSeat: Seat | null;
  isDraw: boolean;
  finishOrder: { seat: Seat; finishPosition: number }[];
}

export interface ToastItem {
  id: string;
  message: string;
  type: 'info' | 'cut' | 'pickup' | 'out' | 'win';
}

export interface ChatMessage {
  id: string;
  sender: string;
  seat: number;
  text: string;
  timestamp: number;
  isDealer?: boolean;
}

export type { Card, GameEvent, PublicGameState, Seat, Suit, TrickPlay };
