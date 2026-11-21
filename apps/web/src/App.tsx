import React, { useEffect } from 'react';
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

  useEffect(() => {
    socket.connect();

    const attemptRejoin = () => {
      const { roomCode: curCode, playerToken: curToken, playerName: curName } = useStore.getState();
      if (curCode && curToken && socket.connected) {
        socket.emit(
          'room:join',
          { code: curCode, token: curToken, name: curName },
          (res: any) => {
            if (res && res.ok) {
              useStore.getState().setSession(res.code, res.token, res.seat);
            } else if (res?.error === 'Room not found') {
              useStore.getState().clearSession();
            }
          }
        );
      }
    };

    const onConnect = () => {
      attemptRejoin();
    };

    if (socket.connected) {
      attemptRejoin();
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
    }) => {
      setGameState(
        payload.gameState,
        payload.legalCardIds,
        payload.events,
        payload.turnDeadline
      );
    };

    const onGameOver = (data: GameOverData) => {
      setGameOver(data);
    };

    const onError = (err: { message: string }) => {
      if (err.message === 'Room not found') {
        clearSession();
      }
      setError(err.message);
      addToast(`⚠️ ${err.message}`, 'info');
    };

    const onDisconnect = () => {
      // Background / tab-switch disconnect is normal; socket automatically reconnects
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
