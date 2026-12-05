import http from 'node:http';
import express, { Request, Response } from 'express';
import cors from 'cors';
import { Server, Socket } from 'socket.io';
import { customAlphabet, nanoid } from 'nanoid';
import {
  applyMove,
  Card,
  createGame,
  GameEvent,
  GameState,
  getLegalMoves,
  getPublicView,
  IllegalMoveError,
  Seat,
  Suit,
  TrickPlay,
} from '@bhabhi/engine';
import { chooseBotMove } from './bots';
import { getDealerChatbotReply } from './chatbot';

const PORT = Number(process.env.PORT) || 3001;
const rawOrigin = process.env.CLIENT_ORIGIN;
const corsOrigin = rawOrigin
  ? rawOrigin === '*'
    ? '*'
    : rawOrigin.includes(',')
    ? rawOrigin.split(',').map((s) => s.trim())
    : rawOrigin
  : true;
const TURN_TIMEOUT_MS = 30_000;
const BOT_DELAY_MS = 1500; // 1.5 seconds wait time as requested
const RECONNECT_HOLD_MS = 120_000;
const EMPTY_ROOM_CLEANUP_MS = 10 * 60 * 1000; // 10 minutes

// 5-character uppercase code without 0, O, 1, I
const ROOM_CODE_ALPHABET = '23456789ABCDEFGHJKLMNPQRSTUVWXYZ';
const generateRoomCode = customAlphabet(ROOM_CODE_ALPHABET, 5);

export interface ChatMessage {
  id: string;
  sender: string;
  seat: number;
  text: string;
  timestamp: number;
  isDealer?: boolean;
}

interface RoomPlayer {
  seat: Seat;
  name: string;
  isBot: boolean;
  connected: boolean;
  token: string;
  socketId: string | null;
  disconnectTimeout?: NodeJS.Timeout;
}

export interface Room {
  code: string;
  hostSeat: Seat;
  status: 'waiting' | 'playing' | 'finished';
  players: RoomPlayer[];
  gameState: GameState | null;
  lastEvents: GameEvent[];
  turnTimerSeconds: number; // 0 for no limit, or 30, 45, 60, 90 (default 60)
  chatMessages: ChatMessage[];
  knownVoids: Map<Seat, Set<string>>;
  /** Increments on every applied move so clients can process each batch of events exactly once. */
  eventSeq: number;
  /** Trick number the last events belong to (state.trickNumber advances when a trick resolves). */
  lastEventsTrick: number;
  /** True while a just-completed trick is displayed before play continues. No moves accepted. */
  trickPaused: boolean;
  turnTimer?: NodeJS.Timeout;
  turnDeadline?: number;
  botTurnTimer?: NodeJS.Timeout;
  trickPauseTimer?: NodeJS.Timeout;
  emptyCleanupTimer?: NodeJS.Timeout;
}

const TRICK_PAUSE_MS = 1500;

const rooms = new Map<string, Room>();
const socketToRoom = new Map<string, { code: string; token: string }>();

const app = express();
app.use(cors({ origin: corsOrigin, credentials: true }));
app.use(express.json());

// Health check endpoint
app.get('/health', (_req: Request, res: Response) => {
  res.json({ ok: true });
});

const server = http.createServer(app);
const io = new Server(server, {
  cors: {
    origin: corsOrigin,
    methods: ['GET', 'POST'],
    credentials: true,
  },
});

function getRoomStatePayload(room: Room) {
  return {
    code: room.code,
    hostSeat: room.hostSeat,
    status: room.status,
    turnTimerSeconds: room.turnTimerSeconds ?? 60,
    players: room.players.map(p => ({
      seat: p.seat,
      name: p.name,
      isBot: p.isBot,
      connected: p.connected,
    })),
  };
}

