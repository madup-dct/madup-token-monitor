/**
 * 문의하기 Edge Function 핵심 로직 (계약: docs/SUPABASE_SETUP.md 10절)
 *
 * 외부 import 가 없는 순수 TypeScript 라 Deno(Edge Runtime)와 Node(vitest) 양쪽에서 돈다.
 * index.ts 는 Deno 환경 변수·supabase-js 를 여기 Deps 로 연결만 한다.
 *
 * - 사용자 확인: Authorization 의 사용자 토큰을 auth.getUser 로 검증(401)
 * - 횟수·중복: DB RPC(take_inquiry_slot / finish_inquiry / release_inquiry_slot, 0028)로 사용자별 10분 5건, 같은 requestId 재저장 방지
 * - 저장: 이미지 → 비공개 버킷 `inquiry-images/<id>/<n>.<ext>`(service 키, index.ts), 본문·화면·버전·경로 → finish_inquiry(사용자 토큰)
 *   이미지 한 장 실패는 attachmentsFailed 로만 알리고 글은 접수한다. 본문 저장이 실패하면 500 + 칸·이미지 정리
 * - 응답·로그에 토큰·본문·이미지를 넣지 않는다
 */

import {
  IMAGE_SLOTS,
  candidateImagePaths,
  imagePath,
  type ImageExt,
} from "../_shared/inquiry_images.ts";

export { IMAGE_BUCKET, candidateImagePaths, imagePath } from "../_shared/inquiry_images.ts";
export type { ImageExt } from "../_shared/inquiry_images.ts";

export const MESSAGE_MAX_LENGTH = 2000;
export const IMAGES_MAX = IMAGE_SLOTS;
export const IMAGE_MAX_BYTES = 2 * 1024 * 1024;
export const BODY_MAX_BYTES = 9_000_000;
export const INQUIRY_ID_PREFIX = "TM-";

/** 화면 코드(앱 src/lib/inquiry.ts screenFromPath) → 표시 이름. 0028 의 screen check 목록과 같다 */
export const SCREEN_LABELS: Readonly<Record<string, string>> = {
  dashboard: "내 대시보드",
  team: "내 팀",
  company: "사내 대시보드",
  team_manage: "팀 관리",
  admin: "사용량 분석",
  limits: "계정 한도",
  user_detail: "사용자 상세",
  settings: "설정",
  other: "기타",
};

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const APP_VERSION_RE = /^\d+\.\d+\.\d+([-+][0-9A-Za-z.-]{1,20})?$/;
const BASE64_RE = /^[A-Za-z0-9+/]*={0,2}$/;

const IMAGE_TYPES = [
  {
    prefix: "data:image/jpeg;base64,",
    ext: "jpg",
    contentType: "image/jpeg",
    magic: [0xff, 0xd8, 0xff],
  },
  {
    prefix: "data:image/png;base64,",
    ext: "png",
    contentType: "image/png",
    magic: [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a],
  },
] as const;

/** 디코딩 전 data URL 글자 수 상한(머리 + 2MiB 의 base64 길이) */
const IMAGE_MAX_DATA_URL_LENGTH = 23 + Math.ceil(IMAGE_MAX_BYTES / 3) * 4;

export const CORS_HEADERS: Readonly<Record<string, string>> = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};

/** ArrayBuffer 기반(SharedArrayBuffer 아님) — fetch body 로 바로 보낼 수 있다 */
export type Bytes = Uint8Array<ArrayBuffer>;

export interface DecodedImage {
  bytes: Bytes;
  ext: ImageExt;
  contentType: "image/jpeg" | "image/png";
}

export interface InquiryInput {
  requestId: string;
  message: string;
  screen: string;
  appVersion: string;
  images: DecodedImage[];
}

export class InquiryError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    readonly extra: { field?: string; index?: number; retryAfter?: number } = {}
  ) {
    super(message);
  }
}

