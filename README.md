# 우리의 네컷

아이패드 한 대로 운영하는 학교 인생네컷 웹앱. 가로 전체화면과 검정 배경을 바탕으로 제목·숫자는 명조, 조작·안내는 고딕으로 구성했습니다. **3D 대기 화면 터치 → 모양 → 배경색·디자인 → 문구 → 색감 선택 → 6장 자동 촬영 → 4장 순서 선택 → QR 수령**으로 이어집니다. 운영 설정에서 빠른 4컷으로 전환할 수 있습니다.

![우리의 네컷 시작 화면](docs/evidence/welcome.png)

## 포함된 기능

- 첫 터치에서 전면 카메라 준비, 다음 팀까지 활성 스트림 재사용, 실제 저장 영역과 일치하는 미리보기
- 300ms 전환 후 실시간 프리뷰에서 내추럴·피치 클리어·쿨톤·아이폰 6s·빈티지·모노 느와르 선택. 촬영 시작을 누르면 2초 안내 후 모든 컷 5초 고정 자동 촬영
- 중앙 카메라와 하단 필터·촬영 컨트롤 바. 실제 촬영 중에는 컨트롤·단계 표시를 숨기고 컷 진행 배지와 카운트다운만 표시
- 로컬 Web Audio 비프·셔터음, 촬영 후 0.7초 정지 프리뷰와 진행 도트. 촬영 중단 버튼 또는 Esc로 필터 대기 복귀. 대기 중 좌우 키로 필터 선택, Space/Enter로 시작
- WebGL Fragment Shader 한 경로로 프리뷰·사진·영상 색감과 미러링 통일. Canvas 2D filter 미사용, 카메라 종료 시 GPU 자원 정리
- 세 단계 꾸미기 위자드, 문구의 실제 하단 위치 표시, 준비 완료 후 사진·QR 동시 표시
- 로컬 Three.js의 여섯 절차적 3D 오브젝트, 약 3분 주기의 느린 공전, 대기 화면을 벗어나면 즉시 렌더링 정지
- 로컬 Noto Serif KR 명조 서체와 오프라인 캐시. 대기 화면에는 PHOTO BOOTH·시작 문구·터치 아이콘을 표시하며 상단 로고·웹사이트 푸터 없음
- 좌표 기반 5종: 세로 600×1800 / 모아·지그재그·포스터 1200×1800 / 가로 엽서 1800×1200
- 배경색 6종과 심플·코믹·필름·낙서·스노우 디자인 조합, 학교 로고·학교명, 20자 문구, 우리 반 PNG 최대 12개
- 문구 글꼴 3종·지우기 버튼, 촬영 날짜 위치 3종, 완성형 PNG의 문구·학교명·로고 생략 옵션
- 6컷 중 터치 순서대로 4컷 선택, 미선택 캔버스·클립 즉시 해제. 빠른 4컷 모드, 구도 가이드, 누적 이용 팀 수, 업로드 없는 테스트 모드
- IndexedDB v2의 별도 frames Blob 스토어와 v1 Base64 자동 마이그레이션, 5종 SVG 가이드·투명 PNG 예제
- 모바일에서 사진·반복 영상 저장, 서버 요청 없는 1080×1920 인스타 스토리 PNG 생성
- PNG 합성, 팀별 전용 QR 수령 페이지, 다운로드·지원 기기의 파일 공유 메뉴
- 모바일 수령 화면의 사진·타임랩스 실제 탭, 지원 기기의 앱 공유 저장을 우선 표시. 영상 공유 준비 중에는 버튼 자리를 유지하고, 다운로드 파일명에 한국 시간 타임스탬프 포함
- 각 컷 촬영 전 5초 전체를 네 칸에서 동시에 1.5배속 재생하고 파일 안에서 4회 반복하는 약 13.3초 무음 영상. 30fps 목표로 샘플링·인코딩하며 별도 플래시·정지 엔딩 없음
- 촬영 후에는 퍼센트 진행바와 네 세트 중 하나의 유머 문구만 표시. 사진과 영상이 모두 준비되면 완성본·QR 화면으로 이동
- QR 화면은 4개 세트 중 하나의 문구를 순환. 50초에 앰버 경고와 +30초 연장 버튼, 기본 60초에 메인 복귀
- 사진·영상 우측 하단에 촬영 날짜 자동 삽입(한국 시간 YYYY.MM.DD, 모노스페이스·65% 불투명도·배경 자동 대비). 빈 문구·학교명은 비우고 날짜만 자동 표시
- 아이패드 확대·축소 제스처와 화면 스크롤 고정
- 운영 PIN으로 촬영 기기 연결, 업로드 재시도, 다음 팀 초기화
- 추천 한마디 칩, 저장 가능한 촬영 테두리 보조광, 꾸미기·필터 대기 120초 무입력 초기화. 운영 설정을 열거나 촬영·전송 중이면 무입력 타이머 중지
- 미연결 기기의 작은 주황색 상태 점, 운영 설정의 앱 버전과 서비스 워커 최신화 버튼. 프레임 가이드도 로컬 캐시에 포함
- 사진 링크 기본 24시간 유효, 만료 즉시 접근 차단, 실행 중 1분 간격 파일 삭제 및 재시작 시 정리
- 홈 화면 아이콘·manifest·서비스 워커, 세로 회전 안내, safe-area 대응
- **아이폰 후면 카메라 원격 연결(WebRTC)**: 아이폰이 실시간 후면 카메라 영상(무음)만 아이패드로 전송하고, 기존의 실시간 WebGL 필터·스틸 촬영·6컷 선택·인화지 합성·1.5배속 4회 반복 무음 타임랩스·QR 수령·Drive 백업 파이프라인을 아이패드에서 그대로 수행

