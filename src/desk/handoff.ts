import { createHash } from 'node:crypto';
import { assemblyPlan, readBoard, type Assembly, type Board } from './assembly.js';
import { acceptDeliveries, LAYERS, type Envelope, type Intake, type Layer } from './intake.js';
import { readTryoutEntry, replaySegment, type Tryout, type TryoutRefusal } from './trials.js';
import { resolveInspections, type InspectionNote, type ReviewGroup } from './reinspection.js';
import { reworkList } from './diagnostics.js';

export const MAX_ACTION_BYTES = 16 * 1024 * 1024;
export const MAX_HANDOFF_ACTIONS = 120_000;
export const MAX_SEGMENT_ENTRIES = 8_000;
export const MAX_HANDOFF_NOTES = 840;
const CHAIN_GENESIS = createHash('sha256').update('KHD1-chain-v1').digest('hex');
const ACTIVITY = /^[a-z][a-z0-9-]{0,63}$/;

export interface MaterialRef {
  serial: string;
  claimedLayer: Layer;
  claimedEdition: number;
  fingerprint: string;
  bytes: number;
}

export interface LayerMaterialState {
  active: MaterialRef | null;
  history: MaterialRef[];
}

export interface MaterialChange {
  seq: number;
  shift: number;
  layer: Layer;
  kind: 'withdrawn' | 'replaced' | 'supplemented';
  before: MaterialRef | null;
  after: MaterialRef | null;
  /** 变动发生时已核对到的全局动作序号边界 */
  boundaryIndex: number;
  detail: string;
}

export interface SupersededAction {
  index: number;
  layer: Layer;
  piece: number;
  fingerprint: string;
  reason: 'withdrawn-material';
  changeSeq: number;
}

export interface TruncatedTail {
  at: 'json-array-last' | 'jsonl-last-line';
  line: number | null;
  index: number | null;
  kind: Tryout['kind'] | null;
  layer: Layer | null;
  piece: number | null;
  reason: string;
  preview: string;
}

export interface ActionBatch {
  format: 'json' | 'jsonl';
  entries: Tryout[];
  truncated: TruncatedTail | null;
}

export interface HandoffSegment {
  shift: number;
  label: string;
  participant: string;
  firstIndex: number;
  lastIndex: number;
  entries: Tryout[];
  accepted: Tryout[];
  refused: TryoutRefusal[];
  truncated: TruncatedTail | null;
  chainBefore: string;
  chainAfter: string;
}

export interface ClearanceRow {
  layer: Layer;
  piece: number;
  status: ReviewGroup['status'];
  inspection: string | null;
  checkedIndex: number | null;
  shift: number | null;
  /** 复检动作发生在最近一次材料变动重开边界之前，且未被撤下原件连带作废 */
  carried: boolean;
}

export interface ImpactItem {
  kind: 'trailing-action' | 'unfinished-piece' | 'material-change';
  severity: 'blocker' | 'notice';
  layer: Layer | null;
  piece: number | null;
  wanted: 'place' | 'review' | null;
  detail: string;
  upperDependents: {layer: Layer; piece: number}[];
}

export interface MaterialRead {
  serial: string;
  claimedLayer: Layer;
  claimedEdition: number;
  fingerprint: string;
  bytes: number;
}

export interface HandoffView {
  activity: string;
  edition: number;
  revision: number;
  shift: number;
  confirmed: boolean;
  complete: boolean;
  chainVerified: boolean;
  recordedActions: number;
  effectiveActions: number;
  supersededActions: number;
  segmentCount: number;
  plan: Assembly;
  intakeEdition: number;
  outcome: {
    confirmed: boolean;
    accepted: Tryout[];
    refused: TryoutRefusal[];
    waiting: {layer: Layer; piece: number; wanted: 'place' | 'review'}[];
    fingerprint: string;
  };
  inspection: ReturnType<typeof resolveInspections>;
  clearances: ClearanceRow[];
  preserved: ClearanceRow[];
  changes: MaterialChange[];
  superseded: SupersededAction[];
  truncations: TruncatedTail[];
  latestTruncation: TruncatedTail | null;
  impact: ImpactItem[];
  rework: ReturnType<typeof reworkList>;
  reads: MaterialRead[];
  digest: string;
}