function invalid(message: string, field: string, index?: number): InquiryError {
  return new InquiryError(
    400,
    "INQUIRY_INVALID",
    message,
    index === undefined ? { field } : { field, index }
  );
}

// ---------- 입력 검증 ----------

/** base64 를 바이트로. 형식이 틀리거나 디코딩 크기가 상한을 넘으면 null(디코딩 전에 크기를 본다) */
export function decodeBase64(data: string, maxBytes: number): Bytes | null {
  if (data.length === 0 || data.length % 4 !== 0 || !BASE64_RE.test(data)) return null;
  const padding = data.endsWith("==") ? 2 : data.endsWith("=") ? 1 : 0;
  if ((data.length / 4) * 3 - padding > maxBytes) return null;
  let binary: string;
  try {
    binary = atob(data);
  } catch {
    return null;
  }
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

/** 이미지 data URL 하나를 검사·디코딩한다. JPEG/PNG 머리 + 첫 바이트 + 2MiB */
export function decodeImage(value: unknown, index: number): DecodedImage {
  if (typeof value !== "string") throw invalid("이미지 형식이 올바르지 않습니다", "images", index);
  const type = IMAGE_TYPES.find((t) => value.startsWith(t.prefix));
  if (!type) throw invalid("이미지는 JPEG 나 PNG 만 보낼 수 있습니다", "images", index);
  if (value.length > IMAGE_MAX_DATA_URL_LENGTH)
    throw invalid("이미지는 한 장에 2MB 까지 보낼 수 있습니다", "images", index);
  const payload = value.slice(type.prefix.length);
  const padding = payload.endsWith("==") ? 2 : payload.endsWith("=") ? 1 : 0;
  if (payload.length % 4 === 0 && (payload.length / 4) * 3 - padding > IMAGE_MAX_BYTES) {
    throw invalid("이미지는 한 장에 2MB 까지 보낼 수 있습니다", "images", index);
  }
  const bytes = decodeBase64(payload, IMAGE_MAX_BYTES);
  if (!bytes || bytes.length < type.magic.length || !type.magic.every((b, i) => bytes[i] === b)) {
    throw invalid("이미지를 읽을 수 없습니다", "images", index);
  }
  return { bytes, ext: type.ext, contentType: type.contentType };
}

/** 요청 본문(JSON 파싱 결과)을 검증한다. 알 수 없는 필드는 무시 */
export function validateBody(raw: unknown): InquiryInput {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw))
    throw invalid("요청 형식이 올바르지 않습니다", "body");
  const body = raw as Record<string, unknown>;

  const requestId = body.requestId;
  if (typeof requestId !== "string" || !UUID_RE.test(requestId))
    throw invalid("요청 번호가 올바르지 않습니다", "requestId");

  if (typeof body.message !== "string") throw invalid("문의 내용을 입력해 주세요", "message");
  const message = body.message.trim();
  if (!message) throw invalid("문의 내용을 입력해 주세요", "message");
  if (message.length > MESSAGE_MAX_LENGTH)
    throw invalid(`문의 내용은 ${MESSAGE_MAX_LENGTH}자까지 쓸 수 있습니다`, "message");

  const screen = body.screen;
  if (typeof screen !== "string" || !Object.hasOwn(SCREEN_LABELS, screen))
    throw invalid("화면 정보가 올바르지 않습니다", "screen");

  const appVersion = body.appVersion;
  if (typeof appVersion !== "string" || !APP_VERSION_RE.test(appVersion))
    throw invalid("앱 버전 정보가 올바르지 않습니다", "appVersion");

  const rawImages = body.images ?? [];
  if (!Array.isArray(rawImages)) throw invalid("이미지 형식이 올바르지 않습니다", "images");
  if (rawImages.length > IMAGES_MAX)
    throw invalid(`이미지는 ${IMAGES_MAX}장까지 보낼 수 있습니다`, "images");
  const images = rawImages.map((value, index) => decodeImage(value, index));

  return { requestId: requestId.toLowerCase(), message, screen, appVersion, images };
}

