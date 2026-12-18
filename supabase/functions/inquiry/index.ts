// 문의하기 Edge Function 진입점 (계약: docs/SUPABASE_SETUP.md 10절)
// Deno 환경 변수와 supabase-js 를 lib.ts 의 Deps 로 연결만 한다. 로직·검증은 lib.ts(vitest 로 테스트).
//
// Supabase 가 자동으로 넣는 값만 쓴다(따로 설정할 시크릿 없음):
//   SUPABASE_URL, SUPABASE_ANON_KEY — 사용자 토큰으로 RPC(take/finish/release_inquiry_slot) 호출
//   SUPABASE_SECRET_KEYS 또는 SUPABASE_SERVICE_ROLE_KEY — 비공개 버킷 inquiry-images 업로드·정리에만 쓴다.
//     없으면 503 INQUIRY_NOT_CONFIGURED

import { createClient } from "npm:@supabase/supabase-js@2.105.3";
import { pickServiceKey } from "../_shared/service_key.ts";
import {
  IMAGE_BUCKET,
  handleRequest,
  type Deps,
  type ImageStore,
  type SlotStore,
  type TakeResult,
} from "./lib.ts";

const SUPABASE_URL = Deno.env.get("SUPABASE_URL") ?? "";
const SUPABASE_ANON_KEY = Deno.env.get("SUPABASE_ANON_KEY") ?? "";
const SERVICE_KEY = pickServiceKey(
  Deno.env.get("SUPABASE_SECRET_KEYS"),
  Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")
);

const AUTH_OPTIONS = {
  auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
};

function userClient(token: string) {
  return createClient(SUPABASE_URL, SUPABASE_ANON_KEY, {
    ...AUTH_OPTIONS,
    global: { headers: { Authorization: `Bearer ${token}` } },
  });
}

function rpcStore(token: string): SlotStore {
  const client = userClient(token);
  async function rpc<T>(fn: string, args: Record<string, unknown>): Promise<T> {
    const { data, error } = await client.rpc(fn, args);
    // 오류 코드만 남긴다(토큰·인자 없음)
    if (error) throw new Error(`rpc ${fn} failed: ${error.code ?? "unknown"}`);
    return data as T;
  }
  return {
    take: (requestId) => rpc<TakeResult>("take_inquiry_slot", { p_request_id: requestId }),
    finish: (id, input) =>
      rpc<boolean>("finish_inquiry", {
        p_id: id,
        p_message: input.message,
        p_screen: input.screen,
        p_app_version: input.appVersion,
        p_image_paths: input.imagePaths,
        p_failed: input.failed,
      }),
    release: (id) => rpc<boolean>("release_inquiry_slot", { p_id: id }),
  };
}

function imageStore(serviceKey: string): ImageStore {
  const bucket = createClient(SUPABASE_URL, serviceKey, AUTH_OPTIONS).storage.from(IMAGE_BUCKET);
  return {
    async upload(path, bytes, contentType) {
      const { error } = await bucket.upload(path, bytes, { contentType, upsert: true });
      if (error) throw new Error("storage upload failed");
    },
    async remove(paths) {
      const { error } = await bucket.remove(paths);
      if (error) throw new Error("storage remove failed");
    },
  };
}

async function getUser(token: string): Promise<{ id: string } | null> {
  const { data, error } = await userClient(token).auth.getUser(token);
  if (error || !data.user) return null;
  return { id: data.user.id };
}

const deps: Deps = {
  getUser,
  store: rpcStore,
  images: SERVICE_KEY ? imageStore(SERVICE_KEY) : null,
  log: (event, fields) => console.log(JSON.stringify({ event, ...fields })),
};

Deno.serve((req) => handleRequest(req, deps));
