import { describe, expect, it } from "vitest";
import type { Summary } from "@/types/models";
import {
  isUsageScope,
  matchesUsageScope,
  mergeDayCounts,
  mergeSummaries,
  selectForScope,
  sourcesForScope,
} from "./usage-sources";

const CLAUDE_SUMMARY: Summary = {
  total_input_tokens: 100,
  total_output_tokens: 20,
  total_cache_read: 300,
  total_cache_write: 40,
  total_cost_usd: 1.5,
  total_cost_krw: 2_070,
  message_count: 2,
  session_count: 1,
  by_source: [{ source: "claude", input_tokens: 100, output_tokens: 20, cost_usd: 1.5 }],
  by_model: [
    {
      model: "claude-opus-4-7",
      input_tokens: 100,
      output_tokens: 20,
      cache_read: 300,
      cache_write: 40,
      cost_usd: 1.5,
    },
  ],
};

const CODEX_SUMMARY: Summary = {
  total_input_tokens: 50,
  total_output_tokens: 10,
  total_cache_read: 150,
  total_cache_write: 0,
  total_cost_usd: 0.5,
  total_cost_krw: 690,
  message_count: 3,
  session_count: 2,
  by_source: [{ source: "codex", input_tokens: 50, output_tokens: 10, cost_usd: 0.5 }],
  by_model: [
    {
      model: "gpt-5.6-sol",
      input_tokens: 50,
      output_tokens: 10,
      cache_read: 150,
      cache_write: 0,
      cost_usd: 0.5,
    },
  ],
};

describe("sourcesForScope", () => {
  it("통합은 legacy Claude를 포함한 Claude 계열, Codex, Hermes를 포함한다", () => {
    expect(sourcesForScope("combined")).toEqual(["claude", "claude-code", "codex", "hermes"]);
  });

  it("개별 scope는 해당 provider 계열만 포함한다", () => {
    expect(sourcesForScope("claude")).toEqual(["claude", "claude-code"]);
    expect(sourcesForScope("codex")).toEqual(["codex"]);
  });
});

describe("matchesUsageScope", () => {
  it("통합은 Claude 계열, Codex, Hermes만 포함한다", () => {
    expect(
      ["claude", "claude-code", "codex", "hermes"].every((source) =>
        matchesUsageScope(source, "combined")
      )
    ).toBe(true);
    expect(matchesUsageScope("opencode", "combined")).toBe(false);
  });

  it("개별 scope는 해당 provider 계열만 포함한다", () => {
    expect(matchesUsageScope("claude-code", "claude")).toBe(true);
    expect(matchesUsageScope("codex", "claude")).toBe(false);
    expect(matchesUsageScope("codex", "codex")).toBe(true);
    expect(matchesUsageScope("hermes", "claude")).toBe(false);
    expect(matchesUsageScope("hermes", "codex")).toBe(false);
  });
});

describe("isUsageScope", () => {
  it("저장 가능한 세 scope만 허용한다", () => {
    expect(["combined", "claude", "codex"].every(isUsageScope)).toBe(true);
    expect(isUsageScope("opencode")).toBe(false);
    expect(isUsageScope(null)).toBe(false);
  });
});

describe("mergeSummaries", () => {
  it("Claude와 Codex 합계와 breakdown을 손실 없이 합친다", () => {
    const merged = mergeSummaries([CLAUDE_SUMMARY, CODEX_SUMMARY]);

    expect(merged).toMatchObject({
      total_input_tokens: 150,
      total_output_tokens: 30,
      total_cache_read: 450,
      total_cache_write: 40,
      total_cost_usd: 2,
      total_cost_krw: 2_760,
      message_count: 5,
      session_count: 3,
    });
    expect(merged.by_source.map((item) => item.source)).toEqual(["claude", "codex"]);
    expect(merged.by_model.map((item) => item.model)).toEqual(["claude-opus-4-7", "gpt-5.6-sol"]);
  });
});

describe("mergeSummaries with Hermes", () => {
  it("통합 합계에 Hermes를 더하고 같은 모델은 Claude Code 행과 합친다", () => {
    const hermes: Summary = {
      total_input_tokens: 7,
      total_output_tokens: 3,
      total_cache_read: 11,
      total_cache_write: 13,
      total_cost_usd: 0.25,
      total_cost_krw: 345,
      message_count: 4,
      session_count: 1,
      by_source: [{ source: "hermes", input_tokens: 7, output_tokens: 3, cost_usd: 0.25 }],
      by_model: [
        {
          model: "claude-opus-4-7",
          input_tokens: 7,
          output_tokens: 3,
          cache_read: 11,
          cache_write: 13,
          cost_usd: 0.25,
        },
      ],
    };

    const merged = mergeSummaries([CLAUDE_SUMMARY, CODEX_SUMMARY, hermes]);

    expect(merged).toMatchObject({
      total_input_tokens: 157,
      total_output_tokens: 33,
      total_cache_read: 461,
      total_cache_write: 53,
      total_cost_usd: 2.25,
      total_cost_krw: 3_105,
      message_count: 9,
      session_count: 4,
    });
    expect(merged.by_source.map((item) => item.source)).toEqual(["claude", "codex", "hermes"]);
    expect(merged.by_model.find((item) => item.model === "claude-opus-4-7")).toMatchObject({
      input_tokens: 107,
      cache_write: 53,
      cost_usd: 1.75,
    });
  });
});

describe("selectForScope", () => {
  it("통합은 두 source를 결합하고 개별 scope는 하나만 고른다", () => {
    const pair = { claude: ["claude"], codex: ["codex"] };

    expect(selectForScope("combined", pair, (items) => items.flat())).toEqual(["claude", "codex"]);
    expect(selectForScope("claude", pair, (items) => items.flat())).toEqual(["claude"]);
    expect(selectForScope("codex", pair, (items) => items.flat())).toEqual(["codex"]);
  });
});

describe("mergeDayCounts", () => {
  it("같은 KST 날짜의 Claude와 Codex 활동량과 비용을 합친다", () => {
    expect(
      mergeDayCounts([
        [{ date: "2026-07-13", count: 2, cost_usd: 1.25 }],
        [
          { date: "2026-07-12", count: 1, cost_usd: 0.5 },
          { date: "2026-07-13", count: 3, cost_usd: 0.75 },
        ],
      ])
    ).toEqual([
      { date: "2026-07-12", count: 1, cost_usd: 0.5 },
      { date: "2026-07-13", count: 5, cost_usd: 2 },
    ]);
  });
});
