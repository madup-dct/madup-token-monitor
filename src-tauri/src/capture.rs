//! 문의하기 화면 캡처 (B2) — 앱 자신의 웹뷰를 JPEG data URL 로 찍는다.
//!
//! macOS: WKWebView `takeSnapshot(with:completionHandler:)` 로 웹뷰가 그린 그림만 찍는다.
//! 화면·창 캡처(CGWindowList)가 아니라서 화면 기록 권한 팝업이 없고, 겹친 다른 앱 창도 찍히지 않는다.
//! - Tauri `Webview::with_webview` 가 메인 스레드에서 WKWebView 포인터를 넘겨준다.
//! - 완료 블록이 메인 스레드에서 불리므로 커맨드는 async 로 두고 결과는 채널로 받는다(메인 스레드를 막지 않는다).
//! - 12초 안에 오지 않으면 CAPTURE_TIMEOUT. 앱은 캡처 없이 글·첨부만 보낸다(실패가 문의를 막지 않는다).
//! - 결과는 원본 크기(레티나 2배) JPEG 다. 서버 상한(장당 2MB)에 맞춘 축소는 앱(src/lib/inquiry.ts)이 한다.
//!
//! 그 밖의 OS 는 CAPTURE_UNSUPPORTED (현재 배포는 macOS 만).

use base64::Engine;

/// 앱으로 돌려줄 캡처 JPEG 크기 상한. 1440×900 창의 레티나 캡처(2880×1800)는 품질 0.8 에서 보통 1MB 안팎이다.
pub const CAPTURE_MAX_BYTES: usize = 20 * 1024 * 1024;
/// 캡처 대기 시간. milot 문의(captureScreen.ts CAPTURE_TIMEOUT_MS)와 같다.
pub const CAPTURE_TIMEOUT_SECS: u64 = 12;
/// JPEG 압축 품질.
pub const CAPTURE_JPEG_QUALITY: f64 = 0.8;

const JPEG_MAGIC: [u8; 3] = [0xff, 0xd8, 0xff];

/// 앱이 구분하는 오류 코드. 앱은 어떤 코드든 "캡처 없이 보내기"로 처리한다.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum CaptureError {
    Unsupported,
    Timeout,
    TooLarge,
    Failed(String),
}

impl std::fmt::Display for CaptureError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            CaptureError::Unsupported => write!(f, "CAPTURE_UNSUPPORTED"),
            CaptureError::Timeout => write!(f, "CAPTURE_TIMEOUT"),
            CaptureError::TooLarge => write!(f, "CAPTURE_TOO_LARGE"),
            CaptureError::Failed(reason) => write!(f, "CAPTURE_FAILED: {reason}"),
        }
    }
}

/// JPEG 바이트를 `data:image/jpeg;base64,...` 로. JPEG 머리가 아니거나 상한을 넘으면 오류.
pub fn jpeg_data_url(jpeg: &[u8]) -> Result<String, CaptureError> {
    if jpeg.len() < JPEG_MAGIC.len() || jpeg[..JPEG_MAGIC.len()] != JPEG_MAGIC {
        return Err(CaptureError::Failed("not a jpeg".into()));
    }
    if jpeg.len() > CAPTURE_MAX_BYTES {
        return Err(CaptureError::TooLarge);
    }
    Ok(format!(
        "data:image/jpeg;base64,{}",
        base64::engine::general_purpose::STANDARD.encode(jpeg)
    ))
}

/// 지금 웹뷰 화면을 JPEG data URL 로 돌려준다. 실패하면 `CAPTURE_*` 문자열 오류.
#[tauri::command]
pub async fn capture_webview<R: tauri::Runtime>(
    webview: tauri::Webview<R>,
) -> Result<String, String> {
    capture(webview).await.map_err(|e| e.to_string())
}

#[cfg(target_os = "macos")]
async fn capture<R: tauri::Runtime>(webview: tauri::Webview<R>) -> Result<String, CaptureError> {
    use std::time::Duration;

    let (tx, rx) = std::sync::mpsc::sync_channel::<Result<Vec<u8>, CaptureError>>(1);
    webview
        .with_webview(move |platform| {
            // SAFETY: with_webview 는 메인 스레드에서 이 웹뷰의 살아 있는 WKWebView 포인터를 넘긴다.
            unsafe { macos::snapshot(platform.inner(), tx) }
        })
        .map_err(|e| CaptureError::Failed(e.to_string()))?;

    let jpeg = tauri::async_runtime::spawn_blocking(move || {
        rx.recv_timeout(Duration::from_secs(CAPTURE_TIMEOUT_SECS))
    })
    .await
    .map_err(|e| CaptureError::Failed(e.to_string()))?
    .map_err(|_| CaptureError::Timeout)??;

    jpeg_data_url(&jpeg)
}

#[cfg(not(target_os = "macos"))]
async fn capture<R: tauri::Runtime>(_webview: tauri::Webview<R>) -> Result<String, CaptureError> {
    Err(CaptureError::Unsupported)
}

