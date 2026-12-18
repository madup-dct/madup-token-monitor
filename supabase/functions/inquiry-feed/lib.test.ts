import { describe, expect, it, vi } from "vitest";
import {
  KEY_HEADER,
  KEY_MAX_LENGTH,
  LIST_MAX,
  PURGE_BATCH,
  SIGNED_URL_TTL_S,
  TRANSITIONS,
  handleFeed,
  normalizeKeyHash,
  sha256Hex,
  timingSafeEqual,
  type FeedDeps,
  type FeedImages,
  type FeedRow,
  type FeedStatus,
  type FeedStore,
} from "./lib.ts";
import { candidateImagePaths } from "../_shared/inquiry_images.ts";

const READ_KEY = "read-key-0123456789abcdef0123456789abcdef";
const WRITE_KEY = "write-key-0123456789abcdef0123456789abcdef";
const SECRET_MESSAGE = "내 비밀번호는 hunter2";

function row(id: number, overrides: Partial<FeedRow> = {}): FeedRow {
  return {
    id,
    created_at: "2026-12-18T01:00:00+00:00",
    status: "new",
    screen: "team",
    app_version: "0.9.16",
    message: SECRET_MESSAGE,
    image_paths: [`${id}/1.png`, `${id}/2.jpg`],
    attachments_failed: 1,
    ...overrides,
  };
}

async function harness(opts: { readHash?: string | null; writeHash?: string | null; wired?: boolean } = {}) {
  const rows = [row(3), row(5), row(9)];
  const logs: Array<[string, Record<string, unknown>]> = [];
  const store = {
    latestId: vi.fn(async () => 9 as number | null),
    list: vi.fn(async (_s: FeedStatus, after: number, limit: number) =>
      rows.filter((r) => r.id > after).slice(0, limit)
    ),
    get: vi.fn(async (id: number) => rows.find((r) => r.id === id) ?? null),
    setStatus: vi.fn(async (_id: number, _f: FeedStatus, _t: FeedStatus, _now: string) => true),
    purgeCandidates: vi.fn(async (_limit: number) => [] as number[]),
    purgeRows: vi.fn(async (ids: number[]) => ids),
  };
  const images = {
    signedPath: vi.fn(
      async (path: string, ttl: number) =>
        `/storage/v1/object/sign/inquiry-images/${path}?token=signed-token-value&ttl=${ttl}`
    ),
    remove: vi.fn(async (_paths: string[]) => undefined),
  };
  const deps: FeedDeps = {
    readKeyHash: opts.readHash === undefined ? await sha256Hex(READ_KEY) : opts.readHash,
    writeKeyHash: opts.writeHash === undefined ? await sha256Hex(WRITE_KEY) : opts.writeHash,
    store: opts.wired === false ? null : (store as unknown as FeedStore),
    images: opts.wired === false ? null : (images as unknown as FeedImages),
    now: () => new Date("2026-12-18T06:00:00Z"),
    log: (event, fields) => logs.push([event, fields]),
  };
  return { deps, store, images, logs };
}

function req(payload: unknown, key: string | null = READ_KEY, method = "POST") {
  const headers: Record<string, string> = { "content-type": "application/json" };
  if (key !== null) headers[KEY_HEADER] = key;
  return new Request("http://local/functions/v1/inquiry-feed", {
    method,
    headers,
    body: method === "POST" ? (typeof payload === "string" ? payload : JSON.stringify(payload)) : undefined,
  });
}

async function call(deps: FeedDeps, r: Request) {
  const res = await handleFeed(r, deps);
  const text = await res.text();
  return { res, text, json: JSON.parse(text) };
}

describe("키 도구", () => {
  it("sha256Hex 는 알려진 값과 같다", async () => {
    expect(await sha256Hex("abc")).toBe(
      "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"
    );
  });

  it("timingSafeEqual: 같으면 true, 한 글자·길이 다르면 false", () => {
    expect(timingSafeEqual("abcd", "abcd")).toBe(true);
    expect(timingSafeEqual("abcd", "abce")).toBe(false);
    expect(timingSafeEqual("abcd", "abc")).toBe(false);
  });

  it("normalizeKeyHash: 64자리 hex 만(대문자·공백 허용), 나머지는 null", () => {
    const h = "A".repeat(64);
    expect(normalizeKeyHash(` ${h} `)).toBe("a".repeat(64));
    expect(normalizeKeyHash("abc")).toBeNull();
    expect(normalizeKeyHash("g".repeat(64))).toBeNull();
    expect(normalizeKeyHash(undefined)).toBeNull();
  });
});

