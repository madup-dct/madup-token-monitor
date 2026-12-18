/**
 * Edge Function 안에서 쓸 서버 키 고르기 (import 없음 — Deno·vitest 공용)
 *
 * Supabase 가 함수에 자동으로 넣는 값(docs: supabase.com/docs/guides/functions/secrets "Reference"):
 *   SUPABASE_SECRET_KEYS      — 신형 secret 키 JSON 사전(예: {"default":"sb_secret_..."})
 *   SUPABASE_SERVICE_ROLE_KEY — 구형 service_role JWT
 * 신형을 먼저 쓰고, 없거나 깨져 있으면 구형을 쓴다. 둘 다 없으면 null(호출한 함수가 503).
 * 이 키는 RLS 를 우회하므로 함수 밖(응답·로그)으로 내보내지 않는다.
 */
export function pickServiceKey(
  secretKeysJson: string | undefined | null,
  legacyServiceRoleKey: string | undefined | null
): string | null {
  if (secretKeysJson) {
    try {
      const parsed: unknown = JSON.parse(secretKeysJson);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        const dict = parsed as Record<string, unknown>;
        const preferred = dict.default;
        if (typeof preferred === "string" && preferred) return preferred;
        const first = Object.values(dict).find((v): v is string => typeof v === "string" && v !== "");
        if (first) return first;
      }
    } catch {
      // 깨진 값이면 구형 키로 넘어간다
    }
  }
  return legacyServiceRoleKey ? legacyServiceRoleKey : null;
}
