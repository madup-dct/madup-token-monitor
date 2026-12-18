/// 문의하기 — 화면과 무관한 규칙(검증·화면 코드·오류 매핑·이미지 상한·requestId·재시도).
///
/// 계약: .omc/features/inquiry/API.md (POST /functions/v1/inquiry). 서버(supabase/functions/inquiry/lib.ts)와
/// 같은 상한을 앱에서도 먼저 지켜, 보내기 전에 막을 수 있는 실패는 서버까지 가지 않게 한다.
/// 이 파일은 supabase·Tauri·DOM 을 import 하지 않는다 — vitest 로 바로 검사한다(inquiry.test.ts).
/// 실제 전송·캡처·이미지 축소는 inquiry-client.ts.

export const INQUIRY_MAX_LENGTH = 2000;
/// 화면 캡처와 사용자 첨부를 합친 장수 상한.
export const INQUIRY_MAX_IMAGES = 3;
/// 서버가 받는 장당 크기(디코딩 뒤). 2 MiB.
export const INQUIRY_IMAGE_MAX_BYTES = 2 * 1024 * 1024;
/// 사용자가 고를 수 있는 원본 상한. 넘으면 열기 전에 거절한다(큰 파일을 펼치다 앱이 멈추지 않게).
export const INQUIRY_SOURCE_MAX_BYTES = 20 * 1024 * 1024;
/// 다시 그릴 때 긴 변 상한(px).
export const INQUIRY_IMAGE_MAX_SIDE = 2000;
/// 2 MiB 를 넘으면 차례로 낮춰 다시 굽는다.
export const INQUIRY_JPEG_QUALITIES = [0.85, 0.7, 0.5] as const;
/// 409(같은 requestId 처리 중) 자동 재시도는 이 초 이하로 기다릴 때만 한 번.
export const INQUIRY_AUTO_WAIT_MAX_S = 10;

// ---------------------------------------------------------------------------
// 화면 코드
// ---------------------------------------------------------------------------

export type InquiryScreen =
  | "dashboard"
  | "team"
  | "company"
  | "team_manage"
  | "admin"
  | "limits"
  | "user_detail"
  | "settings"
  | "other";

/// 경로 → 화면 코드(src/App.tsx 라우트). 경로 인자(/user/:id 의 id)·쿼리는 보내지 않는다.
export function screenFromPath(pathname: string): InquiryScreen {
  const path = pathname.replace(/\/+$/, "") || "/";
  switch (path) {
    case "/":
      return "dashboard";
    case "/team":
      return "team";
    case "/team/company":
      return "company";
    case "/team/manage":
      return "team_manage";
    case "/team/admin":
      return "admin";
    case "/limits":
      return "limits";
    case "/settings":
      return "settings";
  }
  if (/^\/user\/[^/]+$/.test(path)) return "user_detail";
  if (path.startsWith("/settings/")) return "settings";
  return "other";
}

/// 화면 코드 → 표시 이름 i18n 키. 사이드바 메뉴 이름과 같다(서버 SCREEN_LABELS 와 같은 글자).
export const SCREEN_LABEL_KEYS: Readonly<Record<InquiryScreen, string>> = {
  dashboard: "nav.dashboard",
  team: "nav.teamMy",
  company: "nav.teamCompany",
  team_manage: "nav.teamManage",
  admin: "nav.teamAdmin",
  limits: "nav.accountLimits",
  user_detail: "inquiry.screen.userDetail",
  settings: "nav.settings",
  other: "inquiry.screen.other",
};

// ---------------------------------------------------------------------------
// 앱 버전
// ---------------------------------------------------------------------------

const APP_VERSION_RE = /^\d+\.\d+\.\d+([-+][0-9A-Za-z.-]{1,20})?$/;
/// Tauri 밖(pnpm dev 브라우저 미리보기)에서 쓰는 버전 표시. 서버 형식 검사를 통과한다.
export const WEB_APP_VERSION = "0.0.0-web";

/// 서버 형식(API.md 2절)에 맞는 버전만 그대로, 아니면 WEB_APP_VERSION.
export function normalizeAppVersion(version: string | null | undefined): string {
  return version && APP_VERSION_RE.test(version) ? version : WEB_APP_VERSION;
}

// ---------------------------------------------------------------------------
// 이미지 상한
// ---------------------------------------------------------------------------

const DATA_URL_PREFIXES = ["data:image/jpeg;base64,", "data:image/png;base64,"] as const;