export function inquiryIdOf(id: number | string): string {
  return `${INQUIRY_ID_PREFIX}${id}`;
}

// ---------- 저장소(RPC·Storage) ----------

export type TakeResult =
  | { outcome: "ok"; id: number }
  | { outcome: "duplicate"; id: number; attachments_attached: number; attachments_failed: number }
  | { outcome: "in_progress"; id?: number; retry_after: number }
  | { outcome: "rate_limited"; retry_after: number };

export interface FinishInput {
  message: string;
  screen: string;
  appVersion: string;
  imagePaths: string[];
  failed: number;
}

/** 사용자 토큰으로 부르는 RPC(0028) */
export interface SlotStore {
  take(requestId: string): Promise<TakeResult>;
  finish(id: number, input: FinishInput): Promise<boolean>;
  release(id: number): Promise<boolean>;
}

/** 비공개 버킷(service 키). 업로드는 같은 경로를 덮어쓴다(이어받기 재시도) */
export interface ImageStore {
  upload(path: string, bytes: Bytes, contentType: string): Promise<void>;
  remove(paths: string[]): Promise<void>;
}

// ---------- 요청 처리 ----------

export interface Deps {
  /** 토큰의 사용자. 무효·만료면 null */
  getUser(token: string): Promise<{ id: string } | null>;
  /** 사용자 토큰으로 RPC 를 부르는 저장소 */
  store(token: string): SlotStore;
  /** 서버 키가 없으면 null → 503 */
  images: ImageStore | null;
  log(event: string, fields: Record<string, unknown>): void;
}

function json(status: number, body: unknown, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...CORS_HEADERS, "Content-Type": "application/json; charset=utf-8", ...headers },
  });
}

export function errorResponse(e: InquiryError): Response {
  const body: Record<string, unknown> = { code: e.code, message: e.message };
  if (e.extra.field !== undefined) body.field = e.extra.field;
  if (e.extra.index !== undefined) body.index = e.extra.index;
  const headers: Record<string, string> = {};
  if (e.extra.retryAfter !== undefined) {
    body.retryAfter = e.extra.retryAfter;
    headers["Retry-After"] = String(e.extra.retryAfter);
  }
  return json(e.status, body, headers);
}

function bearer(req: Request): string | null {
  const header = req.headers.get("authorization") ?? "";
  const match = /^bearer\s+(\S+)$/i.exec(header.trim());
  return match ? match[1] : null;
}

async function readJson(req: Request): Promise<unknown> {
  const declared = Number(req.headers.get("content-length") ?? "0");
  if (declared > BODY_MAX_BYTES) throw invalid("보내는 내용이 너무 큽니다", "body");
  const text = await req.text();
  if (text.length > BODY_MAX_BYTES) throw invalid("보내는 내용이 너무 큽니다", "body");
  try {
    return JSON.parse(text);
  } catch {
    throw invalid("요청 형식이 올바르지 않습니다", "body");
  }
}

const UNAUTHORIZED = () =>
  new InquiryError(401, "UNAUTHORIZED", "로그인이 필요합니다. 다시 로그인해 주세요");
const INTERNAL = () =>
  new InquiryError(
    500,
    "INQUIRY_INTERNAL",
    "문의를 접수하지 못했습니다. 잠시 뒤 다시 시도해 주세요"
  );

export async function handleRequest(req: Request, deps: Deps): Promise<Response> {
  if (req.method === "OPTIONS") return new Response("ok", { status: 200, headers: CORS_HEADERS });
  if (req.method !== "POST")
    return errorResponse(new InquiryError(405, "METHOD_NOT_ALLOWED", "POST 만 받습니다"));
  try {
    return await submit(req, deps);
  } catch (e) {
    if (e instanceof InquiryError) return errorResponse(e);
    deps.log("inquiry_internal_error", { error: e instanceof Error ? e.name : "unknown" });
    return errorResponse(INTERNAL());
  }
}