## 아이폰 후면 카메라 원격 연결 (WebRTC)

아이패드 전면 카메라 대신 **아이폰 후면 카메라(예: iPhone 13 Pro)**를 촬영 렌즈로 사용할 수 있습니다. 아이폰은 오디오 없이 실시간 영상 스트림만 WebRTC로 전송하며, 색감 필터·6컷 촬영/선택·인화지 합성·무음 타임랩스·QR 발급·Drive 백업은 모두 기존 아이패드 파이프라인을 그대로 사용합니다. 아이패드 기본 카메라는 언제든 운영 설정에서 선택·전환할 수 있으며, 촬영 중에는 아이패드 카메라로 몰래 자동 전환되지 않습니다.

### 운영자 연결 절차

1. 아이패드 우측 상단의 보이지 않는 설정 영역을 **5번 연속 탭**해 운영 설정을 엽니다.
2. 먼저 **기기 연결** 탭에서 운영 PIN으로 아이패드를 부스 서버에 연결합니다.
3. **아이폰 카메라** 탭으로 이동해 **연결 QR 만들기**를 누릅니다.
   - 이 QR은 운영 PIN·세션 쿠키와 분리된 1회성 카메라 연결 세션이며, 송신 토큰은 URL 프래그먼트(`#room=...&token=...`)에만 담겨 서버 로그나 쿼리스트링에 남지 않습니다.
   - QR 참여 유효 시간(기본 10분) 안에 한 대의 아이폰만 연결할 수 있으며, 두 번째 기기가 같은 QR을 스캔하면 거절됩니다. 연결된 카메라 세션은 서버 기준 기본 **4시간** 유지되며, 아이폰 카메라가 연결·선택된 상태에서는 아이패드 우측 상단에 작은 만료 시각(`아이폰 · HH:MM 만료`)이 조용히 표시됩니다.
4. 아이폰 카메라로 QR을 스캔해 `/camera.html`을 연 뒤 **후면 카메라 시작** 버튼을 누릅니다(마이크 권한은 요청하지 않습니다).
5. 연결이 완료되면 아이패드가 자동으로 **아이폰 후면 카메라**를 촬영 소스로 선택합니다. 다음 팀 초기화나 120초 무입력 복귀 후에도 연결은 유지되므로 매 팀마다 QR을 다시 찍을 필요가 없습니다.
6. 운영 종료 또는 아이패드 카메라로 돌아가려면 **아이폰 카메라** 탭에서 **연결 끊기**를 누르거나 **촬영 카메라 선택**을 **아이패드 기본 카메라**로 바꿉니다.

### iPhone 13 Pro · 아이패드 배치 및 유지 팁

- **배치**: 참가자가 아이패드 화면(프리뷰·카운트다운)을 볼 때 시선이 자연스럽게 맞도록 iPhone 13 Pro 후면 렌즈를 아이패드 상단 중앙 바로 위·뒤에 삼각대/거치대로 고정합니다. 가로 인화지·세로 인화지 모두 아이패드 WebGL 크롭이 최종 프레임 비율에 맞춰 중앙을 잘라냅니다.
- **화면 유지**: `/camera.html`은 지원 브라우저에서 Screen Wake Lock을 요청하지만, iOS Safari에서 화면을 잠그거나 다른 앱으로 전환하면 운영체제 정책상 카메라 송출이 중단됩니다. 아이폰의 **설정 → 디스플레이 및 밝기 → 자동 잠금 → 안 함**으로 두고 보조배터리·충전 케이블을 연결해 두는 것을 권장합니다.
- **중단 감지**: 촬영 중 아이폰 화면이 잠기거나 연결이 끊기거나 프레임이 멈추면 아이패드가 즉시 촬영과 타임랩스를 중단하고 안내를 표시합니다(멈춘 마지막 프레임으로 6장을 중복 촬영하지 않습니다).

### 학교 Wi-Fi · 핫스팟 · TURN 제한 사항

- 시그널링은 기존 서버의 지속 저장소(Vercel 비공개 Blob 또는 로컬 디스크)를 사용하는 경량 same-origin 폴링으로 동작하며, 별도 WebSocket 서버나 유료 시그널링 SDK가 필요 없습니다.
- 기본 설정(`WEBRTC_ICE_SERVERS` 비어 있음)에서는 공개 STUN(`stun.l.google.com:19302`, `stun1.l.google.com:19302`)을 자동 포함해 로컬/mDNS 후보와 함께 NAT 주소(srflx) 탐색을 보조합니다. 오프라인 로컬 전용으로만 쓰려면 `WEBRTC_ICE_SERVERS=[]`로 지정할 수 있습니다.
- **주의**: STUN은 NAT/mDNS 탐색을 돕지만 **TURN 중계를 대체하지 않습니다.** 아이패드와 아이폰이 같은 Wi-Fi SSID나 제3기기 핫스팟에 연결되어 있더라도 **클라이언트 격리(AP Isolation)·대칭 NAT·엄격한 방화벽**이 켜져 있으면 기기 간 직접 WebRTC 연결(ICE)이 차단될 수 있습니다. 같은 SSID만으로 연결이 보장되지는 않습니다.
- 연결 진단에서 `신호 교환 완료` 후 `ICE: 연결 확인 중/실패`에서 멈춘다면 직접 통신이 막힌 환경일 가능성이 높습니다. 이 경우 (1) 촬영용 아이폰 자체의 개인용 핫스팟에 아이패드를 직접 연결해 보거나, (2) Vercel/서버 환경변수 `WEBRTC_ICE_SERVERS`에 운영자가 준비한 TURN 서버 JSON 배열을 등록해 중계(TURN)를 사용하세요. 장기 TURN 자격 증명은 절대 `public/` 정적 파일에 넣지 마세요.

