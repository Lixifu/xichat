const jsonHeaders = { "Content-Type": "application/json" };

export class ApiError extends Error {
  constructor(message: string, public status: number) {
    super(message);
  }
}

export async function api<T>(path: string, options: RequestInit = {}, token?: string): Promise<T> {
  const response = await fetch(`/api${path}`, {
    ...options,
    headers: {
      ...(options.body instanceof Blob ? {} : jsonHeaders),
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
      ...options.headers,
    },
    credentials: "include",
  });

  const payload = await response.json().catch(() => ({}));
  if (!response.ok) {
    throw new ApiError(payload.error || "请求失败，请稍后重试", response.status);
  }
  return payload as T;
}

export async function uploadFile(file: File, token: string) {
  const mimeType = file.type || "application/octet-stream";
  const ticket = await api<{
    uploadUrl: string;
    url: string;
    fileName: string;
    size: number;
    mimeType: string;
  }>("/uploads/presign", {
    method: "POST",
    body: JSON.stringify({ fileName: file.name, mimeType, size: file.size }),
  }, token);

  const response = await fetch(ticket.uploadUrl, {
    method: "PUT",
    headers: { "Content-Type": mimeType },
    body: file,
  });
  if (!response.ok) throw new ApiError("上传失败，请稍后重试", response.status);
  return {
    url: ticket.url,
    fileName: ticket.fileName,
    size: ticket.size,
    mimeType: ticket.mimeType,
  };
}
