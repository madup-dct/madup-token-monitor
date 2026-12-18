// 문의하기 Edge Function 진입점 (계약: .omc/features/inquiry/API.md)
// Deno 환경 변수와 supabase-js 를 lib.ts 의 Deps 로 연결만 한다. 로직·검증은 lib.ts(vitest 로 테스트).
//
// 시크릿(정하늘이 배포 때 `supabase secrets set` 으로 설정, 코드·앱에 넣지 않음):
//   SLACK_BOT_TOKEN, SLACK_INQUIRY_CHANNEL_ID — 없으면 503 INQUIRY_NOT_CONFIGURED
//   SLACK_API_BASE — 테스트용 슬랙 모의 서버. 운영에서는 두지 않는다
// SUPABASE_URL, SUPABASE_ANON_KEY 는 Supabase 가 자동으로 넣는다.

import { createClient } from "npm:@supabase/supabase-js@2.105.3";
import {
  createSlackApi,
  handleRequest,
  type Deps,
  type Reporter,
  type SlotStore,
  type TakeResult,
} from "./lib.ts";

const SUPABASE_URL = Deno.env.get("SUPABASE_URL") ?? "";
const SUPABASE_ANON_KEY = Deno.env.get("SUPABASE_ANON_KEY") ?? "";
const SLACK_BOT_TOKEN = Deno.env.get("SLACK_BOT_TOKEN") ?? "";
const SLACK_INQUIRY_CHANNEL_ID = Deno.env.get("SLACK_INQUIRY_CHANNEL_ID") ?? "";
const SLACK_API_BASE = Deno.env.get("SLACK_API_BASE") || "https://slack.com/api";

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
    finish: (id, slackTs, attached, failed) =>
      rpc<boolean>("finish_inquiry", {
        p_id: id,
        p_slack_ts: slackTs,
        p_attached: attached,
        p_failed: failed,
      }),
    release: (id) => rpc<boolean>("release_inquiry_slot", { p_id: id }),
  };
}

async function getUser(token: string): Promise<{ id: string; reporter: Reporter } | null> {
  const { data, error } = await userClient(token).auth.getUser(token);
  if (error || !data.user) return null;
  const user = data.user;
  const meta = (user.user_metadata ?? {}) as Record<string, unknown>;
  const email = user.email ?? "";
  const name =
    [meta.full_name, meta.name].find(
      (v): v is string => typeof v === "string" && v.trim() !== ""
    ) ?? email;
  return { id: user.id, reporter: { name: name.trim(), email } };
}

const deps: Deps = {
  getUser,
  store: rpcStore,
  slack: SLACK_BOT_TOKEN ? createSlackApi(SLACK_BOT_TOKEN, SLACK_API_BASE) : null,
  channel: SLACK_INQUIRY_CHANNEL_ID || null,
  now: () => new Date(),
  log: (event, fields) => console.log(JSON.stringify({ event, ...fields })),
};

Deno.serve((req) => handleRequest(req, deps));