#[cfg(target_os = "macos")]
mod macos {
    use super::{CaptureError, CAPTURE_JPEG_QUALITY};
    use block2::RcBlock;
    use objc2::runtime::AnyObject;
    use objc2_app_kit::{
        NSBitmapImageFileType, NSBitmapImageRep, NSImage, NSImageCompressionFactor,
    };
    use objc2_foundation::{NSDictionary, NSError, NSNumber, NSString};
    use objc2_web_kit::WKWebView;
    use std::sync::mpsc::SyncSender;

    /// 메인 스레드에서 부른다. 완료 블록이 결과를 한 번 보낸다(채널 용량 1, 두 번째는 버린다).
    ///
    /// # Safety
    /// `ptr` 은 살아 있는 WKWebView 여야 한다(Tauri `PlatformWebview::inner`).
    pub(super) unsafe fn snapshot(
        ptr: *mut std::ffi::c_void,
        tx: SyncSender<Result<Vec<u8>, CaptureError>>,
    ) {
        let webview: &WKWebView = &*(ptr as *const WKWebView);
        let block = RcBlock::new(move |image: *mut NSImage, error: *mut NSError| {
            let result = if image.is_null() {
                let reason = if error.is_null() {
                    "no image".to_string()
                } else {
                    // SAFETY: 완료 블록이 넘긴 NSError 는 블록 실행 동안 유효하다.
                    unsafe { (*error).localizedDescription().to_string() }
                };
                Err(CaptureError::Failed(reason))
            } else {
                // SAFETY: 완료 블록이 넘긴 NSImage 는 블록 실행 동안 유효하다.
                encode_jpeg(unsafe { &*image })
            };
            let _ = tx.try_send(result);
        });
        // 구성 없음(nil) = 지금 보이는 영역 전체를 화면 배율로 찍는다.
        webview.takeSnapshotWithConfiguration_completionHandler(None, &block);
    }

    fn encode_jpeg(image: &NSImage) -> Result<Vec<u8>, CaptureError> {
        let tiff = image
            .TIFFRepresentation()
            .ok_or_else(|| CaptureError::Failed("no tiff".into()))?;
        let rep = NSBitmapImageRep::imageRepWithData(&tiff)
            .ok_or_else(|| CaptureError::Failed("no bitmap".into()))?;
        let quality = NSNumber::numberWithDouble(CAPTURE_JPEG_QUALITY);
        let quality: &AnyObject = &quality;
        // SAFETY: NSImageCompressionFactor 는 AppKit 이 내보내는 상수 NSString 이다.
        let key: &NSString = unsafe { NSImageCompressionFactor };
        let properties = NSDictionary::<NSString, AnyObject>::from_slices(&[key], &[quality]);
        // SAFETY: properties 는 NSBitmapImageRepPropertyKey(NSString) → NSNumber 사전이다.
        let data = unsafe {
            rep.representationUsingType_properties(NSBitmapImageFileType::JPEG, &properties)
        }
        .ok_or_else(|| CaptureError::Failed("jpeg encode".into()))?;
        Ok(data.to_vec())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn jpeg(len: usize) -> Vec<u8> {
        let mut v = vec![0u8; len];
        v[..3].copy_from_slice(&JPEG_MAGIC);
        v
    }

    #[test]
    fn data_url_has_jpeg_prefix_and_round_trips() {
        let bytes = jpeg(32);
        let url = jpeg_data_url(&bytes).unwrap();
        let payload = url.strip_prefix("data:image/jpeg;base64,").expect("prefix");
        let decoded = base64::engine::general_purpose::STANDARD
            .decode(payload)
            .unwrap();
        assert_eq!(decoded, bytes);
    }

    #[test]
    fn rejects_non_jpeg_and_empty() {
        let png = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
        assert!(matches!(jpeg_data_url(&png), Err(CaptureError::Failed(_))));
        assert!(matches!(jpeg_data_url(&[]), Err(CaptureError::Failed(_))));
        assert!(matches!(
            jpeg_data_url(&[0xff, 0xd8]),
            Err(CaptureError::Failed(_))
        ));
    }

    #[test]
    fn size_limit_is_inclusive() {
        assert!(jpeg_data_url(&jpeg(CAPTURE_MAX_BYTES)).is_ok());
        assert_eq!(
            jpeg_data_url(&jpeg(CAPTURE_MAX_BYTES + 1)),
            Err(CaptureError::TooLarge)
        );
    }

    #[test]
    fn error_codes_are_stable_for_the_app() {
        assert_eq!(CaptureError::Unsupported.to_string(), "CAPTURE_UNSUPPORTED");
        assert_eq!(CaptureError::Timeout.to_string(), "CAPTURE_TIMEOUT");
        assert_eq!(CaptureError::TooLarge.to_string(), "CAPTURE_TOO_LARGE");
        assert_eq!(
            CaptureError::Failed("x".into()).to_string(),
            "CAPTURE_FAILED: x"
        );
    }
}
