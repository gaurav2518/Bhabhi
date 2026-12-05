import type { Card, Suit } from '../types';

export const SUIT_GLYPHS: Record<Suit, string> = {
  S: '♠',
  H: '♥',
  D: '♦',
  C: '♣',
};

export const SUIT_NAMES: Record<Suit, string> = {
  S: 'Spades ♠',
  H: 'Hearts ♥',
  D: 'Diamonds ♦',
  C: 'Clubs ♣',
};

const RANK_LABELS: Record<number, string> = { 11: 'J', 12: 'Q', 13: 'K', 14: 'A' };

export function rankLabel(rank: number): string {
  return RANK_LABELS[rank] ?? String(rank);
}

/** Human-readable card label, e.g. { suit: 'S', rank: 14 } -> "A♠". */
export function cardLabel(card: Pick<Card, 'suit' | 'rank'>): string {
  return `${rankLabel(card.rank)}${SUIT_GLYPHS[card.suit]}`;
}

export function isRedSuit(suit: Suit): boolean {
  return suit === 'H' || suit === 'D';
}
