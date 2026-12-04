export interface LineSeries {
  label: string;
  color: string;
  points: number[];
}

export interface MultiLineChartProps {
  series: LineSeries[];
  xLabels: string[];
  formatValue: (value: number) => string;
  height?: number;
  /// false 면 내장 범례(클릭 토글)를 숨긴다 — 시리즈 on/off 를 바깥 칩이 제어할 때.
  showLegend?: boolean;
}