export interface HandoffDocument {
  format: 'KHD1';
  activity: string;
  edition: number;
  board: Board;
  revision: number;
  lastIndex: number;
  state: Record<string, 0 | 1>;
  materials: Record<Layer, LayerMaterialState>;
  changes: MaterialChange[];
  superseded: SupersededAction[];
  notes: InspectionNote[];
  segments: HandoffSegment[];
  truncations: TruncatedTail[];
  chainHead: string;
  snapshot: HandoffView | null;
}

export interface HandoffRequest {
  activity: string;
  board: Board;
  participant: string;
  envelopes: Envelope[];
  batch: ActionBatch;
  notes?: InspectionNote[];
  label?: string;
}

export interface ContinueRequest {
  participant: string;
  envelopes: Envelope[];
  batch: ActionBatch;
  notes?: InspectionNote[];
  label?: string;
}

function sha256(value: Buffer | string) {
  return createHash('sha256').update(value).digest('hex');
}

function keyOf(layer: Layer, piece: number) {
  return layer + '/' + piece;
}

function requireActivity(activity: string) {
  if (typeof activity !== 'string' || !ACTIVITY.test(activity)) {
    throw new RangeError('交接活动编号无效');
  }
  return activity;
}

function hintFromText(text: string): Pick<TruncatedTail, 'index' | 'kind' | 'layer' | 'piece'> {
  const num = (name: string) => {
    const m = new RegExp('"' + name + '"\\s*:\\s*(\\d+)').exec(text);
    return m ? Number(m[1]) : null;
  };
  const kindMatch = /"kind"\s*:\s*"(place|remove|review)"/.exec(text);
  const layerMatch = /"layer"\s*:\s*"([ABC])"/.exec(text);
  return {
    index: num('index'),
    piece: num('piece'),
    kind: kindMatch ? kindMatch[1] as TruncatedTail['kind'] : null,
    layer: layerMatch ? layerMatch[1] as Layer : null,
  };
}

function truncatedTail(
  at: TruncatedTail['at'],
  line: number | null,
  reason: string,
  preview: string,
  hintText = preview,
): TruncatedTail {
  const hint = hintFromText(hintText);
  return {at, line, reason, preview: preview.slice(0, 160), ...hint};
}

/**
 * 读取一班的动作批次。完整 JSON 数组与逐行 JSONL 都支持；
 * 末尾若有一条写到一半的记录，丢弃该条并把最后一条可核对记录作为进度边界。
 * 非末尾记录损坏仍然直接报错，避免把中途污染当成进度。
 */
