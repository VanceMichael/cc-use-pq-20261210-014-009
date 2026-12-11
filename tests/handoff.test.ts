import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, readFile, rm, writeFile, mkdir } from 'node:fs/promises';
import { join, dirname } from 'node:path';
import { tmpdir } from 'node:os';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { packSheet } from '../src/sheet.js';
import { board, logFor, materials } from './material.js';
import {
  createHandoff, continueHandoff, parseActionBatch, explainReopen,
  MAX_ACTION_BYTES, type ActionBatch,
} from '../src/desk/handoff.js';
import { packHandoffFile, openHandoffFile } from '../src/archive/handoff-file.js';
import { packHandoff as packHandoffBarrel, openHandoff as openHandoffBarrel } from '../src/archive/handoff.js';
import { issuePartialCredential, openPartialCredential } from '../src/archive/partial-credential.js';
import { exportShow, openShow } from '../src/archive/show-copy.js';
import { issueReceipt, reopenReceipt } from '../src/archive/kit-receipt.js';
import { resolveInspections, type InspectionNote } from '../src/desk/reinspection.js';
import { assemblyPlan } from '../src/desk/assembly.js';
import { acceptDeliveries, type Envelope, type Layer } from '../src/desk/intake.js';
import type { Tryout } from '../src/desk/trials.js';
import { dispatch } from '../src/main.js';

function baseSheet(x1: number) {
  return packSheet({edition:4, layer:'A', pieces:[
    {id:1,x:x1,y:2,width:14,height:20,under:0},
    {id:2,x:18,y:2,width:15,height:19,under:0},
  ]});
}

const oldBase: Envelope = {serial:'base', claimedLayer:'A', claimedEdition:4, raw:baseSheet(0)};
const newBase: Envelope = {serial:'base-repl', claimedLayer:'A', claimedEdition:4, raw:baseSheet(2)};
const [, scenery, front] = materials();
const shift1Inputs: Envelope[] = [oldBase, scenery!, front!];
const finalInputs: Envelope[] = [newBase, scenery!, front!];

function originOf(inputs: Envelope[], layer: Layer, id: number) {
  const plan = assemblyPlan(acceptDeliveries(inputs, 4), board);
  const placement = plan.placements.find(p => p.layer === layer && p.id === id);
  assert.ok(placement, '缺少拼装部件 ' + layer + '/' + id);
  return placement.origin;
}

function pairActions(inputs: Envelope[], keys: [Layer, number][], firstIndex: number, participant: string): Tryout[] {
  const plan = assemblyPlan(acceptDeliveries(inputs, 4), board);
  const out: Tryout[] = [];
  let index = firstIndex - 1;
  for (const [layer, id] of keys) {
    const placement = plan.placements.find(p => p.layer === layer && p.id === id);
    assert.ok(placement);
    for (const kind of ['place', 'review'] as const) {
      out.push({index: ++index, participant, kind, layer, piece: id, fingerprint: placement.origin});
    }
  }
  return out;
}

function checkNote(
  id: string, piece: number, layer: Layer, checkedIndex: number, lotFingerprint: string,
  inspector = 'staff',
): InspectionNote {
  return {id, piece, layer, lotFingerprint, inspector, observation:'accept', comment:'', checkedIndex};
}

function halfWrittenReview(index: number, layer: Layer, piece: number): string {
  return JSON.stringify({index, participant:'mei-shift', kind:'review', layer, piece, fingerprint:''})
    .slice(0, -12) + '"fingerprint":"abc';
}