describe("인증·권한", () => {
  it("키 없음·틀린 키·너무 긴 키는 401, 저장소를 부르지 않는다", async () => {
    const h = await harness();
    for (const key of [null, "", "wrong-key", READ_KEY + "x", "k".repeat(KEY_MAX_LENGTH + 1)]) {
      const r = await call(h.deps, req({ action: "head" }, key));
      expect(r.res.status).toBe(401);
      expect(r.json.code).toBe("FEED_UNAUTHORIZED");
    }
    expect(h.store.latestId).not.toHaveBeenCalled();
  });

  it("두 키 해시가 모두 없거나 형식이 틀리면 503", async () => {
    const h = await harness({ readHash: null, writeHash: "not-hex" });
    const r = await call(h.deps, req({ action: "head" }));
    expect(r.res.status).toBe(503);
    expect(r.json.code).toBe("FEED_NOT_CONFIGURED");
  });

  it("서버 키가 없으면(저장소 미연결) 503", async () => {
    const h = await harness({ wired: false });
    expect((await call(h.deps, req({ action: "head" }))).res.status).toBe(503);
  });

  it("읽기 키로 set_status·purge 는 403, 저장소를 바꾸지 않는다", async () => {
    const h = await harness();
    const s = await call(h.deps, req({ action: "set_status", id: 3, from: "new", to: "triaged" }));
    expect(s.res.status).toBe(403);
    expect(s.json.code).toBe("FEED_FORBIDDEN");
    expect((await call(h.deps, req({ action: "purge" }))).res.status).toBe(403);
    expect(h.store.setStatus).not.toHaveBeenCalled();
    expect(h.store.purgeCandidates).not.toHaveBeenCalled();
    expect(h.images.remove).not.toHaveBeenCalled();
  });

  it("쓰기 키는 읽기 동작도 된다(지희 pull --id)", async () => {
    const h = await harness();
    expect((await call(h.deps, req({ action: "head" }, WRITE_KEY))).json).toEqual({ latest_id: 9 });
    expect((await call(h.deps, req({ action: "list" }, WRITE_KEY))).res.status).toBe(200);
  });

  it("POST 아닌 요청 405, 깨진 JSON·모르는 action 400", async () => {
    const h = await harness();
    expect((await call(h.deps, req(null, READ_KEY, "GET"))).res.status).toBe(405);
    expect((await call(h.deps, req("{bad"))).json).toMatchObject({ code: "FEED_INVALID", field: "body" });
    expect((await call(h.deps, req({ action: "drop" }))).json).toMatchObject({ field: "action" });
    expect((await call(h.deps, req({ action: "x".repeat(5000) }))).json).toMatchObject({ field: "body" });
  });
});

