# 검증 기록

최신 결과는 문서 마지막의 ‘v2.0 레이아웃·6컷 선택·선택적 Drive 백업’ 절을 참고합니다. 아래 초기 버전 기록과 구분합니다.

환경: Windows, Node.js 24.22.1, Playwright 1.65.1. 브라우저 대상은 Chromium 159와 WebKit 27.2입니다. 로컬 테스트 서버는 `http://localhost:3210`에서 실행했습니다.

## 서버 기능

`npm test`: 6개 테스트 통과.

- 운영 PIN 연결과 잘못된 PIN 거절
- 인증된 PNG 업로드, 정확한 규격, 수령 페이지 및 실제 PNG 다운로드
- 생성된 QR 이미지를 별도 디코더로 읽어 수령 URL과 일치하는지 확인
- 같은 전송의 재시도에서 URL·만료 시각 유지 및 중복 파일 방지
- 미인증·변조 쿠키·다른 출처의 요청·잘못된 PNG 거절
- 보관 시간 만료 후 이미지·메타데이터 접근 차단 및 파일 삭제
- 연결 해제 쿠키, manifest 방향·실행 모드·아이콘, PUBLIC_URL 설정 검증

## 브라우저 기능

최종 `npm run test:e2e`: **8개 통과 (약 1분 24초)**. Chromium과 WebKit에서 각각 다음 네 가지 시나리오를 검증했습니다.

1. 운영 설정 → 두 가지 레이아웃·프레임·문구 → 기기 설정 유지 → 세로 회전 안내
2. 자동 4장 촬영 → 전송 실패 → 재시도 → QR 수령 페이지 → PNG 다운로드 → 다음 팀 초기화
3. 학교 로고·사용자 PNG 프레임 등록 → 2×2 촬영 → 1200×1800px 결과 → 잘못된 수령 주소 처리
4. 카메라 권한 거절 시 안내·재연결 버튼 제공 및 입력 문구 유지

가로 화면은 1180×820, 1024×768, 1366×1024, 932×600에서 확인했습니다. 세로 회전 안내는 820×1180, 휴대폰 수령 페이지는 390×844에서 확인했습니다. 가로 넘침과 촬영 버튼의 접근 가능성을 검사했고 주요 화면을 캡처해 직접 확인했습니다.

촬영 결과의 실제 크기는 세로 600×1800px, 모아 네컷 1200×1800px로 검사했습니다. 자동 촬영 테스트는 실제 카운트다운을 거칩니다.

## 발견 후 수정한 문제

- 높이가 낮은 가로 화면에서 촬영 버튼이 스크롤 아래에 숨는 문제: 선택 영역만 스크롤하고 하단 행동 버튼을 분리했습니다.
- 숨김 폴더에 저장된 사진의 다운로드가 차단되는 문제: 검증된 토큰의 정확한 사진 파일에 한해 반환하도록 수정했습니다.
- 알림이 하단 촬영 버튼과 겹치는 문제: 상단으로 옮기고 터치를 가로채지 않게 했습니다.

## 검증의 범위

실제 학생 사진과 실제 카메라 하드웨어는 사용하지 않았습니다. Chromium에서는 Canvas로 만든 실제 MediaStream을 주입했습니다. Windows용 Playwright WebKit에는 WebRTC·MediaStream·Canvas captureStream이 제공되지 않아 **테스트 코드에서만** 영상 프레임 소스를 Canvas로 대체했습니다. 앱의 합성·서버 업로드·QR 생성·수령·파일 다운로드 코드는 그대로 실행했습니다. 제품 코드에는 가짜 카메라나 테스트 촬영 모드가 없습니다.

실제 아이패드의 홈 화면 설치, iPadOS 카메라 권한, 기기 회전·상태 표시줄, 실제 휴대폰 카메라로 QR 스캔, iOS 공유 메뉴에서 사진 앱으로 저장, 학교 네트워크에서 HTTPS 접속은 이 환경에서 실기기 검증하지 못했습니다. 자동화된 WebKit 검증이 실제 iPadOS Safari와 동일한 것을 보장하지 않습니다.

Docker 이미지·실제 도메인 배포는 실행하지 않았습니다. 저장소에 Docker와 HTTPS 구성 예시를 포함했으며, GitHub 푸시와 서버 배포는 별개입니다.

`npm audit --audit-level=high`: 보고된 취약점 0개. 구문 검사와 Git 공백 검사도 수행했습니다. GitHub Actions에도 같은 서버·브라우저 검증을 등록했습니다.

## 화면 캡처

아래 사진 내용은 테스트용 합성 영상입니다.

- [시작 화면](evidence/welcome.png)
- [세로 네컷 꾸미기](evidence/design-strip.png)
- [모아 네컷 꾸미기](evidence/design-grid.png)
- [촬영 화면](evidence/camera.png)
- [완성 및 QR 화면](evidence/result.png)
- [휴대폰 수령 화면](evidence/mobile-pickup.png)

테스트 전체의 원본 캡처와 실패 시 추적 파일은 로컬 `test-results/`에 생성되며 Git에서 제외합니다.

## Vercel 호환 수정

기존 Docker 배포의 파일 기반 상태를 Vercel에서 재사용하면 HTTPS 주소 불일치, 인스턴스별 서명키 변경, 사진 파일 소실이 발생할 수 있어 전용 Express 진입점을 추가했습니다. Production 환경의 고정 PIN·서명키와 비공개 Blob 저장소를 사용합니다.

추가 서버 테스트는 HTTPS 프록시·운영 별칭의 연결과 새로운 인스턴스에서도 동일한 서명키·저장소로 로그인 및 사진 수령을 유지하는지 확인합니다. 직접 Blob 업로드 완료 시 PNG 규격 검사와 재시도의 동일 URL도 확인합니다.

추가 수정 후 로컬 서버 테스트 8개, Chromium의 기존 촬영 흐름 4개가 통과했습니다. Vercel SDK를 추가하며 발견한 간접 의존성 Zod의 취약 버전은 동일한 4.x 계열의 수정 버전으로 지정했습니다. 배포 검증용 `scripts/verify-deployment.mjs`는 자격 증명을 표준 입력으로 받고 테스트 이미지 업로드·QR·다운로드 후 테스트 파일을 제거합니다. 자격 증명은 출력하거나 저장하지 않습니다.

Vercel Production `https://photobooth-hg.vercel.app`에서 실제 검증도 완료했습니다.

- HTTPS Origin으로 운영 PIN 연결 성공, 반복 요청 4건에서 로그인 유지
- 브라우저용 전송 토큰을 받아 비공개 Blob에 직접 테스트 PNG 업로드
- 업로드 완료 시 1200×1800 PNG 검증과 QR 발급
- 인증 없는 참가자 수령 경로에서 실제 PNG 다운로드, 원본 바이트와 일치
- 같은 전송 번호의 재시도에서 동일 URL 반환
- 검증 이미지·메타데이터 삭제 완료
- 해당 배포의 최근 runtime error 로그 없음

이 검증은 실제 배포 API와 저장소를 사용했으며 아이패드 하드웨어 촬영을 대신하지 않습니다. Node.js는 package.json과 Vercel 설정 모두 24.x로 고정했습니다. `npm audit --omit=dev --audit-level=high`에서 취약점 0개를 확인했습니다.

## 3D 키오스크 개편

최종 `npm run test:e2e`: **12개 모두 통과, 약 4분**. Chromium과 WebKit에서 각 6개 시나리오를 실행했습니다. `npm test`의 서버 테스트 **8개도 통과**했습니다.

- 로컬 Three.js 캔버스와 여섯 오브젝트 마운트, 픽셀 비율 최대 2, 대기 화면 이탈 즉시 RAF 정지와 복귀 시 재개
- 상단 로고·보조 문구·푸터 제거, 명조 서체, SVG 손가락의 깜빡임 애니메이션
- 모양·프레임·문구 위자드의 이전 이동 및 설정 유지, 20자 제한과 한글 IME 엔터 처리
- 1180×820, 1024×768, 1366×1024, 932×600에서 세로·가로 넘침 없이 주 버튼 접근 가능
- 실제 프리뷰 준비 뒤 안내 2000ms, 각 컷 5→4→3→2→1과 최소 1초 간격, 셔터 플래시 150ms
- 촬영·수령 화면에서도 3D 정지, 세로 및 2×2 결과 이미지 규격 유지
- QR 로딩 전후 동일한 박스와 버튼 위치, 업로드 실패·재시도, 참가자 PNG 다운로드
- 다음 팀에서 카메라 권한 재호출·track.stop 없이 동일한 스트림 재사용
- 권한 거절 복구, 끊어진 트랙만 다시 요청, WebGL 미지원 시 예외 없이 진행
- 학교 로고·사용자 프레임·20자 문구와 기존 합성·사진 저장 계약 유지

사용자 추가 요청에 따라 3D 요소를 최초 시안의 절반 크기로 줄이고 느린 타원 공전을 적용했습니다. 메인에는 ‘화면을 눌러 주세요.’와 손가락 SVG만 남겼습니다. 최종 캡처는 [키오스크 개편 문서](kiosk-redesign.md)에 연결했습니다. 사진 내용은 모두 테스트용 합성 영상입니다.

테스트는 실제 시간을 사용하여 안내와 각 컷의 간격을 검사했습니다. Chromium은 합성 MediaStream을, Windows WebKit은 기존처럼 테스트 전용 영상 프레임 대체를 사용합니다. 실제 iPadOS의 하드웨어 권한·백그라운드 복귀·오디오 활성화는 실기기에서 직접 검증하지 못했습니다.

`git diff`로 `compositor.js`, `blob-upload.js`, `server/*`, `server.js`에 변경이 없음을 확인했습니다. Noto Serif KR은 로컬 WOFF2와 OFL 라이선스를 포함하며 외부 폰트 요청 없이 사용합니다.

## 무음 영상과 화면 단순화

`npm test`: **서버 9개 통과**. 최종 `npm run test:e2e`: **Chromium·WebKit 14개 모두 통과, 4분 6초**.

- 실제 4장 촬영 중 5fps로 프레임을 모으고 20fps로 인코딩한 약 5초 영상 파일 생성. Chromium에서 실제 인코더에 전달된 오디오 트랙 0개, 다운로드 파일의 재생 길이 4~7초 확인
- 세로와 모아 네컷에서 영상 생성, 사진 전송 실패 후 재시도, 같은 QR의 휴대폰 페이지에서 PNG와 MP4 다운로드
- Windows Playwright WebKit에서는 MediaRecorder·Canvas captureStream 미지원으로 사진 제공 유지 및 안내 확인. 지원 여부를 기기에서 확인하며 제품에 가짜 영상 생성 코드는 없음
- 동일 QR의 영상 준비 상태 조회, 사진 먼저 수령, 영상 전송 재시도, 인증 및 업로드 번호로 다른 촬영에 연결 방지
- 영상 바이트 범위 요청의 206·416 응답, 사진과 영상의 공통 만료·삭제, Blob 저장소의 새 인스턴스에서도 영상 메타데이터 유지
- 빈 문구·학교명·로고에서 인쇄용 기본 텍스트가 생기지 않음. 고정 영문 문구와 아이패드 저장 버튼 제거
- 오른쪽 위 설정 영역의 시각적 표시 제거, 5회 연속 탭으로만 열림 및 시간 초과 시 탭 수 초기화
- 받아가기 인사 순환과 페이드, 안내 문구 ‘QR코드’, 확대·축소 메타 설정과 제스처 취소, 스크롤 위치 고정

Vercel Production `https://photobooth-hg.vercel.app`에서도 기능 커밋 `82b84d8`의 READY 상태와 최신 HTML을 확인했습니다. `scripts/verify-deployment.mjs`에 실제 브라우저에서 인코딩한 테스트 MP4를 넣어 비공개 Blob 직접 업로드, 사진과 동일 QR 연결, 비인증 다운로드 원본 바이트 일치, 바이트 범위 요청을 검증했습니다. 이번 운영 검증용 합성 사진·영상에는 실제 인물이 없으며 일반 자료와 동일한 24시간 만료·Blob 자동 삭제가 적용됩니다.

[완성 화면](evidence/result.png)은 최신 UI로 갱신했습니다. 실제 iPadOS 홈 화면 모드에서의 하드웨어 카메라·영상 인코딩·확대 방지와 iPhone 사진 앱의 공유 저장은 실기기로 검증하지 못했습니다. Windows의 자동화된 WebKit 결과는 실제 아이패드 검증을 대신하지 않습니다.

## 네 칸 영상과 진행 화면

서버 테스트 **9개 통과**. 변경된 세 가지 시나리오를 Chromium·WebKit에서 각각 실행해 **6개 통과**했습니다. 전체 브라우저 회귀 테스트를 다시 실행한 결과와 구분합니다.

- 프레임 가이드를 앱 내부의 이미지·닫기 버튼·‘설정으로 돌아가기’ 창으로 변경. 세로·모아 가이드를 각각 열고 다른 닫기 동작으로 복귀하며 URL과 저장 전 학교 이름이 유지됨을 확인했습니다. 932×600에서도 복귀 버튼이 온전히 보입니다.
- 네 차례의 5초 카운트다운을 각각 수집하고 선택한 인화지의 네 칸에서 동시에 재생합니다. Chromium에서 실제 480×1440 영상의 네 칸을 서로 다른 테스트 색으로 검사해 각 촬영 구간이 올바른 위치에 배치됨을 확인했습니다. 인코더에 전달된 오디오 트랙은 0개입니다.
- 모아 네컷은 720×1080으로 인코딩되며 프레임·로고·문구를 유지합니다. 별도로 파일을 재생해 1초와 3초 사이 움직이는 픽셀을 확인했습니다. 생성 영상에는 실제 학생 사진을 사용하지 않았습니다.
- 휴대폰에서 4초로 표시될 수 있는 인코더의 첫·끝 프레임 시각 차이를 보완했습니다. 마지막 프레임을 명시적으로 전달한 뒤 촬영부터 다운로드까지 다시 실행해 파일 길이 5초 이상, 네 칸 배치, 무음을 확인했습니다.
- 촬영 후 진행 화면에서 백분율과 선택한 세트의 유머 문구만 표시합니다. 같은 세트 안에서 문구가 바뀌는지, 전송 중 진행률이 100% 미만인지, 사진과 영상이 모두 준비되기 전에는 완성본·QR 화면이 숨겨지는지 확인했습니다.
- 사진 전송과 영상 전송을 각각 실패시킨 뒤 진행 화면에서 재시도하여 완성 화면에 도달했습니다. 이후 팀에서도 카메라의 추가 권한 요청이나 원본 트랙 종료 없이 다시 촬영을 시작했습니다.

