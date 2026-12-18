/* global File */
/// 문의하기 모달 — 글(2,000자)·이미지(파일 선택·⌘V, 화면 캡처 포함 3장) → 보내기 → 접수/오류 안내.
///
/// 흐름: 사이드바 [문의하기] → (열기 직전 화면 캡처, InquiryButton) → 이 모달(본문에 첫 포커스) → 보내기
///   → 보내는 중(닫기 잠금, 중복 제출 막음) → 접수 안내(접수번호) → [닫기] 하면 글을 비우고 보던 화면 그대로.
///   실패하면 쓴 글·이미지를 그대로 두고 다음 행동(다시 보내기·다시 로그인·기다리기)을 알린다.
///   같은 내용을 다시 보내면 같은 requestId 라 서버가 중복 게시를 막는다(inquiry.ts requestFor).
/// 닫아도 쓰던 글은 남는다(milot 과 같음). 접수한 뒤 닫으면 처음부터 쓴다.
import { useCallback, useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { Modal } from "@/components/ui/Modal";
import {
  DRAFT_ISSUE_KEYS,
  INQUIRY_MAX_IMAGES,
  INQUIRY_MAX_LENGTH,
  SCREEN_LABEL_KEYS,
  WEB_APP_VERSION,
  attachmentRoom,
  captureFits,
  draftFingerprint,
  inquiryErrorMessage,
  requestFor,
  sendInquiry,
  sentMessage,
  validateDraft,
  type CaptureState,
  type InquiryResult,
  type InquiryScreen,
  type MessageRef,
  type PendingRequest,
} from "@/lib/inquiry";
import {
  appVersion,
  imageFilesFromClipboard,
  newRequestId,
  prepareAttachment,
  prepareDataUrl,
  supabaseInquiryTransport,
} from "@/lib/inquiry-client";

type Phase = "editing" | "sending" | "sent";
type Attachment = { id: number; url: string };

interface InquiryModalProps {
  open: boolean;
  onClose: () => void;
  /// 모달을 열기 직전에 담은 화면(InquiryButton).
  capture: CaptureState;
  includeCapture: boolean;
  onIncludeCaptureChange: (next: boolean) => void;
  /// 모달을 연 순간의 화면 코드.
  screen: InquiryScreen;
}

function Spinner({ className = "" }: { className?: string }) {
  return (
    <svg
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      className={`animate-spin ${className}`}
      aria-hidden
    >
      <path d="M8 2a6 6 0 1 0 6 6" strokeLinecap="round" />
    </svg>
  );
}

export function InquiryModal({
  open,
  onClose,
  capture,
  includeCapture,
  onIncludeCaptureChange,
  screen,
}: InquiryModalProps) {
  const { t } = useTranslation();
  const [message, setMessage] = useState("");
  const [attachments, setAttachments] = useState<Attachment[]>([]);
  // 다시 그리는 중인 첨부 수. 그동안 보내기를 막는다.
  const [adding, setAdding] = useState(0);
  const [attachError, setAttachError] = useState<MessageRef | null>(null);
  const [phase, setPhase] = useState<Phase>("editing");
  const [error, setError] = useState<MessageRef | null>(null);
  const [result, setResult] = useState<{ data: InquiryResult; failed: number } | null>(null);
  const [version, setVersion] = useState(WEB_APP_VERSION);

  // Modal 의 onClose 는 바뀌지 않게(바뀌면 포커스가 처음으로 돌아간다) 단계는 ref 로도 들고 있는다.
  const phaseRef = useRef<Phase>("editing");
  const pendingRef = useRef<PendingRequest | null>(null);
  const attachSeq = useRef(0);
  const textareaRef = useRef<{ focus(): void } | null>(null);
  const fileInputRef = useRef<{ click(): void } | null>(null);
  const doneRef = useRef<{ focus(): void } | null>(null);

  const changePhase = useCallback((next: Phase) => {
    phaseRef.current = next;
    setPhase(next);
  }, []);

  // 열 때마다 버전을 읽는다(안내 줄에 표시. 보낼 때도 다시 읽는다).
  useEffect(() => {
    if (!open) return;
    let alive = true;
    void appVersion().then((v) => {
      if (alive) setVersion(v);
    });
    return () => {
      alive = false;
    };
  }, [open]);

  // 접수 안내로 바뀌면 [닫기]에 포커스(본문 입력칸이 사라진다).
  useEffect(() => {
    if (phase === "sent") doneRef.current?.focus();
  }, [phase]);

  const handleClose = useCallback(() => {
    if (phaseRef.current === "sending") return;
    if (phaseRef.current === "sent") {
      setResult(null);
      setError(null);
      changePhase("editing");
    }
    onClose();
  }, [onClose, changePhase]);

  const sending = phase === "sending";
  const captureReady = capture.status === "ready";
  const captureRoom = captureFits(attachments.length, adding);
  const sendCapture = captureReady && includeCapture && captureRoom;
  const room = attachmentRoom({
    captureIncluded: sendCapture,
    attachments: attachments.length,
    adding,
  });
  const canSend = message.trim().length > 0 && !sending && adding === 0;

  function addFiles(files: Array<InstanceType<typeof File>>) {
    if (phaseRef.current !== "editing") return;
    const images = files.filter((file) => file.type.startsWith("image/"));
    if (images.length === 0) {
      if (files.length > 0) setAttachError({ key: "inquiry.imageOnly" });
      return;
    }
    const taken = images.slice(0, room);
    setAttachError(
      images.length > taken.length
        ? { key: "inquiry.imagesFull", values: { max: INQUIRY_MAX_IMAGES } }
        : null
    );
    if (taken.length === 0) return;
    setAdding((n) => n + taken.length);
    for (const file of taken) {
      void prepareAttachment(file).then((url) => {
        setAdding((n) => n - 1);
        if (!url) {
          setAttachError({ key: "inquiry.imageUnreadable" });
          return;
        }
        // 같은 순간 여러 번 붙여도 상한을 넘지 않게 한 번 더 막는다.
        setAttachments((prev) =>
          prev.length >= INQUIRY_MAX_IMAGES ? prev : [...prev, { id: ++attachSeq.current, url }]
        );
      });
    }
  }

  function onPaste(clipboard: Parameters<typeof imageFilesFromClipboard>[0], prevent: () => void) {
    const files = imageFilesFromClipboard(clipboard);
    if (files.length === 0) return;
    prevent();
    addFiles(files);
  }

  async function submit() {
    if (phaseRef.current !== "editing" || adding > 0) return;
    const issue = validateDraft(message, []);
    if (issue) {
      setError({ key: DRAFT_ISSUE_KEYS[issue] });
      textareaRef.current?.focus();
      return;
    }
    changePhase("sending");
    setError(null);
    const captureUrl = sendCapture && capture.status === "ready" ? capture.url : null;
    const attachmentUrls = attachments.map((a) => a.url);
    try {
      // 같은 글·같은 이미지(원본 기준)면 직전 requestId 를 다시 쓴다.
      pendingRef.current = requestFor(
        pendingRef.current,
        draftFingerprint(message, captureUrl ? [captureUrl, ...attachmentUrls] : attachmentUrls),
        newRequestId
      );
      let images = attachmentUrls;
      let captureLost = 0;
      if (captureUrl) {
        // 레티나 원본 캡처를 긴 변 2,000px·2MiB 이하로 줄인다. 실패하면 캡처 없이 보낸다.
        const shot = await prepareDataUrl(captureUrl);
        if (shot) images = [shot, ...attachmentUrls];
        else captureLost = 1;
      }
      images = images.slice(0, INQUIRY_MAX_IMAGES);
      const imageIssue = validateDraft(message, images);
      if (imageIssue) {
        setError({ key: DRAFT_ISSUE_KEYS[imageIssue] });
        changePhase("editing");
        return;
      }
      const data = await sendInquiry(
        {
          requestId: pendingRef.current.requestId,
          message: message.trim(),
          screen,
          appVersion: await appVersion(),
          images,
        },
        supabaseInquiryTransport
      );
      pendingRef.current = null;
      setResult({ data, failed: data.attachmentsFailed + captureLost });
      setMessage("");
      setAttachments([]);
      setAttachError(null);
      changePhase("sent");
    } catch (e) {
      setError(inquiryErrorMessage(e));
      changePhase("editing");
    }
  }

  const screenLabel = t(SCREEN_LABEL_KEYS[screen]);

  return (
    <Modal
      open={open}
      onClose={handleClose}
      title={t("inquiry.title")}
      maxWidth={520}
      initialFocusRef={textareaRef}
      closeDisabled={sending}
    >
      {phase === "sent" && result ? (
        <div role="status" className="flex flex-col gap-4 p-1">
          {/* p-1: 모달 본문이 overflow 로 자르므로 포커스 테두리가 잘리지 않게 */}
          <div className="flex items-start gap-3">
            <span className="mt-0.5 w-7 h-7 shrink-0 rounded-full bg-lime-soft text-lime flex items-center justify-center">
              <svg
                viewBox="0 0 16 16"
                width="14"
                height="14"
                fill="none"
                stroke="currentColor"
                strokeWidth="2"
                strokeLinecap="round"
                strokeLinejoin="round"
                aria-hidden
              >
                <path d="M3.5 8.5l3 3 6-7" />
              </svg>
            </span>
            <div className="min-w-0">
              <p className="text-[14px] font-semibold text-text-primary">
                {t("inquiry.sent.title")}
              </p>
              <p className="mt-0.5 text-[12px] text-text-tertiary num">
                {t("inquiry.sent.id", { id: result.data.inquiryId })}
              </p>
              {(() => {
                const msg = sentMessage({ ...result.data, attachmentsFailed: result.failed });
                return (
                  <p
                    className={`mt-2 text-[12.5px] leading-relaxed ${
                      result.failed > 0 ? "text-amber" : "text-text-secondary"
                    }`}
                  >
                    {t(msg.key, msg.values)}
                  </p>
                );
              })()}
            </div>
          </div>
          <div className="flex justify-end">
            <button
              ref={(node) => {
                doneRef.current = node;
              }}
              type="button"
              onClick={handleClose}
              className="mc-btn-primary"
            >
              {t("inquiry.close")}
            </button>
          </div>
        </div>
      ) : (
        <form
          className="flex flex-col gap-4 p-1"
          aria-busy={sending}
          onSubmit={(event) => {
            event.preventDefault();
            void submit();
          }}
          onPaste={(event) => onPaste(event.clipboardData, () => event.preventDefault())}
        >
          {/* 글 */}
          <div className="flex flex-col gap-1.5">
            <div className="flex items-baseline justify-between">
              <label
                htmlFor="inquiry-message"
                className="text-[12px] font-semibold text-text-secondary"
              >
                {t("inquiry.messageLabel")}
              </label>
              <span
                className={`text-[11px] num ${
                  message.length >= INQUIRY_MAX_LENGTH ? "text-amber" : "text-text-faint"
                }`}
              >
                {t("inquiry.count", { count: message.length, max: INQUIRY_MAX_LENGTH })}
              </span>
            </div>
            <textarea
              id="inquiry-message"
              ref={(node) => {
                textareaRef.current = node;
              }}
              value={message}
              maxLength={INQUIRY_MAX_LENGTH}
              readOnly={sending}
              rows={6}
              placeholder={t("inquiry.placeholder")}
              aria-invalid={error?.key === DRAFT_ISSUE_KEYS.empty || undefined}
              aria-describedby="inquiry-context"
              onChange={(event) => {
                setMessage(event.target.value);
                if (error?.key === DRAFT_ISSUE_KEYS.empty) setError(null);
              }}
              onKeyDown={(event) => {
                // ⌘/Ctrl + Enter 로 보낸다. Enter 만은 줄바꿈.
                if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) {
                  event.preventDefault();
                  void submit();
                }
              }}
              className="mc-input h-auto min-h-[132px] py-2.5 leading-relaxed resize-none read-only:opacity-70"
            />
            <p id="inquiry-context" className="text-[11.5px] text-text-tertiary">
              {t("inquiry.context", { screen: screenLabel, version })}
            </p>
          </div>

          {/* 화면 캡처(F2) — macOS 밖(unsupported)·캡처 전(idle)은 숨긴다 */}
          {capture.status === "ready" ? (
            <div className="flex gap-3 items-start p-2.5 rounded-lg bg-surface-2 border border-hairline">
              <img
                src={capture.url}
                alt={t("inquiry.captureAlt")}
                className={`w-32 aspect-[16/10] shrink-0 rounded-md object-cover object-top border border-hairline transition-opacity ${
                  sendCapture ? "" : "opacity-35 grayscale"
                }`}
              />
              <div className="min-w-0 flex flex-col gap-1">
                <label className="flex items-center gap-2 text-[12.5px] font-medium text-text-primary cursor-pointer has-[:disabled]:cursor-not-allowed">
                  <input
                    type="checkbox"
                    checked={sendCapture}
                    disabled={sending || !captureRoom}
                    onChange={(event) => onIncludeCaptureChange(event.target.checked)}
                    className="w-4 h-4 accent-[var(--color-azure)]"
                  />
                  {t("inquiry.captureLabel")}
                </label>
                <p className="text-[11.5px] leading-snug text-amber">
                  {captureRoom
                    ? t("inquiry.captureHint")
                    : t("inquiry.captureFull", { max: INQUIRY_MAX_IMAGES })}
                </p>
              </div>
            </div>
          ) : capture.status === "failed" ? (
            <p className="text-[11.5px] text-text-tertiary px-2.5 py-2 rounded-lg bg-surface-2 border border-hairline">
              {t("inquiry.captureFailed")}
            </p>
          ) : null}

          {/* 첨부 이미지 */}
          <div className="flex flex-col gap-1.5">
            <span className="text-[12px] font-semibold text-text-secondary">
              {t("inquiry.imagesLabel")}
            </span>
            <div className="flex flex-wrap items-center gap-2">
              {attachments.map((item, i) => (
                <div
                  key={item.id}
                  className="relative w-14 h-14 shrink-0 overflow-hidden rounded-md border border-hairline bg-surface-2"
                >
                  <img
                    src={item.url}
                    alt={t("inquiry.imageAlt", { n: i + 1 })}
                    className="w-full h-full object-cover"
                  />
                  <button
                    type="button"
                    aria-label={t("inquiry.removeImage", { n: i + 1 })}
                    disabled={sending}
                    onClick={() => {
                      setAttachments((prev) => prev.filter((a) => a.id !== item.id));
                      setAttachError(null);
                    }}
                    className="absolute right-0 top-0 w-5 h-5 flex items-center justify-center rounded-bl-md bg-[rgba(7,11,23,0.8)] text-white disabled:opacity-40"
                  >
                    <svg
                      viewBox="0 0 16 16"
                      width="10"
                      height="10"
                      fill="none"
                      stroke="currentColor"
                      strokeWidth="2"
                      strokeLinecap="round"
                      aria-hidden
                    >
                      <path d="M4 4l8 8M12 4l-8 8" />
                    </svg>
                  </button>
                </div>
              ))}
              {Array.from({ length: adding }, (_, i) => (
                <div
                  key={`adding-${i}`}
                  role="status"
                  aria-label={t("inquiry.imageAdding")}
                  className="w-14 h-14 shrink-0 rounded-md border border-hairline bg-surface-2 flex items-center justify-center text-text-tertiary"
                >
                  <Spinner className="w-4 h-4" />
                </div>
              ))}
              {room > 0 ? (
                <button
                  type="button"
                  disabled={sending}
                  onClick={() => fileInputRef.current?.click()}
                  className="mc-btn-outline h-8 px-3 text-[12px] disabled:opacity-50 disabled:cursor-not-allowed"
                >
                  <svg
                    viewBox="0 0 16 16"
                    width="13"
                    height="13"
                    fill="none"
                    stroke="currentColor"
                    strokeWidth="1.6"
                    strokeLinecap="round"
                    aria-hidden
                  >
                    <path d="M8 3v10M3 8h10" />
                  </svg>
                  {t("inquiry.addImage")}
                </button>
              ) : null}
              <input
                ref={(node) => {
                  fileInputRef.current = node;
                }}
                type="file"
                accept="image/png,image/jpeg,image/gif,image/webp,image/heic"
                multiple
                hidden
                tabIndex={-1}
                aria-hidden
                onChange={(event) => {
                  addFiles(Array.from(event.target.files ?? []));
                  // 같은 파일을 빼고 다시 고를 수 있게 비운다.
                  event.target.value = "";
                }}
              />
            </div>
            <p
              role={attachError ? "alert" : undefined}
              className={`text-[11.5px] ${attachError ? "text-coral" : "text-text-faint"}`}
            >
              {attachError
                ? t(attachError.key, attachError.values)
                : room > 0
                  ? t("inquiry.imagesHint", { max: INQUIRY_MAX_IMAGES })
                  : t("inquiry.imagesFull", { max: INQUIRY_MAX_IMAGES })}
            </p>
          </div>

          {error ? (
            <p
              role="alert"
              className="text-[12.5px] leading-relaxed text-coral px-3 py-2 rounded-md bg-coral-soft"
            >
              {t(error.key, error.values)}
            </p>
          ) : null}

          <div className="flex items-center justify-between gap-2 pt-1">
            <span className="text-[11px] text-text-faint">{t("inquiry.sendShortcut")}</span>
            <div className="flex gap-2">
              <button
                type="button"
                onClick={handleClose}
                disabled={sending}
                className="mc-btn-ghost disabled:opacity-50 disabled:cursor-not-allowed"
              >
                {t("inquiry.cancel")}
              </button>
              <button type="submit" disabled={!canSend} className="mc-btn-primary min-w-[96px]">
                {sending ? (
                  <>
                    <Spinner className="w-3.5 h-3.5" />
                    {t("inquiry.sending")}
                  </>
                ) : (
                  t("inquiry.send")
                )}
              </button>
            </div>
          </div>
        </form>
      )}
    </Modal>
  );
}
