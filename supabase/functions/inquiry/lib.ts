/**
 * 문의하기 Edge Function 핵심 로직 (계약: .omc/features/inquiry/API.md)
 *
 * 외부 import 가 없는 순수 TypeScript 라 Deno(Edge Runtime)와 Node(vitest) 양쪽에서 돈다.
 * index.ts 는 Deno 환경 변수·supabase-js 를 여기 Deps 로 연결만 한다.
 *
 * - 사용자 확인: Authorization 의 사용자 토큰을 auth.getUser 로 검증(401). 이름·이메일은 토큰의 사용자에서만 가져온다
 * - 횟수·중복: DB RPC(take_inquiry_slot / finish_inquiry / release_inquiry_slot, 0028)로 사용자별 10분 5건, 같은 requestId 재게시 방지
 * - 슬랙: 본 메시지 → 스레드에 글(rich_text 원문) → 이미지. 글 답글을 슬랙이 거절하면 본 메시지를 지운다
 *   (milot 문의 modum services/auth/inquiry/handler.py 규칙 이식: 제목 줄 이스케이프 + verbatim, link_names=false, unfurl 끔)
 * - 응답·로그에 토큰·본문·이미지를 넣지 않는다
 */

export const MESSAGE_MAX_LENGTH = 2000;
export const IMAGES_MAX = 3;
export const IMAGE_MAX_BYTES = 2 * 1024 * 1024;
export const BODY_MAX_BYTES = 9_000_000;
export const INQUIRY_ID_PREFIX = "TM-";

