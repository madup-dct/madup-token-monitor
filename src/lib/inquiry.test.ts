import { describe, it, expect } from "vitest";
import {
  INQUIRY_IMAGE_MAX_BYTES,
  INQUIRY_MAX_IMAGES,
  INQUIRY_MAX_LENGTH,
  InquiryError,
  WEB_APP_VERSION,
  attachmentRoom,
  captureFits,
  captureStateFromError,
  dataUrlBytes,
  draftFingerprint,
  errorFromResponse,
  fitWithin,
  inquiryErrorMessage,
  isAcceptableSource,
  isSendableImage,
  normalizeAppVersion,
  requestFor,
  screenFromPath,
  sendInquiry,
  sentMessage,
  validateDraft,
  type InquiryPayload,
  type InquiryResponse,
  type InquiryTransport,
} from "./inquiry";

/// 디코딩 뒤 bytes 바이트가 되는 JPEG data URL.
function jpeg(bytes: number): string {
  const groups = Math.ceil(bytes / 3);
  const pad = groups * 3 - bytes;
  return `data:image/jpeg;base64,${"A".repeat(groups * 4 - pad)}${"=".repeat(pad)}`;
}

const PAYLOAD: InquiryPayload = {
  requestId: "8f0c2b1e-4b7a-4a51-9f0e-6a2d3c1b9e77",
  message: "팀 화면에서 그래프가 잘려요",
  screen: "team",
  appVersion: "0.9.16",
  images: [],
};

const OK = {
  status: 200,
  data: {
    accepted: true,
    inquiryId: "TM-42",
    attachmentsAttached: 0,
    attachmentsFailed: 0,
    duplicate: false,
  },
};

function transport(responses: Array<InquiryResponse | Error>, refreshOk = true) {
  const sent: InquiryPayload[] = [];
  const sleeps: number[] = [];
  let refreshes = 0;
  const t: InquiryTransport = {
    async post(payload) {
      sent.push(payload);
      const next = responses.shift();
      if (!next) throw new Error("no more responses");
      if (next instanceof Error) throw next;
      return next;
    },
    async refresh() {
      refreshes++;
      return refreshOk;
    },
    async sleep(ms) {
      sleeps.push(ms);
    },
  };
  return { t, sent, sleeps, refreshes: () => refreshes };
}

describe("screenFromPath — 화면 코드 고정", () => {
  it.each([
    ["/", "dashboard"],
    ["/team", "team"],
    ["/team/", "team"],
    ["/team/company", "company"],
    ["/team/manage", "team_manage"],
    ["/team/admin", "admin"],
    ["/limits", "limits"],
    ["/settings", "settings"],
    ["/user/0b9d-uuid", "user_detail"],
    ["/user/a/b", "other"],
    ["/login", "other"],
    ["/unknown", "other"],
  ])("%s → %s", (path, screen) => {
    expect(screenFromPath(path)).toBe(screen);
  });

  it("사용자 ID 는 화면 코드에 남지 않는다", () => {
    expect(screenFromPath("/user/123e4567-e89b-12d3-a456-426614174000")).toBe("user_detail");
  });
});

describe("normalizeAppVersion", () => {
  it("서버 형식이면 그대로", () => {
    expect(normalizeAppVersion("0.9.16")).toBe("0.9.16");
    expect(normalizeAppVersion("1.2.3-beta.1")).toBe("1.2.3-beta.1");
  });
  it("없거나 형식 밖이면 웹 표시", () => {
    expect(normalizeAppVersion(null)).toBe(WEB_APP_VERSION);
    expect(normalizeAppVersion("v0.9")).toBe(WEB_APP_VERSION);
  });
});

describe("validateDraft — 2,000자·3장", () => {
  it("빈 글(공백만)은 empty", () => {
    expect(validateDraft("  \n ", [])).toBe("empty");
  });
  it("2,000자는 통과, 2,001자는 tooLong", () => {
    expect(validateDraft("가".repeat(INQUIRY_MAX_LENGTH), [])).toBeNull();
    expect(validateDraft("가".repeat(INQUIRY_MAX_LENGTH + 1), [])).toBe("tooLong");
  });
  it("앞뒤 공백은 길이에 넣지 않는다", () => {
    expect(validateDraft(` ${"a".repeat(INQUIRY_MAX_LENGTH)} `, [])).toBeNull();
  });
  it("3장은 통과, 4장은 tooManyImages", () => {
    const img = jpeg(10);
    expect(validateDraft("글", [img, img, img])).toBeNull();
    expect(validateDraft("글", [img, img, img, img])).toBe("tooManyImages");
  });
  it("2MiB 초과·형식 밖 이미지는 imageInvalid", () => {
    expect(validateDraft("글", [jpeg(INQUIRY_IMAGE_MAX_BYTES + 1)])).toBe("imageInvalid");
    expect(validateDraft("글", ["data:image/gif;base64,AAAA"])).toBe("imageInvalid");
  });
});

