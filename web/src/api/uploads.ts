import { getApiConfig, notifyUnauthorized } from "./client";
import { ApiError, errorBodyOf, statusError, toApiError } from "./errors";

export const MAX_ATTACHMENTS_PER_MESSAGE = 6;
export const MAX_IMAGE_UPLOAD_BYTES = 12 * 1024 * 1024;
export const MAX_FILE_UPLOAD_BYTES = 25 * 1024 * 1024;

export type UploadedAttachment = {
  id: string;
  name: string;
  mimeType: string;
  bytes: number;
  kind: "image" | "file";
  workspacePath: string;
  url: string;
};

export function resolveUploadUrl(url: string): string {
  if (/^https?:\/\//i.test(url) || url.startsWith("blob:") || url.startsWith("data:")) {
    return url;
  }
  const base = getApiConfig().baseUrl.replace(/\/+$/, "");
  return base ? `${base}${url.startsWith("/") ? url : `/${url}`}` : url;
}

export function formatFileSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return "0 B";
  if (bytes < 1024) return `${Math.trunc(bytes)} B`;
  const kb = bytes / 1024;
  if (kb < 1024) return `${kb.toFixed(kb >= 100 ? 0 : 1)} KB`;
  const mb = kb / 1024;
  return `${mb.toFixed(mb >= 100 ? 0 : 1)} MB`;
}

function defaultFilenameFor(file: File | Blob, filename?: string): string {
  if (filename && filename.trim() !== "") return filename.trim();
  if (typeof File !== "undefined" && file instanceof File && file.name.trim() !== "") {
    return file.name.trim();
  }
  const mime = (file.type || "").toLowerCase();
  if (mime === "image/png") return `pasted-${Date.now()}.png`;
  if (mime === "image/jpeg" || mime === "image/jpg") return `pasted-${Date.now()}.jpg`;
  if (mime === "image/webp") return `pasted-${Date.now()}.webp`;
  if (mime === "image/gif") return `pasted-${Date.now()}.gif`;
  return `upload-${Date.now()}.bin`;
}

export async function uploadFile(
  file: File | Blob,
  filename?: string,
  options?: { signal?: AbortSignal },
): Promise<UploadedAttachment> {
  const name = defaultFilenameFor(file, filename);
  const contentType = file.type || "application/octet-stream";
  const base = getApiConfig().baseUrl.replace(/\/+$/, "");
  const endpoint = `${base}/api/v1/uploads`;

  let response: Response;
  try {
    response = await fetch(endpoint, {
      method: "POST",
      body: file,
      headers: {
        "Content-Type": contentType,
        "X-File-Name": encodeURIComponent(name),
        "X-Aster-Client": "1",
      },
      ...(options?.signal ? { signal: options.signal } : {}),
    });
  } catch (error) {
    throw toApiError(error);
  }

  let payload: unknown;
  try {
    payload = await response.json();
  } catch {
    payload = undefined;
  }

  if (!response.ok) {
    if (response.status === 401) notifyUnauthorized();
    const errBody = errorBodyOf(payload);
    if (errBody) {
      throw new ApiError(errBody.code, errBody.message, response.status);
    }
    throw statusError(response.status);
  }

  const upload = (payload as { upload?: UploadedAttachment } | undefined)?.upload;
  if (!upload || typeof upload.id !== "string") {
    throw new ApiError("INVALID_RESPONSE", "上传响应格式异常", response.status);
  }
  return upload;
}
