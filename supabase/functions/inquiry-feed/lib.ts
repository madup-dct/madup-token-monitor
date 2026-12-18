/**
 * 문의 피드 Edge Function 핵심 로직 — 서아(읽기)·지희(쓰기)가 쓰는 범위 키 전용 API
 * (계약: docs/SUPABASE_SETUP.md 11절, .omc/features/inquiry-store/PLAN.md)
 *
 * 외부 import 가 없는 순수 TypeScript 라 Deno(Edge Runtime)와 Node(vitest) 양쪽에서 돈다.
 * index.ts 가 service 키 supabase-js 를 FeedStore·FeedImages 로 연결한다. service 키는 함수 밖으로 나가지 않는다.
 *
 * - 인증: 헤더 `x-feed-key` 의 SHA-256 을 시크릿 INQUIRY_FEED_{READ,WRITE}_KEY_SHA256 과 상수 시간 비교.
 *   읽기 키: head·list·image / 쓰기 키: 읽기 동작 + set_status·purge. 사용자 JWT 는 받지 않는다.
 * - 응답에 이름·이메일·user_id 를 넣지 않는다. 응답·로그에 키를 넣지 않고, 로그에 본문을 넣지 않는다.
 */

import { candidateImagePaths } from "../_shared/inquiry_images.ts";

export const KEY_HEADER = "x-feed-key";
export const KEY_MAX_LENGTH = 256;
export const BODY_MAX_BYTES = 4096;
export const LIST_DEFAULT = 20;
export const LIST_MAX = 50;
export const SIGNED_URL_TTL_S = 60;
export const PURGE_BATCH = 50;
export const SIGNED_PATH_PREFIX = "/storage/v1/object/sign/";

export const FEED_STATUSES = ["new", "triaged", "assigned", "done", "held"] as const;
export type FeedStatus = (typeof FEED_STATUSES)[number];

/** 허용 전이(PLAN 조정 6). done 은 끝 상태 */
export const TRANSITIONS: Readonly<Record<FeedStatus, readonly FeedStatus[]>> = {
  new: ["triaged", "held"],
  triaged: ["assigned", "held", "done"],
  assigned: ["done", "held"],
  held: ["triaged"],
  done: [],
};

const READ_ACTIONS = ["head", "list", "image"] as const;
const WRITE_ACTIONS = ["set_status", "purge"] as const;
type Action = (typeof READ_ACTIONS)[number] | (typeof WRITE_ACTIONS)[number];
export type Role = "read" | "write";

const HEX64_RE = /^[0-9a-f]{64}$/;

export interface FeedRow {
  id: number;
  created_at: string;
  status: string;
  screen: string | null;
  app_version: string | null;
  message: string | null;
  image_paths: string[] | null;
  attachments_failed: number;
}

/** service 키로 읽고 쓰는 저장소(index.ts). pending 행은 내보내지 않는다 */
export interface FeedStore {
  /** pending 을 뺀 가장 큰 id */
  latestId(): Promise<number | null>;
  list(status: FeedStatus, afterId: number, limit: number): Promise<FeedRow[]>;
  get(id: number): Promise<FeedRow | null>;
  /** id·from 이 맞을 때만 바꾼다(조건부 update 한 문장). 바꿨으면 true */
  setStatus(id: number, from: FeedStatus, to: FeedStatus, nowIso: string): Promise<boolean>;
  purgeCandidates(limit: number): Promise<number[]>;
  purgeRows(ids: number[]): Promise<number[]>;
}

export interface FeedImages {
  /** 서명 URL 의 경로+쿼리(`/storage/v1/object/sign/...?token=`) — 호스트는 부르는 쪽이 피드 주소로 붙인다 */
  signedPath(path: string, ttlSeconds: number): Promise<string>;
  remove(paths: string[]): Promise<void>;
}

export interface FeedDeps {
  readKeyHash: string | null;
  writeKeyHash: string | null;
  store: FeedStore | null;
  images: FeedImages | null;
  now(): Date;
  log(event: string, fields: Record<string, unknown>): void;
}

export class FeedError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    readonly extra: Record<string, unknown> = {}
  ) {
    super(message);
  }
}

const invalid = (message: string, field: string) =>
  new FeedError(400, "FEED_INVALID", message, { field });

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" },
  });
}

