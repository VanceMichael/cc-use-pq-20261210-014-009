import assert from 'node:assert/strict';
import { mkdtemp, writeFile, mkdir, rm } from 'node:fs/promises';
import { join, dirname } from 'node:path';
import { tmpdir } from 'node:os';
import { execFileSync } from 'node:child_process';
import { pathToFileURL, fileURLToPath } from 'node:url';
import { packSheet } from '../src/sheet.js';
import { board, logFor } from '../tests/material.js';
import { assemblyPlan } from '../src/desk/assembly.js';
import { acceptDeliveries, type Envelope, type Layer } from '../src/desk/intake.js';
import type { Tryout } from '../src/desk/trials.js';
import type { InspectionNote } from '../src/desk/reinspection.js';

/**
 * 验收叙事（对应任务要求）：
 * 用同一份最终原件 F 分别办理
 *   U) 一次不中断的试贴（issue + verify + reinspect + send-show）；
 *   R) 一次中途停办、撤下旧底材、收到替代底材后跨三班重开的试贴
 *      （pack-handoff → 部分展示凭据 → resume 含半写尾条 → resume 补齐
 *        → handoff-explain 与 U 收敛 → 新进程 receive-show 重开已完成部分凭据）。
 * 所有办理都通过 `node dist/src/main.js` 子进程完成，不依赖任何旧进程内存。
 */

const mainJs = join(dirname(fileURLToPath(import.meta.url)), '..', 'src', 'main.js');

function baseSheet(x1: number) {
  return packSheet({edition: board.edition, layer: 'A', pieces: [
    {id: 1, x: x1, y: 2, width: 14, height: 20, under: 0},
    {id: 2, x: 18, y: 2, width: 15, height: 19, under: 0},
  ]});
}

const oldBase: Envelope = {serial: 'base', claimedLayer: 'A', claimedEdition: board.edition, raw: baseSheet(0)};
const replacementBase: Envelope = {serial: 'base-repl', claimedLayer: 'A', claimedEdition: board.edition, raw: baseSheet(2)};
const scenery: Envelope = {
  serial: 'scenery', claimedLayer: 'B', claimedEdition: board.edition,
  raw: packSheet({edition: board.edition, layer: 'B', pieces: [
    {id: 11, x: 8, y: 6, width: 15, height: 12, under: 1}]}),
};
const front: Envelope = {
  serial: 'front', claimedLayer: 'C', claimedEdition: board.edition,
  raw: packSheet({edition: board.edition, layer: 'C', pieces: [
    {id: 21, x: 18, y: 9, width: 6, height: 8, under: 11}]}),
};
const shift1Inputs = [oldBase, scenery, front];
const finalInputs = [replacementBase, scenery, front];

function originOf(inputs: Envelope[], layer: Layer, id: number) {
  const plan = assemblyPlan(acceptDeliveries(inputs, board.edition), board);
  return plan.placements.find(p => p.layer === layer && p.id === id)!.origin;
}

function pairActions(inputs: Envelope[], keys: [Layer, number][], firstIndex: number, participant: string): Tryout[] {
  const plan = assemblyPlan(acceptDeliveries(inputs, board.edition), board);
  const out: Tryout[] = [];
  let index = firstIndex - 1;
  for (const [layer, id] of keys) {
    const origin = plan.placements.find(p => p.layer === layer && p.id === id)!.origin;
    for (const kind of ['place', 'review'] as const) {
      out.push({index: ++index, participant, kind, layer, piece: id, fingerprint: origin});
    }
  }
  return out;
}

function note(id: string, piece: number, layer: Layer, checkedIndex: number, fingerprint: string): InspectionNote {
  return {id, piece, layer, lotFingerprint: fingerprint, inspector: 'staff',
    observation: 'accept', comment: '', checkedIndex};
}