/** 完整的“一班完成 A/B → 暂停换底材 → 二班重开（含半条尾动作）→ 三班补齐”叙事。 */
function runNarrative() {
  const aOld = originOf(shift1Inputs, 'A', 1);
  const a2Old = originOf(shift1Inputs, 'A', 2);
  const bOld = originOf(shift1Inputs, 'B', 11);
  const aNew = originOf(finalInputs, 'A', 1);
  const cNew = originOf(finalInputs, 'C', 21);

  const act1 = pairActions(shift1Inputs, [['A',1],['A',2],['B',11]], 1, 'lin-shift');
  const notes1 = [
    checkNote('check-a1', 1, 'A', 2, aOld),
    checkNote('check-a2', 2, 'A', 4, a2Old),
    checkNote('check-b', 11, 'B', 6, bOld),
  ];
  const h1 = createHandoff({activity:'activity-4', board, participant:'lin-shift',
    envelopes:shift1Inputs, batch:{format:'json', entries:act1, truncated:null}, notes:notes1});
  const h1bytes = packHandoffFile(h1.doc);
  const opened1 = openHandoffFile(h1bytes);

  const pc1 = issuePartialCredential({board, envelopes:shift1Inputs, participant:'lin-shift',
    actions:act1, notes:notes1, activity:'activity-4'});
  const show1 = exportShow([{station:'north', receipt:pc1, notes:notes1}]);
  const show1Reopened = openShow(show1);
  const pc1Reopened = openPartialCredential(pc1);

  const act2Lines = [
    JSON.stringify({index:7, participant:'mei-shift', kind:'place', layer:'A', piece:1, fingerprint:aNew}),
    JSON.stringify({index:8, participant:'mei-shift', kind:'review', layer:'A', piece:1, fingerprint:aNew}),
    JSON.stringify({index:9, participant:'mei-shift', kind:'place', layer:'A', piece:2, fingerprint:aNew}),
    JSON.stringify({index:10, participant:'mei-shift', kind:'review', layer:'A', piece:2, fingerprint:aNew}),
    JSON.stringify({index:11, participant:'mei-shift', kind:'place', layer:'C', piece:21, fingerprint:cNew}),
    halfWrittenReview(12, 'C', 21),
  ];
  const batch2: ActionBatch = parseActionBatch(Buffer.from(act2Lines.join('\n') + '\n'));
  const notes2 = [
    checkNote('check-r-a1', 1, 'A', 8, aNew),
    checkNote('check-r-a2', 2, 'A', 10, aNew),
  ];
  const h2 = continueHandoff(opened1.doc, {participant:'mei-shift', envelopes:finalInputs,
    batch:batch2, notes:notes2, label:'shift-2'});
  const h2bytes = packHandoffFile(h2.doc);
  const opened2 = openHandoffFile(h2bytes);

  const batch3 = parseActionBatch(Buffer.from(JSON.stringify([
    {index:12, participant:'mei-shift', kind:'review', layer:'C', piece:21, fingerprint:cNew},
  ])));
  const notes3 = [checkNote('check-c', 21, 'C', 12, cNew)];
  const h3 = continueHandoff(opened2.doc, {participant:'mei-shift', envelopes:finalInputs,
    batch:batch3, notes:notes3, label:'shift-3'});
  const h3bytes = packHandoffFile(h3.doc);
  const opened3 = openHandoffFile(h3bytes);

  const opsU = logFor(finalInputs, board, 'lin-shift');
  const proofU = issueReceipt(board, finalInputs, 'lin-shift', opsU);
  const u = reopenReceipt(proofU);
  const notesU = opsU.filter(row => row.kind === 'review')
    .map(row => checkNote('u-check-' + row.index, row.piece, row.layer, row.index, row.fingerprint, 'staff'));
  const uInspection = resolveInspections(u.intake, u.plan, u.outcome, notesU);
  const explanation = explainReopen(u, h3.view);

  return {
    act1, notes1, h1, h1bytes, opened1, pc1, show1, show1Reopened, pc1Reopened,
    batch2, notes2, h2, h2bytes, opened2, batch3, notes3, h3, h3bytes, opened3,
    opsU, proofU, u, uInspection, explanation,
  };
}