function broadcastRoomState(room: Room) {
  const payload = getRoomStatePayload(room);
  // Seats are renumbered when someone leaves the lobby, so tell each player their current seat.
  const seatedSockets: string[] = [];
  for (const p of room.players) {
    if (p.socketId) {
      seatedSockets.push(p.socketId);
      io.to(p.socketId).emit('room:state', { ...payload, yourSeat: p.seat });
    }
  }
  io.to(room.code).except(seatedSockets).emit('room:state', payload);
}

function getEventsPayload(room: Room) {
  return {
    events: room.lastEvents,
    eventSeq: room.eventSeq,
    eventsTrickNumber: room.lastEventsTrick,
  };
}

/** Removes a player from a lobby (waiting room), renumbering seats and keeping the host pointer valid. */
function removeLobbyPlayer(room: Room, index: number) {
  const removed = room.players[index];
  if (!removed) return;
  if (removed.disconnectTimeout) clearTimeout(removed.disconnectTimeout);
  room.players.splice(index, 1);
  room.players.forEach((p, idx) => {
    p.seat = idx;
  });
  if (removed.seat === room.hostSeat) {
    // Hand host to the first remaining human, falling back to seat 0
    const nextHost = room.players.find(p => !p.isBot);
    room.hostSeat = nextHost ? nextHost.seat : 0;
  } else if (removed.seat < room.hostSeat) {
    room.hostSeat -= 1;
  }
}

function convertToBot(room: Room, player: RoomPlayer) {
  player.isBot = true;
  player.connected = false;
  player.socketId = null;
  player.name = `${player.name.replace(/\s*\(Bot\)$/, '')} (Bot)`;
  // If it's this seat's turn (and we're not mid trick-display), restart the turn so the bot plays
  if (
    room.status === 'playing' &&
    room.gameState &&
    room.gameState.turnSeat === player.seat &&
    !room.trickPaused
  ) {
    triggerTurn(room);
  }
}

function broadcastGameState(room: Room) {
  if (!room.gameState) return;

  for (const player of room.players) {
    if (player.socketId) {
      const publicView = getPublicView(room.gameState, player.seat);
      const isMyTurn = room.gameState.turnSeat === player.seat && !player.isBot;
      const legalCardIds = isMyTurn
        ? getLegalMoves(room.gameState, player.seat).map(c => c.id)
        : [];

      io.to(player.socketId).emit('game:state', {
        gameState: publicView,
        legalCardIds,
        ...getEventsPayload(room),
        turnDeadline: room.turnDeadline,
      });
    }
  }

  // If spectators or connected sockets without seats exist
  io.to(room.code).except(room.players.filter(p => !!p.socketId).map(p => p.socketId!)).emit('game:state', {
    gameState: getPublicView(room.gameState, null),
    legalCardIds: [],
    ...getEventsPayload(room),
    turnDeadline: room.turnDeadline,
  });
}

function broadcastGameStateWithTrick(
  room: Room,
  overridePlays: TrickPlay[],
  overrideLedSuit: Suit | null,
  overrideIsFirstTrick: boolean
) {
  if (!room.gameState) return;

  const withTrick = (seat: Seat | null) => {
    const view = getPublicView(room.gameState!, seat);
    view.trick = {
      ...view.trick,
      plays: overridePlays,
      ledSuit: overrideLedSuit,
      isFirstTrick: overrideIsFirstTrick,
    };
    return view;
  };

  for (const player of room.players) {
    if (player.socketId) {
      io.to(player.socketId).emit('game:state', {
        gameState: withTrick(player.seat),
        legalCardIds: [], // pause: no inputs allowed
        ...getEventsPayload(room),
        turnDeadline: undefined,
      });
    }
  }

  io.to(room.code).except(room.players.filter(p => !!p.socketId).map(p => p.socketId!)).emit('game:state', {
    gameState: withTrick(null),
    legalCardIds: [],
    ...getEventsPayload(room),
    turnDeadline: undefined,
  });
}

