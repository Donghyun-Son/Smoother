# Smoother – 실시간 동영상 프레임 보간

[English](README.md)

Smoother는 Chrome과 Edge에서 웹 동영상을 재생할 때 중간 프레임을 만들어 움직임을 부드럽게 합니다. Practical-RIFE v4.25 모델이 기기의 GPU에서 영상을 처리합니다.

**Chrome 웹 스토어 배포 예정**

<details>
<summary>개발자용 설치 방법</summary>

1. 이 저장소를 복제하거나 ZIP으로 내려받아 압축을 풉니다.
2. Chrome에서 `chrome://extensions`를 열고 **개발자 모드**를 켭니다. Edge에서는 `edge://extensions`를 엽니다.
3. **압축해제된 확장 프로그램을 로드**를 누르고 `manifest.json`이 있는 폴더를 선택합니다.
4. 확장 프로그램을 다시 로드한 뒤에는 열려 있던 동영상 탭을 새로고침합니다.

`manifest.json`의 버전을 올려 `main`에 푸시하면 GitHub Actions가 테스트를 실행하고 웹 스토어용 ZIP을 만들어 해당 버전의 [릴리스](https://github.com/Donghyun-Son/Smoother/releases)에 올립니다. 로컬에서는 `tools/package.sh`로 같은 ZIP을 만들 수 있습니다.

단위 테스트는 Node.js만 있으면 실행됩니다. `main`에 푸시하거나 풀 리퀘스트를 열면 GitHub Actions에서도 실행됩니다.

```bash
node --test tests/*.test.cjs
```

GPU에서 모델을 실행하는 테스트와 재생 벤치마크에는 `playwright-core`와 Chrome for Testing이 필요합니다. `RIFE_PLAYWRIGHT`에 `playwright-core` 경로를 지정하세요. 벤치마크에는 15초가 넘는 MP4 파일을 사용합니다.

```bash
node tests/webgpu-models.cjs <Chrome for Testing 실행 파일>
```

```bash
node tests/benchmark.cjs <MP4 파일> <Chrome for Testing 실행 파일>
```

화면에 표시하는 문구는 `_locales`에 영어와 한국어로 들어 있습니다. 문구를 추가하거나 바꿀 때는 두 언어를 함께 고치세요.

</details>

## 사용법

- 처음에는 보간이 꺼져 있습니다. 팝업의 데이터 처리 안내를 읽고 전원 버튼을 누르세요. Chrome에서 모든 사이트 접근을 허용하면 웹페이지와 삽입 플레이어에서 재생 중인 영상을 찾아 보간합니다. 전원 버튼을 다시 누르면 영상 탐색과 보간을 멈춥니다.
- 기본 목표는 원본 FPS의 두 배입니다. 화면 주사율이 원본 FPS와 같거나 낮아 프레임을 더 표시할 수 없으면 원본을 재생합니다. 배속 재생에서는 배속을 곱한 FPS로 판단합니다. 팝업의 **목표 FPS**에서 값을 직접 정하면 주사율과 관계없이 그 값을 따릅니다.
- 도구 모음 아이콘의 **ON/OFF**는 전체 전원 상태입니다. 팝업의 **현재 탭**에 **보간 적용 중**이 표시되면 원본과 실제 출력 FPS를 비교할 수 있습니다. **이 사이트에서 사용**을 끄면 원본 재생으로 돌아가고 해당 사이트의 영상 탐색도 멈춥니다.
- 팝업의 **사이트 관리**에서 도메인 옆의 **다시 켜기**를 누르거나, 목록 위의 **모두 다시 켜기**를 눌러 꺼 둔 모든 사이트에서 보간을 다시 허용할 수 있습니다.
- **실행 취소**를 누르면 마지막 **모두 다시 켜기**로 해제한 사이트가 제외 목록으로 돌아갑니다. 사이트 관리 화면을 다시 열어도 실행 취소할 수 있고, 그사이에 개별 설정한 사이트는 마지막 선택을 유지합니다.

## 지원 환경

- **macOS** — Apple M1 이상을 탑재한 Mac
- **Windows** — 외장 GPU를 탑재한 PC
- **Linux (실험적 지원)** — 외장 GPU를 탑재한 PC

보간에는 브라우저의 WebGPU 하드웨어 가속이 필요합니다. 실제 출력 FPS는 GPU 성능과 영상 해상도에 따라 달라집니다. HTTPS 페이지에서 SDR 영상을 보간하며, HDR 영상과 DRM으로 보호된 영상, 영상통화 같은 실시간 스트림은 원본으로 재생합니다.

[개인정보처리방침 원문](store/privacy.ko.html) · [MIT 라이선스](LICENSE) · [RIFE 모델과 WebGPU 구현의 출처 및 라이선스](engine/SOURCES.txt)
