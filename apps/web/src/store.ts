import { create } from 'zustand';
import type {
  ChatMessage,
  GameOverData,
  GameEvent,
  PublicGameState,
  RoomState,
  Seat,
  ToastItem,
} from './types';
import {
  isSoundMuted,
  setSoundMuted,
  playCardSound,
  playCutSound,
  playPickupSound,
  playWinSound,
} from './utils/sound';
import { cardLabel, SUIT_NAMES } from './utils/cards';

export interface HistoryEntry {
  id: string;
  trickNumber: number;
  text: string;
  type: 'play' | 'cut' | 'pickup' | 'win' | 'out';
  timestamp: string;
}

interface AppStore {
  playerName: string;
  roomCode: string | null;
  playerToken: string | null;
  mySeat: Seat | null;

  roomState: RoomState | null;
  gameState: PublicGameState | null;
  legalCardIds: string[];
  lastEvents: GameEvent[];
  /** Sequence id of the last event batch processed, so re-sent events aren't logged/played twice. */
  lastEventSeq: number | null;
  turnDeadline: number | undefined;
  gameOver: GameOverData | null;

  soundMuted: boolean;
  toggleSound: () => void;

  showRules: boolean;
  showHistory: boolean;
  historyLogs: HistoryEntry[];
  showChat: boolean;
  chatMessages: ChatMessage[];
  unreadChatCount: number;
  showCardNumbersOnly: boolean;
  errorMessage: string | null;
  toasts: ToastItem[];

  setPlayerName: (name: string) => void;
  setSession: (code: string, token: string, seat: Seat) => void;
  clearSession: () => void;
  setRoomState: (state: RoomState | null) => void;
  setGameState: (
    gameState: PublicGameState | null,
    legalCardIds: string[],
    events: GameEvent[],
    turnDeadline?: number,
    eventSeq?: number,
    eventsTrickNumber?: number
  ) => void;
  setGameOver: (data: GameOverData | null) => void;
  addToast: (message: string, type?: ToastItem['type']) => void;
  removeToast: (id: string) => void;
  setShowRules: (show: boolean) => void;
  setShowHistory: (show: boolean) => void;
  setShowChat: (show: boolean) => void;
  addChatMessage: (msg: ChatMessage) => void;
  setChatHistory: (messages: ChatMessage[]) => void;
  toggleCardNumbersOnly: () => void;
  setError: (msg: string | null) => void;
}

const LOCAL_NAME_KEY = 'bhabhi_player_name';
const LOCAL_TOKEN_KEY = 'bhabhi_player_token';
const LOCAL_CODE_KEY = 'bhabhi_room_code';
const LOCAL_SEAT_KEY = 'bhabhi_my_seat';

