# 우리의 네컷

아이패드 한 대로 운영하는 학교 인생네컷 웹앱. 가로 전체화면, 순수 검정 배경과 흰색 명조 글씨로 구성했습니다. **3D 대기 화면 터치 → 모양 → 프레임 → 문구 → 4장 자동 촬영 → QR 수령**으로 이어집니다.

![우리의 네컷 시작 화면](docs/evidence/welcome.png)

## 포함된 기능

- 첫 터치에서 전면 카메라 준비, 다음 팀까지 활성 스트림 재사용, 실제 저장 영역과 일치하는 미리보기
- 300ms 전환 후 재생 준비 시점부터 2초 안내, 모든 컷 5초 고정 자동 촬영과 150ms 셔터 플래시
- 세 단계 꾸미기 위자드, 문구의 실제 하단 위치 표시, 고정 크기 QR 로딩 영역
- 로컬 Three.js의 여섯 절차적 3D 오브젝트, 약 3분 주기의 느린 공전, 대기 화면을 벗어나면 즉시 렌더링 정지
- 로컬 Noto Serif KR 명조 서체와 오프라인 캐시. 상단 로고·대기 화면 보조 문구·웹사이트 푸터 없음
- 세로 4컷 600×1800px / 2×2 네컷 1200×1800px
- 기본 프레임 4종, 학교 로고·학교명, 20자 문구, 우리 반 투명 PNG 프레임 최대 12개
- PNG 합성, 팀별 전용 QR 수령 페이지, 다운로드·지원 기기의 파일 공유 메뉴
- 운영 PIN으로 촬영 기기 연결, 업로드 재시도, 다음 팀 초기화
- 사진 링크 기본 24시간 유효, 만료 즉시 접근 차단, 실행 중 1분 간격 파일 삭제 및 재시작 시 정리
- 홈 화면 아이콘·manifest·서비스 워커, 세로 회전 안내, safe-area 대응

## PC에서 실행

Node.js 24를 사용합니다. 별도 프런트엔드 빌드는 없습니다.

```sh
npm ci
npm start
```

PC에서 `http://localhost:3000`을 엽니다. 시작 시 서버 터미널에 출력되는 운영 PIN으로 화면 오른쪽 위 **운영 설정 → 기기 연결**을 합니다. PIN을 지정하지 않으면 `data/booth-pin.txt`에 무작위 PIN이 생성됩니다.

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

### Vercel 배포

`server.js`와 `vercel.json`이 Vercel의 Express 진입점을 제공합니다. 로컬/Docker용 `server/index.js`와 구분하며 Vercel 실행 중에는 사진·서명키·PIN을 파일에 쓰지 않습니다.

Vercel 프로젝트의 **Storage → Create Database → Blob**에서 **Private** 저장소를 만들고 프로젝트에 연결합니다. `BLOB_READ_WRITE_TOKEN`이 자동으로 추가됩니다. Public 저장소를 쓰면 안 됩니다.

**Settings → Environment Variables**의 Production 환경에 다음을 등록한 뒤 **새 배포**를 합니다. 환경변수 변경은 이미 실행 중인 배포에 소급 적용되지 않습니다.

| 이름 | 값 |
|---|---|
| `PUBLIC_URL` | 실제 운영 주소. 예: `https://photobooth-hg.vercel.app` |
| `BOOTH_PIN` | 본인이 정한 6자 이상의 운영 PIN |
| `SESSION_SECRET` | 무작위로 생성한 32자 이상의 긴 비밀 값. 모든 인스턴스에서 동일하게 유지 |
| `BLOB_READ_WRITE_TOKEN` | 비공개 Blob 저장소 연결 시 자동 추가되는 서버 전용 토큰 |
| `PHOTO_TTL_HOURS` | `24` (생략 시에도 24시간) |

프레임워크는 **Express**, Node.js는 **24.x**, 프로젝트 루트는 저장소 루트로 설정합니다. Build Command와 Output Directory의 수동 덮어쓰기는 해제합니다. 운영 PIN과 서명키·저장소 토큰은 Secret로 저장하고 코드나 `NEXT_PUBLIC_` 변수에 넣지 않습니다. Preview에서도 사용하려면 Preview 환경에 별도의 PIN·서명키를 설정합니다.

사진 파일은 브라우저에서 비공개 Blob으로 직접 전송하고 서버는 토큰 발급과 업로드 완료 검증을 합니다. 이 방식은 고해상도 PNG가 기본 Vercel Function 요청 크기 제한을 넘는 문제도 피합니다. 서버는 PNG 형식·규격을 확인한 뒤 QR 링크를 발급합니다. 사진 메타데이터도 비공개 Blob에 저장되어 인스턴스가 바뀌어도 수령할 수 있습니다.

링크는 지정한 시간에 즉시 만료됩니다. Blob 파일에는 기본 1일의 자동 삭제 TTL도 설정합니다. Vercel의 물리 삭제는 UTC 기준 일별 처리로 지연될 수 있으며, 만료된 링크에 접근하면 앱이 해당 파일을 즉시 삭제합니다. Vercel에서는 상주 서버의 1분 간격 타이머를 사용하지 않습니다. 미완료 업로드에도 Blob TTL이 적용됩니다.

