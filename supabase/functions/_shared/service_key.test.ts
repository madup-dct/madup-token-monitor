import { describe, expect, it } from "vitest";
import { pickServiceKey } from "./service_key.ts";

describe("pickServiceKey", () => {
  it("신형 SUPABASE_SECRET_KEYS 의 default 를 먼저 쓴다", () => {
    expect(pickServiceKey('{"default":"new-key","other":"x"}', "legacy")).toBe("new-key");
  });

  it("default 가 없으면 사전의 첫 문자열 값", () => {
    expect(pickServiceKey('{"ops":"ops-key"}', "legacy")).toBe("ops-key");
  });

  it("신형이 없거나 깨졌거나 비었으면 구형 service_role 키", () => {
    expect(pickServiceKey(undefined, "legacy")).toBe("legacy");
    expect(pickServiceKey("not json", "legacy")).toBe("legacy");
    expect(pickServiceKey('["a"]', "legacy")).toBe("legacy");
    expect(pickServiceKey('{"default":""}', "legacy")).toBe("legacy");
  });

  it("둘 다 없으면 null", () => {
    expect(pickServiceKey(undefined, undefined)).toBeNull();
    expect(pickServiceKey("", "")).toBeNull();
  });
});