test('中途交接保留可核对进度：撤下原件动作作废、同版未变复检保留、尾条半写止步', () => {
  const s = runNarrative();

  assert.equal(s.h1.view.confirmed, false);
  assert.deepEqual(s.h1.view.inspection.rows
    .filter(r => r.status === 'cleared')
    .map(r => [r.layer, r.piece, r.inspection]),
  [['A',1,'check-a1'],['A',2,'check-a2'],['B',11,'check-b']]);
  assert.equal(s.h1.view.inspection.rows.find(r => r.layer === 'C' && r.piece === 21)?.status, 'unvisited');

  // 已完成部分的展示凭据可独立重开，范围只含已复检的三件。
  const showView = s.show1Reopened.stations[0]?.view as any;
  assert.deepEqual(showView.scope,
    [{layer:'A',piece:1},{layer:'A',piece:2},{layer:'B',piece:11}]);
  assert.equal(showView.canDisplay, true);
  assert.equal(s.pc1Reopened.scopeCleared, true);
  assert.equal(s.pc1Reopened.edition, 4);

  // 半写尾条被识别并止步于序号 11。
  assert.deepEqual(s.batch2.entries.map(e => e.index), [7,8,9,10,11]);
  assert.equal(s.batch2.truncated?.index, 12);
  assert.equal(s.batch2.truncated?.kind, 'review');
  assert.equal(s.batch2.truncated?.layer, 'C');
  assert.equal(s.batch2.truncated?.piece, 21);

  // 二班视图：A 用替代原件重做并拿到新复检；B 的旧复检跨变动保留；旧 A 复检作废。
  assert.deepEqual(s.h2.view.outcome.waiting, [{layer:'C',piece:21,wanted:'review'}]);
  assert.deepEqual(s.h2.view.superseded.map(x => x.index), [1,2,3,4]);
  assert.deepEqual(s.h2.view.changes.map(c => [c.kind, c.layer, c.before?.serial, c.after?.serial]),
    [['replaced','A','base','base-repl']]);
  const rows2 = new Map(s.h2.view.inspection.rows.map(r => [r.layer + '/' + r.piece, r]));
  assert.equal(rows2.get('A/1')?.inspection, 'check-r-a1');
  assert.equal(rows2.get('A/2')?.inspection, 'check-r-a2');
  assert.equal(rows2.get('B/11')?.inspection, 'check-b');
  assert.equal(rows2.get('C/21')?.status, 'unvisited');
  assert.deepEqual(s.h2.view.inspection.discardedNotes.map(n => n.id).sort(), ['check-a1','check-a2']);
  assert.ok(s.h2.view.impact.some(i => i.kind === 'trailing-action' && i.layer === 'C' && i.piece === 21 && i.severity === 'blocker'));
  assert.ok(s.h2.view.impact.some(i => i.kind === 'material-change' && i.layer === 'A'));
  assert.deepEqual(s.h2.view.rework.parts.filter(p => p.layer === 'C').map(p => [p.part, p.issue]),
    [[21,'trial-not-reviewed']]);

  // 三班补齐最后一条复检后全部完成。
  assert.equal(s.h3.view.complete, true);
  assert.equal(s.h3.view.confirmed, true);
  assert.equal(s.h3.view.inspection.canDisplay, true);
  const rows3 = new Map(s.h3.view.inspection.rows.map(r => [r.layer + '/' + r.piece, r]));
  assert.equal(rows3.get('A/1')?.inspection, 'check-r-a1');
  assert.equal(rows3.get('A/2')?.inspection, 'check-r-a2');
  assert.equal(rows3.get('B/11')?.inspection, 'check-b');
  assert.equal(rows3.get('C/21')?.inspection, 'check-c');
  // 唯一跨越材料变动边界保留下来的旧复检是未换原件的 B/11。
  assert.deepEqual(s.h3.view.preserved.map(r => [r.layer, r.piece, r.inspection]),
    [['B',11,'check-b']]);
  assert.equal(s.h3.doc.segments.length, 3);
  assert.equal(s.h3.view.recordedActions, 12);
  assert.equal(s.h3.view.effectiveActions, 8);
  assert.equal(s.opened3.doc.chainHead, s.h3.doc.chainHead);

  // 篡改交接字节必须被摘要或链拦下。
  assert.throws(() => openHandoffFile(Buffer.concat([s.h3bytes.subarray(0,-32), Buffer.alloc(32, 7)])), /摘要/);
});