export function parseActionBatch(raw: Buffer): ActionBatch {
  if (!Buffer.isBuffer(raw) || raw.length > MAX_ACTION_BYTES) {
    throw new RangeError('动作记录超出读取范围');
  }
  const text = new TextDecoder('utf-8', {fatal: true}).decode(raw);
  const head = text.trimStart();
  if (head.startsWith('[')) {
    let values: unknown;
    try {
      values = JSON.parse(head);
    } catch (error) {
      throw new RangeError('动作清单不是完整的 JSON 数组：' + (error instanceof Error ? error.message : String(error)));
    }
    if (!Array.isArray(values) || values.length > MAX_HANDOFF_ACTIONS) {
      throw new RangeError('动作记录数量无效');
    }
    const entries: Tryout[] = [];
    let previous = 0;
    for (let i = 0; i < values.length; i++) {
      try {
        const entry = readTryoutEntry(values[i], previous);
        entries.push(entry);
        previous = entry.index;
      } catch (error) {
        if (i === values.length - 1) {
          const partial = typeof values[i] === 'object' && values[i] !== null
            ? JSON.stringify(values[i]) : String(values[i]);
          return {format: 'json', entries,
            truncated: truncatedTail('json-array-last', null,
              error instanceof Error ? error.message : String(error), partial, partial)};
        }
        throw error;
      }
    }
    if (entries.length > MAX_SEGMENT_ENTRIES) {
      throw new RangeError('单个班次动作超过范围');
    }
    return {format: 'json', entries, truncated: null};
  }

  const lines = text.split(/\r?\n/);
  const nonEmpty = lines.map((line, i) => ({line, number: i + 1})).filter(x => x.line.trim().length > 0);
  if (nonEmpty.length > MAX_HANDOFF_ACTIONS) {
    throw new RangeError('动作记录数量无效');
  }
  const entries: Tryout[] = [];
  let previous = 0;
  for (let i = 0; i < nonEmpty.length; i++) {
    const row = nonEmpty[i]!;
    const isLast = i === nonEmpty.length - 1;
    let value: unknown;
    try {
      value = JSON.parse(row.line);
    } catch (error) {
      if (isLast) {
        return {format: 'jsonl', entries,
          truncated: truncatedTail('jsonl-last-line', row.number,
            '末行动作只写入一半，JSON 无法完整解析：' + (error instanceof Error ? error.message : String(error)),
            row.line.trim(), row.line)};
      }
      throw new RangeError('第 ' + row.number + ' 行动作记录损坏');
    }
    try {
      const entry = readTryoutEntry(value, previous);
      entries.push(entry);
      previous = entry.index;
    } catch (error) {
      if (isLast) {
        return {format: 'jsonl', entries,
          truncated: truncatedTail('jsonl-last-line', row.number,
            '末行动作缺少可核对字段：' + (error instanceof Error ? error.message : String(error)),
            row.line.trim(), row.line)};
      }
      throw error;
    }
  }
  if (entries.length > MAX_SEGMENT_ENTRIES) {
    throw new RangeError('单个班次动作超过范围');
  }
  return {format: 'jsonl', entries, truncated: null};
}

function chainLink(previousChain: string, segment: Pick<HandoffSegment, 'shift' | 'label' | 'firstIndex' | 'lastIndex' | 'entries' | 'truncated'>) {
  return sha256(JSON.stringify({
    previous: previousChain, shift: segment.shift, label: segment.label,
    firstIndex: segment.firstIndex, lastIndex: segment.lastIndex,
    entries: segment.entries, truncated: segment.truncated,
  }));
}

export function verifyHandoffChain(doc: HandoffDocument) {
  if (doc.format !== 'KHD1' || !Array.isArray(doc.segments) || doc.segments.length === 0) {
    throw new RangeError('交接进度缺少班次链');
  }
  let previous = CHAIN_GENESIS;
  for (const segment of doc.segments) {
    if (segment.chainBefore !== previous) {
      throw new RangeError('交接班次链在第 ' + segment.shift + ' 班断裂');
    }
    const expected = chainLink(previous, segment);
    if (segment.chainAfter !== expected) {
      throw new RangeError('第 ' + segment.shift + ' 班动作链摘要不符');
    }
    previous = segment.chainAfter;
  }
  if (doc.chainHead !== previous) {
    throw new RangeError('交接链头与班次记录不一致');
  }
}

function refOf(row: Envelope): MaterialRef {
  return {
    serial: row.serial, claimedLayer: row.claimedLayer, claimedEdition: row.claimedEdition,
    fingerprint: sha256(row.raw), bytes: row.raw.length,
  };
}

function initialDocument(request: HandoffRequest, board: Board, intake: Intake): HandoffDocument {
  const materials = {} as Record<Layer, LayerMaterialState>;
  for (const layer of LAYERS) {
    const selected = intake.selected[layer];
    const active: MaterialRef | null = selected
      ? {serial: selected.serial, claimedLayer: layer, claimedEdition: selected.claimedEdition,
        fingerprint: selected.fingerprint, bytes: selected.bytes}
      : null;
    materials[layer] = {active, history: active ? [active] : []};
  }
  return {
    format: 'KHD1', activity: requireActivity(request.activity), edition: board.edition, board,
    revision: 1, lastIndex: 0, state: {}, materials, changes: [], superseded: [], notes: [],
    segments: [], truncations: [], chainHead: CHAIN_GENESIS, snapshot: null,
  };
}

