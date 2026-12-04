import type { PeriodRow } from "@/components/dashboard/PeriodChartCard";
import type { PeriodUsageTotal } from "@/components/dashboard/UsageSourceCarousel";
import type { UserDailyAggregate, UserHourlyAggregate } from "@/lib/user-dashboard-data";
import { matchesUsageScope, USAGE_SCOPE_OPTIONS, type UsageScope } from "@/lib/usage-sources";
import { pctDiff, priorDaysAverage } from "@/lib/usage-math";

export type UserUsageGranularity = "hourly" | "daily" | "weekly";
export type UserUsageDailyRange = 7 | 30 | 90;
/// 모델별 토큰 카드 캐러셀 면 — 내 대시보드(MODEL_RANGES)와 같은 의미 (1d=오늘 자정부터).
export type UserModelRange = "1d" | "7d" | "30d";

export interface UserDashboardUsageInput {
  daily: readonly UserDailyAggregate[];
  hourly: readonly UserHourlyAggregate[];
  scope: UsageScope;
  granularity: UserUsageGranularity;
  dailyRange: UserUsageDailyRange;
  /// 주별 보기에서 선택한 달 ("YYYY-MM"). 없거나 데이터에 없으면 가장 최근 달.
  selectedMonth?: string;
  nowMs: number;
}

interface RangeSummary {
  tokens: number;
  cost: number;
  days: number;
  cache: number;
  totalInput: number;
}

export interface LabeledValue {
  label: string;
  value: number;
}

export interface UserDashboardUsage {
  rows: PeriodRow[];
  labelFormat: (row: PeriodRow) => string;
  periodLabel: string;
  availableMonths: string[];
  effectiveMonth: string;
  kpi: { tokens: number; cost: number; activeDays: number };
  avgDaily: number;
  activeDays56: number;
  heatmapData: { date: string; count: number; cost_usd: number }[];
  todayTokens: number;
  todayCache: number;
  todayCost: number;
  todayRequests: number;
  activeDevices: number;
  last7: PeriodRow[];
  sparkValues: number[];
  weekAvgDailyTokens: number;
  todayVsWeek: number;
  thisWeek: RangeSummary;
  thisMonth: RangeSummary;
  thisMonthLabel: string;
  /// UsageSourceCarousel 면별(통합/Claude/Codex) 오늘·최근 7일·이번 달 합계.
  scopeTotals: Record<UsageScope, PeriodUsageTotal[]>;
  /// 최근 7일 소스별 비용 (선택 scope 내).
  sourceCosts: LabeledValue[];
  /// 모델별 토큰 (캐시 포함) — 시간 버킷(usage_hourly) 기준.
  modelTokens: Record<UserModelRange, LabeledValue[]>;
}

const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;
const KST_OFFSET_MS = 9 * HOUR_MS;

function padded(value: number): string {
  return String(value).padStart(2, "0");
}

function kstDateKey(timestamp: number): string {
  const date = new Date(timestamp + KST_OFFSET_MS);
  return `${date.getUTCFullYear()}-${padded(date.getUTCMonth() + 1)}-${padded(date.getUTCDate())}`;
}

function kstHourKey(timestamp: number): string {
  const date = new Date(timestamp + KST_OFFSET_MS);
  return `${kstDateKey(timestamp)} ${padded(date.getUTCHours())}:00`;
}

function dateKeyTimestamp(dateKey: string): number {
  return Date.parse(`${dateKey}T00:00:00+09:00`);
}

function shiftedDateKey(dateKey: string, days: number): string {
  return kstDateKey(dateKeyTimestamp(dateKey) + days * DAY_MS);
}

function weekStartKey(dateKey: string): string {
  const date = new Date(dateKeyTimestamp(dateKey) + KST_OFFSET_MS);
  const offset = (date.getUTCDay() + 6) % 7;
  return shiftedDateKey(dateKey, -offset);
}

