import { createHash } from 'node:crypto';
import {
  verifyHandoffChain,
  type HandoffDocument,
} from '../desk/handoff.js';

const MAGIC = Buffer.from('KHD1');
const HASH = 32;
export const MAX_HANDOFF_METADATA = 24 * 1024 * 1024;
export const MAX_HANDOFF_BYTES = MAX_HANDOFF_METADATA + MAGIC.length + 4 + HASH;

function digest(buffer: Buffer) {
  return createHash('sha256').update(buffer).digest();
}

function word(number: number) {
  const raw = Buffer.alloc(4);
  raw.writeUInt32LE(number, 0);
  return raw;
}

/**
 * 交接进度文件帧：KHD1 | u32 文档长度 | 文档 JSON | sha256(正文)。
 * 文档内另有班次动作哈希链；外层摘要保证整个交接件字节完整。
 */
export function packHandoffFile(doc: HandoffDocument): Buffer {
  verifyHandoffChain(doc);
  const meta = Buffer.from(JSON.stringify(doc));
  if (meta.length > MAX_HANDOFF_METADATA) {
    throw new RangeError('交接进度超出归档范围');
  }
  const body = Buffer.concat([MAGIC, word(meta.length), meta]);
  if (body.length + HASH > MAX_HANDOFF_BYTES) {
    throw new RangeError('交接进度文件过大');
  }
  return Buffer.concat([body, digest(body)]);
}

export interface OpenedHandoff {
  doc: HandoffDocument;
  fingerprint: string;
}

export function openHandoffFile(file: Buffer): OpenedHandoff {
  if (!Buffer.isBuffer(file) || file.length < MAGIC.length + 4 + HASH || file.length > MAX_HANDOFF_BYTES) {
    throw new RangeError('交接进度字节数超出允许范围');
  }
  const content = file.subarray(0, -HASH);
  if (!digest(content).equals(file.subarray(-HASH))) {
    throw new RangeError('交接进度整体摘要不匹配');
  }
  if (!content.subarray(0, MAGIC.length).equals(MAGIC)) {
    throw new RangeError('交接进度类型不受支持');
  }
  const size = content.readUInt32LE(MAGIC.length);
  if (size > MAX_HANDOFF_METADATA || MAGIC.length + 4 + size !== content.length) {
    throw new RangeError('交接进度文档长度无效');
  }
  const document = JSON.parse(new TextDecoder('utf-8', {fatal: true})
    .decode(content.subarray(MAGIC.length + 4, MAGIC.length + 4 + size))) as HandoffDocument;
  if (document.format !== 'KHD1') {
    throw new RangeError('交接进度格式不受支持');
  }
  verifyHandoffChain(document);
  return {doc: document, fingerprint: digest(file).toString('hex')};
}

/** 别名，便于按“打包/打开”的一致命名调用。 */
export const packHandoff = packHandoffFile;
export const openHandoff = openHandoffFile;