/// data URL 을 디코딩했을 때 바이트 수(base64 길이로 계산, 디코딩하지 않음).
export function dataUrlBytes(url: string): number {
  const comma = url.indexOf(",");
  const payload = comma >= 0 ? url.slice(comma + 1) : url;
  const padding = payload.endsWith("==") ? 2 : payload.endsWith("=") ? 1 : 0;
  return Math.max(0, Math.floor((payload.length * 3) / 4) - padding);
}

/// 서버가 받는 이미지인지(JPEG/PNG data URL, 1 바이트 이상 2 MiB 이하).
export function isSendableImage(url: string): boolean {
  if (!DATA_URL_PREFIXES.some((p) => url.startsWith(p))) return false;
  const bytes = dataUrlBytes(url);
  return bytes > 0 && bytes <= INQUIRY_IMAGE_MAX_BYTES;
}

/// 사용자가 고르거나 붙인 파일을 받아 볼지(이미지이고 원본 20 MiB 이하).
export function isAcceptableSource(type: string, size: number): boolean {
  return type.startsWith("image/") && size > 0 && size <= INQUIRY_SOURCE_MAX_BYTES;
}

/// 긴 변을 maxSide 이하로 줄인 크기(키우지 않음, 최소 1px).
export function fitWithin(
  width: number,
  height: number,
  maxSide: number = INQUIRY_IMAGE_MAX_SIDE
): { width: number; height: number } {
  const ratio = Math.min(1, maxSide / Math.max(width, height, 1));
  return {
    width: Math.max(1, Math.round(width * ratio)),
    height: Math.max(1, Math.round(height * ratio)),
  };
}

/// 첨부를 더 붙일 수 있는 장수. 화면 캡처를 보내기로 했으면 한 칸을 쓴다.
export function attachmentRoom(args: {
  captureIncluded: boolean;
  attachments: number;
  adding: number;
}): number {
  const used = (args.captureIncluded ? 1 : 0) + args.attachments + args.adding;
  return Math.max(0, INQUIRY_MAX_IMAGES - used);
}

/// 화면 캡처를 함께 보낼 수 있는지. 첨부가 이미 3장이면 캡처는 뺀다(합계 3장).
export function captureFits(attachments: number, adding: number): boolean {
  return attachments + adding < INQUIRY_MAX_IMAGES;
}

// ---------------------------------------------------------------------------
// 보내기 전 검증
// ---------------------------------------------------------------------------

export type DraftIssue = "empty" | "tooLong" | "tooManyImages" | "imageInvalid";

export function validateDraft(message: string, images: readonly string[]): DraftIssue | null {
  const text = message.trim();
  if (text.length === 0) return "empty";
  if (text.length > INQUIRY_MAX_LENGTH) return "tooLong";
  if (images.length > INQUIRY_MAX_IMAGES) return "tooManyImages";
  if (images.some((url) => !isSendableImage(url))) return "imageInvalid";
  return null;
}

export const DRAFT_ISSUE_KEYS: Readonly<Record<DraftIssue, string>> = {
  empty: "inquiry.error.empty",
  tooLong: "inquiry.error.tooLong",
  tooManyImages: "inquiry.error.tooManyImages",
  imageInvalid: "inquiry.error.imageInvalid",
};

// ---------------------------------------------------------------------------
// requestId — 같은 문의를 다시 보낼 때는 같은 값(서버가 중복 게시를 막는다)
// ---------------------------------------------------------------------------

export interface PendingRequest {
  requestId: string;
  fingerprint: string;
}

/// 보낼 내용의 지문. 글(앞뒤 공백 제외)과 이미지가 같으면 같은 값.
export function draftFingerprint(message: string, images: readonly string[]): string {
  // FNV-1a 32bit 를 글·이미지마다 이어 붙인다(이미지는 수 MB 라 원문을 들고 있지 않는다).
  const parts = [message.trim(), ...images].map((s) => {
    let h = 0x811c9dc5;
    for (let i = 0; i < s.length; i++) {
      h ^= s.charCodeAt(i);
      h = Math.imul(h, 0x01000193);
    }
    return `${s.length.toString(36)}.${(h >>> 0).toString(36)}`;
  });
  return parts.join("|");
}

/// 직전 시도와 내용이 같으면 그 requestId 를 다시 쓰고, 다르면 새로 만든다.
export function requestFor(
  previous: PendingRequest | null,
  fingerprint: string,
  newId: () => string
): PendingRequest {
  if (previous && previous.fingerprint === fingerprint) return previous;
  return { requestId: newId(), fingerprint };
}

