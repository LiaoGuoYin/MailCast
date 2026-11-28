import PostalMime, { type Attachment, type Header, type RawEmail } from 'postal-mime';
import type { EmailAttachmentMeta } from '../types';
import { firstValidAddress } from './reply';

export const SUBJECT_LIMIT_BYTES = 998;
export const TEXT_BODY_LIMIT_BYTES = 512 * 1024;
export const HTML_BODY_LIMIT_BYTES = 1024 * 1024;
export const RAW_BODY_LIMIT_BYTES = 256 * 1024;
export const MAX_PARSE_RAW_BYTES = 10 * 1024 * 1024;
export const MAX_INLINE_CID_BYTES = 128 * 1024;
export const MAX_INLINE_CID_TOTAL_BYTES = 256 * 1024;
export const MAX_FORWARD_ATTACHMENT_TOTAL_BYTES = 8 * 1024 * 1024;

export interface ForwardableAttachment {
  filename: string;
  content_type: string;
  content_base64: string;
  size: number;
}

export interface ParsedEmail {
  // Header From, falling back to the envelope sender when the header has no usable address.
  from_addr: string;
  envelope_from: string;
  to_addr: string;
  to_prefix: string;
  subject: string;
  text_body: string;
  html_body: string;
  body_truncated: number;
  raw_body: string;
  raw_truncated: number;
  attachment_count: number;
  attachments: EmailAttachmentMeta[];
  attachments_json: string;
  inline_cid_map: Record<string, string>;
  inline_cid_json: string;
  forward_attachments: ForwardableAttachment[];
  has_mailcast_forwarded_header: boolean;
  is_auto_submitted: boolean;
}

interface TruncatedBody {
  value: string;
  truncated: boolean;
}

export function truncateUtf8(value: string, maxBytes: number): TruncatedBody {
  const encoder = new TextEncoder();
  const encoded = encoder.encode(value);
  if (encoded.byteLength <= maxBytes) {
    return { value, truncated: false };
  }

  const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: false });
  let end = maxBytes;
  while (end > Math.max(0, maxBytes - 4)) {
    try {
      return {
        value: decoder.decode(encoded.subarray(0, end)),
        truncated: true,
      };
    } catch {
      end -= 1;
    }
  }

  return { value: '', truncated: true };
}

function bytesOfAttachment(content: Attachment['content'], encoding?: Attachment['encoding']): Uint8Array {
  if (content instanceof Uint8Array) return content;
  if (content instanceof ArrayBuffer) return new Uint8Array(content);
  if (typeof content === 'string') {
    if (encoding === 'base64') {
      try {
        const binary = atob(content.replace(/\s+/g, ''));
        const out = new Uint8Array(binary.length);
        for (let i = 0; i < binary.length; i += 1) out[i] = binary.charCodeAt(i);
        return out;
      } catch {
        return new TextEncoder().encode(content);
      }
    }
    return new TextEncoder().encode(content);
  }
  return new Uint8Array(0);
}

function toBase64(bytes: Uint8Array): string {
  const chunkSize = 0x8000;
  let binary = '';
  for (let offset = 0; offset < bytes.byteLength; offset += chunkSize) {
    const slice = bytes.subarray(offset, offset + chunkSize);
    for (let i = 0; i < slice.length; i += 1) {
      binary += String.fromCharCode(slice[i]);
    }
  }
  return btoa(binary);
}