function errorResponse(e: FeedError): Response {
  return json(e.status, { code: e.code, message: e.message, ...e.extra });
}

// ---------- 키 ----------

export async function sha256Hex(text: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, "0")).join("");
}

/** 길이가 같은 두 문자열을 끝까지 비교한다(앞에서 달라도 일찍 멈추지 않음) */
export function timingSafeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

/** 시크릿 값 정리: 소문자 64자리 hex 만 인정, 아니면 없는 것으로 본다 */
export function normalizeKeyHash(value: string | null | undefined): string | null {
  const v = (value ?? "").trim().toLowerCase();
  return HEX64_RE.test(v) ? v : null;
}

async function authenticate(req: Request, deps: FeedDeps): Promise<Role> {
  const readHash = normalizeKeyHash(deps.readKeyHash);
  const writeHash = normalizeKeyHash(deps.writeKeyHash);
  if (!readHash && !writeHash) {
    throw new FeedError(503, "FEED_NOT_CONFIGURED", "피드 키가 설정되지 않았습니다");
  }
  const key = req.headers.get(KEY_HEADER) ?? "";
  if (!key || key.length > KEY_MAX_LENGTH) throw unauthorized();
  const hash = await sha256Hex(key);
  // 두 비교를 모두 한다(어느 키인지에 따라 걸리는 시간이 달라지지 않게)
  const isWrite = writeHash !== null && timingSafeEqual(hash, writeHash);
  const isRead = readHash !== null && timingSafeEqual(hash, readHash);
  if (isWrite) return "write";
  if (isRead) return "read";
  throw unauthorized();
}

const unauthorized = () => new FeedError(401, "FEED_UNAUTHORIZED", "피드 키가 올바르지 않습니다");

// ---------- 입력 ----------

async function readBody(req: Request): Promise<Record<string, unknown>> {
  const declared = Number(req.headers.get("content-length") ?? "0");
  if (declared > BODY_MAX_BYTES) throw invalid("요청이 너무 큽니다", "body");
  const text = await req.text();
  if (text.length > BODY_MAX_BYTES) throw invalid("요청이 너무 큽니다", "body");
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw invalid("요청 형식이 올바르지 않습니다", "body");
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed))
    throw invalid("요청 형식이 올바르지 않습니다", "body");
  return parsed as Record<string, unknown>;
}

function intField(
  body: Record<string, unknown>,
  field: string,
  opts: { min: number; max?: number; fallback?: number }
): number {
  const v = body[field];
  if (v === undefined || v === null) {
    if (opts.fallback !== undefined) return opts.fallback;
    throw invalid(`${field} 가 필요합니다`, field);
  }
  if (typeof v !== "number" || !Number.isSafeInteger(v) || v < opts.min)
    throw invalid(`${field} 값이 올바르지 않습니다`, field);
  if (opts.max !== undefined && v > opts.max) throw invalid(`${field} 값이 너무 큽니다`, field);
  return v;
}

function statusField(body: Record<string, unknown>, field: string, fallback?: FeedStatus): FeedStatus {
  const v = body[field] ?? fallback;
  if (typeof v !== "string" || !(FEED_STATUSES as readonly string[]).includes(v))
    throw invalid(`${field} 는 ${FEED_STATUSES.join("/")} 중 하나여야 합니다`, field);
  return v as FeedStatus;
}

/** 내보낼 모양. 이름·이메일·user_id·request_id 는 애초에 조회하지 않는다 */
export function toItem(row: FeedRow) {
  return {
    inquiry_id: `TM-${row.id}`,
    id: row.id,
    created_at: row.created_at,
    status: row.status,
    screen: row.screen,
    app_version: row.app_version,
    message: row.message,
    image_count: (row.image_paths ?? []).length,
    images_failed: row.attachments_failed,
  };
}

// ---------- 처리 ----------