function sendDealerChatMessage(room: Room, text: string) {
  const msg: ChatMessage = {
    id: nanoid(),
    sender: 'Bhabhi Dealer 🤖',
    seat: -1,
    text,
    timestamp: Date.now(),
    isDealer: true,
  };
  room.chatMessages.push(msg);
  if (room.chatMessages.length > 60) room.chatMessages.shift();
  io.to(room.code).emit('chat:message', msg);
}

function broadcastGameOver(room: Room) {
  if (!room.gameState) return;

  const finishOrder = room.gameState.players
    .filter(p => p.finishPosition !== null)
    .map(p => ({ seat: p.seat, finishPosition: p.finishPosition! }));

  io.to(room.code).emit('game:over', {
    bhabhiSeat: room.gameState.bhabhiSeat,
    isDraw: room.gameState.isDraw,
    finishOrder,
  });
}

function clearRoomTimers(room: Room) {
  if (room.turnTimer) {
    clearTimeout(room.turnTimer);
    room.turnTimer = undefined;
  }
  if (room.botTurnTimer) {
    clearTimeout(room.botTurnTimer);
    room.botTurnTimer = undefined;
  }
  if (room.trickPauseTimer) {
    clearTimeout(room.trickPauseTimer);
    room.trickPauseTimer = undefined;
  }
  room.trickPaused = false;
}

function checkEmptyRoom(room: Room) {
  const hasHumanConnected = room.players.some(p => !p.isBot && p.connected);
  if (!hasHumanConnected && !room.emptyCleanupTimer) {
    room.emptyCleanupTimer = setTimeout(() => {
      clearRoomTimers(room);
      for (const p of room.players) {
        if (p.disconnectTimeout) clearTimeout(p.disconnectTimeout);
      }
      rooms.delete(room.code);
    }, EMPTY_ROOM_CLEANUP_MS);
  } else if (hasHumanConnected && room.emptyCleanupTimer) {
    clearTimeout(room.emptyCleanupTimer);
    room.emptyCleanupTimer = undefined;
  }
}

function triggerTurn(room: Room) {
  clearRoomTimers(room);

  if (!room.gameState || room.gameState.phase === 'finished') {
    room.status = 'finished';
    broadcastRoomState(room);
    broadcastGameOver(room);
    return;
  }

  const turnSeat = room.gameState.turnSeat;
  const player = room.players[turnSeat];
  if (!player) return;

  const timerSec = room.turnTimerSeconds ?? 60;
  const timeoutMs = timerSec * 1000;

  if (timerSec > 0) {
    room.turnDeadline = Date.now() + timeoutMs;
  } else {
    room.turnDeadline = undefined; // No time limit!
  }

  if (player.isBot) {
    // Bot plays after a short delay
    room.botTurnTimer = setTimeout(() => {
      executeBotMove(room, turnSeat);
    }, BOT_DELAY_MS);
  } else if (!player.connected) {
    // Disconnected player: bot plays on fallback timeout so game doesn't stall
    const fallbackMs = timerSec > 0 ? timeoutMs : 60_000;
    room.turnTimer = setTimeout(() => {
      executeTimeoutMove(room, turnSeat);
    }, fallbackMs);
  } else if (timerSec > 0) {
    // Connected human with active turn timer
    room.turnTimer = setTimeout(() => {
      executeTimeoutMove(room, turnSeat);
    }, timeoutMs);
  }

  broadcastGameState(room);
}