describe("이미지 상한", () => {
  it("dataUrlBytes 는 패딩을 뺀 디코딩 크기", () => {
    expect(dataUrlBytes(jpeg(1))).toBe(1);
    expect(dataUrlBytes(jpeg(2))).toBe(2);
    expect(dataUrlBytes(jpeg(3))).toBe(3);
    expect(dataUrlBytes(jpeg(1000))).toBe(1000);
  });
  it("2MiB 경계", () => {
    expect(isSendableImage(jpeg(INQUIRY_IMAGE_MAX_BYTES))).toBe(true);
    expect(isSendableImage(jpeg(INQUIRY_IMAGE_MAX_BYTES + 1))).toBe(false);
    expect(isSendableImage("data:image/png;base64,iVBORw0KGgo=")).toBe(true);
    expect(isSendableImage("data:image/jpeg;base64,")).toBe(false);
  });
  it("원본은 이미지이고 20MiB 이하만 받는다", () => {
    expect(isAcceptableSource("image/png", 1024)).toBe(true);
    expect(isAcceptableSource("image/heic", 20 * 1024 * 1024)).toBe(true);
    expect(isAcceptableSource("image/png", 20 * 1024 * 1024 + 1)).toBe(false);
    expect(isAcceptableSource("application/pdf", 10)).toBe(false);
  });
  it("fitWithin 은 긴 변 2,000px 로 줄이고 키우지 않는다", () => {
    expect(fitWithin(2880, 1800)).toEqual({ width: 2000, height: 1250 });
    expect(fitWithin(1800, 2880)).toEqual({ width: 1250, height: 2000 });
    expect(fitWithin(800, 600)).toEqual({ width: 800, height: 600 });
  });
  it("캡처 포함 합계 3장", () => {
    expect(attachmentRoom({ captureIncluded: true, attachments: 0, adding: 0 })).toBe(2);
    expect(attachmentRoom({ captureIncluded: false, attachments: 0, adding: 0 })).toBe(
      INQUIRY_MAX_IMAGES
    );
    expect(attachmentRoom({ captureIncluded: true, attachments: 1, adding: 1 })).toBe(0);
    expect(attachmentRoom({ captureIncluded: true, attachments: 3, adding: 0 })).toBe(0);
    expect(captureFits(2, 0)).toBe(true);
    expect(captureFits(2, 1)).toBe(false);
  });
});

describe("requestId — 같은 문의 재전송은 같은 값", () => {
  let n = 0;
  const newId = () => `id-${++n}`;
  it("내용이 같으면 재사용, 바뀌면 새로", () => {
    const fp = draftFingerprint("글", [jpeg(10)]);
    const first = requestFor(null, fp, newId);
    expect(requestFor(first, draftFingerprint(" 글 ", [jpeg(10)]), newId)).toBe(first);
    const changed = requestFor(first, draftFingerprint("글!", [jpeg(10)]), newId);
    expect(changed.requestId).not.toBe(first.requestId);
    const imageRemoved = requestFor(first, draftFingerprint("글", []), newId);
    expect(imageRemoved.requestId).not.toBe(first.requestId);
  });
});

