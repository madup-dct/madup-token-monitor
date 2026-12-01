import { useMyHourly, useSummary, useTimeseries } from "@/hooks/useUsage";
import {
  HERMES_SOURCES,
  mergeSummaries,
  sourcesForScope,
  type UsageScope,
} from "@/lib/usage-sources";
import type { Point, Range, Summary } from "@/types/models";

const COMBINED_SOURCES = sourcesForScope("combined");
const CLAUDE_SOURCES = sourcesForScope("claude");
const CODEX_SOURCES = sourcesForScope("codex");

interface SummaryPair {
  readonly claude: Summary | undefined;
  readonly codex: Summary | undefined;
  /// 통합 합계에만 더한다 (Claude/Codex 개별 scope 에는 포함하지 않음).
  readonly hermes: Summary | undefined;
}

interface PointSet {
  readonly combined: Point[] | undefined;
  readonly claude: Point[] | undefined;
  readonly codex: Point[] | undefined;
}

interface ReadyPointSet {
  readonly combined: Point[];
  readonly claude: Point[];
  readonly codex: Point[];
}

interface DashboardUsage {
  readonly summary1: Summary | undefined;
  readonly summary7: Summary | undefined;
  readonly summary30: Summary | undefined;
  readonly tsDaily: Point[] | undefined;
  readonly tsTodayDb: Point[] | undefined;
  readonly tsToday: Point[] | undefined;
  readonly tsMonth: Point[] | undefined;
  readonly tsAll: Point[] | undefined;
  readonly combinedTsTodayDb: Point[] | undefined;
  readonly combinedTs7: Point[] | undefined;
  readonly combinedTsMonth: Point[] | undefined;
}

export function useDashboardUsage(
  scope: UsageScope,
  dailyRange: Range,
  hourlyEnabled: boolean
): DashboardUsage {
  const summary1 = useSummaryPair("1d");
  const summary7 = useSummaryPair("7d");
  const summary30 = useSummaryPair("30d");
  const tsDaily = useTimeseriesSet(dailyRange);
  const tsTodayDb = useTimeseriesSet("1d");
  const combinedTs7 = useTimeseries("7d", COMBINED_SOURCES).data;
  const tsMonth = useTimeseriesSet("30d");
  const tsAll = useTimeseriesSet("all");
  const tsToday = useHourlySet(hourlyEnabled);
  const ready =
    isPointSetReady(tsDaily) &&
    isPointSetReady(tsTodayDb) &&
    combinedTs7 !== undefined &&
    isPointSetReady(tsMonth) &&
    isPointSetReady(tsAll) &&
    (!hourlyEnabled || isPointSetReady(tsToday));

  return {
    summary1: ready ? selectSummary(scope, summary1) : undefined,
    summary7: ready ? selectSummary(scope, summary7) : undefined,
    summary30: ready ? selectSummary(scope, summary30) : undefined,
    tsDaily: ready ? tsDaily[scope] : undefined,
    tsTodayDb: ready ? tsTodayDb[scope] : undefined,
    tsToday: ready ? tsToday[scope] : undefined,
    tsMonth: ready ? tsMonth[scope] : undefined,
    tsAll: ready ? tsAll[scope] : undefined,
    combinedTsTodayDb: ready ? tsTodayDb.combined : undefined,
    combinedTs7: ready ? combinedTs7 : undefined,
    combinedTsMonth: ready ? tsMonth.combined : undefined,
  };
}

function useTimeseriesSet(range: Range): PointSet {
  return {
    combined: useTimeseries(range, COMBINED_SOURCES).data,
    claude: useTimeseries(range, CLAUDE_SOURCES).data,
    codex: useTimeseries(range, CODEX_SOURCES).data,
  };
}

function useHourlySet(enabled: boolean): PointSet {
  return {
    combined: useMyHourly(enabled, COMBINED_SOURCES).data,
    claude: useMyHourly(enabled, CLAUDE_SOURCES).data,
    codex: useMyHourly(enabled, CODEX_SOURCES).data,
  };
}

function useSummaryPair(range: Range): SummaryPair {
  return {
    claude: useSummary(range, CLAUDE_SOURCES).data,
    codex: useSummary(range, CODEX_SOURCES).data,
    hermes: useSummary(range, HERMES_SOURCES).data,
  };
}

function selectSummary(scope: UsageScope, pair: SummaryPair): Summary | undefined {
  return scope === "combined" ? combineSummaryPair(pair) : pair[scope];
}

function combineSummaryPair(pair: SummaryPair): Summary | undefined {
  return pair.claude && pair.codex && pair.hermes
    ? mergeSummaries([pair.claude, pair.codex, pair.hermes])
    : undefined;
}

function isPointSetReady(values: PointSet): values is ReadyPointSet {
  return values.combined !== undefined && values.claude !== undefined && values.codex !== undefined;
}