export const useStore = create<AppStore>((set, get) => ({
  playerName: localStorage.getItem(LOCAL_NAME_KEY) || '',
  roomCode: localStorage.getItem(LOCAL_CODE_KEY) || null,
  playerToken: localStorage.getItem(LOCAL_TOKEN_KEY) || null,
  mySeat: localStorage.getItem(LOCAL_SEAT_KEY) !== null
    ? parseInt(localStorage.getItem(LOCAL_SEAT_KEY)!, 10)
    : null,

  roomState: null,
  gameState: null,
  legalCardIds: [],
  lastEvents: [],
  lastEventSeq: null,
  turnDeadline: undefined,
  gameOver: null,

  soundMuted: isSoundMuted(),
  toggleSound: () => {
    const next = !get().soundMuted;
    setSoundMuted(next);
    set({ soundMuted: next });
  },

  showRules: false,
  showHistory: false,
  historyLogs: [],
  showChat: false,
  chatMessages: [],
  unreadChatCount: 0,
  showCardNumbersOnly: false,
  errorMessage: null,
  toasts: [],

  setShowChat: (show: boolean) => {
    set({ showChat: show, unreadChatCount: show ? 0 : get().unreadChatCount });
  },

  addChatMessage: (msg: ChatMessage) => {
    const isShowing = get().showChat;
    set(state => ({
      chatMessages: [...state.chatMessages.slice(-59), msg],
      unreadChatCount: isShowing ? 0 : state.unreadChatCount + 1,
    }));
  },

  setChatHistory: (messages: ChatMessage[]) => {
    set({ chatMessages: messages });
  },

  toggleCardNumbersOnly: () => {
    set(state => ({ showCardNumbersOnly: !state.showCardNumbersOnly }));
  },

  setPlayerName: (name: string) => {
    localStorage.setItem(LOCAL_NAME_KEY, name);
    set({ playerName: name });
  },

  setSession: (code: string, token: string, seat: Seat) => {
    localStorage.setItem(LOCAL_CODE_KEY, code);
    localStorage.setItem(LOCAL_TOKEN_KEY, token);
    localStorage.setItem(LOCAL_SEAT_KEY, String(seat));
    set({ roomCode: code, playerToken: token, mySeat: seat });
  },

  clearSession: () => {
    localStorage.removeItem(LOCAL_CODE_KEY);
    localStorage.removeItem(LOCAL_TOKEN_KEY);
    localStorage.removeItem(LOCAL_SEAT_KEY);
    set({
      roomCode: null,
      playerToken: null,
      mySeat: null,
      roomState: null,
      gameState: null,
      legalCardIds: [],
      lastEvents: [],
      lastEventSeq: null,
      gameOver: null,
      historyLogs: [],
      chatMessages: [],
      unreadChatCount: 0,
    });
  },

  setRoomState: (state: RoomState | null) => {
    const prev = get().roomState;
    const updates: Partial<AppStore> = { roomState: state };

    // Seats get renumbered when someone leaves the lobby: keep our own seat in sync
    if (state && typeof state.yourSeat === 'number' && state.yourSeat !== get().mySeat) {
      localStorage.setItem(LOCAL_SEAT_KEY, String(state.yourSeat));
      updates.mySeat = state.yourSeat;
    }

    // A new match (start or rematch) begins: reset the per-game log
    if (state?.status === 'playing' && prev && prev.status !== 'playing') {
      updates.historyLogs = [];
      updates.lastEvents = [];
    }
    set(updates);
  },

  setGameState: (
    gameState: PublicGameState | null,
    legalCardIds: string[],
    events: GameEvent[],
    turnDeadline?: number,
    eventSeq?: number,
    eventsTrickNumber?: number
  ) => {
    const { roomState, mySeat, lastEventSeq } = get();

    // The server re-sends the latest events with every state update (trick pause, next turn,
    // reconnects). Only log them / play sounds the first time we see this batch.
    const isNewBatch = eventSeq === undefined || eventSeq !== lastEventSeq;
    if (!isNewBatch) {
      set({ gameState, legalCardIds, turnDeadline });
      return;
    }
    const getName = (seat: Seat) => {
      if (seat === mySeat) return 'You';
      const p = roomState?.players.find(x => x.seat === seat);
      return p ? p.name : `Seat ${seat + 1}`;
    };

    // Trick number the events belong to (the state's trickNumber has already advanced
    // if this move completed a trick).
    const currentTrick = eventsTrickNumber ?? gameState?.trickNumber ?? 1;
    const newLogs: HistoryEntry[] = [];
    const cutEvent = events.find(ev => ev.type === 'CUT');

    for (const e of events) {
      const nowStr = new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' });
      if (e.type === 'CARD_PLAYED') {
        playCardSound();
        newLogs.push({
          id: Math.random().toString(36).substring(2, 9),
          trickNumber: currentTrick,
          text: `${getName(e.seat)} played ${cardLabel(e.card)}`,
          type: 'play',
          timestamp: nowStr,
        });
      } else if (e.type === 'CUT') {
        playCutSound();
        const pickup = events.find(ev => ev.type === 'PICKED_UP');
        const ledName = pickup && pickup.type === 'PICKED_UP' && pickup.ledSuit ? SUIT_NAMES[pickup.ledSuit] : 'the led suit';
        const msg = `⚡ THOLA! ${getName(e.seat)} had no ${ledName} and cut with ${cardLabel(e.card)}`;
        newLogs.push({
          id: Math.random().toString(36).substring(2, 9),
          trickNumber: currentTrick,
          text: msg,
          type: 'cut',
          timestamp: nowStr,
        });
      } else if (e.type === 'PICKED_UP') {
        playPickupSound();
        const plays = e.plays ?? [];
        const highest = plays.find(p => p.seat === e.seat && p.card.suit === e.ledSuit);
        const reason = highest ? ` (highest ${SUIT_NAMES[e.ledSuit]}: ${cardLabel(highest.card)})` : '';
        const cardList = plays.length > 0
          ? plays
              .map(p => `${cardLabel(p.card)} (${getName(p.seat)})`)
              .join(', ')
          : e.cards.map(cardLabel).join(', ');
        const who = e.seat === mySeat ? 'You' : getName(e.seat);
        const verb = e.seat === mySeat ? 'pick up' : 'picks up';
        const cutter = cutEvent && cutEvent.type === 'CUT' ? ` because ${getName(cutEvent.seat)} gave Thola` : '';
        const msg = `📥 ${who}${reason} ${verb} all ${e.cards.length} cards${cutter}: ${cardList}`;
        newLogs.push({
          id: Math.random().toString(36).substring(2, 9),
          trickNumber: currentTrick,
          text: msg,
          type: 'pickup',
          timestamp: nowStr,
        });
      } else if (e.type === 'TRICK_WON') {
        playWinSound();
        const winning = e.plays?.find(p => p.seat === e.seat);
        const withCard = winning ? ` with ${cardLabel(winning.card)}` : '';
        const msg = `🏆 ${getName(e.seat)} won Trick #${currentTrick}${withCard} — ${e.cards.length} cards discarded`;
        newLogs.push({
          id: Math.random().toString(36).substring(2, 9),
          trickNumber: currentTrick,
          text: msg,
          type: 'win',
          timestamp: nowStr,
        });
      } else if (e.type === 'PLAYER_OUT') {
        const msg = `🎉 ${getName(e.seat)} ${e.seat === mySeat ? 'are' : 'is'} SAFE (Finish #${e.finishPosition})!`;
        newLogs.push({
          id: Math.random().toString(36).substring(2, 9),
          trickNumber: currentTrick,
          text: msg,
          type: 'out',
          timestamp: nowStr,
        });
      }
    }

    set(state => ({
      gameState,
      legalCardIds,
      lastEvents: events,
      lastEventSeq: eventSeq ?? null,
      turnDeadline,
      historyLogs: [...state.historyLogs, ...newLogs].slice(-400),
    }));
  },

  setGameOver: (data: GameOverData | null) => {
    set({ gameOver: data });
  },

  addToast: (message: string, type: ToastItem['type'] = 'info') => {
    const id = Math.random().toString(36).substring(2, 9);
    set(state => ({
      toasts: [...state.toasts.slice(-4), { id, message, type }],
    }));

    setTimeout(() => {
      get().removeToast(id);
    }, 4500);
  },

  removeToast: (id: string) => {
    set(state => ({
      toasts: state.toasts.filter(t => t.id !== id),
    }));
  },

  setShowRules: (show: boolean) => set({ showRules: show }),
  setShowHistory: (show: boolean) => set({ showHistory: show }),
  setError: (msg: string | null) => set({ errorMessage: msg }),
}));