function appendNotes(doc: HandoffDocument, notes: InspectionNote[] | undefined) {
  if (notes === undefined) {
    return;
  }
  if (!Array.isArray(notes) || notes.length > MAX_HANDOFF_NOTES) {
    throw new RangeError('复检单数量超过交接范围');
  }
  const existing = new Set(doc.notes.map(note => note.id));
  for (const note of notes) {
    if (typeof note?.id !== 'string' || existing.has(note.id)) {
      throw new RangeError('重复的复检单编号');
    }
    existing.add(note.id);
    doc.notes.push(note);
  }
  if (doc.notes.length > MAX_HANDOFF_NOTES) {
    throw new RangeError('累计复检单超过交接范围');
  }
}

/** 对照新到材料与交接时的材料目录，登记撤下/替代/补到事件，并复位受影响层的状态。 */
function reconcileMaterials(doc: HandoffDocument, intake: Intake, shift: number): MaterialChange[] {
  const events: MaterialChange[] = [];
  for (const layer of LAYERS) {
    const previous = doc.materials[layer]!.active;
    const selected = intake.selected[layer] ?? null;
    const current: MaterialRef | null = selected
      ? {serial: selected.serial, claimedLayer: layer, claimedEdition: selected.claimedEdition,
        fingerprint: selected.fingerprint, bytes: selected.bytes}
      : null;
    if (previous && current && previous.fingerprint === current.fingerprint) {
      if (previous.serial !== current.serial) {
        doc.materials[layer]!.active = current;
        doc.materials[layer]!.history.push(current);
      }
      continue;
    }
    if (!previous && current) {
      events.push({seq: doc.changes.length + events.length + 1, shift, layer, kind: 'supplemented',
        before: null, after: current, boundaryIndex: doc.lastIndex,
        detail: layer + ' 层在此前缺件，本班补到原件 ' + current.serial});
      doc.materials[layer]!.active = current;
      doc.materials[layer]!.history.push(current);
      continue;
    }
    if (previous && !current) {
      events.push({seq: doc.changes.length + events.length + 1, shift, layer, kind: 'withdrawn',
        before: previous, after: null, boundaryIndex: doc.lastIndex,
        detail: layer + ' 层原件 ' + previous.serial + '（' + previous.fingerprint.slice(0, 12) + '）在暂停期间撤下，当前目录无有效同版原件'});
      doc.materials[layer]!.active = null;
      if (!doc.materials[layer]!.history.some(r => r.fingerprint === previous.fingerprint)) {
        doc.materials[layer]!.history.push(previous);
      }
      for (const key of Object.keys(doc.state)) {
        if (key.startsWith(layer + '/')) delete doc.state[key];
      }
      continue;
    }
    if (previous && current) {
      events.push({seq: doc.changes.length + events.length + 1, shift, layer, kind: 'replaced',
        before: previous, after: current, boundaryIndex: doc.lastIndex,
        detail: layer + ' 层撤下原件 ' + previous.serial + '（' + previous.fingerprint.slice(0, 12)
          + '），之后收到替代原件 ' + current.serial + '（' + current.fingerprint.slice(0, 12) + '）'});
      doc.materials[layer]!.active = current;
      doc.materials[layer]!.history.push(current);
      for (const key of Object.keys(doc.state)) {
        if (key.startsWith(layer + '/')) delete doc.state[key];
      }
    }
  }
  for (const event of events) {
    doc.changes.push(event);
    if (event.before) {
      const already = new Set(doc.superseded.map(x => x.index));
      for (const segment of doc.segments) {
        for (const action of segment.accepted) {
          if (action.layer === event.layer && action.fingerprint === event.before.fingerprint
              && !already.has(action.index)) {
            doc.superseded.push({index: action.index, layer: action.layer, piece: action.piece,
              fingerprint: action.fingerprint, reason: 'withdrawn-material', changeSeq: event.seq});
            already.add(action.index);
          }
        }
      }
    }
  }
  return events;
}