```dotenv
WEBRTC_ICE_SERVERS=[{"urls":"stun:stun.l.google.com:19302"},{"urls":"turns:turn.your-provider.example:5349","username":"YOUR_USERNAME","credential":"YOUR_CREDENTIAL"}]
```

### 실기기 점검 체크리스트 (운영 전 권장)

1. 실제 iPhone 13 Pro(iOS Safari)에서 `/camera.html`의 후면 1x 광각 렌즈 선택 여부, 해상도/프레임 표시, 마이크 권한 미요청 확인
2. 실제 운영할 학교 Wi-Fi(또는 핫스팟)에서 아이패드 Safari/홈 화면 PWA와 아이폰 간 WebRTC 연결 시간 및 6컷 연속 촬영·타임랩스 30fps 안정성 확인
3. 촬영 중 아이폰 화면 잠금·앱 전환 시 아이패드에서 촬영이 즉시 중단되고 복구 안내가 표시되는지 확인
4. 다음 팀 초기화 및 120초 무입력 복귀 후 QR 재스캔 없이 다음 팀 촬영이 이어지는지 확인
5. 30분 이상 연속 대기·촬영 시 아이폰 발열·배터리 및 화면 켜짐 유지 상태 확인

## 축제 대용량 무료 운영: Google Drive 원본 보관 · Cloudflare Workers 게이트웨이 · 운영 현황

기본 무료 구성(Supabase 1GB Storage / 5GB uncached Egress)만으로도 소규모 운영은 가능하지만, 전교생 축제처럼 팀 수와 다운로드가 많은 환경에서는 아래 3단계 최적화를 활성화해 **유료 전환 없이 Google Drive(기본 15GB 무료)를 주 미디어 저장소**로 쓰고 전송량을 크게 줄일 수 있습니다.

### 1. 모바일 수령 중복 전송 제거 (자동 적용)

- 휴대폰 QR 수령 페이지(`/p/<token>`)는 사진을 **페이지당 1회만** 받아 Blob/ObjectURL을 미리보기·다운로드·앱 공유·1080×1920 스토리 생성에 모두 재사용합니다.
- 타임랩스 영상은 사진 탭에 머무는 동안 받지 않고, 사용자가 **타임랩스 영상 탭을 열 때 1회만 지연 로드**해 `<video>` 재생·다운로드·공유에 같은 ObjectURL을 재사용합니다. 페이지 이탈·새로고침 시 ObjectURL과 버퍼를 즉시 해제하며 서비스 워커에 학생 미디어를 영구 캐시하지 않습니다.

### 2. Google Drive 주 저장소(원본 보관) 활성화 절차 (선택)

완성된 네컷 PNG와 무음 타임랩스만 Google Drive에 보관하며(6컷 개별 원본 미전송), Supabase는 작은 메타데이터·24시간 링크 만료·WebRTC 시그널링·임시 스테이징만 담당합니다. Drive 업로드 성공과 파일 ID 저장이 확인된 뒤에만 Supabase 임시 파일을 삭제하며, 24시간 QR 만료 시에도 Google Drive의 행사 원본 파일은 절대 삭제하지 않습니다.

1. 위 ‘개인 Google Drive 자동 백업’ 절차에 따라 Google Cloud OAuth(Production 게시)로 `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`, `GOOGLE_REFRESH_TOKEN`, `GOOGLE_DRIVE_FOLDER_ID` 4개를 발급합니다.
2. Supabase 대시보드 → **SQL Editor**에서 `supabase/migrations/002_drive_archive_ops.sql`을 실행합니다(기존 `001` 데이터·RLS 유지, 여러 번 실행 안전).
3. Vercel Production 환경변수에 위 4개와 함께 `MEDIA_PRIMARY_STORAGE=drive`를 추가하고 **Redeploy**합니다.
4. `https://<도메인>/healthz?deep=1`에서 `"ok":true, "primaryMediaStorage":"drive", "driveConfigured":true, "migration002Applied":true`를 확인합니다. (OAuth 4종이 없으면 `/healthz?deep=1`이 `DRIVE_CONFIG_MISSING`을 보고하며 임시 저장 파일을 삭제하지 않습니다.)

### 3. Cloudflare Workers 무료 파일 전송 게이트웨이 (선택)

Vercel의 4.5MB 요청/응답 제한과 전송량 부담을 줄이려면 `workers/media-gateway/`의 무료 Cloudflare Worker를 배포해 연결합니다(카드 불필요, 일 100,000 요청 · 호출당 10ms CPU · 요청 최대 100MB). 상세 배포 명령은 `workers/media-gateway/README.md`를 참고하세요.

- QR 링크 주소(`https://photobooth-hg.vercel.app/p/<token>`)는 그대로 유지되며, 게이트웨이는 짧은 수명의 HMAC 서명 권한 토큰 검증 후 Google Drive/Supabase와 직접 스트리밍합니다.
- 업로드 시 워커가 PNG 규격(600×1800·1200×1800·1800×1200) 및 MP4/WebM 시그니처·12MB 한도를 직접 검사하고 HMAC 서명 영수증을 반환하므로, Vercel은 영수증을 검증한 뒤에만 QR을 발급합니다.
- `workers.dev` 환경의 캐시 제약을 고려해 기본값은 `Cache-Control: private, no-store`이며(만료 링크 우회·비공개 노출 방지), 대역폭 절감의 핵심은 위 모바일 1회 Blob 재사용으로 보장합니다.
- 게이트웨이 미설정 시에도 Vercel 스트리밍 프록시(`HEAD`·단일 `Range` 206/416·클라이언트 중단 전파)로 정상 동작합니다.