describe("head·list", () => {
  it("head 는 pending 을 뺀 최신 id 만", async () => {
    const h = await harness();
    expect((await call(h.deps, req({ action: "head" }))).json).toEqual({ latest_id: 9 });
    h.store.latestId.mockResolvedValueOnce(null);
    expect((await call(h.deps, req({ action: "head" }))).json).toEqual({ latest_id: null });
  });

  it("list 기본값: status=new, after_id=0, limit=20 — 응답에 이름·이메일·user_id 없음", async () => {
    const h = await harness();
    const r = await call(h.deps, req({ action: "list" }));
    expect(h.store.list).toHaveBeenCalledWith("new", 0, 20);
    expect(r.json.items[0]).toEqual({
      inquiry_id: "TM-3",
      id: 3,
      created_at: "2026-12-18T01:00:00+00:00",
      status: "new",
      screen: "team",
      app_version: "0.9.16",
      message: SECRET_MESSAGE,
      image_count: 2,
      images_failed: 1,
    });
    expect(r.text).not.toMatch(/user_id|email|request_id|reporter|name/);
    expect(r.json.next_after_id).toBeNull();
  });

  it("limit 은 최대 50 으로 자르고, 꽉 차면 next_after_id 로 다음 쪽", async () => {
    const h = await harness();
    await call(h.deps, req({ action: "list", limit: 500 }));
    expect(h.store.list).toHaveBeenLastCalledWith("new", 0, LIST_MAX);
    const page = await call(h.deps, req({ action: "list", limit: 2 }));
    expect(page.json.items.map((i: { id: number }) => i.id)).toEqual([3, 5]);
    expect(page.json.next_after_id).toBe(5);
    const next = await call(h.deps, req({ action: "list", limit: 2, after_id: 5 }));
    expect(next.json.items.map((i: { id: number }) => i.id)).toEqual([9]);
    expect(next.json.next_after_id).toBeNull();
  });

  it("status·limit·after_id 형식 오류는 400(pending 조회 불가)", async () => {
    const h = await harness();
    for (const bad of [
      { status: "pending" },
      { status: "posted" },
      { limit: 0 },
      { limit: 1.5 },
      { limit: "10" },
      { after_id: -1 },
    ]) {
      expect((await call(h.deps, req({ action: "list", ...bad }))).res.status).toBe(400);
    }
    expect(h.store.list).not.toHaveBeenCalled();
  });
});

describe("image", () => {
  it("n 번째 경로의 서명 경로(60초)를 돌려준다", async () => {
    const h = await harness();
    const r = await call(h.deps, req({ action: "image", id: 5, n: 2 }));
    expect(r.res.status).toBe(200);
    expect(h.images.signedPath).toHaveBeenCalledWith("5/2.jpg", SIGNED_URL_TTL_S);
    expect(r.json).toMatchObject({ ext: "jpg", expires_in: 60 });
    expect(r.json.path).toMatch(/^\/storage\/v1\/object\/sign\/inquiry-images\/5\/2\.jpg\?token=/);
  });

  it("n 범위 밖 400, 없는 문의·없는 장 404", async () => {
    const h = await harness();
    expect((await call(h.deps, req({ action: "image", id: 5, n: 4 }))).res.status).toBe(400);
    expect((await call(h.deps, req({ action: "image", id: 5, n: 0 }))).res.status).toBe(400);
    expect((await call(h.deps, req({ action: "image", id: 404, n: 1 }))).res.status).toBe(404);
    expect((await call(h.deps, req({ action: "image", id: 5, n: 3 }))).res.status).toBe(404);
    expect(h.images.signedPath).not.toHaveBeenCalled();
  });

  it("서명 경로가 예상 모양이 아니면 500(외부 주소를 내보내지 않음)", async () => {
    const h = await harness();
    h.images.signedPath.mockResolvedValueOnce("https://evil.example/x");
    const r = await call(h.deps, req({ action: "image", id: 5, n: 1 }));
    expect(r.res.status).toBe(500);
    expect(r.text).not.toContain("evil");
  });
});

describe("set_status", () => {
  it("허용 전이표", () => {
    expect(TRANSITIONS).toEqual({
      new: ["triaged", "held"],
      triaged: ["assigned", "held", "done"],
      assigned: ["done", "held"],
      held: ["triaged"],
      done: [],
    });
  });

  it("허용 전이는 조건부 update(id·from) 로 바꾼다", async () => {
    const h = await harness();
    const r = await call(h.deps, req({ action: "set_status", id: 3, from: "new", to: "triaged" }, WRITE_KEY));
    expect(r.res.status).toBe(200);
    expect(r.json).toEqual({ id: 3, inquiry_id: "TM-3", from: "new", to: "triaged" });
    expect(h.store.setStatus).toHaveBeenCalledWith(3, "new", "triaged", "2026-12-18T06:00:00.000Z");
  });

  it("허용되지 않은 전이는 409, 저장소를 부르지 않는다", async () => {
    const h = await harness();
    for (const [from, to] of [
      ["new", "done"],
      ["new", "assigned"],
      ["done", "new"],
      ["held", "assigned"],
    ]) {
      const r = await call(h.deps, req({ action: "set_status", id: 3, from, to }, WRITE_KEY));
      expect(r.res.status).toBe(409);
      expect(r.json.code).toBe("FEED_TRANSITION_NOT_ALLOWED");
    }
    expect(h.store.setStatus).not.toHaveBeenCalled();
  });

  it("0행(현재 상태가 from 과 다름)은 409 + current, 없는 문의는 404", async () => {
    const h = await harness();
    h.store.setStatus.mockResolvedValue(false);
    const r = await call(h.deps, req({ action: "set_status", id: 3, from: "new", to: "triaged" }, WRITE_KEY));
    expect(r.res.status).toBe(409);
    expect(r.json).toMatchObject({ code: "FEED_STATUS_CONFLICT", current: "new" });
    const missing = await call(h.deps, req({ action: "set_status", id: 77, from: "new", to: "held" }, WRITE_KEY));
    expect(missing.res.status).toBe(404);
  });

  it("from·to 가 상태 목록 밖(pending 포함)이면 400", async () => {
    const h = await harness();
    const r = await call(h.deps, req({ action: "set_status", id: 3, from: "pending", to: "new" }, WRITE_KEY));
    expect(r.res.status).toBe(400);
    expect(h.store.setStatus).not.toHaveBeenCalled();
  });
});