function upperDependents(plan: Assembly, layer: Layer, piece: number) {
  const startLevel = LAYERS.indexOf(layer);
  const result: {layer: Layer; piece: number}[] = [];
  const seen = new Set<string>([keyOf(layer, piece)]);
  let frontier: {layer: Layer; piece: number; level: number}[] = [{layer, piece, level: startLevel}];
  while (frontier.length) {
    const next: typeof frontier = [];
    for (const node of frontier) {
      const aboveLayer = LAYERS[node.level + 1];
      if (!aboveLayer) continue;
      for (const placement of plan.placements) {
        if (placement.layer === aboveLayer && placement.under === node.piece) {
          const k = keyOf(aboveLayer, placement.id);
          if (!seen.has(k)) {
            seen.add(k);
            result.push({layer: aboveLayer, piece: placement.id});
            next.push({layer: aboveLayer, piece: placement.id, level: node.level + 1});
          }
        }
      }
    }
    frontier = next;
  }
  return result;
}

function buildImpact(
  doc: HandoffDocument,
  plan: Assembly,
  waiting: HandoffView['outcome']['waiting'],
  latestTruncation: TruncatedTail | null,
  newChanges: MaterialChange[],
): ImpactItem[] {
  const impact: ImpactItem[] = [];
  const covered = new Set<string>();
  if (latestTruncation) {
    const targetKey = latestTruncation.layer && latestTruncation.piece
      ? keyOf(latestTruncation.layer, latestTruncation.piece) : null;
    impact.push({
      kind: 'trailing-action', severity: 'blocker',
      layer: latestTruncation.layer, piece: latestTruncation.piece,
      wanted: latestTruncation.kind === 'review' ? 'review'
        : latestTruncation.kind === 'place' ? 'place' : null,
      detail: '末尾第 ' + (latestTruncation.line ?? '?') + ' 行动作写到一半（序号提示 '
        + String(latestTruncation.index ?? '未知') + '），只承认到最后一条可核对动作；该未完成动作不计入进度',
      upperDependents: latestTruncation.layer && latestTruncation.piece
        ? upperDependents(plan, latestTruncation.layer, latestTruncation.piece) : [],
    });
    if (targetKey) covered.add(targetKey);
  }
  for (const row of waiting) {
    const k = keyOf(row.layer, row.piece);
    if (covered.has(k)) continue;
    impact.push({
      kind: 'unfinished-piece', severity: 'blocker', layer: row.layer, piece: row.piece, wanted: row.wanted,
      detail: row.layer + '/' + row.piece + ' 尚待' + (row.wanted === 'review' ? '独立复检' : '安装'),
      upperDependents: upperDependents(plan, row.layer, row.piece),
    });
    covered.add(k);
  }
  for (const change of newChanges) {
    const affected = doc.board.required[change.layer] ?? [];
    impact.push({
      kind: 'material-change', severity: 'notice', layer: change.layer, piece: null, wanted: null,
      detail: change.detail + '；该层已登记进度按新原件重新办理，其他层未受依赖变化影响的进度保留',
      upperDependents: affected.flatMap(id => upperDependents(plan, change.layer, id)),
    });
  }
  return impact;
}