function executeMove(room: Room, seat: Seat, cardId: string) {
  if (!room.gameState) return;

  const trickBefore = room.gameState.trick;
  const trickNumberBefore = room.gameState.trickNumber;
  const playedCard = room.gameState.players[seat]?.hand.find(c => c.id === cardId);

  const result = applyMove(room.gameState, seat, cardId);
  clearRoomTimers(room);
  room.gameState = result.state;
  room.lastEvents = result.events;
  room.eventSeq += 1;
  room.lastEventsTrick = trickNumberBefore;

  const isCut = result.events.some(e => e.type === 'CUT');
  const isTrickWon = result.events.some(e => e.type === 'TRICK_WON');
  const isTrickEnd = isCut || isTrickWon;

  // Record known void suits for intelligent bots when a cut occurs
  if (isCut) {
    const cutEvent = result.events.find(e => e.type === 'CUT') as any;
    if (cutEvent && trickBefore.ledSuit) {
      if (!room.knownVoids.has(cutEvent.seat)) {
        room.knownVoids.set(cutEvent.seat, new Set());
      }
      room.knownVoids.get(cutEvent.seat)!.add(trickBefore.ledSuit);
    }
  }

  const completedPlays: TrickPlay[] = playedCard
    ? [...trickBefore.plays, { seat, card: playedCard }]
    : trickBefore.plays;
  const completedLedSuit = trickBefore.ledSuit || playedCard?.suit || null;

  if (room.gameState.phase === 'finished') {
    room.status = 'finished';
    room.turnDeadline = undefined;

    if (isTrickEnd) {
      broadcastGameStateWithTrick(room, completedPlays, completedLedSuit, trickBefore.isFirstTrick);
      room.trickPaused = true;
      room.trickPauseTimer = setTimeout(() => {
        room.trickPauseTimer = undefined;
        room.trickPaused = false;
        broadcastGameState(room);
        broadcastRoomState(room);
        broadcastGameOver(room);
      }, TRICK_PAUSE_MS);
    } else {
      broadcastGameState(room);
      broadcastRoomState(room);
      broadcastGameOver(room);
    }
    return;
  }

  if (isTrickEnd) {
    // Show completed trick & pickup briefly before clearing and proceeding.
    // Uses its own timer + flag so reconnects/leaves can't cancel it and stall the game.
    broadcastGameStateWithTrick(room, completedPlays, completedLedSuit, trickBefore.isFirstTrick);
    room.trickPaused = true;
    room.trickPauseTimer = setTimeout(() => {
      room.trickPauseTimer = undefined;
      room.trickPaused = false;
      triggerTurn(room);
    }, TRICK_PAUSE_MS);
  } else {
    triggerTurn(room);
  }
}

function executeBotMove(room: Room, seat: Seat) {
  if (!room.gameState || room.gameState.phase === 'finished' || room.trickPaused) return;
  if (room.gameState.turnSeat !== seat) return;

  const legal = getLegalMoves(room.gameState, seat);
  if (legal.length === 0) return;

  const chosen = chooseBotMove(room.gameState, seat, legal, room.knownVoids);
  executeMove(room, seat, chosen.id);
}

function executeTimeoutMove(room: Room, seat: Seat) {
  if (!room.gameState || room.gameState.phase === 'finished' || room.trickPaused) return;
  if (room.gameState.turnSeat !== seat) return;

  const legal = getLegalMoves(room.gameState, seat);
  if (legal.length === 0) return;

  // On timeout: smart bot strategy avoiding known voids
  const chosen = chooseBotMove(room.gameState, seat, legal, room.knownVoids);
  executeMove(room, seat, chosen.id);
}

