/**
 * What an ended ACS call means. The codes are Microsoft's
 * (https://learn.microsoft.com/azure/communication-services/resources/troubleshooting/voice-video-calling/troubleshooting-codes);
 * 5854, a refusal to enter a Teams meeting, is only in Microsoft's own UI library (`accessDeniedTeamsMeeting`).
 */
import type { RemovalKind } from './ports.js';

export interface CallEndCode { code?: number; subCode?: number }

/** What the call looked like as it ended, for a code nobody has mapped. */
export interface EndEvidence {
  /** Since when nobody but bots was in the call; undefined while somebody was. */
  emptySince?: number;
  lastHeardAt?: number;
  now: number;
}

const REMOVED_SUBCODES = new Set([5000, 5300]);
const ENDED_SUBCODES = new Set([4097, 5003, 5010, 5013, 7000]);
const ACCESS_DENIED_SUBCODE = 5854;
const LOST_SUBCODES = new Set([3100, 3101, 3112, 4502, 4507, 4521, 301004, 301005, 531004]);
const LOST_CODES = new Set([408, 410, 490, 491, 496, 497, 498]);
/** How long the call must have been empty and silent for an unmapped end to count as a normal one. */
export const EVIDENCE_WINDOW_MS = 30_000;

const isKnownLoss = ({ code, subCode }: CallEndCode): boolean =>
  (subCode !== undefined && LOST_SUBCODES.has(subCode)) || (code !== undefined && LOST_CODES.has(code));

export function removalKind({ code, subCode }: CallEndCode, evidence: EndEvidence): RemovalKind {
  if (subCode !== undefined && REMOVED_SUBCODES.has(subCode)) return 'removed_by_participant';
  if (isMeetingEnd({ subCode })) return 'ended';
  if (isKnownLoss({ code, subCode })) return 'connection_lost';
  const since = evidence.now - EVIDENCE_WINDOW_MS;
  const empty = evidence.emptySince !== undefined && evidence.emptySince <= since;
  const silent = evidence.lastHeardAt === undefined || evidence.lastHeardAt <= since;
  return empty && silent ? 'ended' : 'connection_lost';
}

export const isMeetingEnd = ({ subCode }: CallEndCode): boolean => subCode !== undefined && ENDED_SUBCODES.has(subCode);

/** Someone in the meeting refused the bot while it waited: a denial, or its removal from the lobby. */
export function isLobbyDenial({ subCode }: CallEndCode): boolean {
  return subCode === ACCESS_DENIED_SUBCODE || (subCode !== undefined && REMOVED_SUBCODES.has(subCode));
}

/** A join that ended without anyone deciding about the bot. In the lobby an unmapped code may be a
 *  person's refusal, so there only a known loss counts, or an end that no code came with. */
export function isClientFailure(end: CallEndCode, lobby: boolean): boolean {
  const { code, subCode } = end;
  if (subCode !== undefined && REMOVED_SUBCODES.has(subCode)) return false;
  if (isMeetingEnd(end)) return false;
  return !lobby || isKnownLoss(end) || (code === undefined && subCode === undefined);
}

/** A join refused before the lobby because of what the bot is: Microsoft documents no code of its own
 *  for a tenant that blocks ACS clients, so every authorization refusal counts as one. */
export function isClientTypeBlock({ code }: CallEndCode): boolean {
  return code === 403;
}

export const describeEnd = ({ code, subCode }: CallEndCode): string => `code=${code ?? 'none'} subcode=${subCode ?? 'none'}`;