function deriveView(
  doc: HandoffDocument,
  intake: Intake,
  plan: Assembly,
  reads: MaterialRead[],
  newChanges: MaterialChange[],
): HandoffView {
  verifyHandoffChain(doc);
  const supersededIndexes = new Set(doc.superseded.map(x => x.index));
  const effectiveAccepted = doc.segments.flatMap(segment => segment.accepted)
    .filter(action => !supersededIndexes.has(action.index))
    .sort((a, b) => a.index - b.index);
  const refused = doc.segments.flatMap(segment => segment.refused)
    .sort((a, b) => a.index - b.index);

  const waiting: HandoffView['outcome']['waiting'] = [];
  for (const piece of plan.placements) {
    const value = doc.state[keyOf(piece.layer, piece.id)];
    if (value !== 1) {
      waiting.push({layer: piece.layer, piece: piece.id, wanted: value === 0 ? 'review' : 'place'});
    }
  }
  const report = {
    confirmed: plan.approved && waiting.length === 0 && refused.length === 0,
    accepted: effectiveAccepted,
    refused,
    waiting,
  };
  const outcome = {...report, fingerprint: sha256(JSON.stringify(report))};
  const inspection = resolveInspections(intake, plan, outcome, doc.notes);

  const indexShift = new Map<number, number>();
  for (const segment of doc.segments) {
    for (const action of segment.entries) indexShift.set(action.index, segment.shift);
  }
  const noteById = new Map(doc.notes.map(note => [note.id, note]));
  const latestBoundary = doc.changes.reduce((maximum, change) => Math.max(maximum, change.boundaryIndex), 0);
  const clearances: ClearanceRow[] = inspection.rows
    .filter(row => row.status === 'cleared')
    .map(row => {
      const note = row.inspection ? noteById.get(row.inspection) : undefined;
      const checkedIndex = note?.checkedIndex ?? null;
      const shift = checkedIndex !== null ? indexShift.get(checkedIndex) ?? null : null;
      const carried = checkedIndex !== null
        && checkedIndex <= latestBoundary
        && !supersededIndexes.has(checkedIndex);
      return {layer: row.layer, piece: row.piece, status: row.status, inspection: row.inspection,
        checkedIndex, shift, carried};
    })
    .sort((a, b) => a.layer.localeCompare(b.layer, 'en') || a.piece - b.piece);
  const preserved = clearances.filter(row => row.carried);
  const latestTruncation = doc.segments.at(-1)?.truncated ?? null;
  const impact = buildImpact(doc, plan, waiting, latestTruncation, newChanges);
  const rework = reworkList(intake, plan, outcome);

  const body = {
    activity: doc.activity, edition: doc.edition, revision: doc.revision,
    shift: doc.segments.length, confirmed: outcome.confirmed,
    complete: outcome.confirmed && inspection.canDisplay && latestTruncation === null,
    chainVerified: true, recordedActions: doc.segments.reduce((n, s) => n + s.entries.length, 0),
    effectiveActions: effectiveAccepted.length, supersededActions: doc.superseded.length,
    segmentCount: doc.segments.length, plan, intakeEdition: intake.edition, outcome, inspection,
    clearances, preserved,
    changes: doc.changes, superseded: doc.superseded, truncations: doc.truncations,
    latestTruncation, impact, rework, reads,
  };
  const digest = sha256(JSON.stringify(body));
  const view: HandoffView = {...body, digest};
  doc.snapshot = view;
  return view;
}

function commitSegment(
  doc: HandoffDocument,
  plan: Assembly,
  request: {participant: string; batch: ActionBatch; label?: string | undefined},
): HandoffSegment {
  const shift = doc.segments.length + 1;
  const label = request.label && /^[a-z0-9][a-z0-9-]{0,31}$/.test(request.label)
    ? request.label : 'shift-' + shift;
  if (request.batch.entries.length > MAX_SEGMENT_ENTRIES) {
    throw new RangeError('单个班次动作超过范围');
  }
  const initial = new Map<string, boolean>();
  for (const [key, value] of Object.entries(doc.state)) {
    initial.set(key, value === 1);
  }
  const replay = replaySegment(plan, request.participant, request.batch.entries, doc.lastIndex, initial);
  const firstIndex = request.batch.entries[0]?.index ?? doc.lastIndex;
  const lastIndex = request.batch.entries.at(-1)?.index ?? doc.lastIndex;
  const before = doc.chainHead;
  const segment: HandoffSegment = {
    shift, label, participant: request.participant, firstIndex, lastIndex,
    entries: request.batch.entries, accepted: replay.accepted, refused: replay.refused,
    truncated: request.batch.truncated, chainBefore: before, chainAfter: '',
  };
  segment.chainAfter = chainLink(before, segment);
  doc.segments.push(segment);
  doc.chainHead = segment.chainAfter;
  doc.lastIndex = Math.max(doc.lastIndex, lastIndex);
  const state: Record<string, 0 | 1> = {};
  for (const [key, reviewed] of replay.placed) {
    state[key] = reviewed ? 1 : 0;
  }
  doc.state = state;
  if (segment.truncated) doc.truncations.push(segment.truncated);
  doc.revision = shift;
  return segment;
}