Windows Playwright WebKit에는 영상 인코딩 API가 없어 사진 제공 경로와 가이드·진행 화면을 확인했습니다. 실제 무음 영상 생성·재생·다운로드·네 칸의 픽셀 검증은 Chromium에서 수행했습니다. 실제 아이패드 홈 화면 모드와 iPhone 공유 메뉴는 실기기 확인이 필요합니다.

최신 캡처: [진행 화면](evidence/processing.png), [프레임 가이드](evidence/frame-guide.png), [완성 화면](evidence/result.png), [사진과 움직이는 네컷 수령](evidence/mobile-pickup.png).

## 색감·날짜·영상 반복·QR 타이머

서버 테스트 **9개 통과**. 이번 변경에 해당하는 브라우저 시나리오 **14개**를 로컬에서 확인했습니다(Chromium 촬영 흐름 3개, WebKit 촬영 흐름 5개, 두 브라우저의 품질 검사 각 3개). 전체 브라우저 회귀 실행과 구분합니다.

- 네 가지 WebGL 필터의 실제 출력 픽셀을 사용자 지정 연산식과 비교했습니다. 각 프리셋에서 RGB 오차가 최대 3 이내이며, 미러링 켜기·끄기와 상하 방향을 검사했습니다. video의 시간이 고정된 경로에서도 텍스처가 갱신됩니다. Context·프로그램·텍스처·버퍼를 정리한 뒤 실제 context lost 상태를 확인했습니다.
- 촬영 진입 후 실시간 필터 선택 대기, 네 필터 전환, 흑백 캡처, 촬영 시작 후 2초 안내·4×5초 카운트다운을 확인했습니다. 1180×820·1024×768·932×600에서 필터와 시작 버튼이 보이고 프리뷰 비율이 저장 영역과 일치합니다.
- 각 컷의 5초 전체를 1.5배속으로 네 칸에 재생하고 파일 안에서 4회 반복합니다. 실제 파일은 약 **13.3초**, 인코더 입력은 **30fps·오디오 트랙 0개**였습니다. 반복 위상의 픽셀과 구간 내 움직임을 비교했으며, 별도 플래시·정지 엔딩은 없습니다. 세로 480×1440과 모아 720×1080, 프레임·문구 유지 및 전송 재시도를 검사했습니다.
- 날짜는 첫 사진을 찍은 한국 시간으로 고정합니다. 모노스페이스·65% 불투명도·우측 하단 위치를 검사했고, 기본 블랙 배경과 커스텀 검정 하단 모두 밝은 날짜가 찍힙니다. 클래식 블랙의 실제 배경 픽셀은 (5,5,5)입니다. 빈 문구·학교명은 넣지 않고 날짜만 자동 표시합니다.
- 결과 화면은 4개 세트 중 하나에서만 문구를 순환합니다. 제어된 시계에서 50초 경고, 60초 만료, 재시작·취소 후 이전 타이머가 다시 실행되지 않음을 확인했습니다. 모든 19개 문구가 작은 가로 화면의 제목 영역에 들어갑니다.
- 세션 종료 시 원본 카메라 트랙은 재사용하고, 필터 컨텍스트·촬영 캔버스·JPEG 프레임·인코더 트랙·버퍼·Object URL은 정리합니다. 다음 팀에서도 원본 트랙 종료 없이 재촬영을 확인했습니다.

Windows Playwright WebKit의 실제 카메라·녹화 API는 제공되지 않으므로 해당 경로는 테스트 프레임 대체와 사진 제공 동작을 확인했습니다. 실제 영상 인코딩·다운로드·4회 반복 픽셀 검증은 Chromium에서 수행했습니다. 실제 아이패드의 지속 30fps·장시간 발열·Safari/PWA 하드웨어 카메라 및 iPhone 저장 메뉴는 실기기 검증하지 못했습니다.

캡처: [실시간 필터 선택](evidence/live-filters.png), [작은 가로 화면](evidence/live-filters-compact.png), [완성 및 QR](evidence/result.png), [휴대폰 수령](evidence/mobile-pickup.png).

## 촬영 집중 레이아웃과 UI 위계

방향은 기존 정체성을 유지하는 개선입니다(Redesign · Preserve). 전교생이 약 1m 거리에서 보는 검정·흰색 키오스크를 기준으로 제목·강조 숫자는 명조, 조작·정보는 고딕으로 나눴습니다. 디자인 조절값은 구성 변화 3/10, 모션 3/10, 정보 밀도 3/10, 외부 자산 의존 2/10, 기존 정체성 유지 9/10입니다. 사용자 요청에 따라 촬영 사이드바·썸네일을 제거하고 대기/인트로/촬영/오류 상태별 노출을 분리했습니다. 촬영 간격·필터 수치·영상 구성·전송 API·QR 만료·기기 연결·저장 설정은 유지했습니다.

`npm test` **9개 통과**, `npx playwright test` **30개 모두 통과**(Chromium 15개 + WebKit 15개, Windows 로컬 전체 실행 6.9분).

이후 실제 촬영 결과의 작은 화면 QR/안내 영역 간격 검사를 보강해 해당 Chromium 촬영·다운로드 시나리오를 추가 실행했고 **1개 통과**했습니다. 경고 캡처는 이 실제 촬영 결과에서 경고 요소만 표시한 것으로, 타이머 자체는 앞선 제어 시계 테스트에서 따로 검증했습니다.

- 1180×820·1024×768·1366×1024·932×600의 꾸미기 화면과 가로 카메라 레이아웃을 확인했습니다. 필터 대기에서는 네 필터와 두 동작 버튼이 보이고, 인트로·촬영 중에는 컨트롤과 상단 단계를 숨깁니다. 인트로에는 배지를 숨기고 실제 촬영에서는 컷 진행과 카운트다운을 표시합니다. 카메라 오류 후 두 복구 버튼을 작은 가로 화면에서 사용할 수 있습니다.
- 기존 네 컷 5초 카운트다운, 2초 인트로, 미러링·필터 픽셀·GPU 정리, 두 인화지 규격, 사진·영상 업로드 재시도, 실제 영상 파일의 1.5배속·4회 반복·무음·다운로드 검증을 유지했습니다. 썸네일 DOM 관찰을 카운트다운 상태 관찰로 교체했습니다.
- 로고 중심 1562·최대 높이 62, 한마디 1640, 학교명 1684(한마디 없으면 1640), 학교명 불투명도 68%와 날짜 불투명도 복원을 검사했습니다. 문구 점선 중심이 인화지 1640/1800 위치와 맞습니다. 빈 로고의 푸터 자체 중심도 1640이므로 같은 문구 위치를 사용합니다.
- 제목 명조·입력 UI 고딕, 입력 포커스 링과 설정/가이드의 제목 초기 포커스, 필터의 흰색 선택 배경·검정 글씨·컬러 점을 확인했습니다. 가이드는 닫은 뒤 저장 전 설정으로 돌아옵니다.
- 결과 19개 문구와 강조 초기화 경고가 932×600 안에 들어갑니다. QR 카드·실제 QR 이미지·년월일/오전·오후 저장 기한을 확인했습니다. 기존 50초 경고·60초 초기화 타이머 검사도 통과했습니다.
- 390×844 모바일에서 사진/영상 이동 링크의 스크롤 위치·선택 표시, 영상 준비 중 발견성, 영상 없는 경우 탐색 숨김을 확인했습니다. 실제 생성 영상의 재생·다운로드도 유지됩니다.
- 전체 실행에서 두 브라우저의 PIN 연결 시도가 같은 서버에 누적되던 기존 CI 문제를 해결했습니다. 브라우저마다 포트와 테스트 저장소를 분리했으며 운영 서버의 인증·횟수 제한은 변경하지 않았습니다.

화면 캡처: [시작](evidence/welcome.png), [필터 대기](evidence/live-filters-compact.png), [인트로](evidence/camera-intro.png), [촬영](evidence/camera.png), [문구 위치](evidence/wizard-message.png), [현상 진행](evidence/processing.png), [완성·QR](evidence/result.png), [초기화 경고](evidence/result-warning.png), [모바일 사진·영상](evidence/mobile-pickup.png). 테스트와 캡처에는 실제 학생 사진을 사용하지 않았습니다.

실제 iPadOS 홈 화면 모드에서 장시간 카메라 성능·발열과 iPhone 사진 앱 저장 메뉴는 실기기로 검증하지 못했습니다. Windows WebKit의 미디어 API 대체 경로와 실제 아이패드 하드웨어 검증을 구분합니다.

## v1.5 현장 운영·필터·자원 최적화

타임랩스 정책 `Object.freeze({ fps: 30, shotSeconds: 5, speed: 1.5, repeats: 4 })`와 서버 CSP를 유지했습니다. 추가 패키지·외부 폰트·오디오 CDN 없이 로컬 WebGL·Web Audio·SVG를 사용합니다. `npm test`의 서버 테스트 **10개가 통과**했습니다.

최종 `npm run test:e2e`는 **42개 모두 통과**했습니다(Chromium 21개 + WebKit 21개). 마지막 전체 실행의 Playwright 완료 기록은 `status: passed`, `failedTests: []`입니다. 촬영·합성·영상 인코딩·전송 재시도·QR·수령 다운로드와 신규 운영 동작을 함께 검사했습니다.

- 여섯 필터의 연산·그레인 허용 오차·비네팅·미러링을 검사합니다. 동일 프레임의 텍스처 중복 업로드를 생략하면서 drawArrays를 유지하고, 재사용 캔버스에서도 검정 프레임이 생기지 않는지 확인합니다. 로고·프레임 LRU 캐시의 중복 디코딩 방지와 20개 초과 시 정리도 검사합니다.
- 비프/셔터의 로컬 오실레이터 주파수, 촬영 후 700ms 정지 화면, 네 도트, 보조광의 저장·복원을 검사합니다. 키보드와 버튼으로 중단한 이전 비동기 촬영이 새 필터 대기를 덮어쓰지 않는지도 확인합니다. 이 정지 구간은 각 영상 클립을 닫은 뒤 표시합니다.
- QR 안내/앰버 경고 교체, 30초 연장에 따른 경고·만료 재예약, 꾸미기·필터 대기의 120초 무입력 초기화와 조작에 따른 갱신, 모달에서의 중지, 초기화 후 프리뷰/GPU 해제를 검사합니다. 원본 활성 카메라 트랙 재사용 정책은 유지합니다.
- 사진/영상 탭의 상호 배타적 표시, 공유 준비 중 고정 버튼과 준비 후 활성화, 지원 기기의 공유 저장 우선순위, KST 저장 기한, 재조회 시 기존 사진 Object URL 해제를 확인합니다. 실제 iOS 공유 메뉴 호출은 자동화된 canShare/share 대체로 검사합니다.
- 서버 테스트는 KST 날짜 경계를 포함한 다운로드 파일명과 비정상 Blob 영상만 삭제하는 처리를 확인합니다. 사진·메타데이터와 다른 확장자의 영상이 보존되고, 파일 방식의 중복 삭제도 안전합니다.
- 앱 최신화는 등록 확인→update→대기 워커 SKIP_WAITING→controllerchange→새로고침 순서를 검사합니다. 캐시 v9의 두 프레임 가이드와 메시지 처리도 확인합니다. 전송 실패 주입을 사용하는 일반 브라우저 테스트는 서비스 워커를 차단하고, 최신화는 대체 registration으로 별도 검사합니다.

별도로 실제 MP4 파일을 재생해 **13.300733초·480×1440**을 확인했습니다. 마지막 영상 프레임과 다운스케일한 PNG의 평균 채널 차이는 **1.94/255**였습니다. 최종 스틸을 클립 끝에 주입하지만 JPEG/영상 압축을 거치므로 픽셀이 비트 단위로 같다는 의미는 아닙니다.

최신 화면: [6종 필터](evidence/live-filters-compact.png), [추천 문구](evidence/wizard-message.png), [보조광·정지 프리뷰](evidence/capture-fill-light.png), [QR 경고·연장](evidence/result-warning.png), [운영 설정](evidence/operator-settings.png), [사진 탭](evidence/mobile-pickup.png), [영상 탭](evidence/mobile-video.png).

실제 iPadOS의 장시간 30fps·발열·오디오 출력과 iPhone 사진 앱 저장은 실기기 확인이 필요합니다. Windows WebKit에서 제공되지 않는 카메라/인코더 경로는 테스트 프레임과 사진 제공 대체 경로로 검사하며, 실제 영상 인코딩·무음·4회 반복·다운로드는 Chromium에서 확인합니다.

## v2.0 레이아웃·6컷 선택·선택적 Drive 백업

2026-12-01 최종 검증: `npm run build:client`, `node scripts/generate-assets.mjs` 성공. `npm test` **15개 통과**, 마지막 전체 `npm run test:e2e` **60개 통과**(Chromium 30 + WebKit 30, 18.2분, 실패·건너뜀 없음). 이전 실행에서 발견한 비공개/한글 경로 WebKit 저장 제약과 비동기 설정 저장·가상 시계 테스트 경합을 정리한 뒤 전체를 다시 실행했습니다.

### 검증 범위

