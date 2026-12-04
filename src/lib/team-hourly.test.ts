import { describe, expect, it } from "vitest";
import { hourOfDayAverages, kstPeriodStartMs, type TeamHourlyRow } from "@/lib/team-hourly";

function row(userId: string, hourUtc: string, tokens: number): TeamHourlyRow {
  return {
    user_id: userId,
    hour_utc: hourUtc,
    input_tokens: tokens,
    output_tokens: 0,
    cache_read: 0,
    cache_write: 0,
  };
}

describe("kstPeriodStartMs", () => {
  it("KST 자정 기준으로 기간 시작을 계산한다 (UTC 날짜와 달라도)", () => {
    // 2026-12-04 01:30 KST = 2026-12-03 16:30 UTC
    const nowMs = Date.parse("2026-12-03T16:30:00Z");
    expect(new Date(kstPeriodStartMs(nowMs, 0)).toISOString()).toBe("2026-12-03T15:00:00.000Z");
    expect(new Date(kstPeriodStartMs(nowMs, 3)).toISOString()).toBe("2026-11-30T15:00:00.000Z");
  });
});

describe("hourOfDayAverages", () => {
  const nowMs = Date.parse("2026-12-04T06:00:00Z"); // 15:00 KST

  it("멤버별로 KST 시간대에 모아 기간 일수로 나눈다", () => {
    const startMs = kstPeriodStartMs(nowMs, 1); // 어제+오늘 = 2일
    const result = hourOfDayAverages(
      [
        row("a", "2026-12-03T01:00:00Z", 100), // 어제 10시 KST
        row("a", "2026-12-04T01:00:00Z", 300), // 오늘 10시 KST
        row("a", "2026-12-04T01:00:00Z", 200), // 같은 시간 다른 모델/기기 행
        row("b", "2026-12-03T15:00:00Z", 50), // 오늘 00시 KST
      ],
      startMs,
      nowMs
    );
    expect(result.get("a")?.[10]).toBe(300);
    expect(result.get("a")?.[9]).toBe(0);
    expect(result.get("b")?.[0]).toBe(25);
    expect(result.get("a")).toHaveLength(24);
  });

  it("기간 밖 행은 제외하고 캐시 토큰을 포함한다", () => {
    const startMs = kstPeriodStartMs(nowMs, 0);
    const result = hourOfDayAverages(
      [
        row("a", "2026-12-03T14:00:00Z", 999), // 어제 23시 KST → 제외
        {
          ...row("a", "2026-12-04T02:00:00Z", 10),
          output_tokens: 5,
          cache_read: 20,
          cache_write: 1,
        },
      ],
      startMs,
      nowMs
    );
    expect(result.get("a")?.[23]).toBe(0);
    expect(result.get("a")?.[11]).toBe(36);
  });
});