// ---------------------------------------------------------------------------
// 전송
// ---------------------------------------------------------------------------

export interface InquiryPayload {
  requestId: string;
  message: string;
  screen: InquiryScreen;
  appVersion: string;
  images: string[];
}

export interface InquiryResult {
  inquiryId: string;
  attachmentsAttached: number;
  attachmentsFailed: number;
  duplicate: boolean;
}

export type InquiryErrorCode =
  | "INQUIRY_INVALID"
  | "UNAUTHORIZED"
  | "INQUIRY_IN_PROGRESS"
  | "INQUIRY_RATE_LIMITED"
  | "INQUIRY_SLACK_FAILED"
  | "INQUIRY_NOT_CONFIGURED"
  | "INQUIRY_INTERNAL"
  | "NETWORK"
  | "UNKNOWN";

const KNOWN_CODES: ReadonlySet<string> = new Set([
  "INQUIRY_INVALID",
  "UNAUTHORIZED",
  "INQUIRY_IN_PROGRESS",
  "INQUIRY_RATE_LIMITED",
  "INQUIRY_SLACK_FAILED",
  "INQUIRY_NOT_CONFIGURED",
  "INQUIRY_INTERNAL",
]);

export class InquiryError extends Error {
  readonly code: InquiryErrorCode;
  readonly status: number;
  readonly retryAfter?: number;
  /// 서버가 준 사용자용 문구(400 에서만 화면에 쓴다).
  readonly serverMessage?: string;
  readonly field?: string;
  readonly index?: number;

  constructor(
    code: InquiryErrorCode,
    status: number,
    extra: { retryAfter?: number; serverMessage?: string; field?: string; index?: number } = {}
  ) {
    super(code);
    this.name = "InquiryError";
    this.code = code;
    this.status = status;
    this.retryAfter = extra.retryAfter;
    this.serverMessage = extra.serverMessage;
    this.field = extra.field;
    this.index = extra.index;
  }
}

/// 전송 계층 응답(앱은 supabase.functions.invoke, 테스트는 모의).
export interface InquiryResponse {
  status: number;
  data: unknown;
  /// Retry-After 헤더(초). 본문 retryAfter 가 없을 때 쓴다.
  retryAfterHeader?: string | null;
}

export interface InquiryTransport {
  /// 응답을 받으면 상태와 본문을 돌려주고, 통신 자체가 실패하면 throw.
  post(payload: InquiryPayload): Promise<InquiryResponse>;
  /// 세션 1회 갱신. 새 토큰을 받았으면 true.
  refresh(): Promise<boolean>;
  sleep(ms: number): Promise<void>;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" ? (value as Record<string, unknown>) : null;
}

function positiveInt(value: unknown): number | undefined {
  const n = typeof value === "string" ? Number(value) : value;
  return typeof n === "number" && Number.isFinite(n) && n > 0 ? Math.ceil(n) : undefined;
}

/// 실패 응답 → InquiryError. 상태 코드가 본문 code 보다 우선한다(프록시가 본문을 바꿔도 401·429 는 맞게).
export function errorFromResponse(res: InquiryResponse): InquiryError {
  const body = asRecord(res.data);
  const rawCode = typeof body?.code === "string" ? body.code : null;
  const retryAfter = positiveInt(body?.retryAfter) ?? positiveInt(res.retryAfterHeader);
  const extra = {
    retryAfter,
    serverMessage: typeof body?.message === "string" ? body.message : undefined,
    field: typeof body?.field === "string" ? body.field : undefined,
    index: typeof body?.index === "number" ? body.index : undefined,
  };
  let code: InquiryErrorCode;
  if (res.status === 401) code = "UNAUTHORIZED";
  else if (res.status === 429) code = "INQUIRY_RATE_LIMITED";
  else if (res.status === 409) code = "INQUIRY_IN_PROGRESS";
  else if (rawCode && KNOWN_CODES.has(rawCode)) code = rawCode as InquiryErrorCode;
  else if (res.status === 400) code = "INQUIRY_INVALID";
  else if (res.status >= 500) code = "INQUIRY_INTERNAL";
  else code = "UNKNOWN";
  return new InquiryError(code, res.status, extra);
}

