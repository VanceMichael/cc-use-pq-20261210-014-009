import { pathToFileURL } from 'node:url';
import { issueReceipt, reopenReceipt, review } from './archive/kit-receipt.js';
import { exportShow,openShow } from './archive/show-copy.js';
import { openLot,packLot,MAX_LOT } from './archive/delivery-lot.js';
import { packHandoffFile, openHandoffFile, MAX_HANDOFF_BYTES } from './archive/handoff-file.js';
import { issuePartialCredential } from './archive/partial-credential.js';
import { collectVisible,inspectEditionChange } from './desk/edition-review.js';
import { reworkList } from './desk/diagnostics.js';
import { resolveInspections } from './desk/reinspection.js';
import { pickSurface,surveySurface } from './desk/surface.js';
import { assemblyPlan } from './desk/assembly.js';
import { attendance, compareEditions, sceneOf } from './desk/inspection.js';
import { acceptDeliveries, MAX_DELIVERIES, MAX_SOURCE_BYTES, type Envelope } from './desk/intake.js';
import {
  continueHandoff, createHandoff, explainReopen, parseActionBatch, summarizeDocument,
  MAX_ACTION_BYTES, type ActionBatch,
} from './desk/handoff.js';
import { installResult, readJSON, readLocal } from './io.js';
import { openSheet, packSheet } from './sheet.js';

const USAGE = [
  'pack SHEET_JSON DESTINATION',
  'inspect SHEET',
  'inventory BOARD ARRIVALS',
  'trial BOARD ARRIVALS PARTICIPANT ACTIONS',
  'rework BOARD ARRIVALS PARTICIPANT ACTIONS',
  'issue BOARD ARRIVALS PARTICIPANT ACTIONS DESTINATION',
  'verify RECEIPT',
  'area RECEIPT X Y WIDTH HEIGHT',
  'compare BEFORE_RECEIPT AFTER_RECEIPT',
  'pack-lot ARRIVALS OUTPUT',
  'lot LOT',
  'surface RECEIPT X Y WIDTH HEIGHT',
  'pick RECEIPT X Y',
  'reinspect RECEIPT NOTES',
  'send-show INPUT_LIST OUTPUT',
  'receive-show FILE [STATION]',
  'review-change BEFORE_RECEIPT AFTER_RECEIPT CHECKPOINTS',
  'coverage RECEIPT REGIONS',
  'pack-handoff BOARD ARRIVALS PARTICIPANT ACTIONS HANDOFF_OUT [NOTES]',
  'handoff HANDOFF',
  'resume HANDOFF ARRIVALS PARTICIPANT ACTIONS [HANDOFF_OUT] [NOTES]',
  'partial-credential BOARD ARRIVALS PARTICIPANT ACTIONS NOTES OUT',
  'handoff-explain UNINTERRUPTED_RECEIPT HANDOFF',
];

async function access(path: string) {
  const list = await readJSON(path);
  if (!Array.isArray(list) || !list.length || list.length>MAX_DELIVERIES) {
    throw new RangeError('到件清单无效');
  }
  const result: Envelope[] = [];
  let remaining = MAX_SOURCE_BYTES;
  for (const item of list) {
    const {serial, claimedLayer, claimedEdition, file} = item;
    if (typeof file!=='string' || !file) {
      throw new RangeError('到件清单缺少原始层文件路径');
    }
    const raw = await readLocal(file,remaining);
    remaining -= raw.length;
    result.push({serial,claimedLayer,claimedEdition,raw});
  }
  return result;
}

function count(args: string[], expected: number) {
  if (args.length!==expected) {
    throw new RangeError('命令参数数量无效');
  }
}

async function readActionBatch(path: string): Promise<ActionBatch> {
  return parseActionBatch(await readLocal(path, MAX_ACTION_BYTES));
}

async function readNotes(path: string | undefined) {
  if (path === undefined) return [];
  const notes = await readJSON(path);
  if (!Array.isArray(notes)) {
    throw new RangeError('复检单清单无效');
  }
  return notes as Parameters<typeof resolveInspections>[3];
}