async function submit(req: Request, deps: Deps): Promise<Response> {
  const token = bearer(req);
  if (!token) throw UNAUTHORIZED();
  // 본문 크기·JSON 은 사용자 확인 전에, 필드 검증(이미지 디코딩)은 확인 뒤에 한다(비로그인 요청에 CPU 를 쓰지 않게)
  const raw = await readJson(req);
  const user = await deps.getUser(token);
  if (!user) throw UNAUTHORIZED();
  const input = validateBody(raw);
  const images = deps.images;
  if (!images) {
    throw new InquiryError(
      503,
      "INQUIRY_NOT_CONFIGURED",
      "지금은 문의를 받을 수 없습니다. 관리자에게 알려 주세요"
    );
  }

  const store = deps.store(token);
  const taken = await store.take(input.requestId);
  switch (taken.outcome) {
    case "duplicate":
      return json(200, {
        accepted: true,
        inquiryId: inquiryIdOf(taken.id),
        attachmentsAttached: taken.attachments_attached,
        attachmentsFailed: taken.attachments_failed,
        duplicate: true,
      });
    case "in_progress":
      throw new InquiryError(
        409,
        "INQUIRY_IN_PROGRESS",
        "같은 문의를 보내는 중입니다. 잠시 뒤 다시 확인해 주세요",
        { retryAfter: Math.max(1, Math.ceil(taken.retry_after)) }
      );
    case "rate_limited":
      throw new InquiryError(
        429,
        "INQUIRY_RATE_LIMITED",
        "문의를 너무 자주 보냈습니다. 잠시 뒤 다시 보내 주세요",
        { retryAfter: Math.max(1, Math.ceil(taken.retry_after)) }
      );
  }

  const id = taken.id;
  const inquiryId = inquiryIdOf(id);
  let saved = false;
  try {
    const paths: string[] = [];
    for (const [i, image] of input.images.entries()) {
      const path = imagePath(id, i + 1, image.ext);
      try {
        await images.upload(path, image.bytes, image.contentType);
        paths.push(path);
      } catch {
        deps.log("inquiry_image_failed", { inquiry_id: inquiryId, index: i + 1 });
      }
    }
    const failed = input.images.length - paths.length;
    const ok = await store.finish(id, {
      message: input.message,
      screen: input.screen,
      appVersion: input.appVersion,
      imagePaths: paths,
      failed,
    });
    if (!ok) throw new Error("finish_inquiry: row not pending");
    saved = true;
    deps.log("inquiry_saved", {
      user_id: user.id,
      inquiry_id: inquiryId,
      screen: input.screen,
      length: input.message.length,
      images: `${paths.length}/${input.images.length}`,
    });
    return json(200, {
      accepted: true,
      inquiryId,
      attachmentsAttached: paths.length,
      attachmentsFailed: failed,
      duplicate: false,
    });
  } catch (e) {
    if (e instanceof InquiryError) throw e;
    deps.log("inquiry_store_failed", {
      inquiry_id: inquiryId,
      error: e instanceof Error ? e.name : "unknown",
    });
    throw INTERNAL();
  } finally {
    if (!saved) await cleanup(store, images, id);
  }
}

/**
 * 저장 실패 뒤 정리. 칸(pending 행)을 실제로 지웠을 때만 이미지를 지운다 —
 * finish 응답만 잃고 DB 에는 접수된 경우(release=false) 접수된 문의의 이미지를 지우지 않기 위해서다.
 * 여기서도 실패하면 1일 뒤 inquiry-feed purge 가 pending 행과 이미지를 정리한다.
 */
async function cleanup(store: SlotStore, images: ImageStore, id: number): Promise<void> {
  const released = await store.release(id).catch(() => false);
  if (released) await images.remove(candidateImagePaths(id)).catch(() => undefined);
}