describe("purge", () => {
  it("후보가 없으면 아무것도 지우지 않는다", async () => {
    const h = await harness();
    const r = await call(h.deps, req({ action: "purge" }, WRITE_KEY));
    expect(r.json).toEqual({ purged: 0, more: false });
    expect(h.store.purgeCandidates).toHaveBeenCalledWith(PURGE_BATCH);
    expect(h.images.remove).not.toHaveBeenCalled();
  });

  it("이미지(후보 경로 6개씩)를 먼저 지우고 행을 지운다", async () => {
    const h = await harness();
    const order: string[] = [];
    h.store.purgeCandidates.mockResolvedValueOnce([3, 5]);
    h.images.remove.mockImplementationOnce(async () => void order.push("images"));
    h.store.purgeRows.mockImplementationOnce(async (ids: number[]) => {
      order.push("rows");
      return ids;
    });
    const r = await call(h.deps, req({ action: "purge" }, WRITE_KEY));
    expect(r.json).toEqual({ purged: 2, more: false });
    expect(order).toEqual(["images", "rows"]);
    expect(h.images.remove).toHaveBeenCalledWith([...candidateImagePaths(3), ...candidateImagePaths(5)]);
    expect(h.store.purgeRows).toHaveBeenCalledWith([3, 5]);
  });

  it("이미지 삭제가 실패하면 행을 지우지 않고 500", async () => {
    const h = await harness();
    h.store.purgeCandidates.mockResolvedValueOnce([3]);
    h.images.remove.mockRejectedValueOnce(new Error("storage remove failed"));
    expect((await call(h.deps, req({ action: "purge" }, WRITE_KEY))).res.status).toBe(500);
    expect(h.store.purgeRows).not.toHaveBeenCalled();
  });

  it("한 번에 최대 50행(경로 300개), 꽉 차면 more=true", async () => {
    const h = await harness();
    h.store.purgeCandidates.mockResolvedValueOnce(Array.from({ length: 60 }, (_, i) => i + 1));
    const r = await call(h.deps, req({ action: "purge" }, WRITE_KEY));
    expect(r.json).toEqual({ purged: 50, more: true });
    expect(h.images.remove.mock.calls[0][0]).toHaveLength(300);
  });
});

describe("로그·응답 위생", () => {
  it("로그에 키·본문·서명 토큰이 없고, 오류 응답에 키가 없다", async () => {
    const h = await harness();
    await call(h.deps, req({ action: "list" }));
    await call(h.deps, req({ action: "image", id: 5, n: 1 }));
    const denied = await call(h.deps, req({ action: "purge" }));
    const unauth = await call(h.deps, req({ action: "head" }, "wrong-" + READ_KEY));
    const logs = JSON.stringify(h.logs);
    for (const s of [READ_KEY, WRITE_KEY, SECRET_MESSAGE, "signed-token-value"]) {
      expect(logs).not.toContain(s);
    }
    expect(denied.text + unauth.text).not.toContain(READ_KEY);
    expect(h.logs.find(([e]) => e === "inquiry_feed")?.[1]).toEqual({
      action: "list",
      role: "read",
      count: 3,
    });
  });
});
