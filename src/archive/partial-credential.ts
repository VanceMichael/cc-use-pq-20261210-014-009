import { openCredentialFrame, sealCredential } from './kit-receipt.js';
import { review } from './kit-receipt.js';
import { resolveInspections, type InspectionNote } from '../desk/reinspection.js';
import type { Board } from '../desk/assembly.js';
import type { Envelope, Layer } from '../desk/intake.js';
import type { Tryout } from '../desk/trials.js';

export const PARTIAL_MAGIC = Buffer.from('KPC1');
const MAX_PARTIAL_METADATA = 8 * 1024 * 1024;
const MAX_PARTIAL_BYTES = 24 * 1024 * 1024;

export interface PartialScopeKey {
  layer: Layer;
  piece: number;
}

interface PartialCredentialDocument {
  mode: 'epoch';
  activity: string;
  board: Board;
  participant: string;
  actions: Tryout[];
  notes: InspectionNote[];
  scope: PartialScopeKey[];
  determination: string;
  inspectionDigest: string;
}

export interface IssuePartialInput {
  board: Board;
  envelopes: Envelope[];
  participant: string;
  actions: Tryout[];
  notes: InspectionNote[];
  activity?: string;
}

/**
 * 为“已经完成试贴且通过独立复检”的部件子集出具部分展示凭据。
 * 与完整 KRC1 凭据不同，它不要求整版全部部件完工；凭据内嵌该班次的
 * 动作、复检单与原件，可在脱离旧进程内存和输入目录后独立复算。
 */
export function issuePartialCredential(input: IssuePartialInput): Buffer {
  const verdict = review(input.board, input.envelopes, input.participant, input.actions);
  if (verdict.outcome.refused.length > 0) {
    throw new RangeError('动作记录含拒登条目，不能出具部分展示凭据');
  }
  const report = resolveInspections(verdict.intake, verdict.plan, verdict.outcome, input.notes);
  const scope: PartialScopeKey[] = report.rows
    .filter(row => row.status === 'cleared')
    .map(row => ({layer: row.layer, piece: row.piece}))
    .sort((a, b) => a.layer.localeCompare(b.layer, 'en') || a.piece - b.piece);
  if (!scope.length) {
    throw new RangeError('没有已独立复检通过的部件，不能出具部分展示凭据');
  }
  const document: PartialCredentialDocument = {
    mode: 'epoch',
    activity: input.activity ?? 'partial',
    board: verdict.board,
    participant: input.participant,
    actions: input.actions,
    notes: input.notes,
    scope,
    determination: verdict.outcome.fingerprint,
    inspectionDigest: report.digest,
  };
  return sealCredential(document, input.envelopes, PARTIAL_MAGIC,
    {maxMetadata: MAX_PARTIAL_METADATA, maxBytes: MAX_PARTIAL_BYTES});
}

export interface OpenedPartialCredential {
  edition: number;
  receipt: string;
  participant: string;
  scope: PartialScopeKey[];
  scopeCleared: boolean;
  view: ReturnType<typeof resolveInspections> & {
    partial: true;
    scope: PartialScopeKey[];
    canDisplay: boolean;
  };
}

export function openPartialCredential(file: Buffer, notesOverride?: InspectionNote[]): OpenedPartialCredential {
  const {document, sources, fingerprint} = openCredentialFrame(file, PARTIAL_MAGIC,
    {maxMetadata: MAX_PARTIAL_METADATA, maxBytes: MAX_PARTIAL_BYTES});
  if (document?.mode !== 'epoch' || !Array.isArray(document.scope) || !document.board) {
    throw new RangeError('部分展示凭据内容不受支持');
  }
  const doc = document as PartialCredentialDocument;
  const verdict = review(doc.board, sources, doc.participant, doc.actions);
  if (verdict.outcome.fingerprint !== doc.determination) {
    throw new RangeError('部分凭据复算结论与签发记录不一致');
  }
  const notes = notesOverride ?? doc.notes;
  const report = resolveInspections(verdict.intake, verdict.plan, verdict.outcome, notes);
  if (notesOverride === undefined && report.digest !== doc.inspectionDigest) {
    throw new RangeError('部分凭据的复检结论与签发记录不一致');
  }
  const rowByKey = new Map(report.rows.map(row => [row.layer + '/' + row.piece, row]));
  const scopeCleared = doc.scope.every(item => rowByKey.get(item.layer + '/' + item.piece)?.status === 'cleared');
  if (!scopeCleared) {
    throw new RangeError('部分凭据包含的已复检部件在复算后不再合格');
  }
  return {
    edition: doc.board.edition,
    receipt: fingerprint,
    participant: doc.participant,
    scope: doc.scope,
    scopeCleared,
    view: {...report, partial: true as const, scope: doc.scope, canDisplay: scopeCleared},
  };
}