function normalizeContentId(value: string | undefined): string {
  return (value ?? '').trim().replace(/^<+|>+$/g, '');
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function detectLoopAndAutoHeaders(
  headers: Header[],
  envelopeFrom: string,
  fromAddr: string,
): { hasMailCastForwardedHeader: boolean; isAutoSubmitted: boolean } {
  let forwardedByMailCast = false;
  let autoSubmitted = false;

  for (const header of headers) {
    const key = header.key.toLowerCase();
    const val = (header.value ?? '').trim().toLowerCase();
    if (key === 'x-mailcast-forwarded' && val) {
      forwardedByMailCast = true;
    } else if (key === 'auto-submitted' && val && val !== 'no') {
      autoSubmitted = true;
    } else if (key === 'precedence' && /^(?:bulk|junk|auto_reply)$/.test(val)) {
      if (val === 'auto_reply') autoSubmitted = true;
    } else if (key === 'x-autoreply' && val) {
      autoSubmitted = true;
    }
  }

  const normalizedEnvelope = envelopeFrom.trim().toLowerCase();
  const normalizedFrom = fromAddr.trim().toLowerCase();
  const isBounce = normalizedEnvelope === '<>'
    || /^(?:mailer-daemon|postmaster)@/i.test(normalizedFrom)
    || /^(?:mailer-daemon|postmaster)@/i.test(normalizedEnvelope);

  return {
    hasMailCastForwardedHeader: forwardedByMailCast,
    isAutoSubmitted: autoSubmitted || isBounce,
  };
}

export function applyInlineCidImages(
  html: string,
  inlineCidSource: string | Record<string, string> | undefined,
): string {
  if (!html || !inlineCidSource) return html;
  let cidMap: Record<string, string>;
  if (typeof inlineCidSource === 'string') {
    if (!inlineCidSource || inlineCidSource === '{}') return html;
    try {
      const parsed = JSON.parse(inlineCidSource);
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return html;
      cidMap = parsed as Record<string, string>;
    } catch {
      return html;
    }
  } else {
    cidMap = inlineCidSource;
  }

  let output = html;
  for (const [cid, dataUri] of Object.entries(cidMap)) {
    if (!cid || typeof dataUri !== 'string' || !dataUri.startsWith('data:image/')) continue;
    const cidPattern = new RegExp(`(["'(\\s])cid:${escapeRegExp(cid)}(?=["')\\s>])`, 'gi');
    output = output.replace(cidPattern, `$1${dataUri}`);
  }
  return output;
}

function processAttachments(
  rawAttachments: Attachment[],
  initialHtml: string,
): {
  attachments: EmailAttachmentMeta[];
  inlineCidMap: Record<string, string>;
  forwardAttachments: ForwardableAttachment[];
} {
  if (!rawAttachments?.length) {
    return { attachments: [], inlineCidMap: {}, forwardAttachments: [] };
  }

  let inlineTotalBytes = 0;
  let forwardTotalBytes = 0;
  const attachments: EmailAttachmentMeta[] = [];
  const inlineCidMap: Record<string, string> = {};
  const forwardAttachments: ForwardableAttachment[] = [];

  rawAttachments.forEach((item, idx) => {
    const bytes = bytesOfAttachment(item.content, item.encoding);
    const size = bytes.byteLength;
    const mimeType = (item.mimeType || 'application/octet-stream').trim().toLowerCase();
    const cid = normalizeContentId(item.contentId);
    const isInline = item.disposition === 'inline' || Boolean(cid && initialHtml.includes(`cid:${cid}`));

    // Capture small CID images into a separate map so admin preview can render them
    // without inflating stored `html_body` (which MCP slices to 64 KB).
    let capturedInlineCid = false;
    if (
      cid
      && initialHtml
      && mimeType.startsWith('image/')
      && size > 0
      && size <= MAX_INLINE_CID_BYTES
      && inlineTotalBytes + size <= MAX_INLINE_CID_TOTAL_BYTES
    ) {
      const cidPattern = new RegExp(`(["'(\\s])cid:${escapeRegExp(cid)}(?=["')\\s>])`, 'i');
      if (cidPattern.test(initialHtml)) {
        inlineCidMap[cid] = `data:${mimeType};base64,${toBase64(bytes)}`;
        inlineTotalBytes += size;
        capturedInlineCid = true;
      }
    }

    if (capturedInlineCid && item.disposition === 'inline') {
      return;
    }

    const fallbackExt = mimeType.split('/')[1]?.replace(/[^a-z0-9]/gi, '') || 'bin';
    const filename = (item.filename?.trim() || `attachment-${idx + 1}.${fallbackExt}`).slice(0, 180);
    attachments.push({
      filename,
      mime_type: mimeType.slice(0, 120),
      size,
      disposition: isInline ? 'inline' : 'attachment',
    });

    if (size > 0 && forwardTotalBytes + size <= MAX_FORWARD_ATTACHMENT_TOTAL_BYTES) {
      forwardTotalBytes += size;
      forwardAttachments.push({
        filename,
        content_type: mimeType,
        content_base64: toBase64(bytes),
        size,
      });
    }
  });

  return { attachments, inlineCidMap, forwardAttachments };
}

export async function parseRawEmail(
  rawEmail: RawEmail,
  envelopeFrom: string,
  envelopeTo: string,
): Promise<ParsedEmail> {
  const { bytes: rawBytes, truncatedStream } = await readRawBytes(rawEmail, MAX_PARSE_RAW_BYTES);
  const parsed = await new PostalMime({
    maxNestingDepth: 16,
    maxHeadersSize: 128 * 1024,
  }).parse(rawBytes);

  const rawHtml = parsed.html || '';
  const processed = processAttachments(parsed.attachments || [], rawHtml);
  const subject = truncateUtf8((parsed.subject || '').replace(/[\r\n]+/g, ' ').trim(), SUBJECT_LIMIT_BYTES);
  const text = truncateUtf8(parsed.text || '', TEXT_BODY_LIMIT_BYTES);
  const html = truncateUtf8(rawHtml, HTML_BODY_LIMIT_BYTES);
  const decodedRaw = new TextDecoder('utf-8').decode(
    rawBytes.subarray(0, RAW_BODY_LIMIT_BYTES),
  );
  const raw = truncateUtf8(decodedRaw, RAW_BODY_LIMIT_BYTES);
  const to_prefix = envelopeTo.split('@')[0].toLowerCase();
  const from_addr = firstValidAddress(parsed.from) || envelopeFrom;
  const loopFlags = detectLoopAndAutoHeaders(parsed.headers || [], envelopeFrom, from_addr);

  return {
    from_addr,
    envelope_from: envelopeFrom,
    to_addr: envelopeTo,
    to_prefix,
    subject: parsed.subject ? subject.value : '',
    text_body: text.value,
    html_body: html.value,
    body_truncated: text.truncated || html.truncated || truncatedStream ? 1 : 0,
    raw_body: raw.value,
    raw_truncated: truncatedStream || rawBytes.byteLength > RAW_BODY_LIMIT_BYTES || raw.truncated ? 1 : 0,
    attachment_count: processed.attachments.length,
    attachments: processed.attachments,
    attachments_json: JSON.stringify(processed.attachments.slice(0, 50)),
    inline_cid_map: processed.inlineCidMap,
    inline_cid_json: JSON.stringify(processed.inlineCidMap),
    forward_attachments: processed.forwardAttachments,
    has_mailcast_forwarded_header: loopFlags.hasMailCastForwardedHeader,
    is_auto_submitted: loopFlags.isAutoSubmitted,
  };
}

async function readRawBytes(
  rawEmail: RawEmail,
  maxBytes: number,
): Promise<{ bytes: Uint8Array; truncatedStream: boolean }> {
  if (typeof rawEmail === 'string') {
    const encoded = new TextEncoder().encode(rawEmail);
    return encoded.byteLength <= maxBytes
      ? { bytes: encoded, truncatedStream: false }
      : { bytes: encoded.subarray(0, maxBytes), truncatedStream: true };
  }

  if (rawEmail instanceof ArrayBuffer) {
    const view = new Uint8Array(rawEmail);
    return view.byteLength <= maxBytes
      ? { bytes: view, truncatedStream: false }
      : { bytes: view.subarray(0, maxBytes), truncatedStream: true };
  }

  if (ArrayBuffer.isView(rawEmail)) {
    const slice = new Uint8Array(
      rawEmail.buffer,
      rawEmail.byteOffset,
      Math.min(rawEmail.byteLength, maxBytes),
    ).slice();
    return { bytes: slice, truncatedStream: rawEmail.byteLength > maxBytes };
  }

  if (rawEmail instanceof Blob) {
    if (rawEmail.size <= maxBytes) {
      return { bytes: new Uint8Array(await rawEmail.arrayBuffer()), truncatedStream: false };
    }
    return {
      bytes: new Uint8Array(await rawEmail.slice(0, maxBytes).arrayBuffer()),
      truncatedStream: true,
    };
  }

  // ReadableStream: read chunks up to maxBytes so giant attachments cannot OOM the Worker.
  const reader = (rawEmail as ReadableStream<Uint8Array>).getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  let truncatedStream = false;

  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value || value.byteLength === 0) continue;
      if (total + value.byteLength > maxBytes) {
        const remaining = maxBytes - total;
        if (remaining > 0) {
          chunks.push(value.subarray(0, remaining));
          total += remaining;
        }
        truncatedStream = true;
        await reader.cancel().catch(() => undefined);
        break;
      }
      chunks.push(value);
      total += value.byteLength;
    }
  } finally {
    reader.releaseLock();
  }

  const merged = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return { bytes: merged, truncatedStream };
}

export function parseEmail(message: ForwardableEmailMessage): Promise<ParsedEmail> {
  return parseRawEmail(message.raw, message.from, message.to);
}