io.on('connection', (socket: Socket) => {
  // room:create { name }
  socket.on('room:create', (payload: { name?: string }, callback?: (res: any) => void) => {
    let code = generateRoomCode();
    while (rooms.has(code)) {
      code = generateRoomCode();
    }

    const token = nanoid(24);
    const hostPlayer: RoomPlayer = {
      seat: 0,
      name: payload?.name?.trim() || 'Player 1',
      isBot: false,
      connected: true,
      token,
      socketId: socket.id,
    };

    const room: Room = {
      code,
      hostSeat: 0,
      status: 'waiting',
      players: [hostPlayer],
      gameState: null,
      lastEvents: [],
      turnTimerSeconds: 60, // Default 60 seconds
      chatMessages: [
        {
          id: nanoid(),
          sender: 'Bhabhi Dealer 🤖',
          seat: -1,
          text: `Namaste! Welcome to Table ${code}. I am your AI dealer. Ask me /rules, /cards, /thola, or any question!`,
          timestamp: Date.now(),
          isDealer: true,
        },
      ],
      knownVoids: new Map(),
      eventSeq: 0,
      lastEventsTrick: 1,
      trickPaused: false,
    };

    rooms.set(code, room);
    socketToRoom.set(socket.id, { code, token });
    socket.join(code);

    const response = { ok: true, code, token, seat: 0 };
    if (typeof callback === 'function') callback(response);
    socket.emit('room:created', response);
    socket.emit('chat:history', { messages: room.chatMessages });
    broadcastRoomState(room);
  });

  // room:join { code, name, token }
  socket.on('room:join', (payload: { code: string; name?: string; token?: string }, callback?: (res: any) => void) => {
    const code = payload?.code?.trim()?.toUpperCase();
    const room = rooms.get(code);

    if (!room) {
      const err = { ok: false, error: 'Room not found' };
      if (typeof callback === 'function') callback(err);
      socket.emit('error', { message: 'Room not found' });
      return;
    }

    // Reconnection via token
    if (payload.token) {
      const existingPlayer = room.players.find(p => p.token === payload.token);
      if (existingPlayer) {
        if (existingPlayer.disconnectTimeout) {
          clearTimeout(existingPlayer.disconnectTimeout);
          existingPlayer.disconnectTimeout = undefined;
        }

        // Reclaim seat if it was temporarily converted to bot
        if (existingPlayer.isBot) {
          existingPlayer.isBot = false;
          existingPlayer.name = existingPlayer.name.replace(/\s*\(Bot\)$/, '');
        }

        existingPlayer.connected = true;
        existingPlayer.socketId = socket.id;
        socketToRoom.set(socket.id, { code, token: existingPlayer.token });
        socket.join(code);
        checkEmptyRoom(room);

        const res = { ok: true, code, token: existingPlayer.token, seat: existingPlayer.seat };
        if (typeof callback === 'function') callback(res);
        socket.emit('room:joined', res);
        socket.emit('chat:history', { messages: room.chatMessages });

        broadcastRoomState(room);
        if (room.status === 'playing' && room.gameState) {
          if (room.gameState.turnSeat === existingPlayer.seat && !room.trickPaused) {
            // It's their turn: restart the turn so a pending bot/fallback move is replaced by a human timer
            triggerTurn(room);
          } else if (!room.trickPaused) {
            broadcastGameState(room);
          }
          // While a trick is on display, the pause timer will broadcast shortly.
        } else if (room.status === 'finished' && room.gameState) {
          broadcastGameState(room);
          broadcastGameOver(room);
        }
        return;
      }

      // Token provided was not found in this room (seat held expired or invalid session)
      const err = { ok: false, error: 'Session expired or player removed' };
      if (typeof callback === 'function') callback(err);
      socket.emit('error', { message: 'Session expired or player removed' });
      return;
    }

    // New join
    if (room.status !== 'waiting') {
      const err = { ok: false, error: 'Game already in progress' };
      if (typeof callback === 'function') callback(err);
      socket.emit('error', { message: 'Game already in progress' });
      return;
    }

    if (room.players.length >= 8) {
      const err = { ok: false, error: 'Room is full (max 8 players)' };
      if (typeof callback === 'function') callback(err);
      socket.emit('error', { message: 'Room is full (max 8 players)' });
      return;
    }

    const seat = room.players.length as Seat;
    const token = nanoid(24);
    const newPlayer: RoomPlayer = {
      seat,
      name: payload?.name?.trim() || `Player ${seat + 1}`,
      isBot: false,
      connected: true,
      token,
      socketId: socket.id,
    };

    room.players.push(newPlayer);
    socketToRoom.set(socket.id, { code, token });
    socket.join(code);
    checkEmptyRoom(room);

    const res = { ok: true, code, token, seat };
    if (typeof callback === 'function') callback(res);
    socket.emit('room:joined', res);
    socket.emit('chat:history', { messages: room.chatMessages });

    broadcastRoomState(room);
  });

  // room:addBot
  socket.on('room:addBot', (_payload: unknown, callback?: (res: any) => void) => {
    const meta = socketToRoom.get(socket.id);
    if (!meta) return;
    const room = rooms.get(meta.code);
    if (!room) return;

    const caller = room.players.find(p => p.token === meta.token);
    if (!caller || caller.seat !== room.hostSeat) {
      socket.emit('error', { message: 'Only the host can add bots' });
      if (typeof callback === 'function') callback({ ok: false, error: 'Only host can add bots' });
      return;
    }

    if (room.status !== 'waiting') {
      socket.emit('error', { message: 'Cannot add bots after game has started' });
      if (typeof callback === 'function') callback({ ok: false, error: 'Game already started' });
      return;
    }

    if (room.players.length >= 8) {
      socket.emit('error', { message: 'Room is full (max 8 players)' });
      if (typeof callback === 'function') callback({ ok: false, error: 'Room is full' });
      return;
    }

    const seat = room.players.length as Seat;
    const botPlayer: RoomPlayer = {
      seat,
      name: `Bot ${seat + 1}`,
      isBot: true,
      connected: true,
      token: '',
      socketId: null,
    };

    room.players.push(botPlayer);
    broadcastRoomState(room);
    if (typeof callback === 'function') callback({ ok: true });
  });

  // room:removeBot { seat }
  socket.on('room:removeBot', (payload: { seat: number }, callback?: (res: any) => void) => {
    const meta = socketToRoom.get(socket.id);
    if (!meta) return;
    const room = rooms.get(meta.code);
    if (!room) return;

    const caller = room.players.find(p => p.token === meta.token);
    if (!caller || caller.seat !== room.hostSeat) {
      socket.emit('error', { message: 'Only the host can remove bots' });
      if (typeof callback === 'function') callback({ ok: false, error: 'Only host can remove bots' });
      return;
    }

    if (room.status !== 'waiting') {
      socket.emit('error', { message: 'Cannot remove bots after game has started' });
      if (typeof callback === 'function') callback({ ok: false, error: 'Game already started' });
      return;
    }

    const botIndex = room.players.findIndex(p => p.seat === payload?.seat && p.isBot);
    if (botIndex === -1) {
      socket.emit('error', { message: 'Target seat is not a bot' });
      if (typeof callback === 'function') callback({ ok: false, error: 'Target seat is not a bot' });
      return;
    }

    removeLobbyPlayer(room, botIndex);

    broadcastRoomState(room);
    if (typeof callback === 'function') callback({ ok: true });
  });

  // room:setTimer { seconds: number }
  socket.on('room:setTimer', (payload: { seconds: number }, callback?: (res: any) => void) => {
    const meta = socketToRoom.get(socket.id);
    if (!meta) return;
    const room = rooms.get(meta.code);
    if (!room) return;

    const caller = room.players.find(p => p.token === meta.token);
    if (!caller || caller.seat !== room.hostSeat) {
      socket.emit('error', { message: 'Only the host can adjust the turn timer' });
      if (typeof callback === 'function') callback({ ok: false, error: 'Only host can change timer' });
      return;
    }

    if (room.status !== 'waiting') {
      socket.emit('error', { message: 'Cannot adjust timer after match has started' });
      if (typeof callback === 'function') callback({ ok: false, error: 'Match already started' });
      return;
    }

    const sec = Math.max(0, Math.min(180, Number(payload?.seconds) || 0));
    room.turnTimerSeconds = sec;
    broadcastRoomState(room);
    if (typeof callback === 'function') callback({ ok: true, turnTimerSeconds: sec });
  });

  // room:start
  socket.on('room:start', (_payload: unknown, callback?: (res: any) => void) => {
    const meta = socketToRoom.get(socket.id);
    if (!meta) return;
    const room = rooms.get(meta.code);
    if (!room) return;

    const caller = room.players.find(p => p.token === meta.token);
    if (!caller || caller.seat !== room.hostSeat) {
      socket.emit('error', { message: 'Only the host can start the game' });
      if (typeof callback === 'function') callback({ ok: false, error: 'Only host can start game' });
      return;
    }

    if (room.status !== 'waiting') {
      socket.emit('error', { message: 'Game has already started' });
      if (typeof callback === 'function') callback({ ok: false, error: 'Game already started' });
      return;
    }

    if (room.players.length < 2 || room.players.length > 8) {
      socket.emit('error', { message: 'Game requires 2 to 8 players to start' });
      if (typeof callback === 'function') callback({ ok: false, error: 'Requires 2..8 players' });
      return;
    }

    clearRoomTimers(room);
    room.gameState = createGame(room.players.length, Date.now());
    room.status = 'playing';
    room.lastEvents = [];
    room.eventSeq += 1;
    room.lastEventsTrick = 1;
    room.knownVoids = new Map();

    broadcastRoomState(room);
    triggerTurn(room);

    if (typeof callback === 'function') callback({ ok: true });
  });

  // game:play { cardId }
  socket.on('game:play', (payload: { cardId: string }, callback?: (res: any) => void) => {
    const meta = socketToRoom.get(socket.id);
    if (!meta) {
      socket.emit('error', { message: 'Not in a room' });
      return;
    }
    const room = rooms.get(meta.code);
    if (!room || !room.gameState || room.status !== 'playing') {
      socket.emit('error', { message: 'No active game' });
      return;
    }

    const player = room.players.find(p => p.token === meta.token);
    if (!player) {
      socket.emit('error', { message: 'Player not found in room' });
      return;
    }

    if (room.trickPaused) {
      if (typeof callback === 'function') callback({ ok: false, error: 'Trick is resolving, wait a moment' });
      return;
    }

    if (room.gameState.turnSeat !== player.seat) {
      socket.emit('error', { message: `Not your turn (current turn: Seat ${room.gameState.turnSeat + 1})` });
      if (typeof callback === 'function') callback({ ok: false, error: 'Not your turn' });
      return;
    }

    const legalMoves = getLegalMoves(room.gameState, player.seat);
    const isLegal = legalMoves.some(c => c.id === payload?.cardId);
    if (!isLegal) {
      socket.emit('error', { message: `Illegal move: card ${payload?.cardId} is not allowed` });
      if (typeof callback === 'function') callback({ ok: false, error: 'Illegal move' });
      return;
    }

    try {
      executeMove(room, player.seat, payload.cardId);
      if (typeof callback === 'function') callback({ ok: true });
    } catch (err) {
      const msg = err instanceof IllegalMoveError ? err.message : 'Error executing move';
      socket.emit('error', { message: msg });
      if (typeof callback === 'function') callback({ ok: false, error: msg });
    }
  });

  // room:rematch
  socket.on('room:rematch', (_payload: unknown, callback?: (res: any) => void) => {
    const meta = socketToRoom.get(socket.id);
    if (!meta) return;
    const room = rooms.get(meta.code);
    if (!room) return;

    const caller = room.players.find(p => p.token === meta.token);
    if (!caller || caller.seat !== room.hostSeat) {
      socket.emit('error', { message: 'Only host can trigger rematch' });
      if (typeof callback === 'function') callback({ ok: false, error: 'Only host can trigger rematch' });
      return;
    }

    if (room.status !== 'finished') {
      socket.emit('error', { message: 'Game has not finished yet' });
      if (typeof callback === 'function') callback({ ok: false, error: 'Game not finished' });
      return;
    }

    clearRoomTimers(room);
    room.gameState = createGame(room.players.length, Date.now());
    room.status = 'playing';
    room.lastEvents = [];
    room.eventSeq += 1;
    room.lastEventsTrick = 1;
    room.knownVoids = new Map();

    broadcastRoomState(room);
    triggerTurn(room);

    if (typeof callback === 'function') callback({ ok: true });
  });

  // room:leave
  socket.on('room:leave', (_payload: unknown, callback?: (res: any) => void) => {
    const meta = socketToRoom.get(socket.id);
    if (!meta) return;
    const room = rooms.get(meta.code);
    if (!room) return;

    socketToRoom.delete(socket.id);
    socket.leave(room.code);

    const playerIndex = room.players.findIndex(p => p.token === meta.token);
    if (playerIndex !== -1) {
      const player = room.players[playerIndex]!;
      if (room.status === 'waiting') {
        removeLobbyPlayer(room, playerIndex);
      } else {
        if (player.disconnectTimeout) {
          clearTimeout(player.disconnectTimeout);
          player.disconnectTimeout = undefined;
        }
        // Convert to bot immediately so other players aren't blocked waiting
        convertToBot(room, player);
      }
    }

    checkEmptyRoom(room);
    broadcastRoomState(room);
    if (typeof callback === 'function') callback({ ok: true });
  });

  // chat:send { text }
  socket.on('chat:send', (payload: { text: string }) => {
    const meta = socketToRoom.get(socket.id);
    if (!meta) return;
    const room = rooms.get(meta.code);
    if (!room) return;
    const player = room.players.find(p => p.token === meta.token);
    if (!player) return;

    const text = payload?.text?.trim();
    if (!text || text.length > 300) return;

    const userMsg: ChatMessage = {
      id: nanoid(),
      sender: player.name,
      seat: player.seat,
      text,
      timestamp: Date.now(),
      isDealer: false,
    };
    room.chatMessages.push(userMsg);
    if (room.chatMessages.length > 60) room.chatMessages.shift();
    io.to(room.code).emit('chat:message', userMsg);

    // Check for dealer chatbot reply
    const reply = getDealerChatbotReply(text, room, player.name);
    if (reply) {
      setTimeout(() => {
        sendDealerChatMessage(room, reply);
      }, 450);
    }
  });

  // disconnect
  socket.on('disconnect', () => {
    const meta = socketToRoom.get(socket.id);
    if (!meta) return;

    socketToRoom.delete(socket.id);
    const room = rooms.get(meta.code);
    if (!room) return;

    const player = room.players.find(p => p.token === meta.token);
    if (!player) return;

    // The player may already have reconnected on a newer socket (e.g. tab switch);
    // a late disconnect from the old socket must not mark them offline.
    if (player.socketId !== socket.id) return;

    player.connected = false;
    player.socketId = null;

    broadcastRoomState(room);
    checkEmptyRoom(room);

    // Hold seat before converting to a bot / removing from the lobby
    if (player.disconnectTimeout) clearTimeout(player.disconnectTimeout);
    player.disconnectTimeout = setTimeout(() => {
      player.disconnectTimeout = undefined;
      if (player.connected) return;
      if (room.status === 'playing') {
        // Convert to bot so the game keeps moving (the player can still reclaim the seat)
        convertToBot(room, player);
        broadcastRoomState(room);
      } else if (room.status === 'waiting') {
        // Remove from lobby
        const idx = room.players.findIndex(p => p.token === player.token);
        if (idx !== -1) {
          removeLobbyPlayer(room, idx);
          broadcastRoomState(room);
          checkEmptyRoom(room);
        }
      }
    }, RECONNECT_HOLD_MS);
  });
});

server.listen(PORT, () => {
  console.log(`Bhabhi game server running on port ${PORT}`);
});
