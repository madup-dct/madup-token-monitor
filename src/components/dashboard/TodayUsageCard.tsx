import type { ReactNode } from "react";
import { Sparkline } from "@/components/ui/Sparkline";
import { formatTokensCompact } from "@/lib/format";

interface TodayUsageCardProps {
  scopeLabel: string;
  todayTokens: number;
  todayCache: number;
  /// 직전 7일 일평균 — 0 이면 비교 배지를 숨긴다.
  weekAvgDailyTokens: number;
  todayVsWeek: number;
  /// 하단 TodayStat 4칸 (grid-cols-4).
  stats: ReactNode;
  /// 최근 7일 토큰 (오늘이 마지막).
  sparkValues: readonly number[];
  /// 스파크라인 아래 [처음, 가운데, 마지막] 날짜 라벨.
  sparkLabels: readonly [string, string, string];
}

/// "오늘" 피처 카드 (col-8) — 큰 토큰 수 + 캐시 + 7d 평균 대비 + 하단 stat 4칸 + 최근 7일 스파크라인.
/// 내 대시보드(Dashboard) 와 개인 사용량 상세(UserDashboard) 가 같은 구조를 공유한다.
export function TodayUsageCard({
  scopeLabel,
  todayTokens,
  todayCache,
  weekAvgDailyTokens,
  todayVsWeek,
  stats,
  sparkValues,
  sparkLabels,
}: TodayUsageCardProps) {
  const deltaUp = todayVsWeek >= 0;
  return (
    <section className="mc-card-feature col-span-8">
      <header className="flex items-center justify-between mb-3.5 gap-3 relative">
        <span className="mc-eyebrow">오늘 · {scopeLabel}</span>
        <div className="flex items-center gap-2">
          {weekAvgDailyTokens > 0 && (
            <span className={deltaUp ? "mc-delta-up" : "mc-delta-down"}>
              {deltaUp ? "+" : "−"}
              {Math.abs(todayVsWeek * 100).toFixed(0)}% vs 7d 평균
            </span>
          )}
        </div>
      </header>

      <div className="grid grid-cols-[1fr_220px] gap-6 items-start">
        <div className="min-w-0">
          <div className="flex items-baseline gap-2.5">
            <span className="num text-[48px] font-medium leading-none tracking-[-0.02em] text-azure">
              {formatTokensCompact(todayTokens)}
            </span>
            <span className="text-[13px] text-text-secondary">
              tokens · <span className="num">{formatTokensCompact(todayCache)}</span> cached
            </span>
          </div>
          <p className="text-[12px] text-text-tertiary mt-2.5 leading-snug">
            입력 + 출력 + 캐시 read/write 합산 · {scopeLabel} 기준
          </p>

          <div className="mt-6 grid grid-cols-4 gap-4 pt-5 border-t border-hairline">{stats}</div>
        </div>

        <div
          className="rounded-[10px] border border-hairline p-3.5 pb-2.5"
          style={{ background: "var(--color-surface-2)" }}
        >
          <div className="text-[10px] font-bold tracking-[0.14em] uppercase text-text-tertiary mb-1.5">
            최근 7일 추이
          </div>
          <div className="text-[15px] font-medium text-text-primary mb-1">
            <span className="num">
              {formatTokensCompact(sparkValues[sparkValues.length - 1] ?? 0)}
            </span>{" "}
            <span className="text-text-tertiary text-[11px]">↘ 오늘</span>
          </div>
          <Sparkline values={[...sparkValues]} width={190} height={84} />
          <div className="flex justify-between num text-[9.5px] text-text-faint mt-1">
            <span>{sparkLabels[0]}</span>
            <span>{sparkLabels[1]}</span>
            <span>{sparkLabels[2]}</span>
          </div>
        </div>
      </div>
    </section>
  );
}