- `slots[]` 기반 strip/grid/zigzag/poster/postcard의 좌표·비중첩·출력 규격을 확인합니다. 서버는 600×1800, 1200×1800, 1800×1200만 허용합니다. 6개 배경색, 내장 장식 5종과 PNG를 독립 조합하며 날짜 위치·문구 글꼴·완성형 PNG의 문구 생략도 검사합니다.
- 기본 6컷의 모든 5초 카운트다운 뒤 3×2 선택 화면에서 순서 변경·해제·초기화를 확인합니다. `[2, 0, 5, 1]` 순서를 확정한 실제 PNG와 인코딩된 가로 영상의 네 칸 픽셀을 비교합니다. 미선택 스틸과 선택 화면 캔버스를 해제하고, 인코더는 같은 순서의 클립 네 개만 유지합니다.
- 빠른 4컷, 업로드 없는 테스트 모드, 정상 결과 팀 수 증가·초기화, 미리보기 전용 구도 가이드를 검사합니다. 120초 선택 대기 만료 후 메인으로 돌아가며, 원래 활성 카메라 트랙은 재사용하고 WebGL·미리보기·클립 버퍼를 정리합니다.
- Blob 전용 IndexedDB v2 frames 스토어, v1 Base64 자동 마이그레이션, 재시작 후 프레임·showCaption 유지와 배경색 보존을 확인합니다. 이미지 URL은 필요할 때 생성하고, 교체·삭제·페이지 종료 시 해제합니다.
- 다섯 SVG 가이드의 실제 다운로드, 932×600의 복귀 버튼, 운영자 버전 v2.0, SW v10을 확인합니다. QR 수령 페이지는 실제 탭, 반복 영상, 1080×1920 스토리 PNG를 검사합니다.
- 늦게 도착한 이전 미연결 응답이 새 PIN 연결 상태를 덮어쓰지 못하도록 네트워크 응답 순서를 뒤집어 검사합니다.
- Drive 모의 REST API로 OAuth 토큰 갱신·캐시, KST 폴더 생성 promise lock, multipart 파일명, 원본 제외·완성본만 전송, 기존 응답 재시도의 중복 예약 방지를 확인합니다. Drive 500이나 느린 작업도 사진·영상 201 및 QR 응답을 막지 않습니다. Blob 완료 경로의 중복 요청도 백업을 한 번만 예약합니다.

### 테스트 환경과 한계

PIN 제한은 실제 서버에서 12회/15분으로 유지합니다. 확장된 브라우저 테스트는 테스트마다 별도의 신뢰 프록시 클라이언트 주소를 사용하며, 별도 서버 테스트에서 실제 제한도 검증합니다. 일반 오류 주입 테스트의 서비스 워커 차단 정책은 유지합니다.

Windows WebKit의 비공개 컨텍스트는 IndexedDB Blob 커밋을 지원하지 않습니다. 저장 관련 세 테스트는 일반 영구 프로필을 사용합니다. 또한 Windows WebKit의 한글 경로 영구 프로필은 네이티브 HTTP 쿠키를 유지하지 못해, 검증한 영문 TEMP 경로의 고유 프로필을 사용하고 종료 후 삭제합니다. 쿠키를 주입하거나 Blob 저장을 모의 처리하지 않습니다.

실제 영상 인코딩·무음·30fps 인코더 입력·1.5배속·4회 반복은 Chromium의 파일로 확인합니다. 고정 `VIDEO_TIMING`은 변경하지 않았고, 저장 영상에 엔딩 플래시/정지 화면을 추가하지 않습니다. 0.7초 현장 프리뷰는 클립 종료 후 노출합니다.

개인 Google 계정 인증은 수행하지 않았으며 Drive는 모의 API로 검증합니다. 실제 Gmail 백업은 README의 OAuth 절차와 환경변수 네 개를 설정한 뒤 확인해야 합니다. iPadOS PWA의 장시간 카메라·발열·지속 30fps 및 iPhone의 사진 앱 공유 메뉴는 실기기 확인이 필요합니다.

### 최신 화면 증거

[5종 모양](evidence/wizard-layout.png), [배경·디자인](evidence/wizard-frame.png), [25가지 조합](evidence/design-combinations.png), [6컷 순서 선택](evidence/select-six.png), [가로 엽서 문구](evidence/postcard-message.png), [가로 결과](evidence/postcard-result.png), [테스트 모드](evidence/test-mode-result.png), [프레임 관리](evidence/custom-frame-settings.png), [운영 모드](evidence/operator-settings.png), [사진 수령](evidence/mobile-pickup.png), [영상 수령](evidence/mobile-video.png), [스토리 PNG 예시](evidence/story-example.png).

모든 사진·영상 증거는 합성 테스트 카메라에서 생성했으며 학생 사진을 사용하지 않았습니다. `node scripts/refresh-evidence.mjs`로 현재 Chromium 실행에서 이름이 지정된 캡처를 갱신할 수 있습니다.

## v2.1 아이폰 후면 카메라 원격 연결 (WebRTC)

2026-12-04 최종 검증: `npm test` **19개 통과**, 전체 `npm run test:e2e` **64개 통과**(Chromium 32 + WebKit 32, 16.8분, 실패·건너뜀 없음). `public/js/timelapse.js`의 고정 정책 `VIDEO_TIMING = Object.freeze({ fps: 30, shotSeconds: 5, speed: 1.5, repeats: 4 })` 및 기존 촬영/합성/수령/Drive 불변 항목은 그대로 유지했습니다.

### 검증 범위

- **서버 시그널링(4개 신규 테스트)**: 인증(미인증 401/교차 출처 403), QR 프래그먼트 전용 송신 토큰(`#room=...&token=...`, 쿼리스트링·PIN 미포함), 1회성 송신자 선점(중복 두 번째 송신자 409 거절), 역할별 메시지 타입 제한(`sender`의 answer·`host`의 offer 거절), 타 기기 쿠키·교차 룸 토큰 차단, SDP/배치/본문 크기 제한(400/413), `clientId` 멱등성, 참여 TTL/세션 TTL 만료(410) 및 파일 정리, 호스트 종료 통지(410 `CLOSED`)를 검증했습니다.
- **무상태 분산 인스턴스(Vercel Blob 모의)**: 메모리 공유 없는 두 Express 인스턴스가 동일 Blob 저장소를 공유하며, `allowOverwrite: false` 선점 및 `ifMatch` ETag 동시 ICE 기록 재시도로 후보 유실 없이 교환됨을 확인했습니다. `WEBRTC_ICE_SERVERS` 환경변수 검증과 정적 파일 내 TURN 자격 증명 미노출도 확인했습니다.
- **실제 2-피어 브라우저 WebRTC(Chromium)**: 아이패드 키오스크(`/`)와 모바일 송신 페이지(`/camera.html`, 390×844)가 실제 `RTCPeerConnection`으로 연결됩니다. 송신 페이지가 URL 프래그먼트의 토큰을 즉시 제거하고 명시적 버튼 클릭 후 `audio: false`·`facingMode: { ideal: 'environment' }`로 합성 후면 카메라를 시작함을 확인했습니다. 아이패드 로컬 카메라 호출 0회 상태에서 원격 WebRTC 영상이 기존 WebGL 필터(`peach`)·600×1800 PNG 합성(네 슬롯 모두 아이폰 고유 에메랄드 색감 픽셀 검증)·무음 4칸 타임랩스(`videoStatus: ready`, 오디오 트랙 0개)까지 통과하고, 다음 팀 초기화 후에도 QR 재스캔 없이 연결이 유지됨을 확인했습니다.
- **소스 전환·중단·화면 멈춤·재연결·명시적 해제(Chromium)**: 아이패드 기본 카메라↔아이폰 카메라 전환, 촬영 중 송신 중지 시 즉시 촬영 중단(로컬 카메라로 몰래 자동 전환 없음), `replaceTrack(null)`로 피어는 유지하되 프레임만 멈춘 상태(stalled frame)를 감지해 중복 스틸 없이 중단, 동일 세션 재연결 복구, 운영자의 명시적 `연결 끊기` 시 송신 측 `연결 종료됨` 수신·트랙 정지·아이패드 기본 카메라 복귀를 확인했습니다.
- **Windows WebKit 대체 확인**: Windows Playwright WebKit에는 `RTCPeerConnection`이 제공되지 않으므로, 미지원 환경에서의 명확한 한국어 안내 표시와 `/camera.html` 모바일 셸·잘못된/누락된 프래그먼트 오류 처리가 예외 없이 동작함을 확인했습니다.
- **서비스 워커 캐시**: `four-shots-shell-v11`에 `/camera.html`, `/js/camera-sender.js`, `/js/remote-camera.js` 정적 셸만 포함하고 `/api/` 및 쿼리 포함 요청은 캐시하지 않도록 확인했습니다. 운영자 버전 `v2.1`을 확인했습니다.

### 한계 및 실기기 확인 필요 사항

- 실제 iPhone 13 Pro(iOS Safari)와 실제 iPad(iPadOS Safari/홈 화면 PWA) 하드웨어에서의 실기기 테스트는 수행하지 않았습니다.
- Chromium 테스트에서는 헤드리스 Windows의 mDNS(`.local`) 후보 해석 제약을 우회하기 위해 테스트 실행 옵션(`--disable-features=WebRtcHideLocalIpsWithMdns`)과 합성 Canvas 스트림을 사용했습니다.
- 실제 학교 Wi-Fi의 클라이언트 격리(AP Isolation)·방화벽 환경에서는 같은 SSID여도 직접 P2P가 차단될 수 있으며, 이 경우 핫스팟 또는 `WEBRTC_ICE_SERVERS` TURN 중계 구성이 필요합니다.
- 실제 iPhone 13 Pro의 1x 광각 렌즈 선택, Screen Wake Lock 동작, 화면 잠금/앱 전환 시 iOS 송출 중단 동작, 장시간 연속 촬영 발열·배터리는 현장 운영 전 실기기에서 확인해야 합니다.

### 신규 화면 증거 (합성 테스트)

[아이폰 카메라 설정 및 연결 QR](evidence/remote-camera-settings.png), [모바일 아이폰 송출 화면](evidence/iphone-sender-streaming.png).

## v2.2 실기기 WebRTC 연결성·진단·안정성 보강

2026-12-04 실기기 보고(iPhone 13 Pro 프리뷰 정상·`아이패드 연결 중` 고정, 아이패드 `아이폰 연결을 다시 맞추고 있어요.` 및 `수신 해상도 1080×1920 · 30fps` 오표시)를 바탕으로 원인을 진단하고 수정한 뒤 재검증했습니다. `npm test` **19개 통과**, 전체 `npm run test:e2e` **66개 통과**(Chromium 33 + WebKit 33, 20.3분, 실패·건너뜀 없음). `public/js/timelapse.js` 불변 정책은 그대로 유지했습니다.

### 진단 및 수정 항목

- **기본 STUN 보강**: `WEBRTC_ICE_SERVERS` 미설정 시 빈 배열(`[]`) 대신 공개 STUN(`stun.l.google.com:19302`, `stun1.l.google.com:19302`)을 기본 포함해 iPad Safari의 mDNS(`.local`) 은닉 및 핫스팟 NAT 탐색을 보조하도록 했습니다(`WEBRTC_ICE_SERVERS=[]`로 비활성화 가능). 단, STUN은 TURN을 대체하지 않으므로 AP 격리·대칭 NAT 환경에서는 TURN 구성이 여전히 필요합니다.
- **SDP 초기 후보 번들링 + 세대(`gen`) 격리 + Safari ICE 보강**: offer/answer 전송 전 최대 650ms 초기 ICE 수집을 기다려 `localDescription.sdp`에 초기 후보를 포함시키고, 모든 offer/answer/ice에 단조 세대 번호(`gen`)를 부여해 재연결 시 이전 세대 후보 유입과 Safari `addIceCandidate(null)`·사전 `setParameters()` 오류를 방지했습니다.
- **시그널링 커서·오류·Blob 동시성 보강**: 폴링 커서(`after`)를 메시지 처리 성공 후 전진시키고, SDP 처리 오류·HTTP 401/403 인증 만료·반복 전송 실패를 삼키지 않고 UI에 명확히 노출했습니다. `blobStorage`에서 `BlobPreconditionFailedError` 인스턴스 판별과 `postSignals`의 점진 백오프 재시도를 추가했습니다.
- **거짓 수신 해상도 제거 및 유한 타임아웃·단계 진단**: 송신 측 상태 메타데이터(`sourceWidth/Height/Fps`)와 실제 WebRTC `inbound-rtp`/디코드 수신 해상도(`receivedWidth/Height/Fps`)를 분리해, 실제 프레임 수신 전에는 `아이폰 카메라 1080×1920 · 30fps (영상 수신 대기 중)`으로만 표시합니다. 초기 연결(16초)·재연결(10초)에 유한 타임아웃을 두어 `재연결 중` 무한 대기를 제거하고, IP·SDP·토큰 노출 없이 신호/ICE/DTLS/후보 유형 단계 진단을 표시합니다. 아이폰 하단 Safari 주소창 겹침 방지를 위해 하단 여백도 보강했습니다. SW 캐시를 `four-shots-shell-v12`(앱 버전 `v2.2`)로 갱신했습니다.

### 신규 회귀 테스트

- 서버: 기본 STUN 및 `[]` 오버라이드 검증, 세대 `gen` 검증, Blob stale-ETag 충돌 재시도 테스트 통과.
- 브라우저(Chromium): 번들 `a=candidate:`·`gen: 1` 포함 검증, ICE 차단 시 송신 메타데이터와 실제 수신 분리(`수신 해상도` 미표시)·단계 진단·유한 타임아웃·`다시 연결` 유한 타임아웃(`재연결 중`→`연결 끊김`)·HTTP 401 인증 오류 노출 검증 통과.
- 실제 iPhone 13 Pro / iPadOS 실기기 및 제3기기 핫스팟·학교 Wi-Fi 현장 검증은 수행하지 않았으며, 배포 후 양쪽 앱 최신화/새로고침과 새 QR로 실기기 확인이 필요합니다.