test('相同最终原件的不中断与中途重开最终收敛，差异可逐条解释', () => {
  const s = runNarrative();
  assert.equal(s.u.outcome.confirmed, true);
  assert.equal(s.uInspection.canDisplay, true);
  assert.equal(s.explanation.converged, true);
  assert.equal(s.explanation.sameFinalOrigins, true);
  assert.deepEqual(s.explanation.placementDiffs.filter(d => d.kind !== 'same'), []);
  const uMap = new Map(s.u.plan.placements.map(p => [p.layer + '/' + p.id, p]));
  for (const p of s.h3.view.plan.placements) {
    const before = uMap.get(p.layer + '/' + p.id)!;
    assert.equal(before.origin, p.origin);
    assert.deepEqual([before.x,before.y,before.width,before.height,before.under],
      [p.x,p.y,p.width,p.height,p.under]);
  }
  assert.deepEqual(s.explanation.preservedClearances.map(r => r.inspection), ['check-b']);
  assert.deepEqual(s.explanation.invalidatedNotes.map(n => n.id).sort(), ['check-a1','check-a2']);
  assert.equal(s.explanation.truncations.length, 1);
  assert.equal(s.explanation.truncations[0]?.index, 12);
  assert.equal(s.explanation.path.recordedActions, 12);
  assert.ok(s.explanation.narrative.some(line => line.includes('base-repl')));
  assert.ok(s.explanation.narrative.some(line => line.includes('withdrawn-material')));
  assert.ok(s.explanation.narrative.some(line => line.includes('完全一致')));
});

test('动作批次解析：半写尾条止步，非末尾损坏与超限仍报错', () => {
  const jsonl = [
    JSON.stringify({index:1,participant:'tester',kind:'place',layer:'A',piece:1,
      fingerprint:'a'.repeat(64)}),
    '{"index":2,"participant":"tester","kind":"review","layer":"A","piece":1,"fingerprint":"',
  ].join('\n');
  const parsed = parseActionBatch(Buffer.from(jsonl));
  assert.equal(parsed.entries.length, 1);
  assert.equal(parsed.truncated?.index, 2);

  const arrayTail = JSON.stringify([
    {index:1,participant:'tester',kind:'place',layer:'A',piece:1,fingerprint:'a'.repeat(64)},
    {index:2,participant:'tester',kind:'review',layer:'A',piece:1},
  ]);
  const parsedArray = parseActionBatch(Buffer.from(arrayTail));
  assert.equal(parsedArray.entries.length, 1);
  assert.match(parsedArray.truncated?.reason ?? '', /格式或次序/);

  const midBad = [
    JSON.stringify({index:1,participant:'tester',kind:'place',layer:'A',piece:1,fingerprint:'a'.repeat(64)}),
    'not-json',
    JSON.stringify({index:3,participant:'tester',kind:'review',layer:'A',piece:1,fingerprint:'a'.repeat(64)}),
  ].join('\n');
  assert.throws(() => parseActionBatch(Buffer.from(midBad)), /第 2 行/);
  // 单个既不是数组也不是完整动作的 JSON 对象，按“末尾一条写坏”止步（没有可核对条目）。
  const loneObject = parseActionBatch(Buffer.from('{"a":1}'));
  assert.equal(loneObject.entries.length, 0);
  assert.ok(loneObject.truncated);
  assert.throws(() => parseActionBatch(Buffer.alloc(MAX_ACTION_BYTES + 1)), /读取范围/);
});

