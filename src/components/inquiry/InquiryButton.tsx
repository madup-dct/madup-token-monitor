/// 사이드바 [문의하기] — 프로필 블록 바로 위(로그인 뒤에만 Sidebar 가 그린다).
///
/// 누르면 모달을 열기 "직전"에 지금 화면을 담는다(capture_webview, DECISIONS D2: milot 처럼 자동 캡처·기본 포함).
/// 모달이 열린 뒤에 찍으면 모달이 함께 찍히므로 캡처가 끝난 뒤에 연다. CAPTURE_WAIT_MS 를 넘기면 캡처 없이 연다.
/// 담는 동안 버튼을 잠가 두 번 눌러도 한 번만 연다. 화면 코드도 이 순간 값으로 고정한다.
import { useCallback, useState } from "react";
import { useLocation } from "react-router-dom";
import { useTranslation } from "react-i18next";
import { InquiryModal } from "@/components/inquiry/InquiryModal";
import { captureScreen } from "@/lib/inquiry-client";
import { screenFromPath, type CaptureState, type InquiryScreen } from "@/lib/inquiry";

export function InquiryButton() {
  const { t } = useTranslation();
  const location = useLocation();
  const [open, setOpen] = useState(false);
  const [opening, setOpening] = useState(false);
  const [capture, setCapture] = useState<CaptureState>({ status: "idle" });
  const [includeCapture, setIncludeCapture] = useState(true);
  const [screen, setScreen] = useState<InquiryScreen>("other");

  async function handleOpen() {
    if (open || opening) return;
    setOpening(true);
    setScreen(screenFromPath(location.pathname));
    let shot: CaptureState;
    try {
      shot = await captureScreen();
    } catch {
      shot = { status: "failed" };
    }
    setCapture(shot);
    // 열 때마다 새 캡처를 기본 포함(미리보기에서 뺄 수 있음).
    setIncludeCapture(true);
    setOpening(false);
    setOpen(true);
  }

  const handleClose = useCallback(() => setOpen(false), []);

  return (
    <>
      <button
        type="button"
        onClick={() => void handleOpen()}
        disabled={opening}
        aria-busy={opening}
        aria-haspopup="dialog"
        className={`mc-nav-item w-full text-left ${open ? "active" : ""} ${
          opening ? "cursor-progress" : ""
        }`}
      >
        <span className="w-4 h-4 shrink-0 text-text-tertiary [.active_&]:text-azure">
          <svg
            viewBox="0 0 16 16"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.5"
            strokeLinecap="round"
            strokeLinejoin="round"
            aria-hidden
          >
            <path d="M2.5 3.5h11v7.5H8l-3 2.5V11H2.5z" />
            <path d="M6.6 5.9a1.45 1.45 0 0 1 2.8.5c0 .95-1.4 1.2-1.4 1.95" />
            <path d="M8 9.35v.05" />
          </svg>
        </span>
        <span className="overflow-hidden text-ellipsis whitespace-nowrap">
          {t("inquiry.button")}
        </span>
      </button>
      <InquiryModal
        open={open}
        onClose={handleClose}
        capture={capture}
        includeCapture={includeCapture}
        onIncludeCaptureChange={setIncludeCapture}
        screen={screen}
      />
    </>
  );
}
