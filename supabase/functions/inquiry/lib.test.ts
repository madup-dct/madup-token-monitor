import { describe, expect, it, vi } from "vitest";
import {
  BODY_MAX_BYTES,
  IMAGE_MAX_BYTES,
  InquiryError,
  SCREEN_LABELS,
  SlackNetworkError,
  SlackRejectedError,
  buildHeader,
  createSlackApi,
  decodeImage,
  escapeMrkdwn,
  formatKst,
  handleRequest,
  messageBlocks,
  validateBody,
  type Bytes,
  type Deps,
  type SlackApi,
  type SlotStore,
  type TakeResult,
} from "./lib.ts";

const JPEG_MAGIC = [0xff, 0xd8, 0xff, 0xe0];
const PNG_MAGIC = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
const REQUEST_ID = "8f0c2b1e-4b7a-4a51-9f0e-6a2d3c1b9e77";
const TOKEN = "user-jwt-token-value";

function dataUrl(kind: "jpeg" | "png", magic: number[], size = 64): string {
  const bytes = new Uint8Array(size).fill(0x41);
  magic.forEach((b, i) => (bytes[i] = b));
  let binary = "";
  for (const b of bytes) binary += String.fromCharCode(b);
  return `data:image/${kind};base64,${btoa(binary)}`;
}

const JPEG = dataUrl("jpeg", JPEG_MAGIC);
const PNG = dataUrl("png", PNG_MAGIC);

function body(overrides: Record<string, unknown> = {}) {
  return {
    requestId: REQUEST_ID,
    message: "팀 화면 그래프가 잘려요",
    screen: "team",
    appVersion: "0.9.16",
    images: [],
    ...overrides,
  };
}

function expectInvalid(fn: () => unknown, field: string, index?: number) {
  try {
    fn();
  } catch (e) {
    expect(e).toBeInstanceOf(InquiryError);
    const err = e as InquiryError;
    expect(err.status).toBe(400);
    expect(err.code).toBe("INQUIRY_INVALID");
    expect(err.extra.field).toBe(field);
    if (index !== undefined) expect(err.extra.index).toBe(index);
    return;
  }
  throw new Error("expected INQUIRY_INVALID");
}

