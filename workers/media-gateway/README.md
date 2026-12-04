# Photobooth Free Media Transfer Gateway (Cloudflare Workers)

선택형 무료 미디어 전송 게이트웨이입니다. Vercel의 4.5MB 요청 본문 제한과 월 전송량 부담을 줄이면서, 참가자 QR 주소(`https://photobooth-hg.vercel.app/p/<token>`)와 비공개 접근 제어를 그대로 유지합니다.

- **무료 플랜 한도 (카드 등록 불필요)**: 일 100,000 요청 · 호출당 CPU 10ms · 요청 본문 최대 100MB.
- **CPU 절감 설계**: 이미지/영상 인코딩은 아이패드에서 완료하며, 워커는 HMAC 서명 검증·PNG/MP4/WebM 헤더 및 12MB 한도 검사·Google Drive/Supabase 스트리밍 전달만 수행합니다.
- **캐시 안내**: `workers.dev` 기본 도메인에서는 Cloudflare Cache API가 무효(no-op)일 수 있고 비공개 24시간 만료 보안을 최우선으로 하므로, 기본값은 `Cache-Control: private, no-store`입니다. 주요 대역폭 절감은 `public/js/pickup.js`의 기기당 1회 Blob 재사용으로 보장됩니다.

## 무료 배포 절차

```sh
cd workers/media-gateway
npx wrangler login
npx wrangler secret put MEDIA_GATEWAY_SECRET
npx wrangler secret put GOOGLE_CLIENT_ID
npx wrangler secret put GOOGLE_CLIENT_SECRET
npx wrangler secret put GOOGLE_REFRESH_TOKEN
npx wrangler secret put GOOGLE_DRIVE_FOLDER_ID
# 선택(스테이징 폴백까지 게이트웨이 경유 시):
# npx wrangler secret put SUPABASE_URL
# npx wrangler secret put SUPABASE_SECRET_KEY
npx wrangler deploy
```

배포 후 출력된 `https://photobooth-media-gateway.<subdomain>.workers.dev` 주소를 Vercel Production 환경변수에 등록하고 재배포합니다:

- `MEDIA_GATEWAY_URL` = `https://photobooth-media-gateway.<subdomain>.workers.dev`
- `MEDIA_GATEWAY_SECRET` = 워커에 넣은 것과 동일한 32자 이상 랜덤 문자열

상태 확인: `https://photobooth-media-gateway.<subdomain>.workers.dev/healthz`