/** 화면 코드 → 슬랙 표시 이름. 사이드바 메뉴 이름(src/i18n/ko.json nav)과 맞춘다 */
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
  { prefix: "data:image/jpeg;base64,", ext: "jpg", magic: [0xff, 0xd8, 0xff] },
  {
    prefix: "data:image/png;base64,",
    ext: "png",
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

export type ImageExt = "jpg" | "png";
/** ArrayBuffer 기반(SharedArrayBuffer 아님) — fetch body 로 바로 보낼 수 있다 */
export type Bytes = Uint8Array<ArrayBuffer>;

export interface DecodedImage {
  bytes: Bytes;
  ext: ImageExt;
}

export interface InquiryInput {
  requestId: string;
  message: string;
  screen: string;
  appVersion: string;
  images: DecodedImage[];
}

export interface Reporter {
  name: string;
  email: string;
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
  return { bytes, ext: type.ext };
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

// ---------- 슬랙 메시지 ----------

export function escapeMrkdwn(text: string): string {
  return text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

function mrkdwn(text: string) {
  // verbatim: 글자 속 주소·채널 이름·@here 를 슬랙이 스스로 해석하지 않는다
  return { type: "mrkdwn", text, verbatim: true };
}

/** KST "YYYY-MM-DD HH:mm" */
export function formatKst(date: Date): string {
  const kst = new Date(date.getTime() + 9 * 60 * 60 * 1000);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${kst.getUTCFullYear()}-${pad(kst.getUTCMonth() + 1)}-${pad(kst.getUTCDate())} ${pad(kst.getUTCHours())}:${pad(kst.getUTCMinutes())}`;
}

export function inquiryIdOf(id: number | string): string {
  return `${INQUIRY_ID_PREFIX}${id}`;
}

/** 본 메시지(알림 글 + 블록). 사용자 글과 이미지는 이 메시지의 스레드에 단다 */
export function buildHeader(args: {
  inquiryId: string;
  screen: string;
  appVersion: string;
  reporter: Reporter;
  sentAt: Date;
}): { text: string; blocks: unknown[] } {
  const label = SCREEN_LABELS[args.screen] ?? SCREEN_LABELS.other;
  const who = `${args.reporter.name}(${args.reporter.email})`;
  const text = escapeMrkdwn(
    `토큰 모니터 문의 · ${args.inquiryId} · ${label} · v${args.appVersion} · ${who}`
  );
  const blocks = [
    {
      type: "section",
      text: mrkdwn(
        `*토큰 모니터 문의*  ${escapeMrkdwn(args.inquiryId)}\n${escapeMrkdwn(args.reporter.name)} (${escapeMrkdwn(args.reporter.email)})`
      ),
    },
    {
      type: "section",
      fields: [
        mrkdwn(`*화면*\n${escapeMrkdwn(label)}`),
        mrkdwn(`*앱 버전*\nv${escapeMrkdwn(args.appVersion)}`),
        mrkdwn(`*보낸 시각*\n${formatKst(args.sentAt)} KST`),
      ],
    },
  ];
  return { text, blocks };
}

/** 스레드 첫 답글(사용자 글). rich_text 의 text 요소에 원문 그대로 — 줄바꿈이 보이고 멘션·링크로 바뀌지 않는다 */
export function messageBlocks(message: string): unknown[] {
  return [
    {
      type: "rich_text",
      elements: [{ type: "rich_text_section", elements: [{ type: "text", text: message }] }],
    },
  ];
}

// ---------- 슬랙 API ----------

/** 슬랙이 ok=false 로 거절했다. 메시지는 올라가지 않았다 */
export class SlackRejectedError extends Error {
  constructor(
    readonly method: string,
    readonly slackError: string
  ) {
    super(`slack ${method} rejected: ${slackError}`);
  }
}

/** 통신 오류·응답 유실. 올라갔는지 알 수 없다 */
export class SlackNetworkError extends Error {
  constructor(readonly method: string) {
    super(`slack ${method} failed`);
  }
}

export interface SlackApi {
  postMessage(channel: string, text: string, blocks: unknown[], threadTs?: string): Promise<string>;
  deleteMessage(channel: string, ts: string): Promise<void>;
  uploadImage(
    channel: string,
    threadTs: string,
    bytes: Bytes,
    filename: string,
    title: string
  ): Promise<void>;
}

type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

const SLACK_TIMEOUT_MS = 10_000;
const SLACK_UPLOAD_TIMEOUT_MS = 30_000;

export function createSlackApi(
  token: string,
  apiBase: string,
  fetchImpl: FetchLike = fetch
): SlackApi {
  const base = apiBase.replace(/\/+$/, "");

  async function call(
    method: string,
    init: { json?: unknown; form?: Record<string, string> }
  ): Promise<Record<string, unknown>> {
    let body: Record<string, unknown>;
    try {
      const res = await fetchImpl(`${base}/${method}`, {
        method: "POST",
        headers: init.json
          ? { Authorization: `Bearer ${token}`, "Content-Type": "application/json; charset=utf-8" }
          : {
              Authorization: `Bearer ${token}`,
              "Content-Type": "application/x-www-form-urlencoded",
            },
        body: init.json
          ? JSON.stringify(init.json)
          : new URLSearchParams(init.form ?? {}).toString(),
        signal: AbortSignal.timeout(SLACK_TIMEOUT_MS),
      });
      body = (await res.json()) as Record<string, unknown>;
    } catch {
      throw new SlackNetworkError(method);
    }
    if (body.ok !== true)
      throw new SlackRejectedError(method, typeof body.error === "string" ? body.error : "unknown");
    return body;
  }

  return {
    async postMessage(channel, text, blocks, threadTs) {
      const payload: Record<string, unknown> = {
        channel,
        text,
        blocks,
        // 사용자 글의 @channel·@here 와 링크가 해석되거나 미리보기로 펼쳐지지 않게 한다
        link_names: false,
        unfurl_links: false,
        unfurl_media: false,
      };
      if (threadTs) payload.thread_ts = threadTs;
      const res = await call("chat.postMessage", { json: payload });
      if (typeof res.ts !== "string") throw new SlackNetworkError("chat.postMessage");
      return res.ts;
    },
    async deleteMessage(channel, ts) {
      await call("chat.delete", { json: { channel, ts } });
    },
    async uploadImage(channel, threadTs, bytes, filename, title) {
      const ticket = await call("files.getUploadURLExternal", {
        form: { filename, length: String(bytes.length) },
      });
      const uploadUrl = ticket.upload_url;
      const fileId = ticket.file_id;
      if (typeof uploadUrl !== "string" || typeof fileId !== "string")
        throw new SlackNetworkError("files.getUploadURLExternal");
      try {
        // 받은 주소는 미리 서명된 일회용이라 토큰을 싣지 않는다
        const res = await fetchImpl(uploadUrl, {
          method: "POST",
          headers: { "Content-Type": "application/octet-stream" },
          body: bytes,
          signal: AbortSignal.timeout(SLACK_UPLOAD_TIMEOUT_MS),
        });
        if (!res.ok) throw new Error(String(res.status));
      } catch {
        throw new SlackNetworkError("file upload");
      }
      await call("files.completeUploadExternal", {
        form: {
          files: JSON.stringify([{ id: fileId, title }]),
          channel_id: channel,
          thread_ts: threadTs,
        },
      });
    },
  };
}

// ---------- 횟수·중복 저장소(RPC) ----------

export type TakeResult =
  | { outcome: "ok"; id: number }
  | { outcome: "duplicate"; id: number; attachments_attached: number; attachments_failed: number }
  | { outcome: "in_progress"; id?: number; retry_after: number }
  | { outcome: "rate_limited"; retry_after: number };

export interface SlotStore {
  take(requestId: string): Promise<TakeResult>;
  finish(id: number, slackTs: string, attached: number, failed: number): Promise<boolean>;
  release(id: number): Promise<boolean>;
}

// ---------- 요청 처리 ----------

export interface Deps {
  /** 토큰의 사용자. 무효·만료면 null */
  getUser(token: string): Promise<{ id: string; reporter: Reporter } | null>;
  /** 사용자 토큰으로 RPC 를 부르는 저장소 */
  store(token: string): SlotStore;
  /** 시크릿이 없으면 null → 503 */
  slack: SlackApi | null;
  channel: string | null;
  now(): Date;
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
const SLACK_FAILED = () =>
  new InquiryError(
    502,
    "INQUIRY_SLACK_FAILED",
    "문의를 보내지 못했습니다. 잠시 뒤 다시 시도해 주세요"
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
    return errorResponse(
      new InquiryError(
        500,
        "INQUIRY_INTERNAL",
        "문의를 접수하지 못했습니다. 잠시 뒤 다시 시도해 주세요"
      )
    );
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
  if (!deps.slack || !deps.channel) {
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
        {
          retryAfter: Math.max(1, Math.ceil(taken.retry_after)),
        }
      );
    case "rate_limited":
      throw new InquiryError(
        429,
        "INQUIRY_RATE_LIMITED",
        "문의를 너무 자주 보냈습니다. 잠시 뒤 다시 보내 주세요",
        {
          retryAfter: Math.max(1, Math.ceil(taken.retry_after)),
        }
      );
  }

  const slotId = taken.id;
  let posted = false;
  try {
    const result = await post(
      deps.slack,
      deps.channel,
      input,
      user,
      inquiryIdOf(slotId),
      deps.now()
    );
    posted = true;
    const saved = await store
      .finish(slotId, result.ts, result.attached, result.failed)
      .catch(() => false);
    if (!saved)
      deps.log("inquiry_finish_not_saved", { user_id: user.id, inquiry_id: inquiryIdOf(slotId) });
    deps.log("inquiry_posted", {
      user_id: user.id,
      inquiry_id: inquiryIdOf(slotId),
      screen: input.screen,
      length: input.message.length,
      images: `${result.attached}/${input.images.length}`,
    });
    return json(200, {
      accepted: true,
      inquiryId: inquiryIdOf(slotId),
      attachmentsAttached: result.attached,
      attachmentsFailed: result.failed,
      duplicate: false,
    });
  } finally {
    // 게시 전·중 어디서 실패해도 잡은 칸을 돌려준다(같은 requestId 로 다시 보낼 수 있게)
    if (!posted) await store.release(slotId).catch(() => false);
  }
}

async function post(
  slack: SlackApi,
  channel: string,
  input: InquiryInput,
  user: { id: string; reporter: Reporter },
  inquiryId: string,
  sentAt: Date
): Promise<{ ts: string; attached: number; failed: number }> {
  const header = buildHeader({
    inquiryId,
    screen: input.screen,
    appVersion: input.appVersion,
    reporter: user.reporter,
    sentAt,
  });
  let ts: string;
  try {
    ts = await slack.postMessage(channel, header.text, header.blocks);
  } catch (e) {
    logSlack(e);
    throw SLACK_FAILED();
  }
  try {
    await slack.postMessage(channel, escapeMrkdwn(input.message), messageBlocks(input.message), ts);
  } catch (e) {
    logSlack(e);
    // 슬랙이 거절했으면 머리만 남은 메시지를 지운다. 통신 오류는 글이 올라갔을 수 있어 남긴다(milot 과 같음)
    if (e instanceof SlackRejectedError)
      await slack.deleteMessage(channel, ts).catch(() => undefined);
    throw SLACK_FAILED();
  }
  let attached = 0;
  for (const [i, image] of input.images.entries()) {
    try {
      await slack.uploadImage(
        channel,
        ts,
        image.bytes,
        `${inquiryId}-${i + 1}.${image.ext}`,
        `이미지 ${i + 1}`
      );
      attached += 1;
    } catch (e) {
      logSlack(e);
    }
  }
  return { ts, attached, failed: input.images.length - attached };
}

function logSlack(e: unknown): void {
  // 슬랙 오류 코드만 남긴다(토큰·본문 없음)
  if (e instanceof SlackRejectedError)
    console.warn(`[inquiry] slack ${e.method} rejected: ${e.slackError}`);
  else if (e instanceof SlackNetworkError)
    console.warn(`[inquiry] slack ${e.method} network error`);
  else console.warn("[inquiry] slack call failed");
}