describe("validateBody", () => {
  it("정상 본문: 글 앞뒤 공백 제거, requestId 소문자, images 생략 시 0장", () => {
    const rest: Record<string, unknown> = body({
      message: "  안녕\n두 줄  ",
      requestId: REQUEST_ID.toUpperCase(),
    });
    delete rest.images;
    const input = validateBody(rest);
    expect(input.message).toBe("안녕\n두 줄");
    expect(input.requestId).toBe(REQUEST_ID);
    expect(input.images).toEqual([]);
  });

  it("빈 글·공백만 있는 글·문자열 아닌 글은 거절", () => {
    expectInvalid(() => validateBody(body({ message: "" })), "message");
    expectInvalid(() => validateBody(body({ message: "   \n\t " })), "message");
    expectInvalid(() => validateBody(body({ message: 3 })), "message");
  });

  it("글 2,000자는 받고 2,001자는 거절", () => {
    expect(validateBody(body({ message: "가".repeat(2000) })).message).toHaveLength(2000);
    expectInvalid(() => validateBody(body({ message: "가".repeat(2001) })), "message");
  });

  it("이미지 3장은 받고 4장은 거절", () => {
    expect(validateBody(body({ images: [JPEG, PNG, JPEG] })).images.map((i) => i.ext)).toEqual([
      "jpg",
      "png",
      "jpg",
    ]);
    expectInvalid(() => validateBody(body({ images: [JPEG, PNG, JPEG, PNG] })), "images");
  });

  it("머리와 첫 바이트가 다르면 거절(JPEG 머리 + PNG 바이트)", () => {
    const fake = `data:image/jpeg;base64,${PNG.split(",")[1]}`;
    expectInvalid(() => validateBody(body({ images: [JPEG, fake] })), "images", 1);
  });

  it("JPEG·PNG 외 형식, 깨진 base64, 문자열 아닌 이미지는 거절", () => {
    expectInvalid(
      () => validateBody(body({ images: ["data:image/gif;base64,R0lGODlh"] })),
      "images",
      0
    );
    expectInvalid(
      () => validateBody(body({ images: ["data:image/png;base64,@@@@"] })),
      "images",
      0
    );
    expectInvalid(() => validateBody(body({ images: [123] })), "images", 0);
    expectInvalid(() => validateBody(body({ images: "x" })), "images");
  });

  it("장당 2MiB 는 받고 2MiB+1 바이트는 거절", () => {
    expect(decodeImage(dataUrl("jpeg", JPEG_MAGIC, IMAGE_MAX_BYTES), 0).bytes.length).toBe(
      IMAGE_MAX_BYTES
    );
    expectInvalid(
      () => decodeImage(dataUrl("jpeg", JPEG_MAGIC, IMAGE_MAX_BYTES + 1), 2),
      "images",
      2
    );
  });

  it("화면 코드는 허용 목록만(경로·ID·프로토타입 키 거절)", () => {
    for (const screen of Object.keys(SCREEN_LABELS))
      expect(validateBody(body({ screen })).screen).toBe(screen);
    for (const screen of ["user_detail/123", "/team", "__proto__", "toString", "", null]) {
      expectInvalid(() => validateBody(body({ screen })), "screen");
    }
  });

  it("앱 버전·요청 번호 형식 검사, 객체 아닌 본문 거절", () => {
    expect(validateBody(body({ appVersion: "1.2.3-beta.1" })).appVersion).toBe("1.2.3-beta.1");
    expectInvalid(() => validateBody(body({ appVersion: "v0.9.16" })), "appVersion");
    expectInvalid(() => validateBody(body({ appVersion: "0.9" })), "appVersion");
    expectInvalid(() => validateBody(body({ requestId: "not-a-uuid" })), "requestId");
    expectInvalid(() => validateBody([body()]), "body");
    expectInvalid(() => validateBody(null), "body");
  });
});

describe("슬랙 메시지", () => {
  const reporter = { name: "홍<!channel>&길동", email: "hong@madup.com" };
  const header = buildHeader({
    inquiryId: "TM-42",
    screen: "team",
    appVersion: "0.9.16",
    reporter,
    sentAt: new Date("2026-12-18T05:07:00Z"),
  });

  it("알림 글: 접수번호·화면명·버전·이름(이메일), 제어 문법 이스케이프", () => {
    expect(header.text).toBe(
      "토큰 모니터 문의 · TM-42 · 내 팀 · v0.9.16 · 홍&lt;!channel&gt;&amp;길동(hong@madup.com)"
    );
  });

  it("블록의 mrkdwn 은 모두 verbatim 이고 이름이 이스케이프된다", () => {
    const serialized = JSON.stringify(header.blocks);
    expect(serialized).not.toContain("<!channel>");
    expect(serialized).toContain("홍&lt;!channel&gt;&amp;길동");
    const texts = JSON.parse(serialized)
      .flatMap((b: { text?: unknown; fields?: unknown[] }) => [b.text, ...(b.fields ?? [])])
      .filter(Boolean);
    expect(texts.length).toBe(4);
    for (const t of texts) expect(t).toMatchObject({ type: "mrkdwn", verbatim: true });
    expect(serialized).toContain("2026-12-18 14:07 KST");
  });

  it("사용자 글은 rich_text 원문 그대로(이스케이프 없음)", () => {
    const raw = "<!here> a & b\n\n  <@U123> :smile:";
    expect(messageBlocks(raw)).toEqual([
      {
        type: "rich_text",
        elements: [{ type: "rich_text_section", elements: [{ type: "text", text: raw }] }],
      },
    ]);
  });

  it("escapeMrkdwn·formatKst", () => {
    expect(escapeMrkdwn("a<b>&c")).toBe("a&lt;b&gt;&amp;c");
    expect(formatKst(new Date("2026-12-31T15:30:00Z"))).toBe("2027-01-01 00:30");
  });
});