describe("sendInquiry", () => {
  it("200 접수 결과를 돌려준다", async () => {
    const { t, sent } = transport([OK]);
    await expect(sendInquiry(PAYLOAD, t)).resolves.toEqual({
      inquiryId: "TM-42",
      attachmentsAttached: 0,
      attachmentsFailed: 0,
      duplicate: false,
    });
    expect(sent).toHaveLength(1);
  });

  it("401 이면 세션을 1회 갱신하고 같은 requestId 로 재시도", async () => {
    const { t, sent, refreshes } = transport([{ status: 401, data: { code: "UNAUTHORIZED" } }, OK]);
    const result = await sendInquiry(PAYLOAD, t);
    expect(result.inquiryId).toBe("TM-42");
    expect(refreshes()).toBe(1);
    expect(sent.map((p) => p.requestId)).toEqual([PAYLOAD.requestId, PAYLOAD.requestId]);
  });

  it("갱신 뒤에도 401 이면 UNAUTHORIZED(갱신은 1회만)", async () => {
    const { t, refreshes, sent } = transport([
      { status: 401, data: null },
      { status: 401, data: null },
    ]);
    await expect(sendInquiry(PAYLOAD, t)).rejects.toMatchObject({ code: "UNAUTHORIZED" });
    expect(refreshes()).toBe(1);
    expect(sent).toHaveLength(2);
  });

  it("갱신이 실패하면 다시 보내지 않는다", async () => {
    const { t, sent } = transport([{ status: 401, data: null }], false);
    await expect(sendInquiry(PAYLOAD, t)).rejects.toMatchObject({ code: "UNAUTHORIZED" });
    expect(sent).toHaveLength(1);
  });

  it("429 는 retryAfter 를 담아 실패, 문구는 분 단위 올림", async () => {
    const { t } = transport([
      { status: 429, data: { code: "INQUIRY_RATE_LIMITED", message: "잠시 뒤", retryAfter: 61 } },
    ]);
    const err = await sendInquiry(PAYLOAD, t).catch((e) => e);
    expect(err).toBeInstanceOf(InquiryError);
    expect(err.retryAfter).toBe(61);
    expect(inquiryErrorMessage(err)).toEqual({
      key: "inquiry.error.rateLimited",
      values: { minutes: 2 },
    });
  });

  it("429 본문에 retryAfter 가 없으면 Retry-After 헤더", () => {
    const err = errorFromResponse({ status: 429, data: null, retryAfterHeader: "30" });
    expect(err.code).toBe("INQUIRY_RATE_LIMITED");
    expect(err.retryAfter).toBe(30);
    expect(inquiryErrorMessage(err).values).toEqual({ minutes: 1 });
  });

  it("409 는 retryAfter 만큼 기다렸다 1회 재시도", async () => {
    const { t, sleeps, sent } = transport([
      { status: 409, data: { code: "INQUIRY_IN_PROGRESS", retryAfter: 3 } },
      OK,
    ]);
    await expect(sendInquiry(PAYLOAD, t)).resolves.toMatchObject({ inquiryId: "TM-42" });
    expect(sleeps).toEqual([3000]);
    expect(sent).toHaveLength(2);
  });

  it("409 대기가 길면 기다리지 않고 안내", async () => {
    const { t, sleeps } = transport([
      { status: 409, data: { code: "INQUIRY_IN_PROGRESS", retryAfter: 90 } },
    ]);
    await expect(sendInquiry(PAYLOAD, t)).rejects.toMatchObject({ code: "INQUIRY_IN_PROGRESS" });
    expect(sleeps).toEqual([]);
  });

  it("부분 실패: 글은 접수, 못 올린 장수를 안내", async () => {
    const { t } = transport([
      {
        status: 200,
        data: { accepted: true, inquiryId: "TM-7", attachmentsAttached: 1, attachmentsFailed: 2 },
      },
    ]);
    const result = await sendInquiry({ ...PAYLOAD, images: [jpeg(10), jpeg(10), jpeg(10)] }, t);
    expect(result).toMatchObject({
      attachmentsAttached: 1,
      attachmentsFailed: 2,
      duplicate: false,
    });
    expect(sentMessage(result)).toEqual({ key: "inquiry.sent.partial", values: { count: 2 } });
  });

  it("duplicate 는 정상 접수와 같게", async () => {
    const { t } = transport([{ ...OK, data: { ...OK.data, duplicate: true } }]);
    const result = await sendInquiry(PAYLOAD, t);
    expect(result.duplicate).toBe(true);
    expect(sentMessage(result)).toEqual({ key: "inquiry.sent.body" });
  });

  it("통신 실패는 NETWORK", async () => {
    const { t } = transport([new Error("fetch failed")]);
    const err = await sendInquiry(PAYLOAD, t).catch((e) => e);
    expect(err.code).toBe("NETWORK");
    expect(inquiryErrorMessage(err).key).toBe("inquiry.error.network");
  });

  it("200 인데 본문이 계약과 다르면 UNKNOWN", async () => {
    const { t } = transport([{ status: 200, data: { ok: true } }]);
    await expect(sendInquiry(PAYLOAD, t)).rejects.toMatchObject({ code: "UNKNOWN" });
  });

  it.each([
    [
      400,
      { code: "INQUIRY_INVALID", message: "문의 내용을 입력해 주세요", field: "message" },
      "inquiry.error.invalidReason",
    ],
    [400, null, "inquiry.error.invalid"],
    [502, { code: "INQUIRY_SLACK_FAILED" }, "inquiry.error.slackFailed"],
    [503, { code: "INQUIRY_NOT_CONFIGURED" }, "inquiry.error.notConfigured"],
    [500, { code: "INQUIRY_INTERNAL" }, "inquiry.error.unknown"],
    [504, null, "inquiry.error.unknown"],
  ])("%i → 문구 키", async (status, data, key) => {
    const { t } = transport([{ status, data }]);
    const err = await sendInquiry(PAYLOAD, t).catch((e) => e);
    expect(inquiryErrorMessage(err).key).toBe(key);
  });

  it("400 은 서버 문구·필드를 넘긴다", () => {
    const err = errorFromResponse({
      status: 400,
      data: {
        code: "INQUIRY_INVALID",
        message: "이미지 2 형식이 맞지 않습니다",
        field: "images",
        index: 1,
      },
    });
    expect(err).toMatchObject({ code: "INQUIRY_INVALID", field: "images", index: 1 });
    expect(inquiryErrorMessage(err).values).toEqual({ reason: "이미지 2 형식이 맞지 않습니다" });
  });
});

describe("captureStateFromError", () => {
  it("macOS 밖이면 unsupported(캡처 칸 숨김)", () => {
    expect(captureStateFromError("CAPTURE_UNSUPPORTED")).toEqual({ status: "unsupported" });
  });
  it("그 밖 실패는 failed", () => {
    expect(captureStateFromError("CAPTURE_TIMEOUT")).toEqual({ status: "failed" });
    expect(captureStateFromError(new Error("CAPTURE_FAILED: nil image"))).toEqual({
      status: "failed",
    });
  });
});
