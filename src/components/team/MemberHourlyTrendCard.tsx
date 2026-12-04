import { MultiLineChart } from "@/components/charts/MultiLineChart";
import { Chip } from "@/components/ui/Chip";
import { formatTokensCompact } from "@/lib/format";

/// 선택 순서대로 배정하는 시리즈 색 — 칩 점과 차트 라인이 같은 색을 쓴다.
const SERIES_COLORS = [
  "var(--color-azure)",
  "var(--color-lime)",
  "var(--color-amber)",
  "var(--color-violet)",
  "var(--color-coral)",
  "var(--color-azure-bright)",
  "var(--color-lime-deep)",
  "var(--color-amber-deep)",
  "var(--color-violet-deep)",
  "var(--color-coral-deep)",
];

const HOUR_LABELS = Array.from({ length: 24 }, (_, hour) => `${String(hour).padStart(2, "0")}시`);
const ZERO_HOURS = Array.from({ length: 24 }, () => 0);

interface MemberOption {
  user_id: string;
  display_name: string;
}

interface MemberHourlyTrendCardProps {
  members: readonly MemberOption[];
  averages: ReadonlyMap<string, readonly number[]>;
  selected: readonly string[];
  onToggle: (userId: string) => void;
  onClear: () => void;
  periodLabel: string;
  dayCount: number;
  isLoading: boolean;
  error: Error | null;
}

/// 멤버 리더보드 하단 — 멤버별 시간대(0~23시) 일평균 토큰 추이. 칩으로 켠 멤버만 그린다.
export function MemberHourlyTrendCard({
  members,
  averages,
  selected,
  onToggle,
  onClear,
  periodLabel,
  dayCount,
  isLoading,
  error,
}: MemberHourlyTrendCardProps) {
  const nameOf = new Map(members.map((m) => [m.user_id, m.display_name]));
  const colorOf = (userId: string) =>
    SERIES_COLORS[Math.max(0, selected.indexOf(userId)) % SERIES_COLORS.length]!;
  const series = selected
    .filter((userId) => nameOf.has(userId))
    .map((userId) => ({
      label: nameOf.get(userId)!,
      color: colorOf(userId),
      points: [...(averages.get(userId) ?? ZERO_HOURS)],
    }));

  return (
    <section className="mc-card col-span-12">
      <header className="flex items-center justify-between mb-3 gap-3 flex-wrap">
        <div className="flex items-center gap-2 min-w-0">
          <span className="text-[15px] font-semibold text-text-primary tracking-[-0.005em]">
            멤버 시간대별 토큰
          </span>
          <span className="text-[11.5px] text-text-tertiary whitespace-nowrap">
            {periodLabel} · <span className="num">{dayCount}</span>일 기준 시간대별 일평균 (캐시
            포함)
          </span>
        </div>
        {selected.length > 0 ? (
          <button
            type="button"
            onClick={onClear}
            className="text-[11px] text-text-tertiary hover:text-text-primary"
          >
            선택 해제
          </button>
        ) : null}
      </header>

      <div className="flex gap-1.5 flex-wrap mb-3">
        {members.map((m) => {
          const active = selected.includes(m.user_id);
          return (
            <Chip key={m.user_id} active={active} onClick={() => onToggle(m.user_id)}>
              <span className="inline-flex items-center gap-1.5">
                {active ? (
                  <span
                    className="w-2 h-2 rounded-full shrink-0"
                    style={{ background: colorOf(m.user_id) }}
                  />
                ) : null}
                {m.display_name}
              </span>
            </Chip>
          );
        })}
      </div>

      {error ? (
        <div className="text-[12px] text-coral mb-2 px-1">조회 실패: {error.message}</div>
      ) : null}
      <div
        className="rounded-[10px] border border-hairline p-4"
        style={{ background: "var(--color-surface-2)" }}
      >
        {series.length === 0 ? (
          <div className="grid place-items-center h-[220px] text-text-tertiary text-[12px]">
            {isLoading
              ? "로딩 중…"
              : members.length === 0
                ? "이번 기간 사용 기록이 있는 멤버가 없습니다"
                : "멤버 칩을 선택하면 시간대별 평균 토큰 그래프가 표시됩니다"}
          </div>
        ) : (
          <MultiLineChart
            series={series}
            xLabels={HOUR_LABELS}
            formatValue={(v) => formatTokensCompact(v)}
            height={220}
            showLegend={false}
          />
        )}
      </div>
    </section>
  );
}
