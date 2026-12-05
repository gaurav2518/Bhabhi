import React, { useMemo } from 'react';
import { motion, AnimatePresence } from 'framer-motion';
import { socket } from '../socket';
import { useStore } from '../store';
import { CardView } from './CardView';
import { CountdownRing } from './CountdownRing';
import type { Card, Seat, Suit, TrickPlay } from '../types';
import { cardLabel, isRedSuit, SUIT_GLYPHS, SUIT_NAMES } from '../utils/cards';

const SUIT_ORDER: Record<Suit, number> = {
  S: 0,
  H: 1,
  D: 2,
  C: 3,
};

export const TableScreen: React.FC = () => {
  const {
    roomState,
    gameState,
    mySeat,
    legalCardIds,
    turnDeadline,
    lastEvents,
    setShowRules,
    soundMuted,
    toggleSound,
    setShowHistory,
    setShowChat,
    unreadChatCount,
    showCardNumbersOnly,
    toggleCardNumbersOnly,
    addToast,
    clearSession,
  } = useStore();

  const [showLeaveConfirm, setShowLeaveConfirm] = React.useState(false);

  const isMyTurn = gameState ? gameState.turnSeat === mySeat : false;
  const legalSet = useMemo(() => new Set(legalCardIds), [legalCardIds]);

  // Local player state
  const myPlayerState = useMemo(() => {
    if (!gameState || mySeat === null) return null;
    return gameState.players.find(p => p.seat === mySeat);
  }, [gameState, mySeat]);

  // Sorted hand for local player: suit then rank ascending
  const sortedHand = useMemo(() => {
    if (!myPlayerState?.hand) return [];
    return [...myPlayerState.hand].sort((a, b) => {
      const suitDiff = SUIT_ORDER[a.suit] - SUIT_ORDER[b.suit];
      if (suitDiff !== 0) return suitDiff;
      return a.rank - b.rank;
    });
  }, [myPlayerState]);

  const [suitFilter, setSuitFilter] = React.useState<Suit | null>(null);

  // Group cards by suit counts
  const suitCounts = useMemo(() => {
    const counts: Record<Suit, number> = { S: 0, H: 0, D: 0, C: 0 };
    for (const card of sortedHand) {
      counts[card.suit] = (counts[card.suit] || 0) + 1;
    }
    return counts;
  }, [sortedHand]);

  // If the filtered suit no longer exists in hand, fall back to showing all (derived, no effect needed)
  const activeSuitFilter: Suit | null = suitFilter && suitCounts[suitFilter] > 0 ? suitFilter : null;

  const displayedCards = useMemo(() => {
    if (!activeSuitFilter) return sortedHand;
    return sortedHand.filter(c => c.suit === activeSuitFilter);
  }, [sortedHand, activeSuitFilter]);

  const displayedCount = displayedCards.length;
  const isMobile = typeof window !== 'undefined' && window.innerWidth <= 600;

  // Dynamic overlap for player's hand:
  // On mobile, never hide cards down to an invisible 2px sliver; keep at least 27px visible and allow horizontal scroll
  const cardOverlapMargin = useMemo(() => {
    if (displayedCount <= 1) return 0;
    if (isMobile) {
      if (displayedCount <= 4) return -8;
      if (displayedCount <= 7) return -14;
      if (displayedCount <= 10) return -20;
      return -25; // 52px card with -25px overlap = 27px always visible!
    }
    if (displayedCount <= 4) return -12;
    if (displayedCount <= 7) return -24;
    if (displayedCount <= 10) return -34;
    return -38;
  }, [displayedCount, isMobile]);

  // Contextual helper prompt for the player
  const currentTurnSeat = gameState?.turnSeat;
  const activeTurnPlayer = useMemo(() => {
    if (!roomState || currentTurnSeat === undefined) return null;
    return roomState.players.find(p => p.seat === currentTurnSeat) || null;
  }, [roomState, currentTurnSeat]);

  // Thola / pickup alert derived from lastEvents: explains who cut, with which card,
  // who had to pick up (and why), and exactly which card came from whom.
  const pickupAlert = useMemo(() => {
    if (!lastEvents || lastEvents.length === 0 || !roomState) return null;
    const cutEvent = lastEvents.find(e => e.type === 'CUT');
    const pickupEvent = lastEvents.find(e => e.type === 'PICKED_UP');
    if (!pickupEvent || pickupEvent.type !== 'PICKED_UP') return null;

    const nameOf = (seat: Seat) =>
      seat === mySeat ? 'You' : roomState.players.find(p => p.seat === seat)?.name || `Seat ${seat + 1}`;

    const plays: TrickPlay[] =
      pickupEvent.plays ?? pickupEvent.cards.map(card => ({ seat: -1, card }));
    const ledSuit = pickupEvent.ledSuit ?? plays[0]?.card.suit ?? null;
    const highestPlay = plays.find(p => p.seat === pickupEvent.seat && p.card.suit === ledSuit) || null;

    return {
      cutterName: cutEvent && cutEvent.type === 'CUT' ? nameOf(cutEvent.seat) : null,
      cutCard: cutEvent && cutEvent.type === 'CUT' ? cutEvent.card : null,
      pickerName: nameOf(pickupEvent.seat),
      pickerIsMe: pickupEvent.seat === mySeat,
      ledSuit,
      highestCard: highestPlay?.card ?? null,
      plays: plays.map(p => ({ ...p, name: p.seat >= 0 ? nameOf(p.seat) : '' })),
    };
  }, [lastEvents, roomState, mySeat]);

  const turnInstruction = useMemo(() => {
    if (!gameState) return 'Entering arena...';
    if (myPlayerState?.out) {
      return `Safe! You finished at #${myPlayerState.finishPosition}`;
    }
    if (!isMyTurn) {
      return `Waiting for ${activeTurnPlayer?.name || `Seat ${currentTurnSeat}`}...`;
    }

    const ledSuit = gameState.trick.ledSuit;
    if (!ledSuit) {
      if (gameState.trick.isFirstTrick) {
        return 'Trick 1: You hold A♠ and must open the game with A♠!';
      }
      return 'Lead any card of your choice to start this trick.';
    }

    const hasLedSuit = sortedHand.some(c => c.suit === ledSuit);
    if (hasLedSuit) {
      return `Follow Rule: You must play a ${SUIT_NAMES[ledSuit]} card.`;
    }

    if (gameState.trick.isFirstTrick) {
      return 'Trick 1 Rule: Void in Spades! Play a Maaf card of rank ≤ 10 (or any card if none ≤ 10).';
    }

    return `Thola Rule: Void in ${SUIT_NAMES[ledSuit]}! Give Thola with any other suit to pass the trick!`;
  }, [isMyTurn, myPlayerState, activeTurnPlayer, currentTurnSeat, gameState, sortedHand]);

  if (!roomState || !gameState) {
    return (
      <div className="table-viewport table-loading-screen">
        <div className="gold-spinner" />
        <span style={{ color: '#d4af37', fontWeight: 800, marginTop: '1rem', letterSpacing: '0.1em' }}>
          ENTERING ARENA...
        </span>
      </div>
    );
  }

  const totalPlayers = gameState.players.length;

  const handlePlayCard = (card: Card) => {
    if (!isMyTurn || !legalSet.has(card.id)) return;
    socket.emit('game:play', { cardId: card.id });
  };

  const handleCopyCode = async () => {
    try {
      await navigator.clipboard.writeText(roomState.code);
      addToast('Room code copied to clipboard!', 'info');
    } catch {
      addToast(`Code: ${roomState.code}`, 'info');
    }
  };

  const handleConfirmLeave = () => {
    socket.emit('room:leave');
    clearSession();
  };

  // Helper for opponent seat positioning around the table
  const getOpponentPosition = (seat: Seat) => {
    const effectiveMySeat = mySeat ?? 0;
    const relIndex = (seat - effectiveMySeat + totalPlayers) % totalPlayers;
    const opponentCount = totalPlayers - 1;

    const isMobile = typeof window !== 'undefined' && window.innerWidth <= 600;

    if (isMobile) {
      // Mobile perimeter layout wrapping left, top, and right of the oval table
      // (Guarantees zero overlapping for 1 to 7 opponents)
      const mobileLayouts: Record<number, Array<{ left: string; top: string }>> = {
        1: [{ left: '50%', top: '14%' }],
        2: [
          { left: '20%', top: '20%' },
          { left: '80%', top: '20%' },
        ],
        3: [
          { left: '16%', top: '34%' },
          { left: '50%', top: '13%' },
          { left: '84%', top: '34%' },
        ],
        4: [
          { left: '15%', top: '48%' },
          { left: '26%', top: '16%' },
          { left: '74%', top: '16%' },
          { left: '85%', top: '48%' },
        ],
        5: [
          { left: '15%', top: '56%' },
          { left: '18%', top: '25%' },
          { left: '50%', top: '12%' },
          { left: '82%', top: '25%' },
          { left: '85%', top: '56%' },
        ],
        6: [
          { left: '14%', top: '64%' },
          { left: '15%', top: '36%' },
          { left: '32%', top: '14%' },
          { left: '68%', top: '14%' },
          { left: '85%', top: '36%' },
          { left: '86%', top: '64%' },
        ],
        7: [
          { left: '14%', top: '68%' },
          { left: '13%', top: '42%' },
          { left: '25%', top: '17%' },
          { left: '50%', top: '11%' },
          { left: '75%', top: '17%' },
          { left: '87%', top: '42%' },
          { left: '86%', top: '68%' },
        ],
      };

      const layout = mobileLayouts[opponentCount];
      if (layout && layout[relIndex - 1]) {
        return layout[relIndex - 1];
      }
      return { left: '50%', top: '14%' };
    }

    // Desktop wide layout
    if (opponentCount === 1) {
      return { left: '50%', top: '15%' };
    }
    const startAngle = 170 * (Math.PI / 180);
    const endAngle = 370 * (Math.PI / 180);
    const step = (endAngle - startAngle) / (opponentCount - 1);
    const angle = startAngle + (relIndex - 1) * step;
    const radiusX = 40;
    const radiusY = 34;
    const left = 50 + radiusX * Math.cos(angle);
    const top = 48 + radiusY * Math.sin(angle);

    return { left: `${left}%`, top: `${top}%` };
  };

  return (
    <div className="table-viewport">
      {/* Top Header Navigation */}
      <header className="casino-header">
        <div className="casino-header-left">
          <div className="brand-badge">
            <span className="brand-logo-spade">♠</span>
            <span className="brand-title">BHABHI</span>
          </div>

          <button className="code-pill" onClick={handleCopyCode} title="Click to copy code">
            <span className="pill-label">ROOM</span>
            <span className="pill-code">{roomState.code}</span>
            <span className="pill-icon">📋</span>
          </button>

          <div className="stat-pill">
            <span className="pill-label">TRICK</span>
            <span className="pill-value">#{gameState.trickNumber}</span>
          </div>

          <div className="stat-pill">
            <span className="pill-label">DISCARD</span>
            <span className="pill-value">{gameState.discardCount || gameState.discard.length}</span>
          </div>
        </div>

        <div className="casino-header-right">
          <button
            className={`control-pill ${showCardNumbersOnly ? 'active-pill' : ''}`}
            onClick={toggleCardNumbersOnly}
            title="Toggle Card Count display"
          >
            🔢 <span className="control-label">{showCardNumbersOnly ? 'Numbers: Big' : 'Card Count'}</span>
          </button>

          <button
            className={`control-pill ${unreadChatCount > 0 ? 'chat-has-unread' : ''}`}
            onClick={() => setShowChat(true)}
            title="Table Chat & AI Dealer"
          >
            💬 <span className="control-label">Chat & Bot</span>
            {unreadChatCount > 0 && <span className="unread-counter-dot">{unreadChatCount}</span>}
          </button>

          <button
            className={`control-pill ${soundMuted ? 'muted' : ''}`}
            onClick={toggleSound}
            title={soundMuted ? 'Unmute Sound' : 'Mute Sound'}
          >
            {soundMuted ? '🔇' : '🔊'}
            <span className="control-label">{soundMuted ? 'Muted' : 'Sound'}</span>
          </button>

          <button className="control-pill" onClick={() => setShowHistory(true)} title="Game History">
            📜 <span className="control-label">History</span>
          </button>

          <button className="control-pill" onClick={() => setShowRules(true)} title="Rules">
            📖 <span className="control-label">Rules</span>
          </button>

          <button
            className="control-pill control-pill-danger"
            onClick={() => setShowLeaveConfirm(true)}
            title="Leave Table"
          >
            🚪 <span className="control-label">Leave</span>
          </button>
        </div>
      </header>

      {/* Main Table Arena */}
      <main className={`table-arena ${myPlayerState?.out ? 'spectator-arena-expanded' : ''}`}>
        {/* Luxury Padded Leather Rail */}
        <div className="poker-table-rail">
          {/* Wooden Bevel & Gold Inlay Ring */}
          <div className="poker-table-wood">
            {/* Deep Emerald Felt Surface */}
            <div className="poker-table-felt">
              {/* Felt Texture & Radial Spotlight */}
              <div className="felt-lighting" />
              <div className="felt-watermark">
                <span className="felt-spade">♠</span>
                <span className="felt-text">BHABHI ARENA</span>
              </div>

              {/* Opponent Seats Placed Around Table */}
              {gameState.players.map(p => {
                if (p.seat === mySeat) return null;
                const roomPlayer = roomState.players.find(rp => rp.seat === p.seat);
                const isTurn = gameState.turnSeat === p.seat;
                const isLastCard = p.handSize === 1 && !p.out;
                const pos = getOpponentPosition(p.seat);
                const nameMatch = roomPlayer?.name?.match(/^(\p{Extended_Pictographic}|\S+)\s+(.+)$/u);
                const playerAvatar = roomPlayer?.isBot ? '🤖' : (nameMatch ? nameMatch[1] : '👤');
                const playerCleanName = nameMatch ? nameMatch[2] : (roomPlayer?.name || `Player ${p.seat + 1}`);

                return (
                  <motion.div
                    key={p.seat}
                    className={`seat-pod ${isTurn ? 'seat-turn' : ''} ${p.out ? 'seat-out' : ''} ${
                      isLastCard ? 'seat-last-card' : ''
                    }`}
                    style={{ left: pos.left, top: pos.top }}
                    initial={{ scale: 0.8, opacity: 0 }}
                    animate={{ scale: 1, opacity: 1 }}
                    transition={{ type: 'spring', damping: 20 }}
                  >
                    {/* Active Spotlight on the felt beneath turn player */}
                    {isTurn && <div className="seat-spotlight" />}

                    <div className="seat-avatar-container">
                      <div className="seat-avatar">
                        {playerAvatar}
                        {isTurn && <div className="seat-pulse-ring" />}
                        {isLastCard && <div className="seat-danger-ring" />}
                      </div>

                      {/* Prominent Card Count Number Badge */}
                      {!p.out && (
                        <div
                          className={`seat-deck-count ${showCardNumbersOnly ? 'numbers-only-mode' : ''} ${
                            isLastCard ? 'deck-danger-glow' : ''
                          }`}
                          title={`${p.handSize} cards in hand`}
                        >
                          <span className="deck-number-bold">{p.handSize}</span>
                          {!showCardNumbersOnly && <span className="deck-unit-tag">CARDS</span>}
                        </div>
                      )}

                      {/* Large Floating Number Badge in Numbers-Only Mode */}
                      {showCardNumbersOnly && !p.out && (
                        <div className={`seat-large-num-badge ${isLastCard ? 'danger-ring-pulse' : ''}`}>
                          {p.handSize}
                        </div>
                      )}
                    </div>

                    <div className="seat-badge-box">
                      <div className="seat-name-row">
                        <span className="seat-name" title={roomPlayer?.name}>
                          {playerCleanName}
                        </span>
                        {roomPlayer?.isBot && <span className="bot-tag">BOT</span>}
                      </div>

                      {p.out ? (
                        <div className="status-pill status-safe">
                          ✓ SAFE (#{p.finishPosition})
                        </div>
                      ) : isLastCard ? (
                        <div className="status-pill status-danger">
                          ⚠️ 1 CARD LEFT!
                        </div>
                      ) : isTurn ? (
                        <div className="status-pill status-turn">
                          THINKING...
                        </div>
                      ) : null}
                    </div>
                  </motion.div>
                );
              })}

              {/* Center Playing Felt Arena */}
              <div className="center-trick-arena">
                <div className="trick-gold-ring">
                  {/* Led Suit Banner */}
                  <div className="trick-status-header">
                    {gameState.trick.ledSuit ? (
                      <div className="led-suit-chip">
                        <span className="led-suit-icon">
                          {SUIT_GLYPHS[gameState.trick.ledSuit]}
                        </span>
                        <span className="led-suit-text">
                          LED SUIT: <strong>{SUIT_NAMES[gameState.trick.ledSuit]}</strong>
                        </span>
                      </div>
                    ) : (
                      <div className="led-suit-chip waiting">
                        <span className="led-suit-icon">✦</span>
                        <span className="led-suit-text">
                          {gameState.trick.isFirstTrick ? 'OPENING: MUST LEAD A♠' : 'WAITING FOR LEAD'}
                        </span>
                      </div>
                    )}
                  </div>

                  {/* Played Cards in Current Trick */}
                  <div className="trick-cards-container">
                    <AnimatePresence mode="popLayout">
                      {gameState.trick.plays.length === 0 ? (
                        <div className="trick-empty-bay">
                          <span className="bay-icon">🂠</span>
                          <span className="bay-text">Trick Area</span>
                        </div>
                      ) : (
                        gameState.trick.plays.map((play, playIdx) => {
                          const playerMeta = roomState.players.find(rp => rp.seat === play.seat);
                          const isOffSuit = play.card.suit !== gameState.trick.ledSuit;
                          // In trick 1 an off-suit card is MAAF (exempt), not a Thola cut
                          const isCutter = isOffSuit && !gameState.trick.isFirstTrick;
                          const isMaaf = isOffSuit && gameState.trick.isFirstTrick;

                          return (
                            <motion.div
                              key={`${play.seat}-${play.card.id}`}
                              className="played-card-slot"
                              initial={{ scale: 0.3, y: 70, opacity: 0 }}
                              animate={{ scale: 1, y: 0, opacity: 1 }}
                              exit={{ scale: 0.2, y: -50, opacity: 0 }}
                              transition={{ type: 'spring', stiffness: 320, damping: 24 }}
                              style={{ zIndex: playIdx + 1 }}
                            >
                              <div className="played-by-tag">
                                <span>{playerMeta?.name || `Seat ${play.seat + 1}`}</span>
                                {isCutter && <span className="cut-badge">THOLA</span>}
                                {isMaaf && <span className="cut-badge maaf-badge">MAAF</span>}
                              </div>
                              <CardView card={play.card} size="md" disabled />
                            </motion.div>
                          );
                        })
                      )}
                    </AnimatePresence>
                  </div>

                  {/* Pickup / Thola Reveal Alert Banner */}
                  <AnimatePresence>
                    {pickupAlert && (
                      <motion.div
                        className="pickup-reveal-banner"
                        initial={{ opacity: 0, scale: 0.9, y: 15 }}
                        animate={{ opacity: 1, scale: 1, y: 0 }}
                        exit={{ opacity: 0, scale: 0.9, y: -15 }}
                      >
                        <div className="pickup-banner-head">
                          <span className="thoko-tag">⚡ THOLA!</span>
                          {pickupAlert.cutterName && pickupAlert.cutCard && (
                            <span className="pickup-recipient-pill">
                              <strong>{pickupAlert.cutterName}</strong>
                              {pickupAlert.ledSuit ? ` had no ${SUIT_NAMES[pickupAlert.ledSuit]} and` : ''} cut with{' '}
                              <span
                                className={`pickup-inline-card ${isRedSuit(pickupAlert.cutCard.suit) ? 'card-red' : 'card-black'}`}
                              >
                                {cardLabel(pickupAlert.cutCard)}
                              </span>
                            </span>
                          )}
                        </div>
                        <div className="pickup-explain">
                          ➜ <strong>{pickupAlert.pickerName}</strong>{' '}
                          {pickupAlert.highestCard && pickupAlert.ledSuit && (
                            <>
                              had the highest {SUIT_GLYPHS[pickupAlert.ledSuit]} (
                              {cardLabel(pickupAlert.highestCard)}) and{' '}
                            </>
                          )}
                          {pickupAlert.pickerIsMe ? 'pick up' : 'picks up'} all {pickupAlert.plays.length} cards:
                        </div>
                        <div className="pickup-cards-display">
                          {pickupAlert.plays.map((p, i) => {
                            const isCutCard = pickupAlert.cutCard?.id === p.card.id;
                            return (
                              <span key={i} className={`pickup-card-chip ${isCutCard ? 'is-cut-card' : ''}`}>
                                <span
                                  className={`pickup-mini-card ${isRedSuit(p.card.suit) ? 'card-red' : 'card-black'}`}
                                >
                                  {cardLabel(p.card)}
                                </span>
                                {p.name && <span className="pickup-card-owner">{p.name}</span>}
                              </span>
                            );
                          })}
                        </div>
                      </motion.div>
                    )}
                  </AnimatePresence>
                </div>
              </div>
            </div>
          </div>
        </div>
      </main>

      {/* Bottom Control & Hand Section */}
      <footer className="player-deck-tray">
        {/* Turn Status & Prompt Bar */}
        <div className="status-dock">
          <div className={`status-dock-card ${isMyTurn ? 'dock-active' : ''}`}>
            <CountdownRing
              deadline={turnDeadline}
              isMyTurn={isMyTurn}
              size={44}
              strokeWidth={4}
            />
            <div className="status-dock-info">
              <div className="status-dock-header-row">
                <span className={`status-dock-title ${isMyTurn ? 'highlight' : ''}`}>
                  {isMyTurn ? 'YOUR TURN' : 'GAME IN PROGRESS'}
                </span>
                {!myPlayerState?.out && (
                  <span className="my-hand-count-pill" title="Cards in your hand">
                    🃏 <strong>{sortedHand.length}</strong> CARDS
                  </span>
                )}
              </div>
              <span className="status-dock-desc">{turnInstruction}</span>
            </div>
          </div>
        </div>

        {/* Interactive Player Hand or Spectator Standings Dock */}
        {myPlayerState?.out ? (
          <div className="spectator-dock-container">
            <div className="spectator-card">
              <div className="spectator-banner">
                <span className="spectator-trophy">🏆</span>
                <div className="spectator-title-wrap">
                  <span className="spectator-title">YOU ARE SAFE!</span>
                  <span className="spectator-rank">
                    Finished in Rank #{myPlayerState.finishPosition || 1} • Spectating Match
                  </span>
                </div>
              </div>

              <div className="spectator-standings-scroll">
                {roomState.players.map(p => {
                  const state = gameState.players.find(gp => gp.seat === p.seat);
                  const isMe = p.seat === mySeat;
                  const isSafe = !!state?.out;
                  const nameMatch = p.name.match(/^(\p{Extended_Pictographic}|\S+)\s+(.+)$/u);
                  const avatar = p.isBot ? '🤖' : (nameMatch ? nameMatch[1] : '👤');
                  const name = nameMatch ? nameMatch[2] : p.name;
                  const isCurrentTurn = gameState.turnSeat === p.seat;

                  return (
                    <div
                      key={p.seat}
                      className={`spectator-player-chip ${isSafe ? 'chip-safe' : 'chip-active'} ${
                        isMe ? 'chip-me' : ''
                      } ${isCurrentTurn ? 'chip-turn' : ''}`}
                    >
                      <span className="chip-avatar">{avatar}</span>
                      <span className="chip-name">{name}</span>
                      {isSafe ? (
                        <span className="chip-status-safe">Safe #{state?.finishPosition}</span>
                      ) : (
                        <span className="chip-status-cards">
                          {state?.handSize} Cards {isCurrentTurn && '• Turn'}
                        </span>
                      )}
                    </div>
                  );
                })}
              </div>
            </div>
          </div>
        ) : (
          <div className="hand-dock-container">
            {/* Quick Suit Filter Tabs when player holds more than 5 cards */}
            {sortedHand.length > 5 && (
              <div className="suit-filter-nav">
                <button
                  type="button"
                  className={`suit-filter-pill ${!activeSuitFilter ? 'active' : ''}`}
                  onClick={() => setSuitFilter(null)}
                >
                  ALL ({sortedHand.length})
                </button>
                {(['S', 'H', 'D', 'C'] as Suit[]).map(s => {
                  const count = suitCounts[s];
                  if (count === 0) return null;
                  const isLedSuit = gameState.trick.ledSuit === s;
                  const isRed = s === 'H' || s === 'D';
                  return (
                    <button
                      key={s}
                      type="button"
                      className={`suit-filter-pill ${isRed ? 'suit-red' : 'suit-black'} ${
                        activeSuitFilter === s ? 'active' : ''
                      } ${isLedSuit && isMyTurn ? 'suit-required-glow' : ''}`}
                      onClick={() => setSuitFilter(activeSuitFilter === s ? null : s)}
                      title={`Filter ${SUIT_NAMES[s]}`}
                    >
                      <span className="suit-glyph">{SUIT_GLYPHS[s]}</span>
                      <span className="suit-count">{count}</span>
                      {isLedSuit && isMyTurn && <span className="suit-star">★</span>}
                    </button>
                  );
                })}
              </div>
            )}

            <div className="hand-fanned-tray">
              {displayedCards.map((card, idx) => {
                const mid = (displayedCount - 1) / 2;
                const diff = idx - mid;

                // Subtle fan rotation on mobile when hand is large to prevent cards twisting over each other
                const maxAngle = isMobile ? Math.min(1.0, 16 / Math.max(displayedCount, 1)) : Math.min(2.5, 35 / Math.max(displayedCount, 1));
                const fanRotation = isMobile && displayedCount > 6 ? 0 : diff * maxAngle;
                const fanTranslateY = isMobile && displayedCount > 6 ? 0 : Math.pow(Math.abs(diff) / Math.max(mid, 1), 1.6) * 10;
                const isLegal = isMyTurn && legalSet.has(card.id);

                return (
                  <div
                    key={card.id}
                    className={`card-hand-wrapper ${isLegal ? 'hand-card-legal' : ''}`}
                    style={{
                      marginLeft: idx === 0 ? 0 : `${cardOverlapMargin}px`,
                      zIndex: idx + 1,
                    }}
                  >
                    <CardView
                      card={card}
                      size="lg"
                      isFanned
                      fanRotation={fanRotation}
                      fanTranslateY={fanTranslateY}
                      isLegal={isLegal}
                      disabled={!isLegal}
                      onClick={() => handlePlayCard(card)}
                    />
                  </div>
                );
              })}
            </div>
          </div>
        )}
      </footer>

      {/* Leave Table Confirmation Modal */}
      {showLeaveConfirm && (
        <div className="modal-backdrop-luxury" onClick={() => setShowLeaveConfirm(false)}>
          <motion.div
            className="leave-confirm-dialog"
            initial={{ scale: 0.9, opacity: 0 }}
            animate={{ scale: 1, opacity: 1 }}
            onClick={e => e.stopPropagation()}
          >
            <div className="leave-dialog-icon">🚪</div>
            <h3>Leave This Match?</h3>
            <p>
              If you leave now, an AI bot will automatically take over your seat so the game can continue for everyone else.
            </p>
            <div className="leave-dialog-actions">
              <button className="btn-cancel-leave" onClick={() => setShowLeaveConfirm(false)}>
                Stay & Play
              </button>
              <button className="btn-confirm-leave" onClick={handleConfirmLeave}>
                Yes, Leave Game
              </button>
            </div>
          </motion.div>
        </div>
      )}
    </div>
  );
};