**‘접속 주소가 일치하지 않아요’가 나올 때:** `PUBLIC_URL`이 실제 HTTPS 주소인지 확인하고 재배포합니다. Vercel 진입점은 프록시 HTTPS 정보를 신뢰하도록 설정되어 있습니다. 로컬/Docker 진입점에서는 HTTPS 프록시 환경에 맞춰 `TRUST_PROXY=1`도 필요합니다.

Blob 브라우저 SDK 번들은 저장소에 포함되어 있습니다. SDK를 갱신했다면 `npm run build:client`로 다시 생성합니다.

## 학교 로고와 우리 반 프레임

운영 설정에서 학교 이름, 로고, 프레임을 등록합니다. 해당 기기의 IndexedDB에 저장되므로 앱을 닫아도 유지됩니다. 기기 데이터를 삭제하면 다시 등록해야 합니다.

- 로고: PNG/JPG/WebP, 최대 2MB. 투명 PNG 권장. 앱에서 긴 변 600px 이하로 줄여 저장합니다.
- 프레임: **투명 PNG**. 세로는 정확히 600×1800, 모아 네컷은 1200×1800. 각 4MB 이하.
- 사진 위에 프레임을 겹칩니다. **사진 칸과 하단 로고·문구 공간은 투명**하게 비워야 합니다.
- `public/templates/*-frame.svg`는 위치를 설명하는 제작 가이드입니다. 가이드의 글씨·회색 사진 영역까지 그대로 PNG로 내보내면 사진이 가려집니다.
- `public/templates/*-overlay.png`는 바로 등록해 볼 수 있는 투명 테두리 예제입니다.
- 사진 위치와 하단 좌표는 `public/js/compositor.js`의 `geometry()`에 정의되어 있습니다. 가이드는 같은 정의에서 생성됩니다.

프레임 템플릿과 앱 아이콘을 다시 생성하려면 `npm run assets`를 실행합니다.

## 사진 수령과 보관

원본 네 장은 아이패드 메모리에서 합성하고, **완성 PNG 한 장만 서버로 전송**합니다. 사진을 고르는 단계, 회원가입, 인화, 영상 녹화는 없습니다. 서버에서 사진 목록이나 공개 갤러리를 제공하지 않습니다.

QR 링크는 추측하기 어려운 토큰을 사용하지만 **링크를 아는 사람은 사진을 볼 수 있습니다.** 기본 24시간 후 링크를 차단합니다. 서버가 실행 중이면 1분 간격으로 만료 파일을 지우고, 꺼져 있던 동안의 만료 파일은 다음 시작 때 지웁니다. 서버 백업의 보관 기간은 호스팅 운영자가 따로 관리해야 합니다. 다운로드한 사진은 서버 만료와 관계없이 휴대폰에 남습니다.

아이폰의 일반 다운로드는 파일 앱으로 저장될 수 있습니다. ‘공유 메뉴로 사진 저장’에서 이미지 저장을 선택하거나 사진을 길게 눌러 사진 앱에 저장합니다. 기기마다 제공되는 메뉴가 다르므로 수령 페이지에 두 방법을 안내합니다.

전송 실패 시 결과 화면의 PNG를 유지하고 ‘사진 전송 다시 시도’를 제공합니다. 동일한 전송 번호의 재시도는 같은 링크를 재사용합니다. 결과 화면을 새로고침하거나 앱을 강제 종료하면 아직 전송하지 않은 사진은 복구되지 않으므로, 전송에 실패했다면 아이패드에 먼저 저장해 주세요.

## 개발 및 검증

```sh
npm test
npx playwright install chromium webkit
npm run test:e2e
```

서버 테스트는 임시 폴더를 사용합니다. 브라우저 테스트는 합성 카메라 스트림을 사용하며 실제 학생 사진을 저장하지 않습니다. `test-results/`와 `playwright-report/`는 Git에서 제외합니다. 실제 검증 결과와 한계는 `docs/verification.md`에 기록합니다.

## 구조

```text
public/              화면·PWA·아이콘·프레임 가이드
  js/app.js          촬영 흐름과 운영 설정
  js/camera.js       카메라와 중앙 크롭
  js/compositor.js   두 가지 레이아웃 합성
  js/pickup.js       휴대폰 수령·저장
server/              운영 기기 연결·사진 저장·만료 처리
deploy/              Docker Compose와 Caddy HTTPS 설정
tests/               API 및 브라우저 검증
```

기술 근거: [카메라 API와 HTTPS](https://developer.mozilla.org/en-US/docs/Web/API/MediaDevices/getUserMedia), [manifest 방향 설정의 지원 범위](https://developer.mozilla.org/en-US/docs/Web/Progressive_web_apps/Manifest/Reference/orientation), [Canvas 이미지 생성](https://developer.mozilla.org/en-US/docs/Web/API/HTMLCanvasElement/toBlob).