test('CLI 交接链路写出可读进度、解释差异并出具部分展示凭据', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'handoff-cli-'));
  try {
    const write = (name: string, value: unknown) => writeFile(join(dir, name), JSON.stringify(value));
    await writeFile(join(dir, 'board.json'), JSON.stringify(board));
    const sheetDir = join(dir, 'sheets');
    await mkdir(sheetDir, {recursive:true});
    const files = [
      ['base-old.skt', oldBase.raw], ['scenery.skt', scenery!.raw], ['front.skt', front!.raw],
    ] as const;
    for (const [name, raw] of files) await writeFile(join(sheetDir, name), raw);
    const arrivals1 = shift1Inputs.map(e => ({serial:e.serial, claimedLayer:e.claimedLayer,
      claimedEdition:e.claimedEdition, file:join(sheetDir, e.serial + '.skt')}));
    // serial 与文件名映射：oldBase.serial='base' -> base.skt 不存在，修正文件名
    const nameFor: Record<string,string> = {base:'base-old.skt','scenery':'scenery.skt','front':'front.skt'};
    arrivals1.forEach(row => { row.file = join(sheetDir, nameFor[row.serial]!); });
    await write('arrivals-1.json', arrivals1);

    const act1 = pairActions(shift1Inputs, [['A',1],['A',2],['B',11]], 1, 'lin-shift');
    await write('actions-1.json', act1);
    const aOld = originOf(shift1Inputs,'A',1), a2Old = originOf(shift1Inputs,'A',2), bOld = originOf(shift1Inputs,'B',11);
    await write('notes-1.json', [
      checkNote('check-a1',1,'A',2,aOld), checkNote('check-a2',2,'A',4,a2Old), checkNote('check-b',11,'B',6,bOld),
    ]);

    const packed = await dispatch('pack-handoff', [
      join(dir,'board.json'), join(dir,'arrivals-1.json'), 'lin-shift',
      join(dir,'actions-1.json'), join(dir,'h1.khd'), join(dir,'notes-1.json'),
    ]) as {bytes:number; view?:never; inspection?:unknown};
    assert.ok(packed.bytes > 0);
    // `handoff` 动词本身也支持五参写入形式；归档桶路径与别名可用。
    const aliasPacked = await dispatch('handoff', [
      join(dir,'board.json'), join(dir,'arrivals-1.json'), 'lin-shift',
      join(dir,'actions-1.json'), join(dir,'h1-alias.khd'),
    ]) as {bytes:number};
    assert.ok(aliasPacked.bytes > 0);
    const barrelOpened = openHandoffBarrel(await readFile(join(dir,'h1-alias.khd')));
    assert.equal(barrelOpened.doc.segments.length, 1);
    assert.equal(packHandoffBarrel(barrelOpened.doc).length, aliasPacked.bytes);
    const read1 = await dispatch('handoff', [join(dir,'h1.khd')]) as any;
    assert.equal(read1.activity, 'activity-4');
    assert.equal(read1.chainVerified, true);
    assert.equal(read1.segments[0].accepted, 6);
    assert.equal(read1.view.inspection.canDisplay, false);

    const pc = await dispatch('partial-credential', [
      join(dir,'board.json'), join(dir,'arrivals-1.json'), 'lin-shift',
      join(dir,'actions-1.json'), join(dir,'notes-1.json'), join(dir,'pc1.kpc'),
    ]) as {bytes:number};
    assert.ok(pc.bytes > 0);
    await write('show-list.json', [{station:'north', receipt:join(dir,'pc1.kpc'), notes:join(dir,'notes-1.json')}]);
    const sent = await dispatch('send-show', [join(dir,'show-list.json'), join(dir,'show1.kdx')]) as {bytes:number};
    assert.ok(sent.bytes > 0);
    const received = await dispatch('receive-show', [join(dir,'show1.kdx')]) as any;
    assert.equal(received.stations[0].edition, 4);
    assert.deepEqual(received.stations[0].view.scope.map((x:any)=>x.layer+x.piece), ['A1','A2','B11']);

    // 重开：换成最终原件目录，二班动作含半写尾条
    const currentDir = join(dir, 'current');
    await mkdir(currentDir, {recursive:true});
    const currentFiles: [string, Buffer][] = [
      ['base-repl.skt', newBase.raw], ['scenery.skt', scenery!.raw], ['front.skt', front!.raw],
    ];
    for (const [name, raw] of currentFiles) await writeFile(join(currentDir, name), raw);
    const arrivals2 = finalInputs.map(e => ({serial:e.serial, claimedLayer:e.claimedLayer,
      claimedEdition:e.claimedEdition, file:join(currentDir, e.serial + '.skt')}));
    // newBase.serial='base-repl' 与文件名一致；scenery/front 一致
    await write('arrivals-2.json', arrivals2);
    const aNew = originOf(finalInputs,'A',1), cNew = originOf(finalInputs,'C',21);
    const jsonl = [
      JSON.stringify({index:7,participant:'mei-shift',kind:'place',layer:'A',piece:1,fingerprint:aNew}),
      JSON.stringify({index:8,participant:'mei-shift',kind:'review',layer:'A',piece:1,fingerprint:aNew}),
      JSON.stringify({index:9,participant:'mei-shift',kind:'place',layer:'A',piece:2,fingerprint:aNew}),
      JSON.stringify({index:10,participant:'mei-shift',kind:'review',layer:'A',piece:2,fingerprint:aNew}),
      JSON.stringify({index:11,participant:'mei-shift',kind:'place',layer:'C',piece:21,fingerprint:cNew}),
      halfWrittenReview(12,'C',21),
    ].join('\n') + '\n';
    await writeFile(join(dir,'actions-2.jsonl'), jsonl);
    await write('notes-2.json', [checkNote('check-r-a1',1,'A',8,aNew), checkNote('check-r-a2',2,'A',10,aNew)]);
    const resumed = await dispatch('resume', [
      join(dir,'h1.khd'), join(dir,'arrivals-2.json'), 'mei-shift',
      join(dir,'actions-2.jsonl'), join(dir,'h2.khd'), join(dir,'notes-2.json'),
    ]) as any;
    assert.equal(resumed.latestTruncation.index, 12);
    assert.deepEqual(resumed.outcome.waiting, [{layer:'C',piece:21,wanted:'review'}]);

    // 三班补齐
    await write('actions-3.json', [{index:12,participant:'mei-shift',kind:'review',layer:'C',piece:21,fingerprint:cNew}]);
    await write('notes-3.json', [checkNote('check-c',21,'C',12,cNew)]);
    const final = await dispatch('resume', [
      join(dir,'h2.khd'), join(dir,'arrivals-2.json'), 'mei-shift',
      join(dir,'actions-3.json'), join(dir,'h3.khd'), join(dir,'notes-3.json'),
    ]) as any;
    assert.equal(final.complete, true);
    assert.equal(final.inspection.canDisplay, true);

    const proof = issueReceipt(board, finalInputs, 'lin-shift', logFor(finalInputs, board, 'lin-shift'));
    await writeFile(join(dir,'u.krc'), proof);
    const diff = await dispatch('handoff-explain', [join(dir,'u.krc'), join(dir,'h3.khd')]) as any;
    assert.equal(diff.converged, true);
    assert.deepEqual(diff.placementDiffs.filter((d:any)=>d.kind!=='same'), []);
  } finally {
    await rm(dir, {recursive:true, force:true});
  }
});