function monthKey(dateKey: string): string {
  return dateKey.slice(0, 7);
}

/// "12월 1주차" — 내 대시보드 weekLabel 과 같은 규칙 (그 달 첫 월요일 = 1주차).
function weekLabel(weekStart: string): string {
  const [year, month, day] = weekStart.split("-").map(Number) as [number, number, number];
  const firstDow = (new Date(Date.UTC(year, month - 1, 1)).getUTCDay() + 6) % 7;
  const firstMondayDate = 1 + ((7 - firstDow) % 7);
  const weekIdx = Math.floor((day - firstMondayDate) / 7) + 1;
  return `${month}월 ${Math.max(1, weekIdx)}주차`;
}

function hourlyTokens(row: UserHourlyAggregate): number {
  return (
    Number(row.input_tokens) +
    Number(row.output_tokens) +
    Number(row.cache_read) +
    Number(row.cache_write)
  );
}

function aggregateDaily(
  rows: readonly UserDailyAggregate[],
  keyForDate: (date: string) => string
): PeriodRow[] {
  const totals = new Map<string, { tokens: number; cost: number }>();
  for (const row of rows) {
    const key = keyForDate(row.date);
    const current = totals.get(key) ?? { tokens: 0, cost: 0 };
    current.tokens += Number(row.total_tokens);
    current.cost += Number(row.total_cost_usd);
    totals.set(key, current);
  }
  return [...totals.entries()]
    .map(([date, values]) => ({ date, ...values }))
    .sort((left, right) => left.date.localeCompare(right.date));
}

function aggregateHourly(rows: readonly UserHourlyAggregate[]): PeriodRow[] {
  const totals = new Map<string, { tokens: number; cost: number }>();
  for (const row of rows) {
    const key = kstHourKey(Date.parse(row.hour_utc));
    const current = totals.get(key) ?? { tokens: 0, cost: 0 };
    current.tokens += hourlyTokens(row);
    current.cost += Number(row.cost_usd);
    totals.set(key, current);
  }
  return [...totals.entries()]
    .map(([date, values]) => ({ date, ...values }))
    .sort((left, right) => left.date.localeCompare(right.date));
}

function fillRows(keys: readonly string[], rows: readonly PeriodRow[]): PeriodRow[] {
  const byKey = new Map(rows.map((row) => [row.date, row]));
  return keys.map((date) => byKey.get(date) ?? { date, tokens: 0, cost: 0 });
}

function dailyKeys(nowMs: number, count: number): string[] {
  const today = kstDateKey(nowMs);
  return Array.from({ length: count }, (_, index) => shiftedDateKey(today, index - count + 1));
}

/// 오늘 00시(KST) ~ 현재 시각의 시까지 — 내 대시보드 시간별 보기와 동일한 창.
function todayHourKeys(nowMs: number): string[] {
  const currentHour = new Date(nowMs + KST_OFFSET_MS).getUTCHours();
  const midnight = dateKeyTimestamp(kstDateKey(nowMs));
  return Array.from({ length: currentHour + 1 }, (_, hour) =>
    kstHourKey(midnight + hour * HOUR_MS)
  );
}

/// 선택 달에 속하는 모든 주(월요일 시작) — 주 시작일이 그 달인 주만 (내 대시보드와 동일).
function monthWeekKeys(month: string): string[] {
  const keys = new Set<string>();
  for (let day = `${month}-01`; monthKey(day) === month; day = shiftedDateKey(day, 1)) {
    const week = weekStartKey(day);
    if (monthKey(week) === month) keys.add(week);
  }
  return [...keys].sort();
}

