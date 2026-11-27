import type { ApiErrorDto, DocumentDetailDto, DocumentPageDto, DocumentType, ListDocumentsQuery, ReviewQueueDto, ReviewRequest } from "@redoc/contracts";

const BASE = import.meta.env.VITE_API_BASE ?? "/api";

export class ApiError extends Error {
  constructor(
    readonly status: number,
    readonly body: ApiErrorDto | null,
  ) {
    super(body?.message ?? `request failed (${status})`);
  }
}

export const REVIEWER_KEY = "redoc.reviewer";

export function reviewerName(): string {
  try {
    return localStorage.getItem(REVIEWER_KEY) || "anonymous";
  } catch {
    return "anonymous";
  }
}

// Resolve against location.origin (never contains userinfo). If the page was opened
// as https://user:pass@host, relative URLs inherit the credentials and fetch() throws.
// The browser still attaches the cached Basic auth header for same-origin requests.
function apiUrl(path: string): string {
  const url = `${BASE}${path}`;
  if (typeof window === "undefined" || /^https?:\/\//.test(url)) return url;
  return new URL(url, window.location.origin).toString();
}

async function request<T>(path: string, init: RequestInit = {}): Promise<T> {
  const res = await fetch(apiUrl(path), {
    ...init,
    headers: { "x-reviewer": reviewerName(), ...(init.headers ?? {}) },
  });
  const text = await res.text();
  const body = text ? JSON.parse(text) : null;
  if (!res.ok) throw new ApiError(res.status, body);
  return body as T;
}

export const api = {
  listDocuments: (q: Partial<ListDocumentsQuery>) => {
    const qs = new URLSearchParams();
    for (const [k, v] of Object.entries(q)) if (v !== undefined && v !== "") qs.set(k, String(v));
    return request<DocumentPageDto>(`/documents?${qs}`);
  },
  reviewQueue: (current?: string) => request<ReviewQueueDto>(`/review-queue${current ? `?current=${current}` : ""}`),
  getDocument: (id: string, version?: number) =>
    request<DocumentDetailDto>(`/documents/${id}${version ? `?version=${version}` : ""}`),
  upload: (file: File, type: DocumentType, title?: string) => {
    const fd = new FormData();
    fd.set("type", type);
    if (title) fd.set("title", title);
    fd.set("file", file);
    return request<DocumentDetailDto>("/documents", { method: "POST", body: fd });
  },
  uploadVersion: (id: string, file: File) => {
    const fd = new FormData();
    fd.set("file", file);
    return request<DocumentDetailDto>(`/documents/${id}/versions`, { method: "POST", body: fd });
  },
  retry: (id: string) => request<{ requeued: boolean }>(`/documents/${id}/retry`, { method: "POST" }),
  review: (valueId: string, body: ReviewRequest) =>
    request(`/values/${valueId}/review`, {
      method: "POST",
      body: JSON.stringify(body),
      headers: { "content-type": "application/json" },
    }),
  fileUrl: (id: string, versionNo: number) => `${BASE}/documents/${id}/versions/${versionNo}/file`,
};