describe("createSlackApi", () => {
  function fakeFetch(responses: Array<Record<string, unknown> | Error | Response>) {
    const calls: Array<{ url: string; init?: RequestInit }> = [];
    const fn = vi.fn(async (url: string, init?: RequestInit) => {
      calls.push({ url, init });
      const next = responses.shift();
      if (next instanceof Error) throw next;
      if (next instanceof Response) return next;
      return new Response(JSON.stringify(next ?? { ok: true }));
    });
    return { fn, calls };
  }

  it("postMessage: 토큰 헤더, link_names·unfurl 끔, thread_ts", async () => {
    const { fn, calls } = fakeFetch([{ ok: true, ts: "111.222" }]);
    const api = createSlackApi("xoxb-test", "http://mock/api/", fn);
    expect(await api.postMessage("C1", "t", [], "100.1")).toBe("111.222");
    expect(calls[0].url).toBe("http://mock/api/chat.postMessage");
    expect((calls[0].init?.headers as Record<string, string>).Authorization).toBe(
      "Bearer xoxb-test"
    );
    expect(JSON.parse(String(calls[0].init?.body))).toMatchObject({
      channel: "C1",
      thread_ts: "100.1",
      link_names: false,
      unfurl_links: false,
      unfurl_media: false,
    });
  });

  it("ok=false 는 SlackRejectedError, 통신 오류·JSON 아님은 SlackNetworkError", async () => {
    await expect(
      createSlackApi(
        "t",
        "http://m",
        fakeFetch([{ ok: false, error: "channel_not_found" }]).fn
      ).postMessage("C", "t", [])
    ).rejects.toBeInstanceOf(SlackRejectedError);
    await expect(
      createSlackApi("t", "http://m", fakeFetch([new TypeError("down")]).fn).postMessage(
        "C",
        "t",
        []
      )
    ).rejects.toBeInstanceOf(SlackNetworkError);
    await expect(
      createSlackApi("t", "http://m", fakeFetch([new Response("<html>")]).fn).deleteMessage(
        "C",
        "1"
      )
    ).rejects.toBeInstanceOf(SlackNetworkError);
  });

  it("uploadImage: 주소 받기 → 토큰 없이 바이트 업로드 → 스레드에 완료", async () => {
    const { fn, calls } = fakeFetch([
      { ok: true, upload_url: "http://files/up/1", file_id: "F1" },
      new Response("OK", { status: 200 }),
      { ok: true },
    ]);
    const bytes = new Uint8Array([1, 2, 3]) as Bytes;
    await createSlackApi("xoxb", "http://m", fn).uploadImage(
      "C1",
      "9.9",
      bytes,
      "TM-1-1.jpg",
      "이미지 1"
    );
    expect(calls.map((c) => c.url)).toEqual([
      "http://m/files.getUploadURLExternal",
      "http://files/up/1",
      "http://m/files.completeUploadExternal",
    ]);
    expect(String(calls[0].init?.body)).toBe("filename=TM-1-1.jpg&length=3");
    expect((calls[1].init?.headers as Record<string, string>).Authorization).toBeUndefined();
    const done = new URLSearchParams(String(calls[2].init?.body));
    expect(done.get("channel_id")).toBe("C1");
    expect(done.get("thread_ts")).toBe("9.9");
    expect(JSON.parse(done.get("files") ?? "[]")).toEqual([{ id: "F1", title: "이미지 1" }]);
  });

  it("업로드 주소 POST 가 실패하면 SlackNetworkError", async () => {
    const { fn } = fakeFetch([
      { ok: true, upload_url: "http://files/up/1", file_id: "F1" },
      new Response("no", { status: 500 }),
    ]);
    await expect(
      createSlackApi("x", "http://m", fn).uploadImage(
        "C",
        "1",
        new Uint8Array([1]) as Bytes,
        "a.jpg",
        "t"
      )
    ).rejects.toBeInstanceOf(SlackNetworkError);
  });
});