function evaluate(
  doc: HandoffDocument,
  board: Board,
  envelopes: Envelope[],
  request: {participant: string; batch: ActionBatch; notes?: InspectionNote[]; label?: string},
  isNew: boolean,
) {
  verifyHandoffChain(doc);
  const canonical = readBoard(board);
  if (canonical.edition !== doc.edition) {
    throw new RangeError('交接进度与工作台版号不一致');
  }
  const intake = acceptDeliveries(envelopes, canonical.edition);
  if (intake.edition !== doc.edition) {
    throw new RangeError('不能把其他版的到件并入同一交接活动');
  }
  const plan = assemblyPlan(intake, canonical);
  const newChanges = isNew ? [] : reconcileMaterials(doc, intake, doc.segments.length + 1);
  appendNotes(doc, request.notes);
  commitSegment(doc, plan, request);
  const reads = envelopes.map(refOf);
  const view = deriveView(doc, intake, plan, reads, newChanges);
  return {doc, view, intake, plan, changes: newChanges};
}

/** 第一次记录一个可交接的中间进度。 */
export function createHandoff(request: HandoffRequest) {
  const board = readBoard(request.board);
  requireActivity(request.activity);
  if (!/^[a-z][a-z0-9-]{0,31}$/.test(request.participant)) {
    throw new RangeError('试贴员标识无效');
  }
  const intake = acceptDeliveries(request.envelopes, board.edition);
  const plan = assemblyPlan(intake, board);
  const doc = initialDocument(request, board, intake);
  appendNotes(doc, request.notes);
  commitSegment(doc, plan, {participant: request.participant, batch: request.batch, label: request.label});
  const reads = request.envelopes.map(refOf);
  const view = deriveView(doc, intake, plan, reads, []);
  return {doc, view, intake, plan};
}

/** 下一班凭交接件重开：对照新材料目录、继续未完成动作并追加本班记录。 */
export function continueHandoff(doc: HandoffDocument, request: ContinueRequest) {
  if (doc.format !== 'KHD1') {
    throw new RangeError('交接进度格式不受支持');
  }
  if (!/^[a-z][a-z0-9-]{0,31}$/.test(request.participant)) {
    throw new RangeError('试贴员标识无效');
  }
  return evaluate(doc, doc.board, request.envelopes, request, false);
}

/** 不追加动作，只用当前到件重新复算既有交接进度（供凭据回读与解释使用）。 */
export function reevaluateHandoff(doc: HandoffDocument, envelopes: Envelope[]) {
  verifyHandoffChain(doc);
  const board = readBoard(doc.board);
  const intake = acceptDeliveries(envelopes, board.edition);
  const plan = assemblyPlan(intake, board);
  const reads = envelopes.map(refOf);
  // 只读复算：不改变材料目录与状态，按文档内已有班次重建视图。
  const view = deriveView(doc, intake, plan, reads, []);
  return {view, intake, plan};
}

export interface ReopenExplanation {
  activity: string;
  edition: number;
  converged: boolean;
  sameFinalOrigins: boolean;
  placementDiffs: {
    key: string; layer: Layer; id: number;
    kind: 'added' | 'removed' | 'geometry-changed' | 'origin-changed' | 'same';
    before: Assembly['placements'][number] | null;
    after: Assembly['placements'][number] | null;
  }[];
  materialChanges: MaterialChange[];
  supersededActions: SupersededAction[];
  preservedClearances: ClearanceRow[];
  invalidatedNotes: {id: string; reason: string}[];
  truncations: TruncatedTail[];
  path: {segments: number; recordedActions: number; effectiveActions: number; revisions: number};
  narrative: string[];
}

function geometrySame(a: Assembly['placements'][number], b: Assembly['placements'][number]) {
  return a.x === b.x && a.y === b.y && a.width === b.width && a.height === b.height && a.under === b.under;
}

