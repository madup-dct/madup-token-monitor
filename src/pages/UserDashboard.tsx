import { useEffect, useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { useLocation, useNavigate, useParams } from "react-router-dom";
import {
  useUserMcp,
  useUserPlugins,
  useUserTools,
  type CompanyLeaderboardEntry,
} from "@/hooks/useUsage";
import { useRole } from "@/hooks/useRole";
import { useUserDashboardUsage } from "@/hooks/useUserDashboardUsage";
import { assignAppRole } from "@/lib/teams";
import { usePersistentState } from "@/lib/usePersistentState";
import { formatKRW, formatPercent, formatTokensCompact, formatUSD } from "@/lib/format";
import { USAGE_SCOPE_OPTIONS, isUsageScope, type UsageScope } from "@/lib/usage-sources";
import type {
  UserModelRange,
  UserUsageDailyRange,
  UserUsageGranularity,
} from "@/lib/user-dashboard-usage";
import { UserDashboardHeader } from "@/components/dashboard/user/UserDashboardHeader";
import { UserActivityCarousel } from "@/components/dashboard/user/UserActivityCarousel";
import { TodayUsageCard } from "@/components/dashboard/TodayUsageCard";
import { TodayStat } from "@/components/dashboard/TodayStat";
import { UsageSourceCarousel } from "@/components/dashboard/UsageSourceCarousel";
import { PeriodChartCard } from "@/components/dashboard/PeriodChartCard";
import { MiniStatCard } from "@/components/dashboard/MiniStatCard";
import { MiniBarList } from "@/components/ui/MiniBarList";
import { Select } from "@/components/ui/Select";
import { CarouselControls } from "@/components/ui/CarouselControls";
import type { AppRole } from "@/types/models";

interface NavState {
  entry?: CompanyLeaderboardEntry;
  rangeDays?: number;
  periodLabel?: string;
}

// 내 대시보드(Dashboard) 와 같은 granularity / 기간 / 모델 기간 축.
const GRANULARITIES: { value: UserUsageGranularity; label: string }[] = [
  { value: "hourly", label: "시간별" },
  { value: "daily", label: "일자별" },
  { value: "weekly", label: "주별" },
];
const DAILY_RANGES: { value: UserUsageDailyRange; label: string }[] = [
  { value: 7, label: "7일" },
  { value: 30, label: "30일" },
  { value: 90, label: "90일" },
];
const MODEL_RANGES: { value: UserModelRange; label: string }[] = [
  { value: "1d", label: "오늘" },
  { value: "7d", label: "7일" },
  { value: "30d", label: "30일" },
];

function monthLabel(month: string): string {
  const [year, value] = month.split("-");
  return `${year!.slice(2)}년 ${Number(value)}월`;
}

function todayLabel(nowMs: number): string {
  const d = new Date(nowMs);
  const days = ["일", "월", "화", "수", "목", "금", "토"];
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")} (${days[d.getDay()]})`;
}

function formatRelativeShort(ms: number): string {
  if (ms < 60_000) return `${Math.max(1, Math.floor(ms / 1000))}초`;
  if (ms < 3600_000) return `${Math.floor(ms / 60_000)}분`;
  if (ms < 86_400_000) return `${Math.floor(ms / 3600_000)}시간`;
  return `${Math.floor(ms / 86_400_000)}일`;
}

/// 개인 사용량 상세 — 내 대시보드와 같은 레이아웃(오늘 · 소스 캐러셀 / 기간별 · 활동 / 주·월·소스·모델).
/// 데이터는 Supabase 집계(usage_aggregates·usage_hourly) 기준이라 세션 수·본인 OAuth 한도는 없다.
export default function UserDashboard() {
  const { id } = useParams<{ id: string }>();
  const location = useLocation();
  const navigate = useNavigate();
  const qc = useQueryClient();
  const state = (location.state ?? {}) as NavState;
  const passedEntry = state.entry ?? null;
  const [scope, setScope] = usePersistentState<UsageScope>(
    "madup-token-monitor:view:user:usageSource",
    "combined",
    isUsageScope
  );
  const [granularity, setGranularity] = usePersistentState<UserUsageGranularity>(
    "madup-token-monitor:view:user:granularity",
    "daily",
    // 월별 옵션 제거 전 저장된 값("monthly")이 남아있으면 기본값으로 되돌린다.
    (v): v is UserUsageGranularity => v === "hourly" || v === "daily" || v === "weekly"
  );
  const [granularityAuto, setGranularityAuto] = usePersistentState(
    "madup-token-monitor:view:user:granularityAuto",
    true
  );
  const [dailyRange, setDailyRange] = usePersistentState<UserUsageDailyRange>(
    "madup-token-monitor:view:user:dailyRange",
    30
  );
  const [modelRange, setModelRange] = usePersistentState<UserModelRange>(
    "madup-token-monitor:view:user:modelRange",
    "7d",
    (v): v is UserModelRange => v === "1d" || v === "7d" || v === "30d"
  );
  const [selectedMonth, setSelectedMonth] = useState("");
  const [metric, setMetric] = usePersistentState<"tokens" | "cost">(
    "madup-token-monitor:view:user:metric",
    "tokens"
  );
  const [view, setView] = usePersistentState<"chart" | "list">(
    "madup-token-monitor:view:user:view",
    "chart"
  );
  const [refreshing, setRefreshing] = useState(false);
  const [lastSync, setLastSync] = useState<Date>(() => new Date());

  // granularity 자동 회전 — 내 대시보드와 동일 (7초, hover 중 일시정지, 수동 선택 시 타이머 리셋).
  const [carouselHovered, setCarouselHovered] = useState(false);
  useEffect(() => {
    if (!granularityAuto || carouselHovered) return;
    const timer = globalThis.setInterval(() => {
      setGranularity((prev) => {
        const i = GRANULARITIES.findIndex((g) => g.value === prev);
        return GRANULARITIES[(i + 1) % GRANULARITIES.length]!.value;
      });
    }, 7000);
    return () => globalThis.clearInterval(timer);
  }, [granularityAuto, carouselHovered, granularity, setGranularity]);

  const dashboard = useUserDashboardUsage({
    id,
    passedEntry,
    scope,
    granularity,
    dailyRange,
    selectedMonth,
  });
  const { usage, nowMs } = dashboard;
  const mcp = useUserMcp(id ?? null, 30);
  const plugins = useUserPlugins(id ?? null, 30);
  const tools = useUserTools(id ?? null, 30);
  const isAdmin = useRole("admin");
  const [roleMessage, setRoleMessage] = useState<string | null>(null);
  const scopeLabel = USAGE_SCOPE_OPTIONS.find((option) => option.value === scope)?.label ?? "통합";

  async function handleAssignRole(role: AppRole) {
    if (!id) return;
    setRoleMessage(null);
    try {
      await assignAppRole(id, role);
      setRoleMessage(`권한을 ${role} 로 설정했습니다.`);
    } catch {
      setRoleMessage("권한 부여에 실패했습니다. 잠시 후 다시 시도해 주세요.");
    }
  }

  async function handleRefresh() {
    setRefreshing(true);
    try {
      await Promise.all(
        ["user_daily_aggregates", "user_hourly", "user_mcp", "user_plugins", "user_tools"].map(
          (key) => qc.invalidateQueries({ queryKey: [key, id] })
        )
      );
      setLastSync(new Date());
    } finally {
      setRefreshing(false);
    }
  }

  function copyToClipboard() {
    const lines = [
      ["Source", "Date", metric === "tokens" ? "Tokens" : "Cost (USD)"].join("\t"),
      ...usage.rows.map((row) =>
        [scopeLabel, row.date, metric === "tokens" ? row.tokens : row.cost.toFixed(4)].join("\t")
      ),
    ];
    globalThis.navigator.clipboard.writeText(lines.join("\n")).catch(() => {});
  }

  const last7 = usage.last7;
  const sparkLabels = [
    last7[0]?.date.slice(5) ?? "",
    last7[Math.floor(last7.length / 2)]?.date.slice(5) ?? "",
    last7[last7.length - 1]?.date.slice(5) ?? "",
  ] as const;

  return (
    <div className="px-7 pt-6 pb-8">
      <UserDashboardHeader
        displayName={dashboard.displayName}
        avatarUrl={dashboard.avatarUrl}
        subEmail={dashboard.subEmail}
        subtitle={`${todayLabel(nowMs)} · 캐시 포함 처리량`}
        canAssignRole={isAdmin && !!id}
        roleMessage={roleMessage}
        onAssignRole={handleAssignRole}
        onBack={() => navigate(-1)}
      />

      {dashboard.usageError ? (
        <div
          role="alert"
          className="mb-4 rounded-[10px] border border-coral/30 bg-coral/10 px-3.5 py-2.5 text-[12px] text-coral"
        >
          사용량을 불러오지 못했습니다. 잠시 후 다시 시도해 주세요.
        </div>
      ) : null}

      <div className="grid grid-cols-12 gap-4">
        {/* ============ ROW 1: Today (col-8) + 소스 캐러셀 (col-4) ============ */}
        <TodayUsageCard
          scopeLabel={scopeLabel}
          todayTokens={usage.todayTokens}
          todayCache={usage.todayCache}
          weekAvgDailyTokens={usage.weekAvgDailyTokens}
          todayVsWeek={usage.todayVsWeek}
          sparkValues={usage.sparkValues}
          sparkLabels={sparkLabels}
          stats={
            <>
              <TodayStat
                label="비용"
                value={formatUSD(usage.todayCost)}
                sub={<span className="num">{formatKRW(usage.todayCost)}</span>}
                color="amber"
              />
              <TodayStat
                label="요청"
                value={usage.todayRequests.toLocaleString("ko-KR")}
                sub="건"
                color="azure"
              />
              {/* 세션 수는 원격 집계에 없다 — 같은 자리에 30일 활동일. */}
              <TodayStat
                label="활동일"
                value={String(usage.kpi.activeDays)}
                sub="/ 30"
                color="violet"
              />
              <TodayStat
                label="활성 기기"
                value={String(usage.activeDevices)}
                sub="대"
                color="lime"
              />
            </>
          }
        />

        <UsageSourceCarousel
          scope={scope}
          onScopeChange={setScope}
          combinedTotals={usage.scopeTotals.combined}
          sourceTotals={{ claude: usage.scopeTotals.claude, codex: usage.scopeTotals.codex }}
          refreshing={refreshing}
          lastSyncLabel={formatRelativeShort(nowMs - lastSync.getTime())}
          nowMs={nowMs}
          onRefresh={handleRefresh}
        />

        {/* ============ ROW 2: 기간별 사용량 (col-8) + 활동 캐러셀 (col-4) ============ */}
        <div
          className="contents"
          onMouseEnter={() => setCarouselHovered(true)}
          onMouseLeave={() => setCarouselHovered(false)}
        >
          <PeriodChartCard
            leftHeader={
              <>
                <span className="text-[15px] font-semibold text-text-primary tracking-[-0.005em]">
                  기간별 사용량
                  <span className="text-text-tertiary font-normal text-[12px] ml-1">
                    {scopeLabel} · {GRANULARITIES.find((g) => g.value === granularity)?.label}
                  </span>
                </span>
                <CarouselControls
                  count={GRANULARITIES.length}
                  activeIndex={Math.max(
                    0,
                    GRANULARITIES.findIndex((g) => g.value === granularity)
                  )}
                  onIndexChange={(i) => setGranularity(GRANULARITIES[i]!.value)}
                  labels={GRANULARITIES.map((g) => g.label)}
                  auto={granularityAuto}
                  onAutoChange={setGranularityAuto}
                />
                {granularity === "hourly" ? null : granularity === "daily" ? (
                  <Select
                    value={String(dailyRange)}
                    onChange={(v) => setDailyRange(Number(v) as UserUsageDailyRange)}
                    options={DAILY_RANGES.map((r) => ({ value: String(r.value), label: r.label }))}
                    ariaLabel="기간 선택"
                  />
                ) : (
                  <Select
                    value={usage.effectiveMonth}
                    onChange={setSelectedMonth}
                    options={usage.availableMonths.map((m) => ({ value: m, label: monthLabel(m) }))}
                    ariaLabel="월 선택"
                  />
                )}
              </>
            }
            rows={usage.rows}
            metric={metric}
            onMetricChange={setMetric}
            view={view}
            onViewChange={setView}
            highlightLast={granularity === "daily" || granularity === "hourly"}
            chartType={granularity === "hourly" ? "line" : "auto"}
            labelFormat={usage.labelFormat}
            onCopy={copyToClipboard}
          />
        </div>

        <UserActivityCarousel
          scopeLabel={scopeLabel}
          heatmapData={usage.heatmapData}
          avgDailyTokens={usage.avgDaily}
          activeDays56={usage.activeDays56}
          mcp={{ data: mcp.data ?? [], error: mcp.error, isLoading: mcp.isLoading }}
          plugins={{
            data: plugins.data ?? [],
            error: plugins.error,
            isLoading: plugins.isLoading,
          }}
          tools={{ data: tools.data ?? [], error: tools.error, isLoading: tools.isLoading }}
        />

        {/* ============ ROW 3: 4 col-3 cards ============ */}
        <MiniStatCard
          eyebrow={`이번 주 · ${scopeLabel}`}
          value={formatTokensCompact(usage.thisWeek.tokens)}
          suffix="tokens"
          subline={
            <>
              <span className="num text-text-secondary">
                {formatTokensCompact(usage.thisWeek.cache)}
              </span>{" "}
              cached · {usage.thisWeek.days}일 활동
            </>
          }
          foot={[
            { label: "비용", value: formatUSD(usage.thisWeek.cost) },
            {
              label: "입력",
              value: formatPercent(usage.thisWeek.totalInput / Math.max(1, usage.thisWeek.tokens)),
            },
          ]}
        />

        <MiniStatCard
          eyebrow={`이번 달 · ${scopeLabel}`}
          value={formatTokensCompact(usage.thisMonth.tokens)}
          suffix="tokens"
          subline={
            <>
              <span className="num text-text-secondary">
                {formatTokensCompact(usage.thisMonth.cache)}
              </span>{" "}
              cached · {usage.thisMonth.days}일 활동
            </>
          }
          foot={[
            { label: "비용", value: formatUSD(usage.thisMonth.cost) },
            {
              label: "입력",
              value: formatPercent(
                usage.thisMonth.totalInput / Math.max(1, usage.thisMonth.tokens)
              ),
            },
          ]}
        />

        <section className="mc-card col-span-3">
          <header className="mb-3.5">
            <span className="mc-eyebrow">소스별 비용 · {scopeLabel} · 7일</span>
          </header>
          <MiniBarList
            items={usage.sourceCosts}
            formatValue={(v) => formatUSD(v)}
            emphasizeMax="amber"
          />
        </section>

        <section className="mc-card col-span-3">
          <header className="mb-3.5 flex items-center justify-between gap-2 flex-wrap">
            <span className="mc-eyebrow">
              모델별 토큰 · {scopeLabel} · {MODEL_RANGES.find((r) => r.value === modelRange)?.label}
            </span>
            <CarouselControls
              count={MODEL_RANGES.length}
              activeIndex={Math.max(
                0,
                MODEL_RANGES.findIndex((r) => r.value === modelRange)
              )}
              onIndexChange={(i) => setModelRange(MODEL_RANGES[i]!.value)}
              labels={MODEL_RANGES.map((r) => r.label)}
            />
          </header>
          <MiniBarList
            items={usage.modelTokens[modelRange]}
            formatValue={(v) => formatTokensCompact(v)}
            emphasizeMax="azure"
          />
        </section>
      </div>

      <p className="text-[12px] text-text-secondary mt-5 pt-3 border-t border-hairline">
        토큰·비용·활동 뷰는 선택한 소스의 캐시 포함 처리량입니다. MCP·플러그인·도구는 최근 30일
        Claude 기록이며, 세션 수와 본인 전용 OAuth 한도는 원격 집계에 없어 표시하지 않습니다.
      </p>
    </div>
  );
}