### 4. 축제 운영 현황 대시보드 (`운영 현황` 탭)

아이패드 5연속 탭 운영 설정의 **운영 현황** 탭에서 **이 기기 로컬 누적 팀 수**와 **오늘 서버 완성 팀 수(KST)**를 구분해 확인하고, 완성 사진·영상 생성 용량, 평균 팀당 용량, Drive 보관 완료/대기/실패 건수, 실패 건 일괄 **보관 재시도**, Google Drive 실측 잔여 용량(`about.get storageQuota`) 및 예상 잔여 팀 수, 앱 기준 추정 전송량을 수동 새로고침으로 확인할 수 있습니다(상시 백그라운드 폴링 없음).

## 개인 Google Drive 자동 백업 (선택)

완성 PNG와 네 칸 타임랩스 파일만 개인 Gmail의 **내 드라이브**에 백업합니다. 6개의 개별 원본은 전송하지 않습니다. 아래 네 환경변수가 모두 있을 때 활성화되며, 비어 있으면 백업 없이 정상 운영합니다.

| 환경변수 | 값 |
|---|---|
| `GOOGLE_CLIENT_ID` | Google Cloud의 웹 애플리케이션 OAuth 클라이언트 ID |
| `GOOGLE_CLIENT_SECRET` | 같은 클라이언트의 비밀키 (서버 전용) |
| `GOOGLE_REFRESH_TOKEN` | 아래 로컬 인증 스크립트로 발급한 토큰 (서버 전용) |
| `GOOGLE_DRIVE_FOLDER_ID` | 백업 루트 폴더 URL의 `/folders/` 뒤 ID |