function summarizeRange(
  rows: readonly UserDailyAggregate[],
  start: string,
  end: string
): RangeSummary {
  const activeDates = new Set<string>();
  let tokens = 0;
  let cost = 0;
  let totalInput = 0;
  let inputOutput = 0;
  for (const row of rows) {
    if (row.date < start || row.date > end) continue;
    tokens += Number(row.total_tokens);
    cost += Number(row.total_cost_usd);
    totalInput += Number(row.total_input);
    inputOutput += Number(row.total_input) + Number(row.total_output);
    if (Number(row.total_tokens) > 0 || Number(row.total_cost_usd) > 0) activeDates.add(row.date);
  }
  // usage_aggregates 는 캐시를 따로 저장하지 않는다 — total_tokens(입출력+캐시) 에서 입출력을 뺀 값.
  return {
    tokens,
    cost,
    days: activeDates.size,
    cache: Math.max(0, tokens - inputOutput),
    totalInput,
  };
}

function buildPeriodRows(
  granularity: UserUsageGranularity,
  dailyRange: UserUsageDailyRange,
  daily: readonly UserDailyAggregate[],
  hourly: readonly UserHourlyAggregate[],
  month: string,
  nowMs: number
): Pick<UserDashboardUsage, "rows" | "labelFormat" | "periodLabel"> {
  if (granularity === "hourly") {
    return {
      rows: fillRows(todayHourKeys(nowMs), aggregateHourly(hourly)),
      labelFormat: (row) => `${row.date.slice(11, 13)}시`,
      periodLabel: "오늘 · 시간별",
    };
  }
  if (granularity === "weekly") {
    return {
      rows: month ? fillRows(monthWeekKeys(month), aggregateDaily(daily, weekStartKey)) : [],
      labelFormat: (row) => weekLabel(row.date),
      periodLabel: month ? `${Number(month.slice(5, 7))}월 · 주별` : "주별",
    };
  }
  return {
    rows: fillRows(
      dailyKeys(nowMs, dailyRange),
      aggregateDaily(daily, (date) => date)
    ),
    labelFormat: (row) => row.date.slice(5),
    periodLabel: `최근 ${dailyRange}일 · 일자별`,
  };
}

function buildScopeTotals(
  daily: readonly UserDailyAggregate[],
  todayKey: string
): Record<UsageScope, PeriodUsageTotal[]> {
  const ranges = [
    { label: "오늘", start: todayKey },
    { label: "최근 7일", start: shiftedDateKey(todayKey, -6) },
    { label: "이번 달", start: `${monthKey(todayKey)}-01` },
  ];
  const result = {} as Record<UsageScope, PeriodUsageTotal[]>;
  for (const { value: scope } of USAGE_SCOPE_OPTIONS) {
    const rows = daily.filter((row) => matchesUsageScope(row.source, scope));
    result[scope] = ranges.map(({ label, start }) => {
      const summary = summarizeRange(rows, start, todayKey);
      return { label, tokens: summary.tokens, cost: summary.cost };
    });
  }
  return result;
}

function sortedValues(totals: ReadonlyMap<string, number>): LabeledValue[] {
  return [...totals.entries()]
    .filter(([, value]) => value > 0)
    .map(([label, value]) => ({ label, value }))
    .sort((left, right) => right.value - left.value);
}

function buildModelTokens(
  hourly: readonly UserHourlyAggregate[],
  todayKey: string
): Record<UserModelRange, LabeledValue[]> {
  const starts: Record<UserModelRange, number> = {
    "1d": dateKeyTimestamp(todayKey),
    "7d": dateKeyTimestamp(shiftedDateKey(todayKey, -6)),
    "30d": dateKeyTimestamp(shiftedDateKey(todayKey, -29)),
  };
  const result = {} as Record<UserModelRange, LabeledValue[]>;
  for (const range of Object.keys(starts) as UserModelRange[]) {
    const totals = new Map<string, number>();
    for (const row of hourly) {
      // <synthetic>(모델 없음) 은 자리만 차지 — 내 대시보드와 동일하게 제외.
      if (row.model === "<synthetic>" || Date.parse(row.hour_utc) < starts[range]) continue;
      const label = row.model.replace("claude-", "");
      totals.set(label, (totals.get(label) ?? 0) + hourlyTokens(row));
    }
    result[range] = sortedValues(totals);
  }
  return result;
}