export async function dispatch(name: string | undefined, args: string[]) {
  if (name===undefined || name==='help' || name==='--help') {
    return {usage:USAGE};
  }
  if (name==='pack') {
    count(args,2);
    const raw = packSheet(await readJSON(args[0]!));
    await installResult(args[1]!,raw);
    return {bytes:raw.length};
  }
  if (name==='inspect') {
    count(args,1);
    return openSheet(await readLocal(args[0]!,MAX_SOURCE_BYTES));
  }
  if (name==='inventory') {
    count(args,2);
    const board = await readJSON(args[0]!);
    const inbox = acceptDeliveries(await access(args[1]!),board.edition);
    return attendance(inbox,assemblyPlan(inbox,board));
  }
  if (name==='issue' || name==='trial' || name==='rework') {
    count(args,name==='issue'?5:4);
    const board = await readJSON(args[0]!);
    const input = await access(args[1]!);
    const actions = await readJSON(args[3]!);
    if (name!=='issue') {
      const result=review(board,input,args[2]!,actions);
      return name==='trial'?result:reworkList(result.intake,result.plan,result.outcome);
    }
    const raw = issueReceipt(board,input,args[2]!,actions);
    await installResult(args[4]!,raw);
    return {bytes:raw.length};
  }
  if (name==='pack-lot') {
    count(args,2);
    const raw=packLot(await access(args[0]!));
    await installResult(args[1]!,raw);
    return {bytes:raw.length};
  }
  if (name==='lot') {
    count(args,1);
    const scanned=openLot(await readLocal(args[0]!,MAX_LOT));
    return {directory:scanned.directory,expectedBytes:scanned.expectedBytes,entries:scanned.entries};
  }
  if (name==='reinspect') {
    count(args,2);
    const opened=reopenReceipt(await readLocal(args[0]!,1_200_000));
    return resolveInspections(opened.intake,opened.plan,opened.outcome,await readJSON(args[1]!));
  }
  if (name==='send-show') {
    count(args,2);
    const list=await readJSON(args[0]!);
    if (!Array.isArray(list) || list.length<1 || list.length>16) {
      throw new RangeError('展台交接清单无效');
    }
    let remaining=3*1024*1024;
    const items=[];
    for (const row of list) {
      const receipt=await readLocal(row.receipt,Math.min(1_200_000,remaining));
      const notes=await readJSON(row.notes);
      remaining-=receipt.length;
      items.push({station:row.station,receipt,notes});
    }
    const raw=exportShow(items);
    await installResult(args[1]!,raw);
    return {bytes:raw.length};
  }
  if (name==='receive-show') {
    if (args.length<1 || args.length>2) {
      throw new RangeError('展台交接读取需提供文件和可选接收点');
    }
    return openShow(await readLocal(args[0]!,3*1024*1024),args[1]);
  }
  if (name==='review-change') {
    count(args,3);
    const before=reopenReceipt(await readLocal(args[0]!,1_200_000));
    const after=reopenReceipt(await readLocal(args[1]!,1_200_000));
    return inspectEditionChange(before,after,await readJSON(args[2]!));
  }
  if (name==='coverage') {
    count(args,2);
    const receipt=reopenReceipt(await readLocal(args[0]!,1_200_000));
    const areas=await readJSON(args[1]!);
    if (!Array.isArray(areas) || areas.length<1 || areas.length>80) {
      throw new RangeError('抽查区域必须在 1 到 80 项之间');
    }
    return collectVisible(areas.map(region=>surveySurface(receipt.plan,region)));
  }
  if (name==='surface' || name==='pick') {
    count(args,name==='surface'?5:3);
    const receipt=reopenReceipt(await readLocal(args[0]!,1_200_000));
    const [x,y,width,height]=args.slice(1).map(Number);
    return name==='pick'?pickSurface(receipt.plan,x!,y!):surveySurface(receipt.plan,{x:x!,y:y!,width:width!,height:height!});
  }
  if (name==='area' || name==='verify' || name==='compare') {
    count(args,name==='compare'?2:name==='verify'?1:5);
    const first = reopenReceipt(await readLocal(args[0]!,1_200_000));
    if (name==='verify') {
      return first;
    }
    if (name==='area') {
      if (!args.slice(1).every(value=>/^-?\d{1,5}$/.test(value))) {
        throw new RangeError('查验区域需要四个有效整数');
      }
      const [x,y,width,height] = args.slice(1).map(Number);
      return sceneOf(first.plan,{x:x!,y:y!,width:width!,height:height!});
    }
    const next = reopenReceipt(await readLocal(args[1]!,1_200_000));
    return compareEditions(first.plan,next.plan);
  }
  if (name==='pack-handoff' || name==='save-handoff' || name==='checkpoint'
      || (name==='handoff' && (args.length===5 || args.length===6))) {
    if (args.length!==5 && args.length!==6) {
      throw new RangeError('交接记录命令需要 BOARD ARRIVALS PARTICIPANT ACTIONS HANDOFF_OUT 与可选 NOTES');
    }
    const board = await readJSON(args[0]!);
    const input = await access(args[1]!);
    const batch = await readActionBatch(args[3]!);
    const notes = await readNotes(args[5]);
    const activity = 'activity-' + board.edition;
    const {doc,view} = createHandoff({activity,board,participant:args[2]!,envelopes:input,batch,notes});
    const raw = packHandoffFile(doc);
    await installResult(args[4]!,raw);
    return {bytes:raw.length,...view};
  }
  if ((name==='handoff' && args.length===1) || name==='open-handoff' || name==='handoff-view' || name==='progress') {
    count(args,1);
    const opened = openHandoffFile(await readLocal(args[0]!,MAX_HANDOFF_BYTES));
    return {fingerprint:opened.fingerprint,...summarizeDocument(opened.doc),view:opened.doc.snapshot};
  }
  if (name==='handoff' && args.length!==1) {
    throw new RangeError('`handoff` 读取只需 HANDOFF 文件；记录进度请用 pack-handoff BOARD ARRIVALS PARTICIPANT ACTIONS OUT [NOTES]');
  }
  if (name==='resume' || name==='continue' || name==='reopen-handoff') {
    if (args.length<4 || args.length>6) {
      throw new RangeError('重开交接需要 HANDOFF ARRIVALS PARTICIPANT ACTIONS 与可选 OUT、NOTES');
    }
    const opened = openHandoffFile(await readLocal(args[0]!,MAX_HANDOFF_BYTES));
    const input = await access(args[1]!);
    const batch = await readActionBatch(args[3]!);
    const notes = await readNotes(args[5]);
    const result = continueHandoff(opened.doc,{participant:args[2]!,envelopes:input,batch,notes});
    if (args[4]) {
      const raw = packHandoffFile(result.doc);
      await installResult(args[4]!,raw);
      return {bytes:raw.length,...result.view};
    }
    return result.view;
  }
  if (name==='partial-credential' || name==='handoff-credential') {
    count(args,6);
    const board = await readJSON(args[0]!);
    const input = await access(args[1]!);
    const batch = await readActionBatch(args[3]!);
    if (batch.truncated) {
      throw new RangeError('末尾动作未写全，不能出具部分展示凭据：'+batch.truncated.reason);
    }
    const notes = await readNotes(args[4]!);
    const raw = issuePartialCredential({
      board, envelopes:input, participant:args[2]!, actions:batch.entries, notes,
      activity:'partial-'+(board.edition as number),
    });
    await installResult(args[5]!,raw);
    return {bytes:raw.length};
  }
  if (name==='handoff-explain' || name==='reopen-diff') {
    count(args,2);
    const baseline = reopenReceipt(await readLocal(args[0]!,1_200_000));
    const opened = openHandoffFile(await readLocal(args[1]!,MAX_HANDOFF_BYTES));
    if (!opened.doc.snapshot) {
      throw new RangeError('交接件缺少已核对进度快照，无法解释重开差异');
    }
    return explainReopen(baseline,opened.doc.snapshot);
  }
  throw new RangeError('不识别的办理命令：'+name);
}

export async function main(argv: string[]) {
  try {
    process.stdout.write(JSON.stringify(await dispatch(argv[0],argv.slice(1)),null,2)+'\n');
    return 0;
  } catch (error) {
    process.stderr.write(JSON.stringify({error:error instanceof Error?error.message:String(error)})+'\n');
    return 1;
  }
}

if (process.argv[1] && import.meta.url===pathToFileURL(process.argv[1]).href) {
  process.exitCode = await main(process.argv.slice(2));
}
