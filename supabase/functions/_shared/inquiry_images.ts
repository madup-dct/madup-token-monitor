/**
 * 문의 이미지 버킷 경로 규칙 (inquiry·inquiry-feed 공용, import 없음)
 * 0028 finish_inquiry 의 경로 검사(`^<id>/[1-3]\.(png|jpg)$`)와 같은 규칙이다.
 */

export const IMAGE_BUCKET = "inquiry-images";
export const IMAGE_SLOTS = 3;

export type ImageExt = "jpg" | "png";

/** 버킷 안 경로. n 은 보낸 순서(1부터) */
export function imagePath(id: number, n: number, ext: ImageExt): string {
  return `${id}/${n}.${ext}`;
}

/** 한 문의 id 에 생길 수 있는 모든 이미지 경로(1~3번 × jpg/png). 정리할 때 목록 조회 없이 지운다 */
export function candidateImagePaths(id: number): string[] {
  const out: string[] = [];
  for (let n = 1; n <= IMAGE_SLOTS; n++) {
    for (const ext of ["jpg", "png"] as const) out.push(imagePath(id, n, ext));
  }
  return out;
}
