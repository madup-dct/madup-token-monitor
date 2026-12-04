// 팀 멤버 시간대(0~23시, KST)별 평균 토큰 — 내 팀 대시보드 멤버 리더보드의 시간대 추이 차트용.
// usage_hourly(시간 버킷, 모델·기기·소스 차원) 를 멤버 × 시간대로 접어 기간 일수로 나눈다.

export interface TeamHourlyRow {
  user_id: string;
  hour_utc: string;
  input_tokens: number;
  output_tokens: number;
  cache_read: number;
  cache_write: number;
}

const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;
const KST_OFFSET_MS = 9 * HOUR_MS;

/// KST 기준 `daysBack` 일 전 자정의 epoch ms. daysBack=0 이면 오늘 00:00 KST.
export function kstPeriodStartMs(nowMs: number, daysBack: number): number {
  const kstMidnight = Math.floor((nowMs + KST_OFFSET_MS) / DAY_MS) * DAY_MS - KST_OFFSET_MS;
  return kstMidnight - daysBack * DAY_MS;
}

/// 기간 [startMs, nowMs] 의 멤버별 시간대 평균 토큰 (24칸, 입력+출력+캐시).
/// 분모는 기간의 달력 일수(오늘 포함) — "그 시간대에 하루 평균 얼마나 쓰는가".
/// 아직 오지 않은 오늘의 시간대도 같은 분모를 써서 기간 간 비교 기준을 고정한다.
export function hourOfDayAverages(
  rows: readonly TeamHourlyRow[],
  startMs: number,
  nowMs: number
): Map<string, number[]> {
  const dayCount = Math.max(1, Math.round((kstPeriodStartMs(nowMs, 0) - startMs) / DAY_MS) + 1);
  const totals = new Map<string, number[]>();
  for (const row of rows) {
    const ts = Date.parse(row.hour_utc);
    if (!Number.isFinite(ts) || ts < startMs || ts > nowMs) continue;
    const hour = new Date(ts + KST_OFFSET_MS).getUTCHours();
    const tokens =
      Number(row.input_tokens) +
      Number(row.output_tokens) +
      Number(row.cache_read) +
      Number(row.cache_write);
    const buckets = totals.get(row.user_id) ?? Array.from({ length: 24 }, () => 0);
    buckets[hour] = (buckets[hour] ?? 0) + tokens;
    totals.set(row.user_id, buckets);
  }
  for (const buckets of totals.values()) {
    for (let hour = 0; hour < 24; hour++) buckets[hour] = (buckets[hour] ?? 0) / dayCount;
  }
  return totals;
}