/** 用同一份最终原件的不中断试贴结果，解释中途重开路径上的全部差异与收敛点。 */
export function explainReopen(
  baseline: {plan: Assembly; participant?: string; receipt?: string},
  view: HandoffView,
): ReopenExplanation {
  const beforeMap = new Map(baseline.plan.placements.map(p => [keyOf(p.layer, p.id), p]));
  const afterMap = new Map(view.plan.placements.map(p => [keyOf(p.layer, p.id), p]));
  const keys = [...new Set([...beforeMap.keys(), ...afterMap.keys()])].sort();
  const placementDiffs: ReopenExplanation['placementDiffs'] = keys.map(key => {
    const before = beforeMap.get(key) ?? null;
    const after = afterMap.get(key) ?? null;
    let kind: ReopenExplanation['placementDiffs'][number]['kind'] = 'same';
    if (!before) kind = 'added';
    else if (!after) kind = 'removed';
    else if (!geometrySame(before, after)) kind = 'geometry-changed';
    else if (before.origin !== after.origin) kind = 'origin-changed';
    return {key, layer: (after ?? before)!.layer, id: (after ?? before)!.id, kind, before, after};
  });
  const compared = placementDiffs.filter(d => d.kind !== 'same');
  const sameFinalOrigins = keys.every(key => {
    const b = beforeMap.get(key);
    const a = afterMap.get(key);
    return !!b && !!a && b.origin === a.origin;
  });
  const converged = baseline.plan.edition === view.edition && compared.length === 0 && sameFinalOrigins;

  const narrative: string[] = [];
  for (const change of view.changes) {
    narrative.push('第 ' + change.shift + ' 班发现材料变动：' + change.detail);
  }
  if (view.superseded.length) {
    narrative.push('撤下原件对应的 ' + view.superseded.length + ' 条早期动作（序号 '
      + view.superseded.map(x => x.index).join(',') + '）标记为 withdrawn-material，不参与之后的复核与当前状态；');
  }
  for (const row of view.preserved) {
    narrative.push('同版未变部件 ' + row.layer + '/' + row.piece + ' 的独立复检 ' + row.inspection
      + '（关联动作序号 ' + row.checkedIndex + '）跨班次保留，未被全量清空；');
  }
  for (const note of view.inspection.discardedNotes) {
    narrative.push('复检单 ' + note.id + ' 不再有效：' + note.reason + '；');
  }
  for (const tail of view.truncations) {
    narrative.push('一次写入中断发生在序号提示 ' + String(tail.index ?? '?')
      + ' 的末条动作，系统停在最后可核对进度，随后由后续班次补齐；');
  }
  narrative.push(converged
    ? '两次办理使用相同最终原件：最终拼装部件、坐标与来源摘要完全一致，中途变动只改变记录路径，不改变最终结果。'
    : '两次最终结果仍有差异，见 placementDiffs 与 materialChanges。');

  return {
    activity: view.activity, edition: view.edition, converged, sameFinalOrigins, placementDiffs,
    materialChanges: view.changes, supersededActions: view.superseded, preservedClearances: view.preserved,
    invalidatedNotes: view.inspection.discardedNotes, truncations: view.truncations,
    path: {segments: view.segmentCount, recordedActions: view.recordedActions,
      effectiveActions: view.effectiveActions, revisions: view.revision},
    narrative,
  };
}

/** 供 `handoff` 只读命令输出的紧凑摘要（不含完整计划与视图）。 */
export function summarizeDocument(doc: HandoffDocument) {
  return {
    format: doc.format, activity: doc.activity, edition: doc.edition, revision: doc.revision,
    chainHead: doc.chainHead, chainVerified: (() => {
      try { verifyHandoffChain(doc); return true; } catch { return false; }
    })(),
    segments: doc.segments.map(s => ({
      shift: s.shift, label: s.label, participant: s.participant,
      firstIndex: s.firstIndex, lastIndex: s.lastIndex,
      entries: s.entries.length, accepted: s.accepted.length, refused: s.refused.length,
      truncated: s.truncated ? {index: s.truncated.index, line: s.truncated.line, reason: s.truncated.reason} : null,
      chainAfter: s.chainAfter,
    })),
    materials: LAYERS.map(layer => ({
      layer, active: doc.materials[layer]!.active,
      history: doc.materials[layer]!.history.length,
    })),
    changes: doc.changes, superseded: doc.superseded.length,
    notes: doc.notes.length, truncations: doc.truncations.length,
    state: doc.state,
  };
}