export function buildUserDashboardUsage(input: UserDashboardUsageInput): UserDashboardUsage {
  const daily = input.daily.filter((row) => matchesUsageScope(row.source, input.scope));
  const hourly = input.hourly.filter((row) => matchesUsageScope(row.source, input.scope));
  const dailyByDay = aggregateDaily(daily, (date) => date);
  const todayKey = kstDateKey(input.nowMs);
  const kpiRange = summarizeRange(daily, shiftedDateKey(todayKey, -29), todayKey);
  const todayRange = summarizeRange(daily, todayKey, todayKey);
  const last7 = fillRows(dailyKeys(input.nowMs, 7), dailyByDay);
  const prior7Keys = Array.from({ length: 7 }, (_, index) => shiftedDateKey(todayKey, index - 7));
  const priorTotal = fillRows(prior7Keys, dailyByDay).reduce((total, row) => total + row.tokens, 0);
  const weekAvgDailyTokens = priorDaysAverage(priorTotal, 0, 7);
  const availableMonths = [...new Set(dailyByDay.map((row) => monthKey(row.date)))]
    .sort()
    .reverse();
  const effectiveMonth =
    input.selectedMonth && availableMonths.includes(input.selectedMonth)
      ? input.selectedMonth
      : (availableMonths[0] ?? "");
  const period = buildPeriodRows(
    input.granularity,
    input.dailyRange,
    daily,
    hourly,
    effectiveMonth,
    input.nowMs
  );
  const kpi = { tokens: kpiRange.tokens, cost: kpiRange.cost, activeDays: kpiRange.days };
  const todayStartMs = dateKeyTimestamp(todayKey);
  const start7 = shiftedDateKey(todayKey, -6);
  const start30 = shiftedDateKey(todayKey, -29);
  const start56 = shiftedDateKey(todayKey, -55);
  const sourceCostTotals = new Map<string, number>();
  for (const row of daily) {
    if (row.date < start7) continue;
    const current = sourceCostTotals.get(row.source) ?? 0;
    sourceCostTotals.set(row.source, current + Number(row.total_cost_usd));
  }

  return {
    ...period,
    availableMonths,
    effectiveMonth,
    kpi,
    avgDaily: kpi.activeDays > 0 ? kpi.tokens / kpi.activeDays : 0,
    activeDays56: dailyByDay.filter((row) => row.date >= start56 && row.tokens > 0).length,
    heatmapData: dailyByDay.map((row) => ({
      date: row.date,
      count: Math.round(row.tokens),
      cost_usd: row.cost,
    })),
    todayTokens: todayRange.tokens,
    todayCache: todayRange.cache,
    todayCost: todayRange.cost,
    todayRequests: hourly
      .filter((row) => Date.parse(row.hour_utc) >= todayStartMs)
      .reduce((total, row) => total + Number(row.request_count), 0),
    // 내 대시보드와 같은 의미 — 최근 30일 사용 기록이 있는 기기 수 (소스 무관).
    activeDevices: new Set(
      input.daily.filter((row) => row.date >= start30 && row.device_id).map((row) => row.device_id)
    ).size,
    last7,
    sparkValues: last7.map((row) => row.tokens),
    weekAvgDailyTokens,
    todayVsWeek: pctDiff(todayRange.tokens, weekAvgDailyTokens),
    thisWeek: summarizeRange(daily, weekStartKey(todayKey), todayKey),
    thisMonth: summarizeRange(daily, `${monthKey(todayKey)}-01`, todayKey),
    thisMonthLabel: `${Number(todayKey.slice(5, 7))}월 1일~`,
    scopeTotals: buildScopeTotals(input.daily, todayKey),
    sourceCosts: sortedValues(sourceCostTotals),
    modelTokens: buildModelTokens(hourly, todayKey),
  };
}