1. Google Cloud 프로젝트에서 Drive API를 활성화하고 OAuth 동의 화면을 설정합니다. 웹 애플리케이션 클라이언트의 승인된 리디렉션 URI에 정확히 `http://localhost:3456/callback`을 추가합니다.
2. 기존에 만든 임의의 폴더 ID를 조회하고 그 아래 날짜 폴더를 생성하기 위해 이 앱은 `https://www.googleapis.com/auth/drive` 스코프를 사용합니다. `drive.file`은 앱에서 만들거나 사용자가 앱에 개별 허용한 파일로 접근을 제한하므로, 임의의 기존 폴더를 보장하는 이 설정에는 사용하지 않습니다.
3. **외부 사용자 유형의 OAuth 동의 화면은 Production(프로덕션)으로 게시한 뒤 토큰을 발급하세요. Testing 상태에서 Drive 권한으로 발급한 Refresh Token은 7일 후 만료됩니다.** Production도 사용자 권한 철회·장기 미사용 등에 따른 만료 가능성은 있습니다. [Google OAuth 토큰 만료 안내](https://developers.google.com/identity/protocols/oauth2#expiration).
4. 로컬 `.env`에 클라이언트 ID·비밀키를 넣고 `node --env-file-if-exists=.env scripts/google-drive-auth.mjs`를 실행합니다. 출력된 URL을 브라우저에서 열어 백업할 Gmail로 승인합니다. 콜백은 state 검증과 PKCE를 적용합니다. 터미널에 출력되는 Refresh Token을 비공개 환경변수에 저장하고 로그·Git에는 남기지 마세요.
5. Vercel 프로젝트 환경변수에 위 4개를 등록하고 재배포합니다. OAuth 동의·계정 로그인이 필요한 과정이므로 코드 배포만으로 개인 Drive 권한이 생기지는 않습니다.

한국 시간 `YYYY-MM-DD` 폴더에 `YYYYMMDD-HHMM-토큰앞6자리-photo.png` / `…-timelapse.mp4`(또는 webm)로 저장합니다. 토큰은 만료 60초 전 갱신하고 날짜 폴더 생성은 같은 서버 인스턴스 내 promise lock으로 합칩니다. 기존 저장 응답을 반환하는 재시도는 백업을 다시 예약하지 않으며, Drive 파일의 appProperties도 중복 확인에 사용합니다. 분산 인스턴스 간 동시 최초 요청에 대한 전역 트랜잭션 보장은 없습니다.

백업 실패는 서버 로그에만 남고 QR 발급·미디어 응답을 실패시키지 않습니다. Vercel은 `@vercel/functions`의 `waitUntil()`로 응답 후 작업을 유지하며 함수의 최대 실행 시간 범위 안에서 실행됩니다. [Vercel waitUntil 문서](https://vercel.com/docs/functions/functions-api-reference/vercel-functions-package). 백업은 내구성 있는 재시도 큐가 아니므로 실패한 전송은 자동 재전송하지 않습니다. Drive 사본은 앱의 QR 만료·Blob TTL과 별개로 유지됩니다.

## 로컬 시작

Node.js 24를 사용합니다. 별도 프런트엔드 빌드는 없습니다.

```sh
npm ci
npm start
```

PC에서 `http://localhost:3000`을 엽니다. **오른쪽 위의 보이지 않는 설정 영역을 연속 5번 누르면** 운영 설정이 열립니다(탭 사이 간격 1.8초 이내). 시작 시 서버 터미널에 출력되는 운영 PIN으로 **기기 연결**을 합니다. PIN을 지정하지 않으면 `data/booth-pin.txt`에 무작위 PIN이 생성됩니다.

설정을 바꾸려면 `.env.example`을 `.env`로 복사하고 값을 넣습니다. `.env`와 `data/`는 Git에서 제외됩니다. PIN은 URL이나 프런트엔드 소스에 넣지 않습니다.

## 아이패드와 휴대폰에서 사용하려면

**인터넷에서 접근할 수 있는 HTTPS 서버가 필요합니다. GitHub에 코드를 올리는 것만으로 사진 서버가 실행되지는 않습니다.** GitHub Pages는 정적 호스팅이므로 이 앱의 사진 업로드 API를 실행할 수 없습니다.

1. Node.js 서버를 실행할 호스팅이나 Docker 서버를 준비합니다.
2. 일반 Node/Docker 서버에서는 지속 저장소를 `DATA_DIR`에 연결합니다. Vercel에서는 아래의 비공개 Blob 구성을 사용합니다.
3. `PUBLIC_URL=https://실제-부스-도메인`으로 지정합니다. 경로 없이 도메인만 사용합니다.
4. HTTPS 프록시를 연결합니다. 아이패드와 참가자 휴대폰 모두 이 도메인에 접속할 수 있어야 합니다. 휴대폰은 모바일 데이터로 접근해도 됩니다.
5. 아이패드 Safari에서 접속하고 **공유 → 홈 화면에 추가**합니다. ‘웹 앱으로 열기’ 항목이 있다면 켭니다.
6. 홈 화면 아이콘으로 실행한 **그 환경에서** 운영 PIN 연결, 카메라 허용, 학교 로고·프레임 등록을 합니다. Safari 탭과 홈 화면 웹앱은 저장 공간·권한을 별도로 사용할 수 있습니다.
7. 화면 회전 잠금을 해제하고 아이패드를 가로로 고정합니다.

Manifest는 가로 방향을 요청하지만 iPadOS 버전에 따라 강제 방향 고정은 보장되지 않습니다. 세로에서는 회전 안내를 표시합니다. 앱 전환 방지 등이 필요하면 아이패드의 사용법 유도 기능을 별도로 설정할 수 있습니다. 카메라는 HTTPS와 사용자의 카메라 권한이 필요합니다. HTTP로 PC의 사설 IP에 접속하면 실제 아이패드 카메라가 동작하지 않을 수 있습니다.

### Docker + HTTPS 예시

Vercel을 사용한다면 다음 절을 먼저 참고하고, 별도 서버를 직접 운영할 때 이 Docker 예시를 사용합니다.

실제 도메인의 DNS를 서버에 연결하고 80/443 포트를 엽니다. 프로젝트 루트의 `.env`에 **본인이 정한** 값을 넣습니다.

```dotenv
BOOTH_DOMAIN=photos.your-school.example
BOOTH_PIN=본인만_아는_6자_이상의_값
PHOTO_TTL_HOURS=24
```

```sh
docker compose --env-file .env -f deploy/compose.yaml up -d --build
```

Caddy가 HTTPS를 처리하고, Node 서버와 사진은 지속 볼륨에서 동작합니다. 도메인은 실제 도메인으로 바꿔야 합니다. 이 예시는 코드에 포함되어 있으며 자동 배포나 도메인 구매를 실행하지 않습니다.

기존 HTTPS 프록시가 있다면 Dockerfile만 사용해도 됩니다. 프록시가 정확히 한 단계이고 Node 포트의 직접 접근이 차단된 환경에서만 `TRUST_PROXY=1`을 설정합니다.

### Vercel 배포 (무료 운영 구성 · 유료 전환 불필요)

`server.js`와 `vercel.json`이 Vercel의 Express 진입점을 제공합니다. 로컬/Docker용 `server/index.js`와 구분하며 Vercel 실행 중에는 사진·서명키·PIN을 파일에 쓰지 않습니다.

Vercel Blob Hobby 무료 한도(월 2,000 Advanced Operations)를 초과해 Blob 저장소가 일시 정지된 경우, **유료 플랜 전환 없이 아래 두 가지 무료 운영 경로** 중 하나를 선택할 수 있습니다.

#### 방법 A (기본 권장): 기존 Vercel URL 유지 + Supabase 무료 백엔드 (`$0`, 카드 불필요)

기존 `https://photobooth-hg.vercel.app` 주소를 그대로 쓰면서 사진·타임랩스·WebRTC 시그널링을 **Supabase 무료 플랜(비공개 Storage + RLS 잠금 PostgreSQL)**으로 전환합니다. Supabase 환경변수가 설정되면 `@vercel/blob`을 **단 1회도 호출하지 않습니다.**

1. [Supabase](https://supabase.com)에서 무료 계정을 만들고 새 프로젝트를 생성합니다(**Free Plan**, 가까운 리전 예: Seoul 권장).
2. Supabase 대시보드 → **SQL Editor**에서 이 저장소의 `supabase/migrations/001_photobooth.sql` 내용을 그대로 붙여넣어 실행합니다(여러 번 실행해도 안전).
   - 비공개 `photobooth` 버킷(파일당 최대 12MB, `image/png`·`video/mp4`·`video/webm` 전용)과 RLS가 잠긴 `booth_photos`·`booth_signals` 테이블이 생성됩니다.
3. Supabase 대시보드 → **Project Settings → API Keys**에서 다음 두 값을 확인합니다.
   - **Project URL**: `https://<프로젝트ID>.supabase.co`
   - **Secret Key**(서버 전용): `sb_secret_...` (또는 레거시 `service_role` 키). **절대 `sb_publishable_` 또는 `anon` 키를 넣지 마세요.**
4. Vercel 프로젝트 → **Settings → Environment Variables (Production)**에 아래 변수를 등록한 뒤 **Redeploy**합니다(기존 `BOOTH_PIN`, `SESSION_SECRET`, `PUBLIC_URL`, `PHOTO_TTL_HOURS=24` 유지).

| 이름 | 값 |
|---|---|
| `STORAGE_MODE` | `supabase` |
| `SUPABASE_URL` | `https://<프로젝트ID>.supabase.co` |
| `SUPABASE_SECRET_KEY` | 서버 전용 `sb_secret_...` (또는 레거시 `service_role` 키) |
| `SUPABASE_BUCKET` | `photobooth` (생략 시 기본값 `photobooth`) |
| `PUBLIC_URL` | 실제 운영 주소. 예: `https://photobooth-hg.vercel.app` |
| `BOOTH_PIN` | 본인이 정한 6자 이상의 운영 PIN |
| `SESSION_SECRET` | 무작위로 생성한 32자 이상의 긴 비밀 값. 모든 인스턴스에서 동일하게 유지 |
| `PHOTO_TTL_HOURS` | `24` (생략 시에도 24시간) |

5. 배포 완료 후 `https://<도메인>/healthz?deep=1`에 접속해 `{"ok":true,"mode":"supabase"}`가 나오면 준비 완료입니다. 아이패드 운영 설정 → **앱 최신화**로 `v2.4`를 적용한 뒤 사용하세요.

**무료 한도·수용량 및 주의 사항 (초과 과금 없음 · 유한 한도)**
- Supabase Free Plan 공식 한도: **Database 500MB · Storage 1GB · 월 Egress 10GB(Uncached 5GB + Cached 5GB)**. 무료 플랜은 초과 자동 과금이 없으며 한도 도달 시 일시 제한됩니다.
- **예상 수용량**: 1팀당 사진(약 1~2MB) + 13.3초 무음 타임랩스(약 2~4MB) ≈ 3~6MB 기준으로, 24시간 보관 및 자동 정리 기준 동시 약 **150~300팀**, 월 Uncached Egress(5GB) 기준 참가자 다운로드 약 **800~1,500회** 수준입니다.
- **7일 미사용 자동 일시 정지**: Supabase 무료 프로젝트는 7일 연속 비활성 시 자동 정지됩니다. 행사 전날 또는 당일에 Supabase 대시보드에서 프로젝트가 **Active** 상태인지 확인하세요(일시 정지된 경우 버튼 1회로 무료 복구).
- **시그널링 요청 절감**: 아이폰 원격 카메라 연결이 성립하면 WebRTC DataChannel(`booth-control`)로 제어·상태 신호를 직접 주고받고 HTTP 폴링을 자동 중지하므로, 대기·촬영 중 DB 요청이 발생하지 않습니다.
- **네트워크 주의**: 기본 공개 STUN이 포함되어 있으나 학교 Wi-Fi AP 격리·엄격한 NAT에서는 TURN 중계가 필요할 수 있으며, 무료 무제한 TURN은 제공되지 않습니다.

#### 방법 B (대안): 개인 PC를 무료 서버로 직접 실행 (`fileStorage`)

클라우드 저장소 한도 없이 사용하려면 개인 PC(Windows/macOS/Linux)에서 `npm start`로 로컬 디스크(`./data`)에 직접 저장하며 운영할 수 있습니다. 단, 행사 및 24시간 QR 수령 기간 동안 PC가 켜져 있어야 하며, 아이패드·휴대폰이 접속할 수 있는 HTTPS 주소(`PUBLIC_URL=https://...`, 위 Docker+Caddy 또는 HTTPS 터널)가 필요합니다.

#### 레거시 Vercel Blob 구성 참고

`SUPABASE_URL`/`SUPABASE_SECRET_KEY`를 설정하지 않고 `BLOB_READ_WRITE_TOKEN`만 유지하면 기존 Vercel 비공개 Blob 모드로 동작합니다. Blob Hobby 한도를 초과해 `[BLOB_STORE_SUSPENDED]`가 표시되면 위 **방법 A(Supabase 무료)** 또는 **방법 B(개인 PC 서버)**로 전환하세요.

프레임워크는 **Express**, Node.js는 **24.x**, 프로젝트 루트는 저장소 루트로 설정합니다. Build Command와 Output Directory의 수동 덮어쓰기는 해제합니다. 운영 PIN과 서명키·저장소 비밀키는 Secret로 저장하고 코드나 `NEXT_PUBLIC_` 변수에 넣지 않습니다.

사진·타임랩스 파일은 브라우저에서 짧은 유효 시간의 서명 URL로 비공개 저장소에 직접 전송하므로 Vercel 함수 요청 크기 제한(4.5MB)을 넘지 않습니다. 서버는 업로드 완료 시 PNG 형식·규격 및 MP4/WebM 시그니처를 검증한 뒤 QR 링크를 발급하며, CSP `connect-src`는 설정된 저장소 출처에만 최소 범위로 허용됩니다.

링크는 지정한 시간(기본 24시간)에 즉시 만료되며, 만료된 링크에 접근하거나 주기적 백그라운드 정리(`waitUntil`)가 실행될 때 저장소 파일과 메타데이터를 함께 삭제합니다.

**‘접속 주소가 일치하지 않아요’가 나올 때:** `PUBLIC_URL`이 실제 HTTPS 주소인지 확인하고 재배포합니다. Vercel 진입점은 프록시 HTTPS 정보를 신뢰하도록 설정되어 있습니다. 로컬/Docker 진입점에서는 HTTPS 프록시 환경에 맞춰 `TRUST_PROXY=1`도 필요합니다.

**아이폰 연결 QR 생성 또는 전송 시 `[SUPABASE_*]` / `[BLOB_*]` 오류가 나올 때:** 운영 설정에 표시되는 참조 코드로 원인을 바로 확인할 수 있습니다. `[SUPABASE_SETUP_REQUIRED]`는 `supabase/migrations/001_photobooth.sql`을 Supabase SQL Editor에서 실행해야 함을 의미합니다. `[SUPABASE_ACCESS_DENIED]`는 `SUPABASE_SECRET_KEY`에 `sb_secret_...`(또는 `service_role`) 서버 키가 들어 있는지 확인하세요. `[SUPABASE_UNAVAILABLE]`은 Supabase 무료 프로젝트의 7일 미사용 일시 정지 여부를 확인하세요. `[BLOB_STORE_SUSPENDED]`는 Vercel Blob 무료 한도 초과 상태이므로 위 Supabase 무료 구성으로 전환하세요.

Blob 브라우저 SDK 번들은 저장소에 포함되어 있습니다. SDK를 갱신했다면 `npm run build:client`로 다시 생성합니다.

### 움직이는 네컷

각 5초 카운트다운 전체를 별도 클립으로 모아 인화지의 해당 사진 칸에 배치합니다. 6컷 모드에서는 선택한 순서의 4개 클립만 남깁니다. 네 칸을 동시에 1.5배속으로 진행하고 파일 안에서 4회 반복하므로 약 13.3초입니다. 고정 정책은 `VIDEO_TIMING = Object.freeze({ fps: 30, shotSeconds: 5, speed: 1.5, repeats: 4 })`입니다. HTML video의 playbackRate나 loop 속성에 의존하지 않습니다. 별도 플래시·정지 엔딩은 넣지 않습니다. 마이크와 인코더 오디오 트랙도 없습니다. 세로는 480×1440, 2:3 계열은 720×1080, 가로 엽서는 960×640으로 인코딩합니다. 사진과 영상은 같은 슬롯·장식·푸터·날짜 함수를 사용합니다.

카메라 프리뷰는 단일 WebGL 텍스처와 Fragment Shader로 색감을 처리합니다. 사진과 영상 샘플은 같은 보정 캔버스에서 복사하므로 중복 반전·필터 차이가 없습니다. 영상은 30fps를 목표로 하고 처리 지연 시 재생 시간을 늘리지 않도록 프레임을 건너뜁니다. WebGL 미지원 환경에서는 필터 버튼을 비활성화하고 원본 촬영을 안내합니다. 실제 아이패드의 지속 30fps 성능은 기기별 확인이 필요합니다.

프리뷰와 영상 샘플이 같은 카메라 프레임을 요청하면 텍스처 업로드를 재사용하되 GPU 그리기는 항상 수행합니다. 영상 샘플용 캔버스 하나를 재사용하고 각 클립의 마지막 프레임은 실제 스틸 사진에서 가져옵니다. 지원 시 ImageBitmap 디코딩 후 close(), 미지원 시 Image/Object URL 해제를 사용합니다. 0.7초 현장 프리뷰는 샘플링 종료 후 표시하므로 저장 영상에 섞이지 않습니다. 로고·커스텀 프레임 디코딩은 최대 20개 LRU 캐시, 입력 미리보기는 60ms 디바운스를 적용합니다.

필터의 그레인·비네팅과 효과음은 로컬 셰이더·Web Audio 코드로 생성합니다. 촬영음은 부스 스피커로만 재생하며 마이크를 요청하거나 결과 영상에 넣지 않습니다. 촬영 날짜는 텍스트 영역의 다섯 지점 평균 밝기로 대비를 결정합니다. 비정상 Blob 영상은 사진·메타데이터를 유지하면서 해당 영상 파일만 삭제합니다.

합성·인코딩·전송 동안 검정 화면에 진행바·퍼센트와 한 줄 문구를 보여줍니다. 네 가지 유머 세트 중 촬영마다 하나를 골라 그 안의 문구를 순서대로 바꿉니다. 진행률은 각 처리 단계와 Blob 업로드의 실제 진행을 반영하며 사진·영상·QR이 준비되기 전에는 100%를 표시하지 않습니다. 전송 실패 시 진행 화면에서 재시도하고, 영상만 실패했다면 사진만 받아가기를 선택할 수 있습니다. 사진과 영상의 링크 만료 시각은 같습니다.

지원되는 형식을 기기에서 확인해 MP4/H.264를 우선 사용하고 WebM으로 대체합니다. MediaRecorder 또는 Canvas captureStream이 없는 브라우저에서는 사진만 제공합니다. Safari의 MediaRecorder는 Canvas에서 생성한 영상 스트림도 입력으로 받습니다([WebKit 문서](https://webkit.org/blog/11353/)). 실제 iPadOS 홈 화면 모드의 영상 인코딩·공유는 기기 확인이 필요합니다.

## 학교 로고와 우리 반 프레임

운영 설정에서 학교 이름, 로고, 프레임을 등록합니다. 해당 기기의 IndexedDB에 저장되므로 앱을 닫아도 유지됩니다. 기기 데이터를 삭제하면 다시 등록해야 합니다. 프레임 가이드는 앱 내부 창에서 열리며 SVG 다운로드, 상단 닫기 또는 하단 ‘설정으로 돌아가기’를 사용할 수 있습니다. 가이드를 여닫아도 저장 전 설정을 유지합니다.

기기 연결 탭에서 촬영 방식을 기본 6컷 선택/빠른 4컷으로 바꿉니다. 테스트 모드는 사진·영상 생성까지 로컬에서 수행하고 QR 발급·서버 전송·Drive 백업·누적 팀 수 증가를 생략합니다. 정상 결과 화면에 도달한 팀만 카운터에 반영합니다. 카운터 초기화도 이 탭에서 할 수 있습니다. 촬영 대기의 구도 가이드는 미리보기용이며 결과물에는 포함되지 않습니다.

- 로고: PNG/JPG/WebP, 최대 2MB. 투명 PNG 권장. 앱에서 긴 변 600px 이하로 줄여 저장합니다.
- 프레임: **PNG**. 세로는 600×1800, 모아·지그재그·포스터는 1200×1800, 가로 엽서는 1800×1200. 각 4MB 이하. 사진 칸은 투명하게 만듭니다. `하단 문구 포함`을 끄면 완성형 PNG 위에 문구·학교명·로고를 덧그리지 않습니다. 날짜는 별도 위치 토글로 숨길 수 있습니다.
- 사진 위에 내장 디자인과 우리 반 PNG를 겹칩니다. **사진 칸은 투명**하게 비웁니다. `하단 문구 포함`을 켠 경우 로고·문구 공간도 투명하게 비웁니다. 배경색은 PNG를 선택해도 유지됩니다.
- `public/templates/*-frame.svg`는 위치를 설명하는 제작 가이드입니다. 가이드의 글씨·회색 사진 영역까지 그대로 PNG로 내보내면 사진이 가려집니다.
- `public/templates/*-overlay.png`는 바로 등록해 볼 수 있는 투명 테두리 예제입니다.
- 사진 위치와 하단 좌표는 `public/js/compositor.js`의 `geometry()`에 정의되어 있습니다. 가이드는 같은 정의에서 생성됩니다.

프레임 템플릿과 앱 아이콘을 다시 생성하려면 `npm run assets`를 실행합니다.

## 사진 수령과 보관

6개의 원본 스틸·클립은 아이패드 메모리에만 둡니다. 4장 확정 시 미선택 자료를 해제하고 **완성 PNG와 네 칸 타임랩스만 서버로 전송**합니다. 빠른 4컷은 선택 화면을 건너뜁니다. 회원가입·인화·공개 갤러리는 없으며, 선택적으로 켠 Drive 백업에도 최종 두 파일만 전송합니다.

QR 링크는 추측하기 어려운 토큰을 사용하지만 **링크를 아는 사람은 사진을 볼 수 있습니다.** 기본 24시간 후 링크를 차단합니다. 서버가 실행 중이면 1분 간격으로 만료 파일을 지우고, 꺼져 있던 동안의 만료 파일은 다음 시작 때 지웁니다. 서버 백업의 보관 기간은 호스팅 운영자가 따로 관리해야 합니다. 다운로드한 사진은 서버 만료와 관계없이 휴대폰에 남습니다.

아이폰의 일반 다운로드는 파일 앱으로 저장될 수 있습니다. ‘공유 메뉴로 사진 저장’에서 이미지 저장을 선택하거나 사진을 길게 눌러 사진 앱에 저장합니다. 기기마다 제공되는 메뉴가 다르므로 수령 페이지에 두 방법을 안내합니다.

전송 실패 시 사진과 영상을 메모리에 유지하고 진행 화면에서 재시도를 제공합니다. 동일한 전송 번호의 재시도는 같은 링크를 재사용합니다. 전송이 끝나기 전에 새로고침하거나 앱을 강제 종료하면 아직 전송하지 않은 자료는 복구되지 않습니다.

## 개발 및 검증

```sh
npm test
npx playwright install chromium webkit
npm run test:e2e
```

서버 테스트는 임시 폴더를 사용합니다. 브라우저 테스트는 합성 카메라 스트림을 사용하며 실제 학생 사진을 저장하지 않습니다. `test-results/`와 `playwright-report/`는 Git에서 제외합니다. 실제 검증 결과와 한계는 `docs/verification.md`에 기록합니다.

## 구조

```text
public/              화면·PWA·아이콘·프레임 가이드·아이폰 송신 페이지(camera.html)
  js/app.js          촬영 흐름과 운영 설정
  js/camera.js       로컬/원격 카메라 소스 추상화와 중앙 크롭
  js/remote-camera.js 아이패드 WebRTC 수신·상태 감시·시그널링
  js/camera-sender.js 아이폰 후면 카메라 송출 페이지 로직
  js/compositor.js   slots 기반 5종 레이아웃·장식·푸터 공용 합성
  js/pickup.js       휴대폰 수령·저장
server/              운영 기기 연결·사진 저장·만료 처리·WebRTC 시그널링
deploy/              Docker Compose와 Caddy HTTPS 설정
tests/               API 및 브라우저 검증
```

기술 근거: [카메라 API와 HTTPS](https://developer.mozilla.org/en-US/docs/Web/API/MediaDevices/getUserMedia), [manifest 방향 설정의 지원 범위](https://developer.mozilla.org/en-US/docs/Web/Progressive_web_apps/Manifest/Reference/orientation), [Canvas 이미지 생성](https://developer.mozilla.org/en-US/docs/Web/API/HTMLCanvasElement/toBlob).