test('一万条跨班次记录：早期已确认动作不重读旧批次原件，新进程仍可复核', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'handoff-scale-'));
  const mainJs = join(dirname(fileURLToPath(import.meta.url)), '..', 'src', 'main.js');
  try {
    const sheetDir = join(dir, 'batches', 'shift-all');
    await mkdir(sheetDir, {recursive:true});
    const serialFile: Record<string, string> = {base:'base.skt', scenery:'scenery.skt', front:'front.skt'};
    for (const e of materials()) await writeFile(join(sheetDir, serialFile[e.serial]!), e.raw);
    const arrivals = materials().map(e => ({serial:e.serial, claimedLayer:e.claimedLayer,
      claimedEdition:e.claimedEdition, file:join(sheetDir, serialFile[e.serial]!)}));
    await writeFile(join(dir,'board.json'), JSON.stringify(board));
    await writeFile(join(dir,'arrivals.json'), JSON.stringify(arrivals));

    const total = 10_000;
    const baseLog = logFor(materials(), board, 'tester');
    const top = baseLog.at(-1)!;
    const all: Tryout[] = [...baseLog];
    let index = baseLog.length;
    const cycle: Tryout['kind'][] = ['remove','place','review'];
    while (all.length < total) {
      for (const kind of cycle) {
        if (all.length >= total) break;
        index += 1;
        all.push({...top, kind, index});
      }
    }
    assert.equal(all.length, total);
    assert.equal(all.at(-1)?.index, total);
    const chunkSize = 1000;
    const chunkPaths: string[] = [];
    for (let c = 0; c < Math.ceil(total / chunkSize); c++) {
      const chunk = all.slice(c*chunkSize, (c+1)*chunkSize);
      const path = join(dir, 'actions-' + String(c+1).padStart(2,'0') + '.json');
      await writeFile(path, JSON.stringify(chunk));
      chunkPaths.push(path);
    }

    let previousHandoff = join(dir, 'h0.khd');
    await dispatch('pack-handoff', [join(dir,'board.json'), join(dir,'arrivals.json'), 'tester',
      chunkPaths[0]!, previousHandoff]);
    for (let c = 1; c < chunkPaths.length; c++) {
      const out = join(dir, 'h' + c + '.khd');
      await dispatch('resume', [previousHandoff, join(dir,'arrivals.json'), 'tester', chunkPaths[c]!, out]);
      previousHandoff = out;
    }
    const scaleDoc = openHandoffFile(await readFile(previousHandoff));
    assert.equal(scaleDoc.doc.segments.length, 10);
    assert.equal(scaleDoc.doc.segments.reduce((n,s)=>n+s.entries.length,0), 10_000);
    assert.equal(scaleDoc.doc.chainHead.length, 64);

    // 旧批次原件全部撤掉，只保留当前目录的同版原件；模拟无旧进程内存的新进程。
    await rm(sheetDir, {recursive:true, force:true});
    const currentDir = join(dir, 'current');
    await mkdir(currentDir, {recursive:true});
    for (const e of materials()) await writeFile(join(currentDir, serialFile[e.serial]!), e.raw);
    const currentArrivals = materials().map(e => ({serial:e.serial, claimedLayer:e.claimedLayer,
      claimedEdition:e.claimedEdition, file:join(currentDir, serialFile[e.serial]!)}));
    await writeFile(join(dir,'arrivals-current.json'), JSON.stringify(currentArrivals));
    const finishReview: Tryout[] = [{...top, kind:'review', index:total+1}];
    await writeFile(join(dir,'actions-final.json'), JSON.stringify(finishReview));

    const started = Date.now();
    const stdout = execFileSync(process.execPath, [
      mainJs, 'resume', previousHandoff, join(dir,'arrivals-current.json'), 'tester',
      join(dir,'actions-final.json'), join(dir,'h-final.khd'),
    ], {encoding:'utf8', maxBuffer: 64 * 1024 * 1024});
    const elapsed = Date.now() - started;
    const result = JSON.parse(stdout) as any;
    assert.equal(result.recordedActions, 10_001);
    assert.equal(result.chainVerified, true);
    assert.equal(result.confirmed, true);
    assert.deepEqual(result.reads.map((r:any)=>r.serial), ['base','scenery','front']);
    assert.ok(elapsed < 30_000, '万条记录重放开销过大：' + elapsed + 'ms');

    // 新进程只读交接件即可核对链与最后进度。
    const readOut = execFileSync(process.execPath, [mainJs, 'handoff', join(dir,'h-final.khd')],
      {encoding:'utf8', maxBuffer: 64 * 1024 * 1024});
    const readResult = JSON.parse(readOut) as any;
    assert.equal(readResult.chainVerified, true);
    assert.equal(readResult.view.recordedActions, 10_001);
  } finally {
    await rm(dir, {recursive:true, force:true});
  }
});
