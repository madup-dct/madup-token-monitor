// 문의 피드 Edge Function 진입점 (계약: docs/SUPABASE_SETUP.md 11절)
// service 키 supabase-js 를 lib.ts 의 FeedStore·FeedImages 로 연결만 한다. 로직·검증은 lib.ts(vitest 로 테스트).
//
// 시크릿(정하늘이 활성화 때 `supabase secrets set` 으로 설정. 키 원문이 아니라 SHA-256 hex 만 둔다):
//   INQUIRY_FEED_READ_KEY_SHA256  — 서아 읽기 키(head·list·image)
//   INQUIRY_FEED_WRITE_KEY_SHA256 — 지희 쓰기 키(읽기 + set_status·purge)
//   둘 다 없으면 모든 요청이 503 FEED_NOT_CONFIGURED
// 자동 주입: SUPABASE_URL, SUPABASE_SECRET_KEYS 또는 SUPABASE_SERVICE_ROLE_KEY(없으면 503)
// config.toml 의 [functions.inquiry-feed] verify_jwt = false — 사용자 JWT 가 아니라 피드 키로만 들어온다.

import { createClient } from "npm:@supabase/supabase-js@2.105.3";
import { IMAGE_BUCKET } from "../_shared/inquiry_images.ts";
import { pickServiceKey } from "../_shared/service_key.ts";
import { handleFeed, type FeedDeps, type FeedImages, type FeedRow, type FeedStore } from "./lib.ts";

const SUPABASE_URL = Deno.env.get("SUPABASE_URL") ?? "";
const SERVICE_KEY = pickServiceKey(
  Deno.env.get("SUPABASE_SECRET_KEYS"),
  Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")
);

// 내보낼 칸만 조회한다(user_id·request_id 는 읽지 않는다)
const COLUMNS = "id, created_at, status, screen, app_version, message, image_paths, attachments_failed";

function backend(serviceKey: string): { store: FeedStore; images: FeedImages } {
  const client = createClient(SUPABASE_URL, serviceKey, {
    auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
  });
  const fail = (what: string, code?: string) => new Error(`${what} failed: ${code ?? "unknown"}`);

  const store: FeedStore = {
    async latestId() {
      const { data, error } = await client
        .from("inquiry_log")
        .select("id")
        .neq("status", "pending")
        .order("id", { ascending: false })
        .limit(1);
      if (error) throw fail("latest", error.code);
      return data.length ? Number(data[0].id) : null;
    },
    async list(status, afterId, limit) {
      const { data, error } = await client
        .from("inquiry_log")
        .select(COLUMNS)
        .eq("status", status)
        .gt("id", afterId)
        .order("id", { ascending: true })
        .limit(limit);
      if (error) throw fail("list", error.code);
      return data as FeedRow[];
    },
    async get(id) {
      const { data, error } = await client
        .from("inquiry_log")
        .select(COLUMNS)
        .eq("id", id)
        .neq("status", "pending")
        .maybeSingle();
      if (error) throw fail("get", error.code);
      return (data as FeedRow | null) ?? null;
    },
    async setStatus(id, from, to, nowIso) {
      const { data, error } = await client
        .from("inquiry_log")
        .update({ status: to, updated_at: nowIso })
        .eq("id", id)
        .eq("status", from)
        .select("id");
      if (error) throw fail("set_status", error.code);
      return data.length === 1;
    },
    async purgeCandidates(limit) {
      const { data, error } = await client.rpc("inquiry_purge_candidates", { p_limit: limit });
      if (error) throw fail("purge_candidates", error.code);
      return (data as Array<number | string>).map(Number);
    },
    async purgeRows(ids) {
      const { data, error } = await client.rpc("purge_inquiry_rows", { p_ids: ids });
      if (error) throw fail("purge_rows", error.code);
      return (data as Array<number | string>).map(Number);
    },
  };

  const bucket = client.storage.from(IMAGE_BUCKET);
  const images: FeedImages = {
    async signedPath(path, ttlSeconds) {
      const { data, error } = await bucket.createSignedUrl(path, ttlSeconds);
      if (error || !data?.signedUrl) throw new Error("storage sign failed");
      // 함수 안의 SUPABASE_URL 호스트(로컬은 내부 주소)는 버리고 경로+쿼리만 돌려준다
      const url = new URL(data.signedUrl);
      return url.pathname + url.search;
    },
    async remove(paths) {
      const { error } = await bucket.remove(paths);
      if (error) throw new Error("storage remove failed");
    },
  };

  return { store, images };
}

const wired = SERVICE_KEY ? backend(SERVICE_KEY) : null;

const deps: FeedDeps = {
  readKeyHash: Deno.env.get("INQUIRY_FEED_READ_KEY_SHA256") ?? null,
  writeKeyHash: Deno.env.get("INQUIRY_FEED_WRITE_KEY_SHA256") ?? null,
  store: wired?.store ?? null,
  images: wired?.images ?? null,
  now: () => new Date(),
  log: (event, fields) => console.log(JSON.stringify({ event, ...fields })),
};

Deno.serve((req) => handleFeed(req, deps));