## v2.3 Vercel Blob 방 생성(500) 진단·복원력 보강

2026-12-04 운영자 보고(아이패드 설정에서 `연결 QR 만들기` 호출 시 페어링 이전 단계에서 `'사진 서버에 문제가 생겼어요. 잠시 후 다시 시도해 주세요.'` 500 응답 발생)를 진단하고 수정했습니다. `npm test` **20개 통과**, 관련 브라우저 회귀(`tests/browser/remote-camera.spec.js` 6개 + `tests/browser/booth.spec.js` SW/버전 2개) **8개 모두 통과**(Chromium + WebKit, 실패·건너뜀 없음)했습니다. 전체 브라우저 스위트(`npm run test:e2e`) 재실행과는 구분하며, `public/js/timelapse.js` 불변 정책은 그대로 유지했습니다.

### 원인 분석 및 수정 항목

- **Blob SDK 예외의 무분별한 500 은닉 해소**: `@vercel/blob@2.9.0`의 `BlobError` 및 하위 예외(`BlobStoreSuspendedError`, `BlobServiceRateLimited`, `BlobAccessError`, `BlobStoreNotFoundError`, `BlobServiceNotAvailable` 등)는 `error.status`와 `error.code`를 설정하지 않고 `error.name === 'Error'`를 유지하므로, 기존 `server/app.js`가 이를 모두 일반 HTTP 500과 무의미한 로그(`Error`)로 축소했습니다. `server/storage.js`에 `mapBlobError()`를 도입해 실제 예외 유형에 따라 HTTP `503`/`429`(`Retry-After`)와 안전한 운영자 진단 코드(`BLOB_STORE_SUSPENDED`, `BLOB_RATE_LIMITED`, `BLOB_ACCESS_DENIED`, `BLOB_STORE_NOT_FOUND`, `BLOB_ACCESS_MODE_MISMATCH`, `BLOB_UNAVAILABLE`, `BLOB_STORAGE_ERROR`)를 반환하고, 서버 로그에는 16자 이상 16진 토큰을 `:id`로 마스킹한 경로·상태·코드만 남기도록 했습니다. 참가자 사진 수령 경로(`/api/photos/:id`, `/p/:id`)에서는 내부 Blob 진단 코드를 숨기고 일반 안내 문구만 표시합니다.
- **Vercel Blob Hobby Advanced Operations 절감 및 옵션 폴백**: `@vercel/blob`에서 `ttlDays`를 전달하면 `put()`당 Advanced Operation이 추가 소모됩니다. 시그널링 문서 중 방 메타데이터(`-meta`)에만 `ttlDays: 1`을 적용하고 `-claim`·`-box-host`·`-box-sender`에는 생략하며, 호스트 `closeRoom()` 시 메일박스 블롭을 즉시 정리하도록 개선했습니다. 또한 선택 헤더(`ttlDays`/`cacheControlMaxAge`)가 거부될 경우 최소 옵션으로 1회 자동 재시도합니다.
- **방 생성 `EEXIST` 복원력**: `@vercel/blob` 내부 재시도 중 응답 유실 뒤 재전송으로 `allowOverwrite: false`가 `EEXIST`를 반환할 때 500으로 떨어지던 경로를 보강해 `signaling.createRoom()`이 새 방 ID로 최대 3회 자동 재시도하도록 했습니다.
- **운영자 UI 진단 표시 및 SW 갱신**: `public/js/remote-camera.js`가 `POST /api/camera/rooms` 실패 시 안전한 참조 코드(`[BLOB_*]`)를 함께 표시하도록 보강하고, 앱 버전을 `v2.3`, 서비스 워커 캐시를 `four-shots-shell-v13`으로 갱신했습니다.

### 검증 범위 및 한계

- **실제 `@vercel/blob@2.9.0` SDK 계약 테스트(서버)**: `VERCEL_BLOB_API_URL` 로컬 모의 서버를 통해 실제 SDK의 `put()`/`del()` 호출을 실행하여 `-meta` 헤더(`private`, `allowOverwrite=0`, `addRandomSuffix=0`, `x-ttl-days=1`), `-claim`/`-box-sender`의 `x-ttl-days` 미전송, `412 precondition_failed` 충돌 재시도, `EEXIST` 자동 방 ID 재시도, `x-ttl-days` 거부 폴백, 6종 Blob 오류 매핑(`503`/`429` + `Retry-After` + 비밀값 미노출), 참가자 경로 비노출을 검증했습니다.
- **브라우저(Chromium + WebKit)**: `POST /api/camera/rooms`가 `503 BLOB_STORE_SUSPENDED`를 반환할 때 운영자 설정 화면(`#remote-error`)에 조치 안내와 `[BLOB_STORE_SUSPENDED]` 코드가 노출되고 페이지 예외가 없음을 확인했습니다.
- **한계**: 로컬 환경에 Vercel CLI 권한 및 운영 PIN이 없어 프로덕션 런타임 로그 조회와 인증된 `POST /api/camera/rooms` 실호출, 실기기 iPad/iPhone 테스트는 수행하지 못했습니다. 프로덕션 공개 엔드포인트(`/`, `/sw.js`, `/api/session`, `/healthz`, 미인증 `/api/camera/rooms` 401) 배포 마커만 확인했습니다.

## v2.4 유료 전환 없는 무료 Supabase 백엔드·WebRTC DataChannel 무폴링 전환

2026-12-04 Vercel Blob Hobby 월간 Advanced Operations 초과(3,072/2,000, 저장소 일시 정지)를 근본적으로 해결하기 위해, **유료 플랜 전환 없이 기존 Vercel 주소에서 동작하는 Supabase 무료 백엔드**와 **WebRTC DataChannel 기반 연결 후 무폴링 제어**를 구현·검증했습니다. 기존 개인 PC 로컬 디스크 서버 모드(`server/index.js` + `fileStorage`)와 레거시 Vercel Blob 호환성도 그대로 유지했으며, `public/js/timelapse.js` 불변 정책(`VIDEO_TIMING = Object.freeze({ fps: 30, shotSeconds: 5, speed: 1.5, repeats: 4 })`)과 모든 기존 촬영·필터·합성·수령·Drive 기능은 건드리지 않았습니다.

### 구현 항목

- **네이티브 Node `fetch` 기반 Supabase 무료 스토리지 어댑터 (`server/supabase-storage.js`, `server/storage.js`, `server.js`)**: 외부 SDK 추가 없이 Supabase 비공개 Storage + RLS 잠금 PostgreSQL(PostgREST)을 사용합니다. `SUPABASE_URL` + `SUPABASE_SECRET_KEY`(신규 `sb_secret_...` 키는 `apikey` 헤더 전용, 레거시 `service_role` JWT는 `apikey` + `Authorization: Bearer` 자동 판별, `sb_publishable_` 키 즉시 거절)가 설정되면 정지된 `BLOB_READ_WRITE_TOKEN`이 남아 있더라도 **`@vercel/blob`을 단 1회도 호출하지 않습니다.**
- **버전 관리된 멱등 SQL 마이그레이션 (`supabase/migrations/001_photobooth.sql`)**: 비공개 `photobooth` 버킷(최대 12MB, `image/png`·`video/mp4`·`video/webm`)과 `booth_photos`·`booth_signals` 테이블, 만료 인덱스, `anon`/`authenticated` 전면 차단 RLS를 단일 멱등 스크립트로 제공합니다.
- **서명 직접 업로드 및 최소 범위 CSP (`public/js/direct-upload.js`, `server/app.js`, `public/js/app.js`)**: Vercel 4.5MB 요청 제한을 우회해 브라우저가 짧은 유효 시간의 Supabase 서명 URL로 사진·타임랩스를 직접 `PUT`(WebKit 호환 `ArrayBuffer` 전송·진행률·취소 지원)한 뒤 서버가 비공개 Storage에서 바이트를 읽어 PNG 규격·MP4/WebM 시그니처를 검증하고 실패 시 즉시 삭제합니다. CSP `connect-src`는 `supabase` 모드에서 정확히 `SUPABASE_URL` 출처 하나만 허용하고 Blob 출처를 제외합니다.
- **원자적 시그널링 및 만료 자동 정리**: PostgreSQL 고유 키(`409`/`23505` → `EEXIST`)로 1회성 송신자 선점을 보장하고, `PATCH ?key=eq.&etag=eq.` + `Prefer: return=representation` 빈 배열 판별로 동시 ICE 기록의 낙관적 잠금(`CONFLICT` 재시도)을 구현했습니다. 24시간 TTL을 유지하면서 5분 간격 제한 백그라운드 정리(`cleanupExpired` + `waitUntil`)로 만료 사진·Storage 객체·시그널링 행을 자동 삭제합니다. `/healthz?deep=1`로 DB·버킷 준비 상태를 확인할 수 있습니다.
- **WebRTC DataChannel 연결 후 무폴링 제어 (`public/js/remote-camera.js`, `public/js/camera-sender.js`)**: `booth-control` DataChannel에서 명시적 `dc-ready`/`dc-ack` 핸드셰이크가 완료되면 아이패드와 아이폰 양쪽이 HTTP `/signals` 폴링을 즉시 중지하고, 상태·중단(`bye`)·재연결(`restart`)을 P2P DataChannel로 처리합니다. 연결 흔들림·DC 종료·재연결 시 HTTP 폴링을 자동 재개하며, 치명적 설정/할당량 오류(`SUPABASE_SETUP_REQUIRED`, `BLOB_STORE_SUSPENDED` 등)에서는 재시도 폭주 없이 즉시 중단하고 일시 오류에는 `Retry-After` 기반 지수 백오프를 적용했습니다. 앱 버전을 `v2.4`, SW 캐시를 `four-shots-shell-v14`(`direct-upload.js` 포함)로 갱신했습니다.

### 검증 결과 및 한계

- **서버 테스트(`npm test`)**: **21 / 21 통과** (로컬 모의 Supabase PostgREST + Storage 와이어 계약 테스트 포함: `sb_secret_` vs 레거시 JWT 헤더, `sb_publishable_` 거절, `BLOB_READ_WRITE_TOKEN` 공존 시 Blob 호출 0회 증명, CSP 단일 출처 검증, 서명 `PUT` 업로드·유효성 검증·비정상 파일 삭제·206/416 바이트 범위 재생·24시간 만료 정리, 2-인스턴스 원자적 선점·OCC 충돌 재시도, 4종 Supabase 오류 코드 매핑 및 참가자 경로 비노출 검증).
- **전체 브라우저 스위트(`npm run test:e2e`)**: 68개 중 **67개 통과** (Chromium 34 + WebKit 34, 21.2분) 후 단일 CPU 부하 타이밍 편차로 실패한 `tests/browser/booth.spec.js:136`(`four fixed countdowns`)을 재실행해 **2 / 2 통과**(Chromium + WebKit) 확인했습니다. 신규 검증에는 Chromium DataChannel 핸드셰이크 후 4.2초 유휴 구간 HTTP `/signals` GET **0회** 증명, `SUPABASE_SETUP_REQUIRED` UI 노출, Chromium·WebKit 양쪽 `direct-upload.js` 서명 `PUT`(256B `ArrayBuffer`, `x-upsert: true`, 진행률 `1.0`) 검증이 포함됩니다.
- **검증 한계(사실 그대로 구분)**: 실제 사용자 Supabase 프로젝트 생성 및 Vercel 환경변수(`STORAGE_MODE=supabase`, `SUPABASE_URL`, `SUPABASE_SECRET_KEY`) 등록·마이그레이션 실행은 사용자 계정 작업이 필요하므로 이 환경에서 수행하지 않았습니다. 따라서 프로덕션 `https://photobooth-hg.vercel.app`의 실제 Supabase 기반 QR 생성·사진/영상 업로드·실기기 iPad/iPhone 검증은 사용자가 위 환경변수 설정과 재배포를 마친 뒤 `/healthz?deep=1` 확인과 함께 수행해야 합니다.

## v2.5 축제 대용량 무료 운영: 모바일 중복 전송 제거 · Google Drive 원본 보관 · Cloudflare Workers 게이트웨이 · 운영 현황

2026-12-04 실운영 Supabase Free 구성(`https://photobooth-hg.vercel.app`, `mode: supabase`) 위에서 전교생 축제 규모까지 유료 전환 없이 확장할 수 있도록 6개 영역을 구현·검증했습니다. 기존 Supabase 단독 운영 및 `001_photobooth.sql` 스키마와의 하위 호환성을 유지하고, `public/js/timelapse.js` 불변 정책(`VIDEO_TIMING = Object.freeze({ fps: 30, shotSeconds: 5, speed: 1.5, repeats: 4 })`)과 모든 기존 촬영·필터·합성·WebRTC·Drive 백업 기능은 그대로 유지했습니다.

### 구현 항목

