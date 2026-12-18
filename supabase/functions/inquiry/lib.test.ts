import { describe, expect, it, vi } from "vitest";
import {
  BODY_MAX_BYTES,
  IMAGE_MAX_BYTES,
  InquiryError,
  SCREEN_LABELS,
  candidateImagePaths,
  decodeImage,
  handleRequest,
  imagePath,
  validateBody,
  type Deps,
  type FinishInput,
  type ImageStore,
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

  it("이미지 3장은 받고 4장은 거절, 형식별 확장자·Content-Type", () => {
    const images = validateBody(body({ images: [JPEG, PNG, JPEG] })).images;
    expect(images.map((i) => [i.ext, i.contentType])).toEqual([
      ["jpg", "image/jpeg"],
      ["png", "image/png"],
      ["jpg", "image/jpeg"],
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

describe("이미지 경로", () => {
  it("버킷 경로는 <id>/<n>.<ext>, 정리 후보는 1~3번 × jpg/png 6개", () => {
    expect(imagePath(7, 2, "png")).toBe("7/2.png");
    expect(candidateImagePaths(7)).toEqual([
      "7/1.jpg",
      "7/1.png",
      "7/2.jpg",
      "7/2.png",
      "7/3.jpg",
      "7/3.png",
    ]);
  });
});

describe("handleRequest", () => {
  type Harness = {
    deps: Deps;
    images: { upload: ReturnType<typeof vi.fn>; remove: ReturnType<typeof vi.fn> };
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
    const images = {
      upload: vi.fn(async (_path: string, _bytes: Uint8Array, _type: string) => undefined),
      remove: vi.fn(async (_paths: string[]) => undefined),
    };
    const take = opts.take ?? { outcome: "ok", id: 7 };
    const store = {
      take: vi.fn(async () => {
        if (take instanceof Error) throw take;
        return take;
      }),
      finish: vi.fn(async (_id: number, _input: FinishInput) => true),
      release: vi.fn(async (_id: number) => true),
    };
    const deps: Deps = {
      getUser: vi.fn(async (token: string) =>
        opts.user === false || token !== TOKEN ? null : { id: "u-1" }
      ),
      store: vi.fn(() => store as unknown as SlotStore),
      images: opts.configured === false ? null : (images as unknown as ImageStore),
      log: (event, fields) => logs.push([event, fields]),
    };
    return { deps, images, store, logs };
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
    expect(h.images.upload).not.toHaveBeenCalled();
  });

  it("본문 검증 실패·본문 과대는 400(field 포함)이고 칸을 잡지 않는다", async () => {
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

  it("서버 키가 없으면 503 이고 칸을 잡지 않는다", async () => {
    const h = harness({ configured: false });
    const r = await call(h, request(body()));
    expect(r.res.status).toBe(503);
    expect(r.json.code).toBe("INQUIRY_NOT_CONFIGURED");
    expect(h.store.take).not.toHaveBeenCalled();
  });

  it("10분 5건 초과는 429 + retryAfter + Retry-After 헤더, 업로드 없음", async () => {
    const h = harness({ take: { outcome: "rate_limited", retry_after: 125.2 } });
    const r = await call(h, request(body({ images: [JPEG] })));
    expect(r.res.status).toBe(429);
    expect(r.json).toMatchObject({ code: "INQUIRY_RATE_LIMITED", retryAfter: 126 });
    expect(r.res.headers.get("retry-after")).toBe("126");
    expect(h.images.upload).not.toHaveBeenCalled();
    expect(h.store.release).not.toHaveBeenCalled();
  });

  it("같은 requestId 처리 중이면 409, 이미 접수됐으면 다시 저장하지 않고 저장된 결과", async () => {
    const busy = harness({ take: { outcome: "in_progress", id: 7, retry_after: 30 } });
    const r1 = await call(busy, request(body()));
    expect(r1.res.status).toBe(409);
    expect(r1.json).toMatchObject({ code: "INQUIRY_IN_PROGRESS", retryAfter: 30 });
    expect(busy.store.release).not.toHaveBeenCalled();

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
    expect(dup.images.upload).not.toHaveBeenCalled();
    expect(dup.store.finish).not.toHaveBeenCalled();
  });

  it("정상 접수(이미지 0장): 본문·화면·버전을 finish 로 저장, 응답 모양 유지", async () => {
    const h = harness();
    const r = await call(h, request(body({ message: "  두 줄\n문의  " })));
    expect(r.res.status).toBe(200);
    expect(r.json).toEqual({
      accepted: true,
      inquiryId: "TM-7",
      attachmentsAttached: 0,
      attachmentsFailed: 0,
      duplicate: false,
    });
    expect(h.store.take).toHaveBeenCalledWith(REQUEST_ID);
    expect(h.store.finish).toHaveBeenCalledWith(7, {
      message: "두 줄\n문의",
      screen: "team",
      appVersion: "0.9.16",
      imagePaths: [],
      failed: 0,
    });
    expect(h.images.upload).not.toHaveBeenCalled();
    expect(h.store.release).not.toHaveBeenCalled();
    expect(r.res.headers.get("access-control-allow-origin")).toBe("*");
  });

  it("이미지 3장: <id>/<n>.<ext> 경로·형식별 Content-Type 으로 순서대로 올리고 경로를 저장", async () => {
    const h = harness();
    const r = await call(h, request(body({ images: [JPEG, PNG, JPEG] })));
    expect(r.res.status).toBe(200);
    expect(r.json).toMatchObject({ attachmentsAttached: 3, attachmentsFailed: 0 });
    expect(h.images.upload.mock.calls.map((c) => [c[0], c[2]])).toEqual([
      ["7/1.jpg", "image/jpeg"],
      ["7/2.png", "image/png"],
      ["7/3.jpg", "image/jpeg"],
    ]);
    expect(h.images.upload.mock.calls[1][1]).toBeInstanceOf(Uint8Array);
    expect(h.store.finish.mock.calls[0][1]).toMatchObject({
      imagePaths: ["7/1.jpg", "7/2.png", "7/3.jpg"],
      failed: 0,
    });
  });

  it("이미지 1장 업로드 실패: 글은 접수, attached 2 / failed 1, 실패한 경로는 저장하지 않음", async () => {
    const h = harness();
    h.images.upload
      .mockImplementationOnce(async () => undefined)
      .mockImplementationOnce(async () => {
        throw new Error("storage upload failed");
      });
    const r = await call(h, request(body({ images: [JPEG, PNG, JPEG] })));
    expect(r.res.status).toBe(200);
    expect(r.json).toMatchObject({ attachmentsAttached: 2, attachmentsFailed: 1 });
    expect(h.store.finish.mock.calls[0][1]).toMatchObject({
      imagePaths: ["7/1.jpg", "7/3.jpg"],
      failed: 1,
    });
    expect(h.logs.find(([e]) => e === "inquiry_image_failed")?.[1]).toEqual({
      inquiry_id: "TM-7",
      index: 2,
    });
  });

  it("본문 저장(finish) 예외: 500, 칸 반환 + 올린 이미지 정리", async () => {
    const h = harness();
    h.store.finish.mockRejectedValueOnce(new Error("rpc finish_inquiry failed: 22023"));
    const r = await call(h, request(body({ images: [PNG] })));
    expect(r.res.status).toBe(500);
    expect(r.json.code).toBe("INQUIRY_INTERNAL");
    expect(h.store.release).toHaveBeenCalledWith(7);
    expect(h.images.remove).toHaveBeenCalledWith(candidateImagePaths(7));
    expect(h.logs.map(([e]) => e)).toContain("inquiry_store_failed");
  });

  it("finish 가 false(이미 pending 아님)여도 500 + 정리", async () => {
    const h = harness();
    h.store.finish.mockResolvedValueOnce(false);
    const r = await call(h, request(body()));
    expect(r.res.status).toBe(500);
    expect(h.store.release).toHaveBeenCalledWith(7);
  });

  it("칸을 못 지웠으면(release=false·예외) 이미지는 지우지 않는다 — 실제로는 접수됐을 수 있음", async () => {
    const h = harness();
    h.store.finish.mockRejectedValueOnce(new Error("network"));
    h.store.release.mockResolvedValueOnce(false);
    expect((await call(h, request(body({ images: [JPEG] })))).res.status).toBe(500);
    expect(h.images.remove).not.toHaveBeenCalled();

    const h2 = harness();
    h2.store.finish.mockRejectedValueOnce(new Error("network"));
    h2.store.release.mockRejectedValueOnce(new Error("network"));
    expect((await call(h2, request(body({ images: [JPEG] })))).res.status).toBe(500);
    expect(h2.images.remove).not.toHaveBeenCalled();
  });

  it("이미지 정리 실패는 응답을 바꾸지 않는다(500 유지)", async () => {
    const h = harness();
    h.store.finish.mockRejectedValueOnce(new Error("x"));
    h.images.remove.mockRejectedValueOnce(new Error("storage remove failed"));
    expect((await call(h, request(body({ images: [JPEG] })))).res.status).toBe(500);
  });

  it("칸 잡기(DB) 실패는 500 INQUIRY_INTERNAL, 업로드·release 없음", async () => {
    const h = harness({ take: new Error("rpc take_inquiry_slot failed: PGRST202") });
    const r = await call(h, request(body({ images: [JPEG] })));
    expect(r.res.status).toBe(500);
    expect(r.json.code).toBe("INQUIRY_INTERNAL");
    expect(h.images.upload).not.toHaveBeenCalled();
    expect(h.store.release).not.toHaveBeenCalled();
  });

  it("응답·로그에 토큰과 문의 본문·이미지가 없다", async () => {
    const h = harness();
    const secretText = "비밀번호는 hunter2 입니다";
    const ok = await call(h, request(body({ message: secretText, images: [JPEG] })));
    const bad = await call(h, request(body({ message: "" })));
    const h2 = harness();
    h2.store.finish.mockRejectedValueOnce(new Error("x"));
    const failed = await call(h2, request(body({ message: secretText })));
    const all = [ok.text, bad.text, failed.text, JSON.stringify(h.logs), JSON.stringify(h2.logs)].join(
      "\n"
    );
    expect(all).not.toContain(TOKEN);
    expect(all).not.toContain(secretText);
    expect(all).not.toContain(JPEG.slice(30, 60));
    expect(h.logs.find(([e]) => e === "inquiry_saved")?.[1]).toEqual({
      user_id: "u-1",
      inquiry_id: "TM-7",
      screen: "team",
      length: secretText.length,
      images: "1/1",
    });
  });
});