function runCli(dir: string, args: string[]) {
  try {
    const stdout = execFileSync(process.execPath, [mainJs, ...args], {
      encoding: 'utf8', maxBuffer: 32 * 1024 * 1024,
    });
    return JSON.parse(stdout) as any;
  } catch (error) {
    const e = error as NodeJS.ErrnoException & {stderr?: string; stdout?: string};
    throw new Error('CLI 失败: ' + args[0] + '\n' + (e.stderr ?? e.message));
  }
}

async function writeJson(path: string, value: unknown) {
  await writeFile(path, JSON.stringify(value, null, 2));
}

export async function runHandoffAcceptance() {
  const dir = await mkdtemp(join(tmpdir(), 'handoff-accept-'));
  const p = (name: string) => join(dir, name);
  await writeJson(p('board.json'), board);

  // ---- 材料目录：一班原件（旧底材 O + 未变的 B/C） ----
  const oldDir = p('sheets-old');
  await mkdir(oldDir, {recursive: true});
  await writeFile(join(oldDir, 'base-old.skt'), oldBase.raw);
  await writeFile(join(oldDir, 'scenery.skt'), scenery.raw);
  await writeFile(join(oldDir, 'front.skt'), front.raw);
  await writeJson(p('arrivals-1.json'), [
    {serial: 'base', claimedLayer: 'A', claimedEdition: 4, file: join(oldDir, 'base-old.skt')},
    {serial: 'scenery', claimedLayer: 'B', claimedEdition: 4, file: join(oldDir, 'scenery.skt')},
    {serial: 'front', claimedLayer: 'C', claimedEdition: 4, file: join(oldDir, 'front.skt')},
  ]);

  const aOld = originOf(shift1Inputs, 'A', 1);
  const a2Old = originOf(shift1Inputs, 'A', 2);
  const bOld = originOf(shift1Inputs, 'B', 11);
  const act1 = pairActions(shift1Inputs, [['A', 1], ['A', 2], ['B', 11]], 1, 'lin-shift');
  await writeJson(p('actions-1.json'), act1);
  await writeJson(p('notes-1.json'), [
    note('check-a1', 1, 'A', 2, aOld),
    note('check-a2', 2, 'A', 4, a2Old),
    note('check-b', 11, 'B', 6, bOld),
  ]);

  // ---- 二班之后的最终原件目录：替代底材 R + 同版未变 B/C（与不中断运行完全相同） ----
  const curDir = p('sheets-current');
  await mkdir(curDir, {recursive: true});
  await writeFile(join(curDir, 'base-repl.skt'), replacementBase.raw);
  await writeFile(join(curDir, 'scenery.skt'), scenery.raw);
  await writeFile(join(curDir, 'front.skt'), front.raw);
  await writeJson(p('arrivals-final.json'), [
    {serial: 'base-repl', claimedLayer: 'A', claimedEdition: 4, file: join(curDir, 'base-repl.skt')},
    {serial: 'scenery', claimedLayer: 'B', claimedEdition: 4, file: join(curDir, 'scenery.skt')},
    {serial: 'front', claimedLayer: 'C', claimedEdition: 4, file: join(curDir, 'front.skt')},
  ]);

  // ================= U：相同最终原件的不中断试贴 =================
  const opsU = logFor(finalInputs, board, 'lin-shift');
  await writeJson(p('actions-u.json'), opsU);
  const notesU = opsU.filter(row => row.kind === 'review')
    .map(row => note('u-check-' + row.index, row.piece, row.layer, row.index, row.fingerprint));
  await writeJson(p('notes-u.json'), notesU);
  runCli(dir, ['issue', p('board.json'), p('arrivals-final.json'), 'lin-shift', p('actions-u.json'), p('u.krc')]);
  const uVerify = runCli(dir, ['verify', p('u.krc')]);
  assert.equal(uVerify.outcome.confirmed, true, '不中断试贴应一次通过');
  const uInspection = runCli(dir, ['reinspect', p('u.krc'), p('notes-u.json')]);
  assert.equal(uInspection.canDisplay, true, '不中断试贴四件均应独立复检通过');
  await writeJson(p('show-list-u.json'), [
    {station: 'north', receipt: p('u.krc'), notes: p('notes-u.json')},
  ]);
  runCli(dir, ['send-show', p('show-list-u.json'), p('show-u.kdx')]);
  const uShow = runCli(dir, ['receive-show', p('show-u.kdx')]);
  assert.deepEqual(uShow.stations[0].view.summary.map((x: any) => [x.layer, x.cleared]),
    [['A', 2], ['B', 1], ['C', 1]]);

  // ================= R：一班记录可交接中间进度 =================
  const h1 = runCli(dir, ['pack-handoff', p('board.json'), p('arrivals-1.json'), 'lin-shift',
    p('actions-1.json'), p('h1.khd'), p('notes-1.json')]);
  assert.equal(h1.inspection.canDisplay, false, '一班只完成 A/B，C 未动工');
  assert.deepEqual(h1.inspection.rows.filter((r: any) => r.status === 'cleared').map((r: any) => r.inspection),
    ['check-a1', 'check-a2', 'check-b']);

  // 已完成部分（A1,A2,B11）出具部分展示凭据并打包
  runCli(dir, ['partial-credential', p('board.json'), p('arrivals-1.json'), 'lin-shift',
    p('actions-1.json'), p('notes-1.json'), p('pc1.kpc')]);
  await writeJson(p('show-list-1.json'), [
    {station: 'north', receipt: p('pc1.kpc'), notes: p('notes-1.json')},
  ]);
  runCli(dir, ['send-show', p('show-list-1.json'), p('show-p1.kdx')]);

  // ---- 停办期间：撤下旧底材原件（删除旧目录），替代底材到件 ----
  await rm(oldDir, {recursive: true, force: true});

  // 二班动作：用 R 重做 A 两件（序号 7-10），安装 C21（11），末尾一条 review 写到一半
  const aNew = originOf(finalInputs, 'A', 1);
  const cNew = originOf(finalInputs, 'C', 21);
  const jsonl2 = [
    JSON.stringify({index: 7, participant: 'mei-shift', kind: 'place', layer: 'A', piece: 1, fingerprint: aNew}),
    JSON.stringify({index: 8, participant: 'mei-shift', kind: 'review', layer: 'A', piece: 1, fingerprint: aNew}),
    JSON.stringify({index: 9, participant: 'mei-shift', kind: 'place', layer: 'A', piece: 2, fingerprint: aNew}),
    JSON.stringify({index: 10, participant: 'mei-shift', kind: 'review', layer: 'A', piece: 2, fingerprint: aNew}),
    JSON.stringify({index: 11, participant: 'mei-shift', kind: 'place', layer: 'C', piece: 21, fingerprint: cNew}),
    '{"index":12,"participant":"mei-shift","kind":"review","layer":"C","piece":21,"fingerprint":"deadbeef',
  ].join('\n') + '\n';
  await writeFile(p('actions-2.jsonl'), jsonl2);
  await writeJson(p('notes-2.json'), [
    note('check-r-a1', 1, 'A', 8, aNew),
    note('check-r-a2', 2, 'A', 10, aNew),
  ]);
  const h2 = runCli(dir, ['resume', p('h1.khd'), p('arrivals-final.json'), 'mei-shift',
    p('actions-2.jsonl'), p('h2.khd'), p('notes-2.json')]);
  assert.equal(h2.latestTruncation.index, 12, '半写尾条应停在序号 11 之后的可核对边界');
  assert.equal(h2.latestTruncation.layer, 'C');
  assert.deepEqual(h2.outcome.waiting, [{layer: 'C', piece: 21, wanted: 'review'}]);
  assert.deepEqual(h2.superseded.map((x: any) => x.index), [1, 2, 3, 4]);
  assert.ok(h2.impact.some((i: any) => i.kind === 'trailing-action' && i.piece === 21));
  assert.ok(h2.rework.parts.some((x: any) => x.layer === 'C' && x.issue === 'trial-not-reviewed'));

  // 新进程只读 h2 也能看到止步点与上层影响
  const h2Read = runCli(dir, ['handoff', p('h2.khd')]);
  assert.equal(h2Read.chainVerified, true);
  assert.equal(h2Read.view.latestTruncation.index, 12);

  // ---- 三班：补写最后一条复检与独立复检单 ----
  await writeJson(p('actions-3.json'), [
    {index: 12, participant: 'mei-shift', kind: 'review', layer: 'C', piece: 21, fingerprint: cNew},
  ]);
  await writeJson(p('notes-3.json'), [note('check-c', 21, 'C', 12, cNew)]);
  const h3 = runCli(dir, ['resume', p('h2.khd'), p('arrivals-final.json'), 'mei-shift',
    p('actions-3.json'), p('h3.khd'), p('notes-3.json')]);
  assert.equal(h3.complete, true);
  assert.equal(h3.confirmed, true);
  assert.equal(h3.inspection.canDisplay, true);
  assert.deepEqual(h3.preserved.map((r: any) => r.inspection), ['check-b'],
    '未换原件的 B/11 独立复检必须跨重开保留');

  // ---- 重开后在全新进程中重新打开一班已完成部分的展示凭据（旧底材文件已删） ----
  const p1Show = runCli(dir, ['receive-show', p('show-p1.kdx')]);
  assert.equal(p1Show.stations.length, 1);
  assert.equal(p1Show.stations[0].edition, 4);
  assert.deepEqual(p1Show.stations[0].view.scope.map((x: any) => x.layer + x.piece), ['A1', 'A2', 'B11']);
  assert.equal(p1Show.stations[0].view.canDisplay, true);

  // ---- 解释两次办理因中途变动产生的路径差异，并确认最终收敛 ----
  const explained = runCli(dir, ['handoff-explain', p('u.krc'), p('h3.khd')]);
  assert.equal(explained.converged, true);
  assert.equal(explained.sameFinalOrigins, true);
  assert.deepEqual(explained.placementDiffs.filter((d: any) => d.kind !== 'same'), []);
  assert.deepEqual(explained.preservedClearances.map((r: any) => r.inspection), ['check-b']);
  assert.deepEqual(explained.invalidatedNotes.map((n: any) => n.id).sort(), ['check-a1', 'check-a2']);

  const summary = {
    directory: dir,
    uninterrupted: {receipt: uVerify.receipt, confirmed: uVerify.outcome.confirmed,
      displayReady: uInspection.canDisplay, showFingerprint: uShow.fingerprint},
    reopened: {
      checkpoints: ['h1.khd', 'h2.khd', 'h3.khd'],
      revisions: h3.revision,
      recordedActions: h3.recordedActions,
      effectiveActions: h3.effectiveActions,
      supersededActions: h3.supersededActions,
      truncations: h3.truncations.length,
      complete: h3.complete,
      displayReady: h3.inspection.canDisplay,
      preservedClearances: h3.preserved.map((r: any) => r.inspection),
      reopenedPartialShow: {fingerprint: p1Show.fingerprint,
        scope: p1Show.stations[0].view.scope.map((x: any) => x.layer + x.piece)},
    },
    explanation: {converged: explained.converged, narrative: explained.narrative},
  };
  await writeJson(p('acceptance-summary.json'), summary);
  console.log(JSON.stringify(summary, null, 2));
  console.log('\n中途重开差异解释：');
  for (const line of explained.narrative) console.log('  ' + line);
  console.log('\n验收通过：相同最终原件的两次办理最终一致；中途撤换、半写尾条、复检保留与展示凭据重开均已核对。');
  return summary;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  runHandoffAcceptance().catch(error => {
    process.stderr.write(JSON.stringify({error: error instanceof Error ? error.message : String(error)}) + '\n');
    process.exitCode = 1;
  });
}