- **모바일 수령 중복 전송 제거 (`public/js/pickup.js`)**: 페이지당 사진 1회 요청·Blob/ObjectURL 단일 캐시로 미리보기·다운로드·공유·1080×1920 스토리 생성을 모두 재사용합니다. 타임랩스 영상은 사진 탭에서 미리 내려받지 않고 사용자가 영상 탭을 열 때 1회만 지연 요청해 `<video>` 재생·다운로드·공유에 같은 ObjectURL을 재사용하며, 재시도·이탈(`pagehide`) 시 즉시 중단·해제(`revokeObjectURL`)합니다.
- **Google Drive 주 저장소 아카이브 & 스트리밍 프록시 (`server/drive-backup.js`, `server/supabase-storage.js`, `server/app.js`, `supabase/migrations/002_drive_archive_ops.sql`)**: 추가 SDK 없이 Node 24 기본 `fetch`로 완성 PNG와 무음 타임랩스만 Google Drive에 보관합니다(`MEDIA_PRIMARY_STORAGE=drive` 명시 활성화). DB 낙관적 리스(`claimArchiveLease`)·`appProperties` 중복 방지로 다중 인스턴스 경합을 차단하며, **Drive 파일 ID 저장 확인 후에만** Supabase 임시 스테이징 파일을 삭제합니다. Drive 실패 시 스테이징 바이트를 보존하고 안전한 폴백 서빙 및 운영자 일괄 재시도(`POST /api/ops/retry-archives`)를 제공합니다. 다운로드는 `files.get?alt=media`를 통해 `HEAD`·단일 `Range`(206/416)·클라이언트 중단 전파로 메모리 전체 버퍼링 없이 스트리밍하며, 24시간 링크 만료 시에도 Google Drive의 행사 원본 파일은 삭제하지 않습니다. `002` 마이그레이션 미적용 Supabase 환경(`001` 전용)에서도 자동 폴백으로 무중단 동작합니다.
- **선택형 Cloudflare Workers 무료 전송 게이트웨이 (`workers/media-gateway/`, `server/media-gateway.js`, `public/js/direct-upload.js`)**: 무료 플랜(일 10만 요청·10ms CPU·100MB 본문)에 맞춘 순수 Web Crypto/Streams 워커를 제공합니다. 짧은 수명 HMAC 권한 토큰 검증·정확한 단일 출처 CORS·허용 업스트림 고정·업로드 시 PNG 규격/MP4·WebM 시그니처/12MB 직접 검사 후 HMAC 서명 영수증 반환으로 대용량 바이트가 Vercel을 거치지 않도록 설계했습니다. 비공개 만료 보안을 우선해 기본 `Cache-Control: private, no-store`를 유지합니다.
- **운영 현황 대시보드 (`GET /api/ops/stats`, `public/index.html`, `public/js/app.js`, `public/styles.css`)**: 운영 PIN 인증 전용으로 이 기기 로컬 누적 팀 수와 오늘 서버 완성 팀 수(KST)를 구분해 표시하며, 완성 사진·영상 용량·평균 용량·Drive 보관 완료/대기/실패 건수·일괄 보관 재시도·Google Drive 실측 잔여 용량(`about.get storageQuota`) 및 예상 잔여 팀 수·앱 기준 추정 전송량을 수동 새로고침으로 제공합니다. 앱 버전 `v2.5`, SW 캐시 `four-shots-shell-v15`.

### 검증 결과 및 한계

- **서버 및 워커 테스트(`npm test`)**: **24 / 24 통과** (신규 3건: Google Drive 주 아카이브 실패 시 스테이징 보존→재시도→Drive ID 저장 후 스테이징 삭제 순서 증명·401 토큰 갱신·403 rateLimit 재시도·스트리밍 `HEAD`/`Range` 206·416·24시간 만료 시 Drive 원본 보존·`/api/ops/stats` 인증 및 저용량 경고; Supabase `001` 전용 스키마 자동 폴백 및 `002` SQL 멱등/RLS 검사; 실제 Cloudflare Worker 핸들러 기반 HMAC/CORS/PNG·MP4 검증/Drive resumable 업로드 영수증/Vercel 대용량 0바이트 증명).
- **전체 브라우저 스위트(`npm run test:e2e`)**: 72개 중 **71개 통과**(Chromium 36 + WebKit 36, 20.5분). 실패 1건(`tests/browser/remote-camera.spec.js:299` Chromium)은 테스트 코드 내 650ms ICE 수집 대기 중 동기 `toContain('신호: 신호 교환 완료')` 경합이었으며, 비동기 `toContainText`로 보정한 뒤 재실행해 **2 / 2 통과**(Chromium + WebKit) 확인했습니다. 신규 브라우저 테스트는 모바일 사진 1회·영상 지연 1회 요청 및 ObjectURL 재사용/해제, 운영 현황 대시보드(로컬 vs 서버 구분·Drive 잔여 용량·경고·보관 재시도·932×600 표시)를 Chromium과 WebKit 양쪽에서 검증했습니다.
- **화면 증거**: [운영 현황 대시보드](evidence/ops-dashboard.png) (테스트 모의 통계 데이터, 실제 학생 사진 미사용).
- **활성 vs 준비 상태(사실 그대로 구분)**: 프로덕션 `https://photobooth-hg.vercel.app`은 현재 Supabase Free 모드로 정상 활성 상태이며 모바일 중복 전송 제거와 운영 현황 탭은 즉시 동작합니다. 다만 Google Drive OAuth 4종(`GOOGLE_*`)·`002_drive_archive_ops.sql`·`MEDIA_PRIMARY_STORAGE=drive` 및 Cloudflare Workers 게이트웨이(`MEDIA_GATEWAY_URL`/`MEDIA_GATEWAY_SECRET`)는 외부 계정/자격 증명 설정 전까지 프로덕션에서 미활성(준비 완료) 상태이며, 실제 Drive OAuth·Cloudflare 배포·실기기 iPad/iPhone 검증은 사용자 설정 완료 후 확인해야 합니다.

## v2.5 실운영 활성화 및 검증 (Google Drive 주 보관 · Cloudflare Workers 게이트웨이 · 공개 브랜딩 페이지)

2026-12-04 사용자 외부 무료 계정(Supabase Free, Google Cloud `photobooth-516404` / 앱명 `해강고 포토부스`, Cloudflare Free 계정 `7f1306e53cb9997500901352bac9d72b`, Vercel Production `https://photobooth-hg.vercel.app`)에 실제 무료 아키텍처를 연결·활성화하고 실배포 검증을 완료했습니다. `public/js/timelapse.js` 불변 정책(`VIDEO_TIMING = Object.freeze({ fps: 30, shotSeconds: 5, speed: 1.5, repeats: 4 })`), 무음 영상, 유료 전환 금지, 기존 키오스크 UI 및 Supabase Free 폴백은 모두 그대로 유지했습니다.

### 적용 및 배포 내역

