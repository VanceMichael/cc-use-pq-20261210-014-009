import { createHash } from 'node:crypto';
import type { Assembly } from './assembly.js';
import { LAYERS, type Layer } from './intake.js';

export interface Tryout {
  index: number;
  participant: string;
  kind: 'place' | 'remove' | 'review';
  layer: Layer;
  piece: number;
  fingerprint: string;
}

export type RefusalReason = 'different-participant' | 'unknown-piece' | 'wrong-copy'
  | 'support-not-placed' | 'piece-still-supporting' | 'already-placed' | 'not-placed' | 'not-reviewed';

export interface TryoutRefusal {
  index: number;
  reason: RefusalReason;
}

export interface Outcome {
  confirmed: boolean;
  accepted: Tryout[];
  refused: TryoutRefusal[];
  waiting: {layer: Layer; piece: number; wanted: 'place' | 'review'}[];
  fingerprint: string;
}

const PARTICIPANT = /^[a-z][a-z0-9-]{0,31}$/;
const FINGERPRINT = /^[0-9a-f]{64}$/;
const KINDS = ['place', 'remove', 'review'] as const;

export function readTryoutEntry(raw: unknown, previous: number): Tryout {
  if (typeof raw !== 'object' || raw === null) {
    throw new RangeError('试贴记录格式或次序不符');
  }
  const entry = raw as Record<string, unknown>;
  const {index, participant, kind, layer, piece, fingerprint} = entry;
  if (!Number.isInteger(index) || (index as number) <= previous || (index as number) > 1_000_000
      || typeof participant !== 'string' || !PARTICIPANT.test(participant)
      || typeof kind !== 'string' || !(KINDS as readonly string[]).includes(kind)
      || typeof layer !== 'string' || !LAYERS.includes(layer as Layer)
      || !Number.isInteger(piece) || (piece as number) < 1 || (piece as number) > 65535
      || typeof fingerprint !== 'string' || !FINGERPRINT.test(fingerprint)) {
    throw new RangeError('试贴记录格式或次序不符');
  }
  return {
    index: index as number, participant,
    kind: kind as Tryout['kind'], layer: layer as Layer,
    piece: piece as number, fingerprint,
  };
}

/**
 * 从给定的部件状态继续回放一段动作。`placed` 中 false 表示已贴未复检，
 * true 表示已经过复检；交接重开时可把上一班核对过的状态作为初值传入，
 * 因而不必从第一条动作重新装载整批原件。
 */
export function replaySegment(
  plan: Assembly,
  participant: string,
  log: readonly Tryout[],
  previousIndex = 0,
  initial?: Map<string, boolean>,
): SegmentReplay {
  const known = new Map(plan.placements.map(x => [x.layer + '/' + x.id, x]));
  const placed = new Map(initial ?? []);
  const accepted: Tryout[] = [];
  const refused: TryoutRefusal[] = [];
  let previous = previousIndex;
  for (const raw of log) {
    const item = readTryoutEntry(raw, previous);
    previous = item.index;
    const key = item.layer + '/' + item.piece;
    const target = known.get(key);
    let reason: RefusalReason | undefined;
    if (item.participant !== participant) {
      reason = 'different-participant';
    } else if (!target) {
      reason = 'unknown-piece';
    } else if (item.fingerprint !== target.origin) {
      reason = 'wrong-copy';
    } else if (item.kind === 'place') {
      const below = LAYERS[LAYERS.indexOf(target.layer)-1];
      if (placed.has(key)) {
        reason = 'already-placed';
      } else if (below && !placed.has(below + '/' + target.under)) {
        reason = 'support-not-placed';
      } else {
        placed.set(key, false);
      }
    } else if (!placed.has(key)) {
      reason = 'not-placed';
    } else if (item.kind === 'remove') {
      const above = LAYERS[LAYERS.indexOf(target.layer)+1];
      if (above && plan.placements.some(p => p.layer === above && p.under === target.id && placed.has(p.layer + '/' + p.id))) {
        reason = 'piece-still-supporting';
      } else {
        placed.delete(key);
      }
    } else {
      placed.set(key, true);
    }
    if (reason) {
      refused.push({index:item.index,reason});
    } else {
      accepted.push(item);
    }
  }
  return {accepted, refused, placed};
}

export interface SegmentReplay {
  accepted: Tryout[];
  refused: TryoutRefusal[];
  placed: Map<string, boolean>;
}

export function verifyTryout(plan: Assembly, participant: string, log: Tryout[]): Outcome {
  if (!PARTICIPANT.test(participant) || !Array.isArray(log) || log.length > 1000) {
    throw new RangeError('试贴记录太多或试贴员标识无效');
  }
  const {accepted, refused, placed} = replaySegment(plan, participant, log, 0, new Map());
  const waiting: Outcome['waiting'] = [];
  for (const piece of plan.placements) {
    const value = placed.get(piece.layer + '/' + piece.id);
    if (value !== true) {
      waiting.push({layer:piece.layer,piece:piece.id,wanted:value===false?'review':'place'});
    }
  }
  const report = {confirmed:plan.approved && waiting.length===0 && refused.length===0, accepted, refused, waiting};
  return {...report, fingerprint:createHash('sha256').update(JSON.stringify(report)).digest('hex')};
}
