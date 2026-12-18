/* global window, document, Image, URL, File, Response, setTimeout, crypto */
/// 문의하기 — 앱 쪽 연결(Supabase Edge Function 호출·화면 캡처·이미지 축소·앱 버전).
/// 규칙은 inquiry.ts(순수 함수, 테스트 대상)에 두고 여기는 브라우저·Tauri API 만 다룬다.
import { invoke } from "@tauri-apps/api/core";
import { getVersion } from "@tauri-apps/api/app";
import {
  FunctionsFetchError,
  FunctionsHttpError,
  FunctionsRelayError,
} from "@supabase/supabase-js";
import { supabase } from "@/lib/supabase";
import {
  INQUIRY_IMAGE_MAX_BYTES,
  INQUIRY_JPEG_QUALITIES,
  captureStateFromError,
  dataUrlBytes,
  fitWithin,
  isAcceptableSource,
  normalizeAppVersion,
  type CaptureState,
  type InquiryResponse,
  type InquiryTransport,
} from "@/lib/inquiry";

/// 부를 때마다 확인한다(모듈을 읽는 시점이 아니라).
function isTauri(): boolean {
  return typeof window !== "undefined" && "__TAURI_INTERNALS__" in window;
}

/// 함수 응답을 기다리는 상한. 슬랙 업로드 3장까지 넉넉히(서버 처리 실측 수 초).
const INVOKE_TIMEOUT_MS = 60_000;
/// 모달을 열기 전에 캡처를 기다리는 상한. 넘으면 캡처 없이 연다(늦게 온 결과는 모달이 찍혔을 수 있어 버린다).
export const CAPTURE_WAIT_MS = 1_500;

async function responseOf(context: unknown): Promise<InquiryResponse | null> {
  if (!(context instanceof Response)) return null;
  const data = await context
    .clone()
    .json()
    .catch(() => null);
  return { status: context.status, data, retryAfterHeader: context.headers.get("Retry-After") };
}

export const supabaseInquiryTransport: InquiryTransport = {
  async post(payload) {
    const { data, error } = await supabase.functions.invoke("inquiry", {
      body: payload,
      timeout: INVOKE_TIMEOUT_MS,
    });
    if (!error) return { status: 200, data };
    if (error instanceof FunctionsHttpError || error instanceof FunctionsRelayError) {
      const res = await responseOf(error.context);
      if (res) return res;
    }
    // FunctionsFetchError(통신 실패·시간 초과) 등: 응답을 못 받았다.
    throw error instanceof FunctionsFetchError ? error : new Error("inquiry invoke failed");
  },
  async refresh() {
    const { data, error } = await supabase.auth.refreshSession();
    return !error && Boolean(data.session);
  },
  sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
};

export function newRequestId(): string {
  return crypto.randomUUID();
}

export async function appVersion(): Promise<string> {
  if (!isTauri()) return normalizeAppVersion(null);
  try {
    return normalizeAppVersion(await getVersion());
  } catch {
    return normalizeAppVersion(null);
  }
}

function loadImage(src: string): Promise<InstanceType<typeof Image>> {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => resolve(img);
    img.onerror = () => reject(new Error("image load failed"));
    img.src = src;
  });
}

/// 이미지를 긴 변 2,000px JPEG 로 다시 그린다. 장당 2MiB 이하가 될 때까지 품질을 낮춘다.
/// 다시 그리면 위치 같은 메타데이터가 빠진다. 투명 PNG 는 흰 바탕(JPEG 는 투명을 못 담는다).
/// 열 수 없거나 줄여도 넘으면 null.
async function redraw(src: string): Promise<string | null> {
  try {
    const img = await loadImage(src);
    const { width, height } = fitWithin(img.naturalWidth, img.naturalHeight);
    const canvas = document.createElement("canvas");
    canvas.width = width;
    canvas.height = height;
    const ctx = canvas.getContext("2d");
    if (!ctx) return null;
    ctx.fillStyle = "#ffffff";
    ctx.fillRect(0, 0, width, height);
    ctx.drawImage(img, 0, 0, width, height);
    for (const quality of INQUIRY_JPEG_QUALITIES) {
      const url = canvas.toDataURL("image/jpeg", quality);
      if (url.startsWith("data:image/jpeg;base64,") && dataUrlBytes(url) <= INQUIRY_IMAGE_MAX_BYTES)
        return url;
    }
    return null;
  } catch {
    return null;
  }
}

/// 사용자가 고르거나 붙인 파일 → 보낼 수 있는 JPEG data URL(또는 null).
export async function prepareAttachment(file: InstanceType<typeof File>): Promise<string | null> {
  if (!isAcceptableSource(file.type, file.size)) return null;
  const objectUrl = URL.createObjectURL(file);
  try {
    return await redraw(objectUrl);
  } finally {
    URL.revokeObjectURL(objectUrl);
  }
}

/// 붙여 넣은 내용에서 이미지 파일만 고른다. 글자가 함께 있으면(표 칸 복사 등) 글자 붙여 넣기로 둔다.
export function imageFilesFromClipboard(
  data: { types: readonly string[]; files: ArrayLike<InstanceType<typeof File>> } | null
): Array<InstanceType<typeof File>> {
  if (!data || data.types.includes("text/plain")) return [];
  return Array.from(data.files).filter((file) => file.type.startsWith("image/"));
}

/// 지금 웹뷰 화면을 담는다(capture_webview, B2). 모달을 열기 직전에 부른다.
/// CAPTURE_WAIT_MS 안에 끝나지 않으면 failed — 모달이 열린 뒤에 찍힌 화면을 보내지 않게.
export async function captureScreen(): Promise<CaptureState> {
  if (!isTauri()) return { status: "unsupported" };
  const raw = invoke<string>("capture_webview").then(
    (url) => ({ ok: true as const, url }),
    (error: unknown) => ({ ok: false as const, error })
  );
  const timeout = new Promise<"timeout">((resolve) =>
    setTimeout(() => resolve("timeout"), CAPTURE_WAIT_MS)
  );
  const first = await Promise.race([raw, timeout]);
  if (first === "timeout") return { status: "failed" };
  if (!first.ok) return captureStateFromError(first.error);
  // 레티나 원본(2880×1800) 그대로 미리보기에 쓴다. 서버 상한에 맞춘 축소는 보낼 때(prepareDataUrl).
  return first.url.startsWith("data:image/")
    ? { status: "ready", url: first.url }
    : { status: "failed" };
}

/// data URL 이미지(화면 캡처) → 긴 변 2,000px·2MiB 이하 JPEG(또는 null).
export function prepareDataUrl(url: string): Promise<string | null> {
  return redraw(url);
}