function resultFromData(data: unknown): InquiryResult | null {
  const body = asRecord(data);
  if (!body || body.accepted !== true || typeof body.inquiryId !== "string") return null;
  const count = (v: unknown) => (typeof v === "number" && v >= 0 ? Math.floor(v) : 0);
  return {
    inquiryId: body.inquiryId,
    attachmentsAttached: count(body.attachmentsAttached),
    attachmentsFailed: count(body.attachmentsFailed),
    duplicate: body.duplicate === true,
  };
}

/// 문의 1건 전송. 같은 payload(같은 requestId)로만 재시도한다.
/// - 401: 세션 1회 갱신 후 재시도, 또 401(또는 갱신 실패)이면 UNAUTHORIZED
/// - 409: retryAfter 가 INQUIRY_AUTO_WAIT_MAX_S 이하면 기다렸다 1회 재시도
/// - 통신 실패: NETWORK(같은 requestId 로 다시 보내면 서버가 중복 게시를 막는다)
export async function sendInquiry(
  payload: InquiryPayload,
  transport: InquiryTransport
): Promise<InquiryResult> {
  let refreshed = false;
  let waited = false;
  for (;;) {
    let res: InquiryResponse;
    try {
      res = await transport.post(payload);
    } catch {
      throw new InquiryError("NETWORK", 0);
    }
    if (res.status >= 200 && res.status < 300) {
      const result = resultFromData(res.data);
      if (!result) throw new InquiryError("UNKNOWN", res.status);
      return result;
    }
    const error = errorFromResponse(res);
    if (error.code === "UNAUTHORIZED" && !refreshed) {
      refreshed = true;
      const ok = await transport.refresh().catch(() => false);
      if (ok) continue;
      throw error;
    }
    if (error.code === "INQUIRY_IN_PROGRESS" && !waited) {
      const wait = error.retryAfter ?? 1;
      if (wait <= INQUIRY_AUTO_WAIT_MAX_S) {
        waited = true;
        await transport.sleep(wait * 1000);
        continue;
      }
    }
    throw error;
  }
}

// ---------------------------------------------------------------------------
// 화면 문구(i18n 키 + 값)
// ---------------------------------------------------------------------------

export interface MessageRef {
  key: string;
  values?: Record<string, string | number>;
}

/// 실패 → 안내 문구. 쓴 글은 지우지 않으니 다음 행동(다시 보내기·다시 로그인·기다리기)을 알려 준다.
export function inquiryErrorMessage(error: unknown): MessageRef {
  if (!(error instanceof InquiryError)) return { key: "inquiry.error.unknown" };
  switch (error.code) {
    case "INQUIRY_INVALID":
      return error.serverMessage
        ? { key: "inquiry.error.invalidReason", values: { reason: error.serverMessage } }
        : { key: "inquiry.error.invalid" };
    case "UNAUTHORIZED":
      return { key: "inquiry.error.unauthorized" };
    case "INQUIRY_IN_PROGRESS":
      return { key: "inquiry.error.inProgress" };
    case "INQUIRY_RATE_LIMITED":
      return {
        key: "inquiry.error.rateLimited",
        values: { minutes: Math.max(1, Math.ceil((error.retryAfter ?? 60) / 60)) },
      };
    case "INQUIRY_SLACK_FAILED":
      return { key: "inquiry.error.slackFailed" };
    case "INQUIRY_NOT_CONFIGURED":
      return { key: "inquiry.error.notConfigured" };
    case "NETWORK":
      return { key: "inquiry.error.network" };
    default:
      return { key: "inquiry.error.unknown" };
  }
}

/// 접수 뒤 안내. 이미지 일부를 못 올렸으면 몇 장인지 알린다.
export function sentMessage(result: InquiryResult): MessageRef {
  return result.attachmentsFailed > 0
    ? { key: "inquiry.sent.partial", values: { count: result.attachmentsFailed } }
    : { key: "inquiry.sent.body" };
}

// ---------------------------------------------------------------------------
// 화면 캡처 결과(capture_webview)
// ---------------------------------------------------------------------------

export type CaptureState =
  | { status: "idle" }
  | { status: "unsupported" }
  | { status: "failed" }
  | { status: "ready"; url: string };

/// capture_webview 오류 문자열 → 상태. macOS 밖이면 캡처 칸을 숨기고, 그 밖 실패는 "담지 못함"으로 알린다.
export function captureStateFromError(error: unknown): CaptureState {
  const text = typeof error === "string" ? error : error instanceof Error ? error.message : "";
  return text.startsWith("CAPTURE_UNSUPPORTED") ? { status: "unsupported" } : { status: "failed" };
}