describe("handleRequest", () => {
  type Harness = {
    deps: Deps;
    slack: {
      postMessage: ReturnType<typeof vi.fn>;
      deleteMessage: ReturnType<typeof vi.fn>;
      uploadImage: ReturnType<typeof vi.fn>;
    };
    store: {
      take: ReturnType<typeof vi.fn>;
      finish: ReturnType<typeof vi.fn>;
      release: ReturnType<typeof vi.fn>;
    };
    logs: Array<[string, Record<string, unknown>]>;
  };

  function harness(
    opts: { take?: TakeResult | Error; user?: boolean; configured?: boolean } = {}
  ): Harness {
    const logs: Harness["logs"] = [];
    let n = 0;
    const slack = {
      postMessage: vi.fn(async () => `100.${++n}`),
      deleteMessage: vi.fn(async () => undefined),
      uploadImage: vi.fn(async () => undefined),
    };
    const take = opts.take ?? { outcome: "ok", id: 7 };
    const store = {
      take: vi.fn(async () => {
        if (take instanceof Error) throw take;
        return take;
      }),
      finish: vi.fn(async () => true),
      release: vi.fn(async () => true),
    };
    const deps: Deps = {
      getUser: vi.fn(async (token: string) =>
        opts.user === false || token !== TOKEN
          ? null
          : { id: "u-1", reporter: { name: "홍길동", email: "hong@madup.com" } }
      ),
      store: vi.fn(() => store as unknown as SlotStore),
      slack: opts.configured === false ? null : (slack as unknown as SlackApi),
      channel: opts.configured === false ? null : "C-INQ",
      now: () => new Date("2026-12-18T05:07:00Z"),
      log: (event, fields) => logs.push([event, fields]),
    };
    return { deps, slack, store, logs };
  }

  function request(
    payload: unknown,
    init: { token?: string | null; method?: string; headers?: Record<string, string> } = {}
  ) {
    const headers: Record<string, string> = { "content-type": "application/json", ...init.headers };
    if (init.token !== null) headers.authorization = `Bearer ${init.token ?? TOKEN}`;
    const method = init.method ?? "POST";
    return new Request("http://local/functions/v1/inquiry", {
      method,
      headers,
      body:
        method === "POST"
          ? typeof payload === "string"
            ? payload
            : JSON.stringify(payload)
          : undefined,
    });
  }

  async function call(h: Harness, req: Request) {
    const res = await handleRequest(req, h.deps);
    const text = await res.text();
    return { res, text, json: text && text !== "ok" ? JSON.parse(text) : null };
  }

  it("OPTIONS 는 CORS 200, GET 은 405", async () => {
    const h = harness();
    const pre = await call(h, request(null, { method: "OPTIONS" }));
    expect(pre.res.status).toBe(200);
    expect(pre.res.headers.get("access-control-allow-headers")).toContain("authorization");
    const get = await call(h, request(null, { method: "GET" }));
    expect(get.res.status).toBe(405);
    expect(get.json.code).toBe("METHOD_NOT_ALLOWED");
  });

  it("토큰 없음·무효 토큰은 401 이고 칸을 잡지 않는다", async () => {
    const h = harness();
    expect((await call(h, request(body(), { token: null }))).json).toMatchObject({
      code: "UNAUTHORIZED",
    });
    expect((await call(h, request(body(), { token: "expired" }))).res.status).toBe(401);
    // 필드가 틀려도 사용자 확인이 먼저다(비로그인 요청은 이미지 디코딩을 하지 않는다)
    expect((await call(h, request(body({ message: "" }), { token: "expired" }))).res.status).toBe(
      401
    );
    expect(h.store.take).not.toHaveBeenCalled();
    expect(h.slack.postMessage).not.toHaveBeenCalled();
  });

  it("본문 검증 실패는 400(field 포함)이고 칸을 잡지 않는다", async () => {
    const h = harness();
    const r = await call(h, request(body({ message: "" })));
    expect(r.res.status).toBe(400);
    expect(r.json).toMatchObject({ code: "INQUIRY_INVALID", field: "message" });
    expect((await call(h, request("{not json"))).json).toMatchObject({
      code: "INQUIRY_INVALID",
      field: "body",
    });
    const big = await call(
      h,
      request(body(), { headers: { "content-length": String(BODY_MAX_BYTES + 1) } })
    );
    expect(big.json).toMatchObject({ code: "INQUIRY_INVALID", field: "body" });
    expect(h.store.take).not.toHaveBeenCalled();
  });

  it("시크릿이 없으면 503", async () => {
    const h = harness({ configured: false });
    const r = await call(h, request(body()));
    expect(r.res.status).toBe(503);
    expect(r.json.code).toBe("INQUIRY_NOT_CONFIGURED");
    expect(h.store.take).not.toHaveBeenCalled();
  });

  it("10분 5건 초과는 429 + retryAfter + Retry-After 헤더, 슬랙 호출 없음", async () => {
    const h = harness({ take: { outcome: "rate_limited", retry_after: 125.2 } });
    const r = await call(h, request(body()));
    expect(r.res.status).toBe(429);
    expect(r.json).toMatchObject({ code: "INQUIRY_RATE_LIMITED", retryAfter: 126 });
    expect(r.res.headers.get("retry-after")).toBe("126");
    expect(h.slack.postMessage).not.toHaveBeenCalled();
    expect(h.store.release).not.toHaveBeenCalled();
  });

  it("같은 requestId 처리 중이면 409, 이미 접수됐으면 다시 게시하지 않고 저장된 결과", async () => {
    const busy = harness({ take: { outcome: "in_progress", id: 7, retry_after: 30 } });
    const r1 = await call(busy, request(body()));
    expect(r1.res.status).toBe(409);
    expect(r1.json).toMatchObject({ code: "INQUIRY_IN_PROGRESS", retryAfter: 30 });

    const dup = harness({
      take: { outcome: "duplicate", id: 7, attachments_attached: 2, attachments_failed: 1 },
    });
    const r2 = await call(dup, request(body({ images: [JPEG] })));
    expect(r2.res.status).toBe(200);
    expect(r2.json).toEqual({
      accepted: true,
      inquiryId: "TM-7",
      attachmentsAttached: 2,
      attachmentsFailed: 1,
      duplicate: true,
    });
    expect(dup.slack.postMessage).not.toHaveBeenCalled();
    expect(dup.slack.uploadImage).not.toHaveBeenCalled();
  });

  it("정상 접수(이미지 0장): 본 메시지 1 + 스레드 글 1, 결과 저장", async () => {
    const h = harness();
    const r = await call(h, request(body()));
    expect(r.res.status).toBe(200);
    expect(r.json).toEqual({
      accepted: true,
      inquiryId: "TM-7",
      attachmentsAttached: 0,
      attachmentsFailed: 0,
      duplicate: false,
    });
    expect(h.store.take).toHaveBeenCalledWith(REQUEST_ID);
    expect(h.slack.postMessage).toHaveBeenCalledTimes(2);
    const [headerCall, threadCall] = h.slack.postMessage.mock.calls;
    expect(headerCall[0]).toBe("C-INQ");
    expect(headerCall[1]).toBe(
      "토큰 모니터 문의 · TM-7 · 내 팀 · v0.9.16 · 홍길동(hong@madup.com)"
    );
    expect(headerCall[3]).toBeUndefined();
    expect(threadCall[3]).toBe("100.1");
    expect(threadCall[2]).toEqual(messageBlocks("팀 화면 그래프가 잘려요"));
    expect(h.store.finish).toHaveBeenCalledWith(7, "100.1", 0, 0);
    expect(h.store.release).not.toHaveBeenCalled();
    expect(r.res.headers.get("access-control-allow-origin")).toBe("*");
  });

  it("이미지 3장 중 1장 실패: 글은 접수, attached 2 / failed 1, 순서대로 이름 붙임", async () => {
    const h = harness();
    h.slack.uploadImage
      .mockImplementationOnce(async () => undefined)
      .mockImplementationOnce(async () => {
        throw new SlackRejectedError("files.completeUploadExternal", "not_in_channel");
      });
    const r = await call(h, request(body({ images: [JPEG, PNG, JPEG] })));
    expect(r.res.status).toBe(200);
    expect(r.json).toMatchObject({ attachmentsAttached: 2, attachmentsFailed: 1 });
    expect(h.slack.uploadImage.mock.calls.map((c) => [c[3], c[4]])).toEqual([
      ["TM-7-1.jpg", "이미지 1"],
      ["TM-7-2.png", "이미지 2"],
      ["TM-7-3.jpg", "이미지 3"],
    ]);
    expect(h.store.finish).toHaveBeenCalledWith(7, "100.1", 2, 1);
  });

  it("본 메시지 게시 실패: 502, 칸 반환, 지울 메시지 없음", async () => {
    const h = harness();
    h.slack.postMessage.mockRejectedValueOnce(
      new SlackRejectedError("chat.postMessage", "not_in_channel")
    );
    const r = await call(h, request(body()));
    expect(r.res.status).toBe(502);
    expect(r.json.code).toBe("INQUIRY_SLACK_FAILED");
    expect(h.store.release).toHaveBeenCalledWith(7);
    expect(h.slack.deleteMessage).not.toHaveBeenCalled();
    expect(h.store.finish).not.toHaveBeenCalled();
  });

  it("스레드 글을 슬랙이 거절: 본 메시지 삭제 + 칸 반환 + 502", async () => {
    const h = harness();
    h.slack.postMessage
      .mockImplementationOnce(async () => "100.1")
      .mockRejectedValueOnce(new SlackRejectedError("chat.postMessage", "invalid_blocks"));
    const r = await call(h, request(body()));
    expect(r.res.status).toBe(502);
    expect(h.slack.deleteMessage).toHaveBeenCalledWith("C-INQ", "100.1");
    expect(h.store.release).toHaveBeenCalledWith(7);
  });

  it("스레드 글 통신 오류: 글이 올라갔을 수 있어 본 메시지는 남기고 칸만 반환", async () => {
    const h = harness();
    h.slack.postMessage
      .mockImplementationOnce(async () => "100.1")
      .mockRejectedValueOnce(new SlackNetworkError("chat.postMessage"));
    const r = await call(h, request(body()));
    expect(r.res.status).toBe(502);
    expect(h.slack.deleteMessage).not.toHaveBeenCalled();
    expect(h.store.release).toHaveBeenCalledWith(7);
  });

  it("결과 저장 실패는 이미 게시됐으므로 200, 칸은 지우지 않는다", async () => {
    const h = harness();
    h.store.finish.mockRejectedValueOnce(new Error("rpc finish_inquiry failed: 500"));
    const r = await call(h, request(body()));
    expect(r.res.status).toBe(200);
    expect(h.store.release).not.toHaveBeenCalled();
    expect(h.logs.map(([e]) => e)).toContain("inquiry_finish_not_saved");
  });

  it("칸 잡기(DB) 실패는 500 INQUIRY_INTERNAL, 슬랙 호출 없음", async () => {
    const h = harness({ take: new Error("rpc take_inquiry_slot failed: PGRST202") });
    const r = await call(h, request(body()));
    expect(r.res.status).toBe(500);
    expect(r.json.code).toBe("INQUIRY_INTERNAL");
    expect(h.slack.postMessage).not.toHaveBeenCalled();
  });

  it("응답·로그에 토큰과 문의 본문이 없다", async () => {
    const h = harness();
    const secretText = "비밀번호는 hunter2 입니다";
    const ok = await call(h, request(body({ message: secretText, images: [JPEG] })));
    const bad = await call(h, request(body({ message: "" })));
    const all = [ok.text, bad.text, JSON.stringify(h.logs)].join("\n");
    expect(all).not.toContain(TOKEN);
    expect(all).not.toContain(secretText);
    expect(all).not.toContain(JPEG.slice(30, 60));
    expect(h.logs.find(([e]) => e === "inquiry_posted")?.[1]).toMatchObject({
      user_id: "u-1",
      inquiry_id: "TM-7",
      length: secretText.length,
    });
  });
});
