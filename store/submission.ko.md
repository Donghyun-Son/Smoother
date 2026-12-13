# Smoother 웹 스토어 제출 문안

[English](submission.md)

## 업로드할 파일

| 대시보드 항목 | 파일 |
| --- | --- |
| 패키지 | 제출할 버전의 [GitHub 릴리스](https://github.com/Donghyun-Son/Smoother/releases)에 있는 `smoother-<버전>.zip` |
| 스토어 아이콘 | [128×128 PNG](../icons/icon-128.png) |
| 스크린샷 (1280×800) | 이전 버전 참고용 [호환 출력](screenshots/web-interpolation-ko.png) · [프레임 직접 출력](screenshots/low-latency-ko.png) |

## 스토어 등록정보

| 항목 | 입력값 |
| --- | --- |
| 이름 | Smoother – 실시간 동영상 프레임 보간 |
| 요약 | 기기의 GPU에서 웹 동영상의 중간 프레임을 생성해 움직임을 부드럽게 합니다. 목표 FPS와 출력 방식을 선택할 수 있습니다. |
| 언어 | 영어(기본), 한국어 |
| 추천 카테고리 | 엔터테인먼트(Entertainment) |
| 지원 페이지 | [Smoother 문의 게시판](https://github.com/Donghyun-Son/Smoother/issues) |

이름과 요약은 패키지의 `_locales`에서 언어별로 가져옵니다. 상세 설명은 대시보드에서 언어마다 입력합니다. 영어 문안은 [submission.md](submission.md)에 있습니다.

### 상세 설명

Smoother는 웹 동영상에서 연속된 두 프레임 사이의 움직임을 계산해 중간 프레임을 표시합니다. 팝업에서 전원 버튼을 누르고 영상을 재생하세요. 기본 목표는 원본 FPS의 두 배입니다. 원하는 FPS를 직접 지정하고 GPU 스트림, 프레임 직접 출력, 호환 출력 중 하나를 선택할 수 있습니다. 사이트마다 따로 끌 수도 있습니다.

팝업에서는 원본 해상도, 원본 FPS, 목표 FPS, 실제 출력 FPS, 생성한 프레임 수를 확인할 수 있습니다. 팝업이나 단축키로 영상 위에 통계 패널을 띄우면 전체 화면에서도 재생 통계를 확인할 수 있습니다. 실제 출력 FPS는 기기의 GPU 성능과 영상 해상도에 따라 달라집니다. 화면 주사율이 원본 FPS보다 높지 않거나 보간한 영상이 원본보다 끊기면 원본을 재생합니다.

macOS에서는 Apple M1 이상을 탑재한 Mac을, Windows에서는 외장 GPU를 탑재한 PC를 지원합니다. Linux에서는 외장 GPU를 탑재한 PC를 실험적으로 지원합니다. Chrome 125 이상에서 그래픽 가속을 켜고 WebGPU를 사용할 수 있어야 합니다. HTTPS 페이지에서 SDR 영상을 재생하세요. HDR 영상, DRM으로 보호된 영상, 사이트가 프레임 접근을 막는 영상, 영상통화 같은 실시간 스트림은 원본으로 재생됩니다.

처음 설치하면 보간은 꺼져 있고, 그동안 웹페이지에서 아무것도 실행하지 않습니다. 보간을 켜면 Chrome이 사이트 접근 권한을 묻고, Smoother는 현재 영상의 프레임과 자막, 플레이어를 선택하거나 조작하는 데 필요한 입력을 기기에서 처리합니다. 페이지와 영상의 주소 정보는 영상 전환이나 광고를 구분하고 사용자가 끈 사이트를 알아보는 데 쓰입니다. 브라우저에는 보간 최대 해상도를 포함한 재생 설정, 보간을 끈 도메인 목록, 마지막 일괄 변경을 취소하는 데 필요한 도메인과 작업 식별자를 저장합니다. 영상이나 시청 기록은 개발자나 제3자에게 전송하지 않습니다.

## 개인정보 보호 탭

**단일 목적** — 웹에서 재생 중인 동영상에 중간 프레임을 만들어 움직임을 부드럽게 표시합니다.

**저장소 권한(`storage`)** — 보간 전원의 켜짐 여부, 목표 FPS, 원본 FPS 배수 맞춤 여부, 출력 방식, 사용자가 선택한 보간 최대 해상도, 영상 위 통계 패널 표시 여부와 보간을 끈 사이트의 도메인 목록을 현재 기기의 Chrome 프로필에 저장합니다. 다시 재생할 때 같은 설정을 적용합니다. 사이트 관리 화면을 다시 열어도 마지막 일괄 변경을 취소할 수 있도록 대상 도메인과 작업 식별자를 같은 저장소에 보관합니다.

**사이트 접근 권한(선택적 호스트 권한)** — 설치할 때는 요청하지 않습니다. 사용자가 보간을 켜면 팝업이 모든 HTTP·HTTPS 사이트에 접근할 권한을 요청합니다. 이 권한으로 사이트별 클릭 없이 웹페이지와 삽입된 플레이어에서 재생 중인 영상을 찾아 보간합니다. 사이트와 플레이어의 도메인이 다를 수 있어 하위 프레임에도 페이지 스크립트를 실행합니다. 보간에는 WebGPU를 쓸 수 있는 보안 컨텍스트가 필요합니다. 일반 HTTP에서는 HTTPS 페이지를 이용하도록 안내합니다.

**스크립트 권한(`scripting`)** — 사용자가 보간을 켜면 페이지 스크립트를 등록하고, 이미 열려 있는 탭에도 넣어 재생 중인 영상을 새로고침 없이 보간합니다. 보간을 끄면 등록을 해제합니다.

**원격 코드** — ‘아니요’. JavaScript, GPU 셰이더, Practical-RIFE v4.25 모델 가중치와 색인은 모두 제출 ZIP에 포함되어 있습니다. 실행 중에 읽는 모델은 설치된 확장 프로그램의 리소스입니다.

**데이터 사용** — 프레임·활성 자막·재생 상태, 현재 페이지와 영상의 주소 정보, 플레이어 선택과 조작부 표시에 쓰는 포인터·키 이벤트, 화면 주사율을 기기에서 일시 처리합니다. 기기에는 보간을 끈 도메인 목록과 마지막 일괄 변경을 취소하는 데 필요한 도메인과 작업 식별자를 저장합니다. 방문 기록이나 플레이어 조작 기록은 남기지 않습니다. 개발자 서버에서 수집하거나 제3자에게 전송하는 데이터는 없습니다.

대시보드에서 사용하는 데이터 유형을 기재할 때에는 각각 ‘웹사이트 콘텐츠’, ‘웹 기록’, ‘사용자 활동’의 설명과 대조하세요. 제한적 사용 확인란에는 데이터를 판매하거나 제3자에게 이전하지 않고, 프레임 보간 관련 기능에만 쓰며, 신용 평가나 대출에 사용하지 않는다는 내용을 확인해 입력하세요. [기기 내 처리에 대한 공개 기준](https://developer.chrome.com/docs/webstore/program-policies/user-data-faq) · [개인정보 보호 탭 안내](https://developer.chrome.com/docs/webstore/cws-dashboard-privacy)

**개인정보처리방침 URL** — 한국어 [https://donghyun-son.github.io/Smoother/privacy.ko.html](https://donghyun-son.github.io/Smoother/privacy.ko.html) · 영어 [https://donghyun-son.github.io/Smoother/privacy.html](https://donghyun-son.github.io/Smoother/privacy.html)

## 심사자용 테스트 안내

1. WebGPU와 그래픽 가속이 활성화된 Chrome 125 이상에서 확장 프로그램을 설치합니다. 로그인이나 테스트 계정은 필요 없습니다.
2. 팝업에서 데이터 처리 안내를 확인하고 전원 버튼을 누른 뒤 Chrome이 요청하는 모든 사이트 접근 권한을 허용합니다. 기본값(GPU 스트림, 자동 2× 목표)을 사용하고 다음 영상을 새 탭에서 열어 재생합니다. [W3C에서 제공하는 25 fps SDR 테스트 영상](https://media.w3.org/2010/05/bunny/trailer.mp4)
3. 영상이 재생되는 동안 팝업을 엽니다. ‘보간 적용 중’이 표시되면 25 fps 원본과 ‘실제 출력’을 비교합니다. ‘재생 정보’를 열어 ‘입력 → 목표’의 목표가 약 50 fps이고 ‘보간 프레임’ 수가 증가하는지 확인합니다.
4. 보간을 끄면 원본 재생으로 돌아갑니다. 팝업을 닫았다 다시 열어 꺼진 설정이 유지되는지 확인합니다.

<details>
<summary>아이콘 제작 정보</summary>

내장 ImageGen으로 원본을 생성해 16·32·48·128px PNG로 내보냈습니다. 생성에 사용한 프롬프트는 다음과 같습니다.

> Create a single original app icon for Smoother, a video frame interpolation extension. A single flowing ivory S ribbon, its lower bend revealing a mint-green intermediate frame, on a deep petrol-blue rounded square. Bold flat silhouette, generous clear space, crisp at 16 px. Straight-on square composition, true transparent background outside the tile, no lettering or shadows.

</details>
