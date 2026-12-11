/**
 * 中途交接进度的归档入口。
 * 编解码实现在 `./handoff-file.js`，领域规则在 `../desk/handoff.js`；
 * 这里统一再导出，便于按归档模块路径引用。
 */
export {
  packHandoffFile,
  openHandoffFile,
  packHandoff,
  openHandoff,
  MAX_HANDOFF_BYTES,
  MAX_HANDOFF_METADATA,
  type OpenedHandoff,
} from './handoff-file.js';
export {
  createHandoff,
  continueHandoff,
  reevaluateHandoff,
  parseActionBatch,
  verifyHandoffChain,
  explainReopen,
  summarizeDocument,
  MAX_ACTION_BYTES,
  MAX_HANDOFF_ACTIONS,
  MAX_SEGMENT_ENTRIES,
  MAX_HANDOFF_NOTES,
  type ActionBatch,
  type HandoffDocument,
  type HandoffView,
  type HandoffSegment,
  type MaterialChange,
  type MaterialRef,
  type SupersededAction,
  type TruncatedTail,
  type ImpactItem,
  type ClearanceRow,
  type ReopenExplanation,
  type HandoffRequest,
  type ContinueRequest,
} from '../desk/handoff.js';

// 常见命名别名，便于按“记录/重开/打开”的动词习惯引用。
export { createHandoff as saveHandoff, createHandoff as recordHandoff } from '../desk/handoff.js';
export { continueHandoff as resumeHandoff } from '../desk/handoff.js';
export { packHandoffFile as writeHandoffFile } from './handoff-file.js';
export { openHandoffFile as readHandoffFile } from './handoff-file.js';
export { issuePartialCredential as issuePartial } from './partial-credential.js';
export { openPartialCredential as reopenPartialCredential } from './partial-credential.js';