export async function handleFeed(req: Request, deps: FeedDeps): Promise<Response> {
  if (req.method !== "POST") {
    return errorResponse(new FeedError(405, "METHOD_NOT_ALLOWED", "POST 만 받습니다"));
  }
  let action: Action | "unknown" = "unknown";
  let role: Role | "none" = "none";
  try {
    role = await authenticate(req, deps);
    const body = await readBody(req);
    const raw = body.action;
    if (
      typeof raw !== "string" ||
      ![...READ_ACTIONS, ...WRITE_ACTIONS].includes(raw as Action)
    ) {
      throw invalid("action 이 올바르지 않습니다", "action");
    }
    action = raw as Action;
    if ((WRITE_ACTIONS as readonly string[]).includes(action) && role !== "write") {
      throw new FeedError(403, "FEED_FORBIDDEN", "이 키로는 할 수 없는 동작입니다");
    }
    if (!deps.store || !deps.images) {
      throw new FeedError(503, "FEED_NOT_CONFIGURED", "서버 키가 설정되지 않았습니다");
    }
    const result = await dispatch(action, body, deps.store, deps.images, deps);
    deps.log("inquiry_feed", { action, role, ...result.logFields });
    return json(200, result.body);
  } catch (e) {
    const err =
      e instanceof FeedError
        ? e
        : new FeedError(500, "FEED_INTERNAL", "처리하지 못했습니다. 잠시 뒤 다시 시도해 주세요");
    deps.log("inquiry_feed_error", {
      action,
      role,
      status: err.status,
      code: err.code,
      ...(e instanceof FeedError ? {} : { error: e instanceof Error ? e.name : "unknown" }),
    });
    return errorResponse(err);
  }
}

type Result = { body: unknown; logFields: Record<string, unknown> };

async function dispatch(
  action: Action,
  body: Record<string, unknown>,
  store: FeedStore,
  images: FeedImages,
  deps: FeedDeps
): Promise<Result> {
  switch (action) {
    case "head": {
      const latest = await store.latestId();
      return { body: { latest_id: latest }, logFields: {} };
    }
    case "list": {
      const status = statusField(body, "status", "new");
      const afterId = intField(body, "after_id", { min: 0, fallback: 0 });
      const requested = intField(body, "limit", { min: 1, fallback: LIST_DEFAULT });
      const limit = Math.min(requested, LIST_MAX);
      const rows = await store.list(status, afterId, limit);
      const items = rows.slice(0, limit).map(toItem);
      const nextAfterId = items.length === limit ? items[items.length - 1].id : null;
      return { body: { items, next_after_id: nextAfterId }, logFields: { count: items.length } };
    }
    case "image": {
      const id = intField(body, "id", { min: 1 });
      const n = intField(body, "n", { min: 1, max: 3 });
      const row = await store.get(id);
      const path = row?.image_paths?.[n - 1];
      if (!path) throw new FeedError(404, "FEED_NOT_FOUND", "이미지가 없습니다");
      const signed = await images.signedPath(path, SIGNED_URL_TTL_S);
      if (!signed.startsWith(SIGNED_PATH_PREFIX)) throw new Error("unexpected signed path");
      const ext = path.endsWith(".png") ? "png" : "jpg";
      return {
        body: { path: signed, ext, expires_in: SIGNED_URL_TTL_S },
        logFields: { id },
      };
    }
    case "set_status": {
      const id = intField(body, "id", { min: 1 });
      const from = statusField(body, "from");
      const to = statusField(body, "to");
      if (!TRANSITIONS[from].includes(to)) {
        throw new FeedError(409, "FEED_TRANSITION_NOT_ALLOWED", `${from} → ${to} 는 허용되지 않습니다`, {
          allowed: TRANSITIONS[from],
        });
      }
      const changed = await store.setStatus(id, from, to, deps.now().toISOString());
      if (!changed) {
        const row = await store.get(id);
        if (!row) throw new FeedError(404, "FEED_NOT_FOUND", "문의가 없습니다");
        throw new FeedError(409, "FEED_STATUS_CONFLICT", "현재 상태가 from 과 다릅니다", {
          current: row.status,
        });
      }
      return { body: { id, inquiry_id: `TM-${id}`, from, to }, logFields: { id, from, to } };
    }
    case "purge": {
      const ids = (await store.purgeCandidates(PURGE_BATCH)).slice(0, PURGE_BATCH);
      if (ids.length === 0) return { body: { purged: 0, more: false }, logFields: { count: 0 } };
      // 이미지를 먼저 지운다. 실패하면 행을 남겨 다음 회차에 다시 시도한다(고아 파일 방지)
      await images.remove(ids.flatMap(candidateImagePaths));
      const deleted = await store.purgeRows(ids);
      return {
        body: { purged: deleted.length, more: ids.length === PURGE_BATCH },
        logFields: { count: deleted.length },
      };
    }
  }
}
