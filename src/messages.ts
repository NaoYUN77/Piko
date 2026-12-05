export type UploadKind = "image" | "file";

export interface MessageAttachmentView {
  readonly id: string;
  readonly name: string;
  readonly mimeType: string;
  readonly bytes: number;
  readonly kind: UploadKind;
  readonly workspacePath: string;
  readonly url: string;
}

export interface MessageAttachment extends MessageAttachmentView {
  readonly diskPath?: string;
}

export interface TextRequest {
  requestId: string;
  conversationId: string;
  senderId: string;
  text: string;
  messageTs?: string;
  attachments?: readonly MessageAttachment[];
}

export function formatAttachmentSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return "0 B";
  if (bytes < 1024) return `${Math.trunc(bytes)} B`;
  const kb = bytes / 1024;
  if (kb < 1024) return `${kb.toFixed(kb >= 100 ? 0 : 1)} KB`;
  const mb = kb / 1024;
  return `${mb.toFixed(mb >= 100 ? 0 : 1)} MB`;
}

export function splitReply(text: string, limit = 4000): string[] {
  if (!Number.isInteger(limit) || limit < 2) throw new Error("Reply chunk limit must be at least 2");
  const chunks: string[] = [];
  let chunk = "";
  for (const character of text) {
    if (chunk.length + character.length > limit) {
      chunks.push(chunk);
      chunk = "";
    }
    chunk += character;
  }
  if (chunk) chunks.push(chunk);
  return chunks;
}