- **공개 OAuth 브랜딩 페이지 및 보안 인증 스크립트 (PR #6 `3990f36`, PR #7 `ce5479d`)**: Google Auth Platform 브랜딩 요건에 맞춰 사실 기반 공개 안내 페이지(`/about.html`, `/privacy.html`, `/terms.html`, 로컬 `/info.css`)를 게시하고, Vercel Edge 정적 응답에도 strict self-only CSP 및 `X-Frame-Options: DENY`·`X-Content-Type-Options: nosniff`·`Referrer-Policy: no-referrer` 헤더를 적용했습니다. `scripts/google-drive-auth.mjs`에는 토큰 표준출력 미노출(`--out-file`), 다운로드 JSON 파싱(`--credentials-file`), 전용 폴더 자동 생성(`--create-folder`) 옵션을 추가했습니다.
- **Google Drive 주 보관 활성화**: `photobooth-516404` 프로덕션 OAuth 승인 후 전용 폴더 `photobooth-archive`(`1-IXkuZOsVW10-vmeyUBOURS1y2AZKlZM`)를 생성하고, 실제 Google Drive API v3 토큰 갱신 및 잔여 용량 조회(약 5.49TB 잔여)를 확인했습니다.
- **Cloudflare Workers 무료 미디어 게이트웨이 배포**: 최소 권한 3개(`account:read`, `user:read`, `workers_scripts:write` — 결제·이메일·AI·컨테이너·터널·존 권한 제외)로 `workers/media-gateway`를 무료 `workers.dev` 주소(`https://photobooth-media-gateway.kdy0123012300.workers.dev`)에 배포하고, `wrangler secret bulk`로 5개 비밀(`MEDIA_GATEWAY_SECRET`, `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`, `GOOGLE_REFRESH_TOKEN`, `GOOGLE_DRIVE_FOLDER_ID`)을 비공개 주입했습니다.
- **Vercel Production 환경변수 반영 및 재배포**: 기존 `BOOTH_PIN`, `SESSION_SECRET`, `STORAGE_MODE=supabase`, `SUPABASE_URL`, `SUPABASE_SECRET_KEY`, `PUBLIC_URL`, `PHOTO_TTL_HOURS`를 유지한 채 신규 Production 전용 암호화 환경변수 7개(`MEDIA_PRIMARY_STORAGE=drive`, `GOOGLE_*` 4종, `MEDIA_GATEWAY_URL`, `MEDIA_GATEWAY_SECRET`)를 반영하고 재배포(`dpl_988FvV2CPMGny7PpJ7tJwS7TuqwG`)를 완료했습니다. 반영 완료 후 임시 로컬 비밀 파일(`vercel-production-env.json`, `vercel-production-env.env`)은 모두 삭제 확인했습니다.
- **다운로드 통합 간극 보강 (PR #8)**: 최소 권한 구성을 위해 Worker에 Supabase 비밀키를 복제하지 않은 상태(`supabaseConfigured: false`)에서, 활성화 직전 24시간 내 Supabase에 남아 있던 기존 사진이나 폴백 레코드가 Worker로 라우팅되어 `503 GATEWAY_CONFIG_ERROR`가 나지 않도록 `server/app.js`가 `MEDIA_GATEWAY_SUPABASE_FALLBACK=1` 명시 시에만 Supabase 대상을 Worker로 보내고 기본은 기존 인증 프록시(`/p/:id/image`, `/p/:id/video`)를 유지하도록 보강했습니다(Drive 보관 완료 레코드는 계속 Worker 직접 스트리밍).

### 실배포 검증 결과

- **로컬 단위·통합 테스트 (`npm test`)**: **27 / 27 통과** (신규 3건: `google-drive-auth.mjs` 보안 헬퍼, 공개 브랜딩 페이지 200·CSP·상호링크·키오스크 무변경, 최소 권한 Worker에서 Supabase 스테이징 레코드 폴백 보호 회귀). Chromium 390×844 및 1180×820 뷰포트에서 공개 안내 페이지 3종의 가로 넘침 0건·콘솔 오류 0건 확인.
- **실제 Cloudflare Worker ↔ Google Drive E2E**:
  - `GET https://photobooth-media-gateway.kdy0123012300.workers.dev/healthz` → `200`, `{"ok":true,"gateway":"photobooth-media","driveConfigured":true,"supabaseConfigured":false}`
  - CORS 프리플라이트: `Origin: https://photobooth-hg.vercel.app` → `204` + exact `Access-Control-Allow-Origin`, 타 출처(`https://evil.example`) → `403`
  - 변조·만료 capability 토큰 → `401`, 비정상 PNG/MP4 페이로드 → `400`
  - 합성 600×1800 PNG(`strip-overlay.png`, 8,250B) 및 합성 MP4(128B)를 실제 Worker `/upload` → Google Drive `photobooth-archive`로 업로드하고 HMAC 영수증 검증 후 Worker `/media`로 `GET`(원본 바이트 완전 일치·리디렉션 없음·`Cache-Control: private, no-store`), `HEAD`(정확한 `Content-Length`), `Range: bytes=4-11` → `206`(`ftypisom`), 범위 초과 `Range: bytes=500-` → `416`을 실검증한 뒤 테스트 파일 2건을 Drive에서 즉시 삭제했습니다.
- **실제 Vercel Production (`https://photobooth-hg.vercel.app`) 공개·보안 검증**:
  - `GET /healthz?deep=1` → `200`, `{"ok":true,"mode":"supabase","migration002Applied":true,"primaryMediaStorage":"drive","driveConfigured":true,"gatewayEnabled":true}`
  - `GET /api/session` → `200`, `{"paired":false,"ttlHours":24,"publicUrl":"https://photobooth-hg.vercel.app","uploadMode":"supabase","primaryMediaStorage":"drive","gatewayEnabled":true,"driveConfigured":true}`
  - `GET /` CSP `connect-src`에 정확히 `https://usihglsvhofijyrowjjp.supabase.co`와 `https://photobooth-media-gateway.kdy0123012300.workers.dev` 두 출처만 포함(`blob.vercel-storage.com` 미포함), `/sw.js`는 `four-shots-shell-v15` 유지.
  - `/about.html`, `/privacy.html`, `/terms.html` 모두 비로그인 `200`, `text/html`, strict self-only CSP·보안 헤더·상호 링크 확인.
  - 비인증 보호 확인: `POST /api/photos/prepare`, `POST /api/videos/prepare`, `POST /api/camera/rooms`, `POST /api/ops/retry-archives`, `GET /api/ops/stats` 모두 `401`, 미존재 `/api/photos/:id`는 `404`.

### 남아 있는 검증 한계 (사실 그대로 구분)

- 운영용 `BOOTH_PIN`은 보안상 채팅으로 요청·추측·변경하지 않았으므로, 프로덕션 `https://photobooth-hg.vercel.app`에서 운영 PIN 인증을 거친 실제 `/api/pair` → `/api/photos/prepare` → Worker 업로드 → `/complete` → QR 수령 페이지 전체 쓰기 경로는 현장에서 운영자가 본인 PIN으로 1회 테스트 촬영해 확인해야 합니다.
- 실제 iPad(iPadOS Safari/홈 화면 PWA), 실제 iPhone 13 Pro(iOS Safari 원격 카메라·1x 렌즈·화면 잠금), 실제 휴대폰 카메라 QR 스캔·iOS 사진 앱 저장, 그리고 행사장/학교 Wi-Fi(클라이언트 격리·NAT 환경)에서의 WebRTC P2P 연결성은 실기기 현장 테스트가 필요합니다.

## v2.6 3D 관성 전환 · 우상단 숫자 타이머 HUD · 네컷 순서 교환 · 오프라인 기기 보관/재전송 · 행사 시작 전 점검

2026-12-04 최종 검증: `npm run build:client` 성공, `npm test` **28 / 28 통과**, `public/js/timelapse.js` 불변(`VIDEO_TIMING = Object.freeze({ fps: 30, shotSeconds: 5, speed: 1.5, repeats: 4 })`, `git diff main` 0줄). 사용자 최종 선택에 따라 대기화면 예시 시연(`welcome-demo`)과 인원별 구도 가이드(`pose-guide`, 혼자/둘이/여럿이) 두 기능은 제외하고 기존 대기화면(중앙 문구·깜박이는 터치 큐·외곽 6개 3D 오브젝트)과 단순 3분할 `'구도 가이드'` 토글을 유지했습니다.

### 구현 및 유지 범위

- **3D 인화지 연속 관성 전환 (`public/js/print-stage.js`, `scripts/three-entry.js`, `public/js/vendor/three.js`)**: 꾸미기 2-1→2-2에서 선택된 레이아웃 인화지가 좌측으로 기울어지며(`-24°` Y 피크, 종이 옆면 두께 노출) 우측 미리보기로 비행한 뒤 미세 오버슈트(`+4.4°`) 후 정면(`0°`)에 반듯하게 안착하며, `NoToneMapping`으로 회색 워시 없이 원본 색을 유지합니다. 2-2→2-3에서는 하단 문구 영역으로 연속 확대되며 `showCaption=false` 완성형 프레임에서는 과도한 확대를 생략합니다. 안착 즉시 RAF를 중지하고 WebGL 미지원·`prefers-reduced-motion` 폴백을 유지합니다.
- **우상단 순수 숫자 타이머 HUD 및 이전/재촬영 정리 (`public/js/step-timer.js`, `public/index.html`, `public/styles.css`, `public/js/app.js`)**: 꾸미기 3단계 각 30초·6컷 선택 60초 타이머를 우측 상단 `#step-timer-hud`에 단위·밑줄 없는 순수 숫자(`30`, `58`, `10` 이하 앰버)로 통합 표시합니다. 참가자용 `'이전'`(`#frame-back`, `#message-back`, `#camera-back`)과 `'다시 촬영하기'`(`#selection-retake`)를 제거하고, 카메라 오류 전용 `'카메라 다시 연결'`과 비상 `'촬영 중단'`만 유지했습니다.
- **6컷 실시간 완성 미리보기 및 네컷 순서 교환 (`public/js/slot-swap.js`)**: `geometry(layout)` 기반 5레이아웃 슬롯 매핑으로 드래그·두 번 탭·키보드(`Enter`/`Space`/`Escape`) 순서 교환을 제공하며 `selectedIndices`를 단일 원천으로 왼쪽 번호·미리보기·최종 PNG·타임랩스 순서를 일치시킵니다. 교환 조작 시 60초 타이머를 초기화하지 않고 만료 경합 시 보류 선택을 안전하게 해제합니다.
- **전송 실패 결과 기기 임시 보관 및 재전송 (`public/js/storage.js`, `public/js/upload-queue.js`, `public/js/direct-upload.js`)**: IndexedDB `v2 → v3` 안전 업그레이드(`settings`/`frames` 보존, `uploadQueue`/`recoveryLog` 추가)로 완성 PNG와 완성 무음영상만 최대 20팀 또는 250MiB 한도로 보관하며 자동 삭제를 금지합니다. 동일 `uploadId` 멱등 재시도, single-flight·교차 탭 잠금, 지수 백오프, 401 재연결 대기, 4xx 영구 중단, 인코딩 중 재로드 복구, 다음 팀 UI 격리, 오프라인 정직 안내(가짜 QR 없음), 운영자 `'전송 대기 · QR 복구'` 목록(2단계 삭제 확인·만료 QR 표기)을 제공합니다.
- **운영자 '행사 시작 전 점검' (`POST /api/ops/preflight`, `server/media-gateway.js`, `public/js/camera.js`, `public/js/preflight.js`)**: paired-auth·sameOrigin·rateLimit·타임아웃 격리·비밀값 미노출 원칙으로 운영 PIN 인증, 활성 카메라/실수신 프레임(스트림 중단 없음), 저장소·Drive·게이트웨이·로컬 보관 여유를 정직한 범위 표기(`실제 쓰기 미검증`, 로컬 파일 모드 미설정 정상 등)와 함께 점검합니다. 앱 버전 `v2.6`, SW 캐시 `four-shots-shell-v17`.

### 브라우저 E2E 검증 수치 (정직한 전체 + 재검증 보고)

- **전체 E2E 실행 (`npm run test:e2e`, Chromium + WebKit 94건, 33.3분)**: 초기 실행에서 **87 / 94 통과**, 실패 7건은 모두 구버전 단언 3곳(`booth.spec.js:478`의 `v2.5`/`v15` 문자열, `quality.spec.js:40`의 `indexedDB.open(..., 2)` 고정 버전, `quality.spec.js:305`의 구 꾸미기 120초 유휴 검증)과 WebKit 리사이즈 클릭 타이밍 1건(`booth.spec.js:421`)이었습니다.
- **수정 후 대상 회귀 재실행**: 위 4개 시나리오(Chromium·WebKit 총 **8 / 8 통과** — `booth.spec.js:421`, `booth.spec.js:478`, `quality.spec.js:40`, `quality.spec.js:305`) 모두 통과를 확인했습니다. 신규 [design-stage-timers.spec.js](../tests/browser/design-stage-timers.spec.js)(10/10) 및 [kiosk-upgrades.spec.js](../tests/browser/kiosk-upgrades.spec.js)(12/12: 복원 대기화면·단순 3분할 구도 가이드·네컷 순서 교환·60초 만료 경합·IndexedDB v2→v3/오프라인 큐/401·4xx/250MiB 한도/다음 팀 격리·운영자 사전 점검)는 Chromium·WebKit 양쪽에서 모두 통과했습니다.

### 최신 화면 증거 (합성 테스트)

[복원 대기화면](evidence/welcome.png), [단순 3분할 구도 가이드](evidence/camera.png), [꾸미기 1단계·타이머 HUD](evidence/step1-shape.png), [3D 관성 비행 중간](evidence/step2-flight-mid.png), [3D 프레임 안착](evidence/step2-frame-3d.png), [문구 하단 클로즈업](evidence/step3-caption-closeup.png), [6컷 실시간 미리보기](evidence/select-live-preview.png), [네컷 순서 교환](evidence/select-slot-swap.png), [전송 대기·QR 복구](evidence/ops-queue-recovery.png), [행사 시작 전 점검](evidence/ops-preflight.png), [3D 전환 모션 클립](evidence/print-3d-transition.webm).

### 검증 한계

- 브라우저 테스트는 합성 카메라 스트림 및 로컬 `file` 모드(클라우드 Drive/Supabase/Cloudflare Worker는 모의 서버/스텁)로 수행했으며 실제 학생 사진이나 프로덕션 비밀값은 사용하지 않았습니다.
- 실제 iPadOS Safari/PWA, iPhone 13 Pro 원격 WebRTC 카메라, 행사장 네트워크 환경 및 프로덕션 `BOOTH_PIN` 인증 기반 실쓰기 경로는 현장 운영 전 실기기에서 1회 확인이 필요합니다.

## v2.7 운영 신뢰성 보강 · 성능 최적화 · 아이폰 원격 카메라 4시간 유지 및 만료 시각 HUD

2026-12-04 3모델 독립 종합검토 결과를 바탕으로 사용자 승인 범위(우선 수정 6건, 성능 최적화 2건, 아이폰 원격 카메라 4시간 TTL 및 작은 만료 시각 HUD)만 최소 범위로 반영하고 전체 테스트를 완료했습니다. 앱 버전 `v2.7`, SW 캐시 `four-shots-shell-v18`.

### 구현 내역

1. **PIN 재연결 후 기존 대기열 영상·사진 멱등성 유지 (`server/app.js`, `public/js/direct-upload.js`, `scripts/blob-upload-entry.js`, `public/js/upload-queue.js`, `public/js/app.js`)**:
   - `POST /api/pair`에서 서명된 HttpOnly 장기 기기 쿠키(`booth_device`, 365일, `SameSite=Strict`, `/api/unpair` 시 유지)를 `booth_session` 뒤에 함께 발급하고, `uploadKey`를 `dev:<deviceId>:<requestId>`로 스코핑하여 동일 기기 PIN 재연결 뒤에도 대기열 영상 첨부(404 방지)와 사진 재전송 멱등성을 유지합니다.
   - 사진 응답에 업로드 전용 HMAC 서명 `continuationToken`(`v:1, op:'upload-cont', id, uploadId, exp: meta.expiresAt`)을 함께 반환하여 쿠키 초기화 후에도 페어링된 상태에서 원본 QR로 영상을 이어 붙일 수 있으며, 타 기기 위조 요청은 계속 `404`로 차단하고 기존 3-part `booth_session` 쿠키 하위 호환도 유지합니다.
   - `putDirect` HTTP 401/403 오류에 `stage: 'direct-put'` 태그를 붙여 서명 URL 만료가 운영 PIN 세션 해제로 오인되지 않도록 분리했습니다.
2. **뒤늦은 `videoBlob` 저장 실패 시 무음 유실 방지 및 이중 업로드 차단 (`public/js/upload-queue.js`, `public/js/app.js`)**:
   - `uploadQueue.attachLateVideo()`가 250MiB/20팀 한도나 `QuotaExceededError`로 IDB 저장에 실패해도 영상 Blob을 버리거나 `videoUnavailable`로 숨기지 않고 메모리(`inMemoryVideos`)에 유지하며, 운영자 목록에서 `'사진 기기 보관 · 영상 기기저장 실패(메모리 보유)'`와 직접 `'영상 저장'` 버튼을 제공합니다(무음 자동 삭제 금지 유지).
   - `getForegroundUploadId` 연동으로 포그라운드 업로드 중인 항목과 백그라운드 `drain()`의 동시 이중 전송 경합을 차단했습니다.
3. **IndexedDB 장애 시 예외 전파 차단 및 직접 저장 탈출구 보존 (`public/js/upload-queue.js`, `public/js/preflight.js`, `public/js/app.js`, `public/index.html`)**:
   - `saveRecord()` 전체(조회·용량 확인·쓰기)를 `try/catch`로 감싸 예외를 던지지 않고 `{ saved: false, code, message }`를 반환합니다.
   - IDB 불가 시 `getSummary()`가 `storageError: true`를 보고하여 운영 현황과 행사 시작 전 점검(`localQueue: fail`)이 거짓 `0/20` 정상으로 보이지 않으며, 처리 오류 화면에서 `resultBlob`/`videoBlob`이 메모리에 남아 있는 한 `#local-download-photo`/`#local-download-video` 직접 저장 버튼과 정직한 유실 경고를 항상 유지합니다.
4. **Wi-Fi 유지 + 외부 인터넷 장시간 단절 시 영구 정지 방지 (`public/js/upload-queue.js`, `public/js/app.js`)**:
   - 기존 8회 상한 하드 정지를 제거하고, 8회 빠른 지수 백오프 이후 5분 간격 저빈도 복구 프로브로 전환하며 포그라운드 업로드 성공(`wakeAndDrain()`) 및 `visibilitychange` 복귀 시 즉시 재시도합니다. `needs_auth`(401), 영구 4xx, 실제 24시간 QR 만료(`QR_EXPIRED`)는 계속 종료 상태로 유지합니다.
5. **수령 페이지 15분 게이트웨이 다운로드 토큰 만료 복구 (`public/js/pickup.js`)**:
   - 지연 영상 로드 중 `401`/`403` 응답 시 `/api/photos/:token`을 최대 1회 재조회해 새 15분 capability URL로 재시도하고(24시간 TTL 미연장), `#pickup-video-retry` 수동 버튼도 항상 메타데이터를 먼저 갱신합니다. 실제 24시간 만료(`404`) 시 무한 루프 없이 `#pickup-missing`으로 전환합니다.
6. **운영자 사전 점검 게이트웨이 헬스 경로 일치 (`server/media-gateway.js`, `tests/server.test.js`)**:
   - `server/media-gateway.js`의 `checkHealth()` 경로를 배포된 Cloudflare Worker 실제 경로 `/healthz`로 일치시키고, `tests/server.test.js`에서 모의 `/health` 대신 실제 `createGatewayHandler()`를 연결해 `driveConfigured: true/false` 계약을 검증했습니다.
7. **아이폰 원격 카메라 4시간 유지 및 우측 상단 작은 만료 시각 HUD (`server/signaling.js`, `server/supabase-storage.js`, `public/index.html`, `public/styles.css`, `public/js/app.js`)**:
   - 기본 `roomTtlMs`와 `DEFAULT_SIGNAL_TTL_MS`를 4시간(`4 * 3600000`)으로 통일하고 `-claim`·`-box-*` 시그널 문서에도 동일한 `meta.expiresAt`를 기록합니다(10분 짧은 참여 QR TTL·단일 송신자 claim·자동 연장 금지 유지).
   - 원격 아이폰 카메라가 연결·선택·미만료 상태일 때만 우측 상단에 작고 차분한 만료 시각(`#remote-expiry-hud`, `11px`/`10px`, `pointer-events: none`, 예: `아이폰 · 04:33 만료` / KST 날짜 변경 시 `아이폰 · 12/5 01:40 만료`)을 표시하며, 촬영·처리 중 및 `document.hidden` 시 숨김/타이머 정지, 30·60초 숫자 타이머 HUD·스테퍼·5탭 핫스팟과 겹침 없음을 932×600·1180×820·1366×1024에서 확인했습니다.
8. **성능 최적화 A — 타임랩스 정적 날짜 1회 프리렌더링 (`public/js/compositor.js`, `public/js/timelapse.js`)**:
   - `drawCaptureDate()`에 `sampleCtx` 옵션을 추가해 정적 배경+오버레이+푸터 합성 직후 1회만 대비 샘플링(`getImageData` 5회 이하)하고 `foreground` 캔버스에 날짜를 미리 그려, 프레임 루프당 반복 `getImageData` 읽기(~2,000회/영상)를 제거했습니다. `VIDEO_TIMING = Object.freeze({ fps: 30, shotSeconds: 5, speed: 1.5, repeats: 4 })` 불변 정책과 밝은/어두운/포스터(상단 중앙)/숨김 날짜 픽셀 대비 일치(`maxDiff <= 2`)를 확인했습니다.
9. **성능 최적화 B — `renderFrames()` DOM 보존 및 부분 업데이트 (`public/js/app.js`)**:
   - 레이아웃·커스텀 프레임 리비전이 바뀔 때만 11개 버튼 DOM을 재생성하고, 테마 클릭 시 DOM·스크롤·포커스를 유지한 채 기본 오버레이 썸네일 5개만 세대 가드와 함께 제자리 갱신하며, 오버레이/커스텀 클릭 시 `aria-pressed`/클래스만 전환(썸네일 재합성 0회)하도록 최적화했습니다.

### 검증 수치 (정직한 전체 + 재실행 보고)

- **클라이언트 번들 빌드 (`npm run build:client`)**: 성공 (`public/js/blob-upload.js` 갱신).
- **서버 단위·통합 테스트 (`npm test`)**: **30 / 30 통과** (신규 2건: PIN 재연결 멱등성·`booth_device`·`continuationToken`·타 기기 위조 차단·3-part 레거시 쿠키 호환, 4시간 원격 카메라 룸 TTL·시그널 문서 `expiresAt` 일치; 기존 `POST /api/ops/preflight` 테스트를 실제 `createGatewayHandler()` `/healthz` 계약 테스트로 교체).
- **전체 브라우저 E2E 실행 (`npm run test:e2e`, Chromium + WebKit 총 108건, 34.1분)**: **107 / 108 통과** — Chromium **54 / 54 통과**, WebKit **53 / 54 통과**, 신규 [v27-reliability-perf.spec.js](../tests/browser/v27-reliability-perf.spec.js) **14 / 14 통과**(Chromium 7/7, WebKit 7/7).
  - 전체 실행 중 유일한 1건 실패는 기존 [design-stage-timers.spec.js](../tests/browser/design-stage-timers.spec.js)(WebKit `6-shot live selection preview ... auto-fills at 60s`, line 418)의 fake-clock 경과 시간 지터(21초 남은 상태에서 `fastForward(31000)`로 0초 도달)였으며, 해당 스펙 대상 WebKit 재실행(`npx playwright test tests/browser/design-stage-timers.spec.js --project=webkit`)은 **5 / 5 통과**를 확인했습니다.
- **신규 화면 증거 (합성 테스트)**: [아이폰 4시간 만료 시각 HUD](evidence/remote-expiry-hud.png).

### 의도적 미수정(Keep) 항목 및 검증 한계

- **알려진 Keep 오류(미수정)**: Step 2-3 `'지금 생각나는 말은?'`에서 빈 문구 상태의 점선 박스는 학교명 위치에 그려지지만 실제 문구 입력 시 그 위쪽에 텍스트가 배치되는 기존 위치 불일치 이슈는 사용자 명시 Keep 정책에 따라 이번 릴리스에서 의도적으로 수정하지 않았습니다(`compositor.js` `footer`/`messageY`/`emptySchoolY` 좌표 및 Step 2-3 확대 정책 무변경).
- **실기기 및 프로덕션 쓰기 한계**: 테스트는 합성 카메라·로컬 `file` 모드·모의 서버로 수행되었으며, 실제 학생 사진이나 프로덕션 비밀값은 사용하지 않았습니다. 실제 iPadOS Safari/PWA, iPhone 13 Pro 4시간 연속 WebRTC 연결, 행사장 Wi-Fi 및 프로덕션 `BOOTH_PIN` 인증 쓰기 경로는 현장 실기기에서 1회 확인이 필요합니다.

## v2.8 아이폰 원격 카메라 절전 · 검정 대기 화면 · 메인 2분 자동 종료 및 고화질 복귀 게이트

2026-12-06 3모델(Sol·Opus·Neon) 독립 검토 종합 및 사용자 구현 승인에 따라, 아이폰 외부 카메라(WebRTC) 비촬영 구간 절전·검정 OLED 대기 화면·메인 화면 2분 무입력 자동 종료 및 고화질 복귀 게이트를 구현하고 전체 테스트를 완료했습니다. 앱 버전 `v2.8`, SW 캐시 `four-shots-shell-v19`.

### 구현 내역

1. **DataChannel(`booth-control`) 전력 제어 프로토콜 v1 (`public/js/camera-sender.js`, `public/js/remote-camera.js`)**:
   - `dc-ready`/`dc-ack` 핸드셰이크에서 `protocolVersion: 1` 및 `capabilities`(`powerControl`, `setParameters`, `replaceTrack`, `previewPause`, `autoSuspend`)를 협상하며, 구버전 송신기(능력 미광고)와 연결 시 기존 고화질 스트림 재사용으로 안전하게 폴백합니다.
   - `setCaptureActive()`(촬영 중 감시 민감도 스위치)와 분리된 전용 `setPowerProfile(mode)` / `ensureLive()` / `isLiveReadyForCapture()` API를 도입하고, `epoch`·`gen`·단조 증가 `seq`·`teamRun`·직렬 latest-wins 큐로 빠른 다음 팀 전환·취소·지연 ACK 경합을 차단합니다.
   - `ping`/`pong` DataChannel 하트비트로 `suspended` 절전 중에도 실제 탭 종료·백그라운드 전환·연결 단절을 감지합니다.
2. **B1 송출 인코딩 프로파일 전환 및 아이폰 `#000` 검정 대기 화면 (`public/camera.html`, `public/styles.css`, `public/js/camera-sender.js`)**:
   - 비촬영 구간(`welcome`, `design` 1~2단계, `select`, `processing`, `result`, `settings` 일반, `local` 소스 전환 시)에 `RTCRtpSender.getParameters()` → `setParameters()`로 저전력 송출 프로파일(시작 실험값: `maxFramerate: 4`, `maxBitrate: 450000`, `scaleResolutionDownBy: 2`, `active: true` 유지 — `0` 미사용)을 적용하고 `#sender-preview`를 일시정지한 뒤 순수 검정(`#000`) 대기 오버레이를 표시합니다.
   - `standbyLow`(송출·미리보기 절전, *"카메라 센서는 켜져 있으며..."*)와 `suspended`(센서 종료, *"카메라 자동 꺼짐 (절전)"*)를 화면 문구와 배지로 명확히 구분해 거짓 표시를 방지합니다.
   - `standbyLow`의 `setParameters` 거절 시 기존 고화질 송출 + 프리뷰 일시정지(`preview-only`)로 폴백하되, 저전력 적용 후 `live` 복귀 `setParameters`가 거절되면 성공으로 오인하지 않고 촬영을 차단합니다. `live` 전환 시 `degradationPreference: 'maintain-resolution'`을 우선 요청해 BWE 잔류 저해상도 고착을 방지하며, 로컬 프리뷰 `play()` 자동재생 거절 시에도 실제 WebRTC 송출은 유지하고 수동 `#sender-preview-play` 버튼을 제공합니다.
   - Wake Lock은 원격 자동 재시작을 위해 포그라운드 유지용으로 살려 두며, 가짜 JS 하드웨어 밝기 제어 없이 아이폰 제어 센터 밝기 조절 안내를 제공합니다.
3. **메인 `welcome` 2분(120초) 무입력 아이폰 카메라 자동 종료 및 안전 폴백 (`public/js/app.js`, `public/js/camera-sender.js`, `public/js/remote-camera.js`, `public/index.html`)**:
   - 메인 `welcome` 화면에서 120초 무입력 시(운영 설정 모달 열림·원격 점검·촬영·진행 단계 제외) `RTCPeerConnection`·DataChannel·4시간 방을 유지한 채 `replaceTrack(null)` 및 소유한 로컬 비디오 트랙 전체 `track.stop()`(`readyState === 'ended'`)으로 카메라를 자동 종료합니다.
   - 다음 참가자가 화면을 터치해 `design`으로 진입하면 새 `getUserMedia()`(후면·무음)로 스트림을 자동 획득해 `replaceTrack`으로 복구하며, `InvalidModificationError` 등 협상 범위 초과 시 기존 시그널링으로 1회 제한 재협상(`renegotiate-start`)을 수행합니다. 획득 지연 중 세대 변경·만료·재절전 시 새 스트림을 즉시 `stop()`해 누수를 차단합니다.
   - 권한/제스처 거절(`NotAllowedError`)이나 자동 재시작 실패 시 무한 재시도 없이 촬영을 차단하고 아이폰 화면에 명시적 **후면 카메라 다시 켜기**(`#sender-resume`) 버튼을 표시해 동일 4시간 세션 내 수동 복구를 지원합니다.
   - 운영 설정 **아이폰 카메라** 탭에 **장기 대기 자동 끄기**(`켜기 · 메인 2분 후` 기본값 / `끄기 · 저전력 유지`) 선택기를 추가하고 기존 IndexedDB `settings` 레코드에 저장합니다(신규 DB 마이그레이션 없음). 기존 iPad 로컬 카메라 트랙 재사용 정책(`window.__stoppedTracks === 0`)은 그대로 유지합니다.
4. **고화질 복귀 게이트 · Watchdog 정합성 · 4시간 TTL 수명 관리 (`public/js/remote-camera.js`, `public/js/camera.js`, `public/js/preflight.js`, `public/js/app.js`)**:
   - `design` 3단계 진입 시 `live`를 선제 요청하고, `prepareCapture()`/`ensureLive()`는 `power-ack` 이후 실제로 새로 수신된 프레임(rVFC·`inbound-rtp` 진전 ≥2장, 초기 실수신 기준 해상도 충족, 실수신 FPS 또는 rVFC 간격 검증, 최근성 `<750ms`)을 확인한 뒤에만 `#capture-start`를 활성화합니다. `beginCapture()`도 `isLiveReadyForCapture()`를 재검증한 뒤 기존 `intro` 2초 → 컷당 5초 시퀀스를 시작합니다.
   - `setCaptureActive(true)`가 `lastFrameAt = now`로 낡은 프레임을 덮어쓰지 않도록 `captureStartedAt`을 분리했습니다.
   - Watchdog은 승인된 `suspended` + 비촬영 + 살아 있는 DC 하트비트에서만 미디어 mute/무진전을 유예하고, 실제 ICE/DC/pong 단절·백그라운드 이탈·촬영 중 정지는 계속 즉시 감지합니다. `preflight.js`는 `suspended`를 `'주의(카메라 꺼짐)'`으로 정직하게 진단합니다.
   - 양단 모두 서버 `expiresAt`(4시간) 만료 타이머를 유지(더 긴 값으로 연장 금지)해 HTTP 폴링이 꺼진 DataChannel 상태에서도 만료 시 트랙 정지·피어 종료·재개 차단을 수행합니다.

### 검증 수치 (로컬 격리 `file` 모드 · 클라우드 환경변수 비움)

- **서버 단위·통합 테스트 (`npm test`)**: **30 / 30 통과** (10.2초).
- **전체 브라우저 E2E 실행 (`npm run test:e2e`, Chromium + WebKit 총 114건, 33.9분)**: **114 / 114 통과 (실패 0건, 재시도 0건)** — Chromium **57 / 57 통과**, WebKit **57 / 57 통과**.
  - 신규 [remote-camera-power.spec.js](../tests/browser/remote-camera-power.spec.js) **6 / 6 통과** (Chromium 실제 2페이지 WebRTC·DataChannel·RTP stats 3/3 + WebKit UI·설정 영속성 3/3):
    - `standbyLow` 실제 `getParameters()` 하향(`≤4fps`, `≤450kbps`, `scale≥2`), 로컬 프리뷰 일시정지·검정 `#000` 대기 화면, RTP 프레임 지속 수신(>0) 및 watchdog 오탐 0건, `design` 3단계 선제 워밍업, `preview.play()` 자동재생 거절 시 송출 유지, 포스트-ACK 고화질 복귀 게이트, 촬영 중 절전 명령 0건, `VIDEO_TIMING = { fps: 30, shotSeconds: 5, speed: 1.5, repeats: 4 }` 및 1000px 스틸 불변 확인.
    - `page.clock` 기반 `welcome` 119초 미종료 · 운영 설정 모달 3분 열림 중 미종료 · 120초 `track.stop()`(`readyState === 'ended'`) 및 피어/DC 유지 · 5.2초 watchdog 무오탐 · 사전점검 `warn(카메라 꺼짐)` 진단 · 다음 팀 터치 자동 `getUserMedia` 복귀 · `NotAllowedError` 시 촬영 차단 및 `#sender-resume` 동일 세션 수동 복구 · `replaceTrack` `InvalidModificationError` 1회 제한 재협상 복구 확인.
    - `remoteIdleAutoOff` IndexedDB 저장·재로드 유지, `local` 소스 전환 시 저전력 유지 및 iPad 로컬 트랙 무종료(`window.__stoppedTracks === 0`), `setParameters` 저전력 거절 시 `preview-only` 폴백 vs 고화질 복귀 거절 시 촬영 차단, stale epoch/seq ACK 무시, 구버전 송신기(능력 미광고) 하위 호환, 4시간 `expiresAt` 경계 도달 시 양단 만료 및 트랙 정지(TTL 미연장) 확인.
  - 기존 [remote-camera.spec.js](../tests/browser/remote-camera.spec.js)(8/8), [booth.spec.js](../tests/browser/booth.spec.js)(`v2.8`/`four-shots-shell-v19` 포함), [quality.spec.js](../tests/browser/quality.spec.js), [v27-reliability-perf.spec.js](../tests/browser/v27-reliability-perf.spec.js) 등 전체 회귀 통과.

### 신규·갱신 화면 증거 (합성 테스트)

- [아이폰 라이브 송출](evidence/iphone-sender-streaming.png)
- [아이폰 저전력 검정 대기 화면](evidence/iphone-sender-standby-low.png)
- [아이폰 메인 2분 자동 카메라 꺼짐 화면](evidence/iphone-sender-suspended.png)
- [아이폰 자동 재시작 실패 시 수동 재시작 버튼](evidence/iphone-sender-resume-fallback.png)
- [아이패드 아이폰 카메라 설정(장기 대기 자동 끄기 포함)](evidence/remote-camera-settings.png)
- [운영자 사전 점검 — 절전 대기(카메라 꺼짐) 진단](evidence/ops-preflight-suspended.png)

### 실기기 검증 한계 (사실 그대로 구분)

- 본 검증은 Windows 환경의 Chromium 합성 `canvas.captureStream` 기반 실제 WebRTC 2페이지 통신과 WebKit UI/설정 검증으로 수행되었으며, Windows Playwright WebKit은 `RTCPeerConnection`을 제공하지 않아 WebRTC 계층은 Chromium에서만 검증되었습니다.
- **실제 iPhone 13 Pro(iOS Safari) + iPad(iPadOS Safari/PWA) 실기기에서의 발열·배터리 소모 차이, iOS 카메라 권한 무팝업 자동 재시작 성공률, `RTCRtpSender.setParameters()` 실제 적용 효과, 4시간 연속 현장 운영 안정성은 미측정 상태이며 절감 %(배터리/온도 하락폭)나 무제스처 자동 재시작 100% 성공은 보장하지 않습니다.** 현장 투입 전 실제 iPhone 13 Pro와 iPad에서 30~60분 및 4시간 패턴을 1회 확인해야 합니다.

## v2.9 실시간 얼굴 보정 (로컬 MediaPipe FaceLandmarker + 단일 WebGL 셰이더)

2026-12-08 사용자 구현 승인에 따라, 아이패드 로컬 Classic Web Worker 저주기 얼굴 랜드마크 추적과 단일 WebGL 셰이더 기반 실시간 보정(피부결 정돈·얼굴 국소 밝기/음영 균형·눈밑 정돈·잡티 완화·강한 성형 윤곽/눈 크기 워프)을 구현하고 전체 서버·브라우저 테스트를 완료했습니다. 앱 버전 `v2.9`, SW 셸 캐시 `four-shots-shell-v20` + 지연 ML 캐시 `four-shots-ml-v1`. 아이폰 송신기(`camera-sender.js`)·원격 절전(`remote-camera.js`)·타임랩스 불변(`VIDEO_TIMING = { fps: 30, shotSeconds: 5, speed: 1.5, repeats: 4 }`)·5종 레이아웃·IDB 큐·Drive/CF 무료 구조는 그대로 보존했습니다.

### 구현 내역 및 효과별 알고리즘·제약

1. **로컬 self-host 모델·WASM·보안 (`package.json`, `scripts/build-client.mjs`, `server/app.js`, `public/sw.js`, `public/vendor/mediapipe/`)**:
   - `@mediapipe/tasks-vision@1.3.0`(Apache-2.0) 고정 버전의 `vision_bundle.js`, SIMD WASM(`vision_wasm_internal.js` + `vision_wasm_internal.wasm`), 공식 float16 모델 `face_landmarker.task`(3,758,596 B, SHA-256 `64184E229B263107BC2B804C6625DB1341FF2BB731874B0BCC2FE6544E0BC9FF`), `LICENSE`, `NOTICE`, `MODEL-LICENSE.txt`를 same-origin `/vendor/mediapipe/`에서 직접 제공합니다(전체 `public/` 비압축 24.91 MB / gzip 11.80 MB, `vercel.json` `includeFiles` 한도 이내).
   - 서버 CSP(`server/app.js:169`)는 `default-src 'self'`와 기존 `connect-src`를 유지하면서 WASM 실행에 필요한 최소 `'wasm-unsafe-eval'`과 `worker-src 'self'`만 추가했습니다(`'unsafe-eval'`, `blob:` 워커, 외부 CDN 및 Google 메트릭 도메인 `odml.pa.googleapis.com` 불허). 워커 내부에서도 same-origin 외 `fetch`/`XMLHttpRequest`/`sendBeacon`을 이중 차단합니다.
   - `public/sw.js`는 필수 셸(`four-shots-shell-v20`)에 대용량 WASM/모델을 넣지 않고 `/vendor/mediapipe/` 요청 시 별도 `four-shots-ml-v1` 캐시에 지연 저장합니다.
2. **아이패드 전용 Classic Web Worker + 다인원 안정화 (`public/js/face-worker.js`, `public/js/face-retouch.js`)**:
   - 시작 시 Worker 내 `OffscreenCanvas` WebGL 가용성을 사전 프로브해 미지원 환경(예: iPadOS < 17 또는 Windows WinCairo WebKit)에서는 15MB WASM 다운로드 없이 즉시 `unsupported`로 우아하게 해제합니다.
   - `runningMode: 'VIDEO'`, `delegate: 'CPU'`(WASM SIMD), `numFaces <= 4`, `outputFaceBlendshapes: false`, `outputFacialTransformationMatrixes: false`로 실행하며, 8fps 시작 주기(실험값)·최대 1 in-flight(바쁘면 드롭)·`ImageBitmap.close()` 즉시 해제·`generation`/`coordKey`/`age > 350ms` 지연 결과 폐기·앱 측 IoU+중심거리 매칭 및 속도 적응 평활화(`numFaces > 1` 대응)·손실 시 250ms fade-out을 적용합니다.
   - 4채널 마스크(`256×256` RGBA, **`ctx.filter` 미사용**, 다인원 채널별 `max` 합성으로 이중 블러 차단)를 생성합니다. 얼굴 좌표는 Worker RAM/GPU에만 일시 존재하며 IDB·서버·로그에 일체 저장·전송하지 않습니다.
3. **단일 WebGL 셰이더 5종 보정 (`public/js/camera-effects.js`)**:
   - 보정 OFF 또는 얼굴 0명일 때는 기존 `FRAGMENT` 베이스 프로그램을 그대로 사용해 **기존 출력과 비트/픽셀 동일 및 추가 GPU 부하 0**을 보장합니다.
   - 활성 시 필터 순서: **① 역방향 UV 제한 워프**(`strongAllowed === true`일 때만 허용, `false`면 런타임+셰이더 모두 0 강제; 눈 확대 `<=0.14`·턱선/볼 안쪽 당김 `<=0.038`·총 변위 `<=0.032` 상한, 화면 경계 pin, 옆얼굴/작은 얼굴/다인원 겹침 시 자동 감쇠) → **② 잡티 완화**(별도 내부 피부 코어 A채널 + 8-이웃 링 분산 가드 기반 국소 어두운/붉은 이상치 감쇠; ML 병변 분류나 완전 인페인팅이 아닌 bounded 국소 완화이며 머리카락·안경테·눈·입·큰 점 보존) → **③ 피부결 정돈**(눈·눈썹·입술·콧구멍 제외 R채널 + 9/5탭 에지 보존 bilateral + 미세 질감 보존) → **④ 눈밑 정돈**(하안검 하단 초승달 G채널 + 하단 볼 기준 음영 차 완만 보정, 속눈썹/안경 대비 보호 및 옆얼굴 fade-out) → **⑤ 얼굴 국소 밝기/음영 균형**(고정 피부색 RGB 임계값·일괄 미백 금지, 휘도/색조 보존형 shadow-lift + 하이라이트 롤오프) → **⑥ 기존 6종 색감 필터 → vignette → grain** (필름 그레인 보존).
   - `preserveDrawingBuffer: false` 유지, `snapshot()` 동기 재그리기 시 동일 `frameKey`로 평활 이중 진행 방지 → 미리보기·1000px 스틸·30fps 타임랩스 샘플·0.7초 freeze·클립 마지막 프레임 100% 동일 파이프라인.
4. **촬영 UI · 운영 설정 · 사전 점검 (`public/index.html`, `public/styles.css`, `public/js/app.js`, `public/js/preflight.js`)**:
   - 촬영 대기 6종 필터 옆에 고정 위치 `보정 끄기 / 보정 켜기`(`aria-pressed`) 세그먼트 토글 배치(촬영 중 숨김·강도 고정, 준비 중에도 촬영 시작 버튼 미차단).
   - 운영 설정 `기기 연결` 탭에 **실시간 얼굴 보정** 섹션 추가: `실시간 얼굴 보정`(기본 사용), `팀 시작 기본값`(기본 끄기), `강한 성형 효과 (윤곽·눈)`(기본 **끄기**), `보정 강도 프리셋`(약하게/보통). 강한 성형 허용 시 참가자 버튼에 **`보정 켜기 (강하게)`**로 투명하게 표기합니다.
   - `preflight.js`에 `실시간 얼굴 보정` 비파괴 진단 항목을 추가했으며, 모델/워커/셰이더 오류 시 `cameraFailure`를 유발하지 않고 보정만 자동 해제(`보정 일시 해제`)해 촬영을 계속합니다.

### 검증 수치 (로컬 격리 `file` 모드 · 클라우드 환경변수 비움)

- **클라이언트 번들·자산 빌드 (`npm run build:client`)**: 성공 (`public/vendor/mediapipe/` 포함 `public/` 전체 24.91 MB raw / 11.80 MB gzip).
- **서버 단위·통합 테스트 (`npm test`)**: **31 / 31 통과** (신규 1건: 최소 CSP `'wasm-unsafe-eval'` + `worker-src 'self'`, `'unsafe-eval'`/`blob:`/외부 도메인 미포함, 로컬 MediaPipe 9개 파일 200 응답 검증).
- **전체 브라우저 E2E 실행 (`npm run test:e2e`, Chromium + WebKit 총 124건, 30.1분)**: **123 / 124 통과** — Chromium **62 / 62 통과**, WebKit **61 / 62 통과**.
  - 신규 [face-retouch.spec.js](../tests/browser/face-retouch.spec.js) **10 / 10 통과**(Chromium 5/5, WebKit 5/5):
    - 실제 MediaPipe `FaceLandmarker` Classic Worker strict CSP 기동·`detectForVideo` 실행·외부 요청 0건·CSP 위반 0건(Chromium; 데스크톱 Chromium CPU WASM SIMD 320×208 기준 warmup 257ms, 첫 프레임 89.3ms, 후속 빈 프레임 3.6–6.4ms 실측). Windows Playwright WebKit에서는 Worker `OffscreenCanvas WebGL` 미지원을 사전 프로브로 감지해 `OFFSCREEN_WEBGL_UNSUPPORTED`로 깔끔히 종료·외부 요청 0건 확인.
    - 합성 랜드마크 실 WebGL 셰이더 픽셀 검증: OFF/무얼굴 비트 동일(`maxDiff === 0`), `ctx.filter` 호출 0건, 피부결 볼 분산 감소 + 눈 스트라이프 보존, 어두운 피부톤 색조 보존 shadow-lift, 눈밑 음영 완화 + 옆얼굴(`poseTrust=0`) fade-out, 잡티 완화 단독 국소 스팟 감쇠 + 인접 고대비 선 보존, `strongAllowed=false` 변위 0px vs `strongAllowed=true` 눈 링 반경 확대·턱선 안쪽 이동·경계 pin·겹침 시 워프 0 감쇠, `vintage` 그레인 보존.
    - 5종 레이아웃(`strip`/`grid`/`zigzag`/`poster`/`postcard`) × `mirror: true/false` 비대칭 좌표 정합, 다인원 겹침 `max` 합성, `snapshot()` 반복 호출 안정성, `VIDEO_TIMING` 불변.
    - 필터 옆 토글 UI·1180×820/1024×768/932×600 무넘침·OFF 시 워커 생성 0/ML 요청 0·운영 설정 `strong` 기본값 `false` 및 `true` 저장 시 `보정 켜기 (강하게)` 정직 표기·IDB v3 설정 영속(랜드마크 미저장)·사전 점검 `retouch` 항목·모델 500 장애 시 `보정 일시 해제` 후 4컷 촬영·업로드·QR 완료.
    - `age > 350ms`/불일치 `coordKey`/이전 팀 `generation` 지연 워커 응답 폐기, `resetForNewTeam` 및 `dispose()` 워커 `close`+`terminate` 정리 검증.
  - 전체 실행 중 유일한 1건 실패는 기존 [kiosk-upgrades.spec.js](../tests/browser/kiosk-upgrades.spec.js) WebKit 리로드 경합(`"/localhost:3211/api/session due to access control checks."`, line 103)이었으며, 해당 스펙 WebKit 단독 재실행(`npx playwright test tests/browser/kiosk-upgrades.spec.js --project=webkit`)에서 **6 / 6 통과**를 확인했습니다.

### 신규 화면 증거 (합성 테스트 · 비개인 자료)

- [촬영 대기 6종 필터 + 보정 끄기/켜기 토글](evidence/camera-filter-retouch-bar.png)
- [강한 성형 허용 시 정직한 라벨(‘보정 켜기 (강하게)’)](evidence/camera-retouch-strong-label.png)
- [운영 설정 — 실시간 얼굴 보정 (강한 성형 기본 꺼짐)](evidence/operator-retouch-settings.png)
- [합성 얼굴 3단 비교 (원본 / 자연 보정 warp=0 / 강한 성형 워프 포함)](evidence/face-retouch-before-after.png)

### 의도적 미수정(Keep) 항목 및 실기기 미측정 한계

- **알려진 Keep 항목(미수정)**: Step 2-3 `'지금 생각나는 말은?'`의 문구 점선 Y 위치 불일치 Keep 항목은 이번 작업에서도 의도적으로 수정하지 않았습니다.
- **실기기 미측정 한계 (사실 그대로 명시)**:
  - 데스크톱 Windows Chromium/WebKit 자동화 검증은 **실제 iPadOS Safari(홈 화면 PWA) 및 iPhone 13 Pro 실기기 검증을 대체하지 않습니다.** 특히 Windows Playwright WebKit에는 Worker `OffscreenCanvas WebGL`이 없어 실제 MediaPipe Worker 추론은 Chromium에서만 확인했습니다.
  - 실제 iPad 모델별(A12~M시리즈) 지속 30fps 여부, 다인원(2~4명) 실얼굴 추론 지연(`ms`), 30~60분 및 4시간 연속 행사 패턴에서의 iPad/iPhone 발열·배터리·메모리·단체 품질은 실기기 미측정 상태이므로 이를 보장하지 않습니다.
  - 잡티 완화는 국소 고주파/이상치 감쇠이며 모든 피부·조명·안경·마스크·손가림에서의 완벽한 보정이나 ML 병변/흉터 완전 제거를 보장하지 않습니다.
