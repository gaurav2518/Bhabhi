import React, { useEffect, useRef, useState } from 'react';
import { socket } from './socket';
import { useStore } from './store';
import { HomeScreen } from './components/HomeScreen';
import { LobbyScreen } from './components/LobbyScreen';
import { TableScreen } from './components/TableScreen';
import { GameOverModal } from './components/GameOverModal';
import { RulesModal } from './components/RulesModal';
import { HistoryModal } from './components/HistoryModal';
import { ChatDrawer } from './components/ChatDrawer';
import { ToastContainer } from './components/ToastContainer';
import type { ChatMessage, GameOverData, GameEvent, PublicGameState, RoomState } from './types';

export const App: React.FC = () => {
  const {
    roomCode,
    playerToken,
    roomState,
    clearSession,
    setRoomState,
    setGameState,
    setGameOver,
    showRules,
    setShowRules,
    addChatMessage,
    setChatHistory,
    addToast,
    errorMessage,
    setError,
  } = useStore();

  const [isRejoining, setIsRejoining] = useState<boolean>(
    () => Boolean(roomCode && playerToken && !roomState)
  );
  const rejoinInFlightRef = useRef<boolean>(false);
  const rejoinTimeoutRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);

  useEffect(() => {
    socket.connect();

    const attemptRejoin = (force = false) => {
      const { roomCode: curCode, playerToken: curToken, playerName: curName, roomState: curRoom } = useStore.getState();

      if (!curCode || !curToken) {
        setIsRejoining(false);
        return;
      }

      // If room is already active on this same connection, do not spam rejoin.
      // After a (re)connect the server sees a brand-new socket, so we must always rejoin then.
      if (!force && curRoom && curRoom.code === curCode && socket.connected) {
        setIsRejoining(false);
        return;
      }

      if (!socket.connected) {
        return; // Will fire on 'connect' event
      }

      if (rejoinInFlightRef.current) return;
      rejoinInFlightRef.current = true;
      setIsRejoining(true);

      // Auto-fallback timeout: if server doesn't respond in 6s, clear stale session
      if (rejoinTimeoutRef.current) clearTimeout(rejoinTimeoutRef.current);
      rejoinTimeoutRef.current = setTimeout(() => {
        rejoinInFlightRef.current = false;
        setIsRejoining(false);
        const stateNow = useStore.getState();
        if (!stateNow.roomState) {
          stateNow.clearSession();
          stateNow.addToast('Could not restore previous table session. Returning to Home.', 'info');
        }
      }, 6000);

      socket.emit(
        'room:join',
        { code: curCode, token: curToken, name: curName },
        (res: any) => {
          if (rejoinTimeoutRef.current) clearTimeout(rejoinTimeoutRef.current);
          rejoinInFlightRef.current = false;
          setIsRejoining(false);

          if (res && res.ok) {
            useStore.getState().setSession(res.code, res.token, res.seat);
          } else {
            // Any failure (Room not found, Session expired, etc.): clean up stale localStorage
            useStore.getState().clearSession();
            if (res?.error) {
              useStore.getState().addToast(`Session ended: ${res.error}`, 'info');
            }
          }
        }
      );
    };

    const onConnect = () => {
      attemptRejoin(true);
    };

    if (socket.connected) {
      attemptRejoin(true);
    }

    const handleVisibility = () => {
      if (document.visibilityState === 'visible') {
        if (!socket.connected) {
          socket.connect();
        } else {
          attemptRejoin();
        }
      }
    };

    document.addEventListener('visibilitychange', handleVisibility);
    window.addEventListener('focus', handleVisibility);

    const onRoomState = (state: RoomState) => {
      setIsRejoining(false);
      setRoomState(state);
      if (state.status === 'playing') {
        setGameOver(null);
      }
    };

    const onGameState = (payload: {
      gameState: PublicGameState;
      legalCardIds: string[];
      events: GameEvent[];
      turnDeadline?: number;
      eventSeq?: number;
      eventsTrickNumber?: number;
    }) => {
      setIsRejoining(false);
      setGameState(
        payload.gameState,
        payload.legalCardIds,
        payload.events,
        payload.turnDeadline,
        payload.eventSeq,
        payload.eventsTrickNumber
      );
    };

    const onGameOver = (data: GameOverData) => {
      setGameOver(data);
    };

    const onError = (err: { message: string }) => {
      const msg = err.message || '';
      if (
        msg === 'Room not found' ||
        msg.includes('Session expired') ||
        msg.includes('Game already in progress') ||
        msg.includes('Room is full')
      ) {
        clearSession();
        setIsRejoining(false);
      }
      setError(msg);
      addToast(`⚠️ ${msg}`, 'info');
    };

    const onDisconnect = () => {
      // Normal network fluctuation; socket automatically reconnects
    };

    const onChatMessage = (msg: ChatMessage) => {
      addChatMessage(msg);
    };

    const onChatHistory = (payload: { messages: ChatMessage[] }) => {
      setChatHistory(payload.messages || []);
    };

    socket.on('connect', onConnect);
    socket.on('room:state', onRoomState);
    socket.on('game:state', onGameState);
    socket.on('game:over', onGameOver);
    socket.on('chat:message', onChatMessage);
    socket.on('chat:history', onChatHistory);
    socket.on('error', onError);
    socket.on('disconnect', onDisconnect);

    return () => {
      if (rejoinTimeoutRef.current) clearTimeout(rejoinTimeoutRef.current);
      socket.off('connect', onConnect);
      document.removeEventListener('visibilitychange', handleVisibility);
      window.removeEventListener('focus', handleVisibility);
      socket.off('room:state', onRoomState);
      socket.off('game:state', onGameState);
      socket.off('game:over', onGameOver);
      socket.off('chat:message', onChatMessage);
      socket.off('chat:history', onChatHistory);
      socket.off('error', onError);
      socket.off('disconnect', onDisconnect);
    };
  }, []);

  return (
    <div className="app-container">
      {errorMessage && (
        <div className="global-error-banner" onClick={() => setError(null)}>
          <span>{errorMessage}</span>
          <button className="error-close">✕</button>
        </div>
      )}

      {/* Restoring Session / Rejoining Modal Overlay */}
      {isRejoining && !roomState && (
        <div className="reconnecting-overlay">
          <div className="reconnecting-card">
            <div className="reconnecting-spinner" />
            <h3 className="reconnecting-title">Restoring Table Session...</h3>
            <p className="reconnecting-sub">
              Connecting back to Room <strong>{roomCode}</strong>
            </p>
            <button
              type="button"
              className="btn-cancel-rejoin"
              onClick={() => {
                if (rejoinTimeoutRef.current) clearTimeout(rejoinTimeoutRef.current);
                rejoinInFlightRef.current = false;
                clearSession();
                setIsRejoining(false);
              }}
            >
              ✕ Cancel & Start Fresh
            </button>
          </div>
        </div>
      )}

      {!roomState && <HomeScreen />}
      {roomState && roomState.status === 'waiting' && <LobbyScreen />}
      {roomState && (roomState.status === 'playing' || roomState.status === 'finished') && (
        <TableScreen />
      )}

      <GameOverModal />
      <RulesModal isOpen={showRules} onClose={() => setShowRules(false)} />
      <HistoryModal />
      <ChatDrawer />
      <ToastContainer />
    </div>
  );
};

export default App;
