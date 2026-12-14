# Smoother 개발 안내

[README](../README.ko.md) · [English](development.md)

모든 명령은 저장소 루트에서 실행합니다. 별도 빌드 없이 이 폴더를 압축해제된 확장 프로그램으로 불러올 수 있습니다. 파일을 업데이트하면 확장 프로그램 관리 화면에서 Smoother의 **새로고침**을 누르고 열려 있는 동영상 탭도 새로고침하세요. 버전이 같으면 브라우저를 재시작해도 이전 서비스 워커가 남아 있을 수 있습니다.

## 작업별 파일 위치

| 작업 | 관련 파일 |
| --- | --- |
| 권한, 단축키, 스크립트 등록과 도구 모음 | [background/main.js](../background/main.js), [background/toolbar.js](../background/toolbar.js) |
| 동영상 탐색, 재생 제어와 프레임률 계산 | [content/media-sites.js](../content/media-sites.js), [content/playback.js](../content/playback.js), [content/cadence.js](../content/cadence.js) |
| 영상 출력, 화면 배치와 통계 | [content/output/](../content/output/), [content/presentation.js](../content/presentation.js), [content/stats-overlay.js](../content/stats-overlay.js) |
| GPU 엔진, 가중치와 모델 저장 | [engine/](../engine/), [출처와 라이선스](../engine/SOURCES.txt) |
| 팝업, 사이트 관리와 모델 관리 | [popup.html](../popup.html), [sites.html](../sites.html), [models.html](../models.html)에서 [ui/](../ui/)의 스크립트와 스타일을 불러옵니다. |
| 번역, 해상도 설정과 사이트 목록 처리 | [shared/](../shared/), [_locales/](../_locales/) |
| 테스트와 성능 측정 결과 | [tests/](../tests/), [benchmarks/](../benchmarks/) |

서비스 워커는 `background/main.js`의 목록 순서대로 웹페이지에서 실행할 스크립트를 등록합니다. 다른 스크립트가 참조하는 파일을 먼저 배치하세요. 확장 프로그램에 필요한 파일을 추가하면 [tools/package.sh](../tools/package.sh)의 ZIP 파일 목록에도 넣어 주세요.

화면에 표시하는 문구는 `_locales`에 영어와 한국어로 들어 있습니다. 문구를 추가하거나 바꿀 때는 두 언어를 함께 고치세요.

## 단위 테스트와 배포

단위 테스트는 Node.js만 있으면 실행됩니다. `main`에 푸시하거나 풀 리퀘스트를 열면 GitHub Actions에서도 실행됩니다.

```bash
node --test tests/*.test.cjs
```

`manifest.json`의 버전을 올려 `main`에 푸시하면 GitHub Actions가 테스트를 실행하고 웹 스토어용 ZIP을 만들어 해당 버전의 [릴리스](https://github.com/Donghyun-Son/Smoother/releases)에 올립니다. 로컬에서는 `tools/package.sh`로 같은 ZIP을 만들 수 있습니다.

## 브라우저 테스트

재시작 테스트와 GPU 모델 테스트, 재생 벤치마크에는 `playwright-core`와 Chrome for Testing이 필요합니다. `RIFE_PLAYWRIGHT`에 `playwright-core` 경로를 지정하세요. 재시작 테스트는 임시 프로필에서 구버전의 스크립트 목록을 등록한 뒤 확장을 업데이트하고 복원된 탭의 응답을 확인합니다. 뒤로/앞으로 캐시 테스트는 효과를 켠 상태와 끈 상태에서 페이지를 떠났다가 돌아오고, 그동안 오류가 기록되지 않았는지 확인합니다. 벤치마크에는 15초가 넘는 MP4 파일을 사용합니다.

```bash
node tests/restart.cjs <Chrome for Testing 실행 파일>
node tests/webgpu-models.cjs <Chrome for Testing 실행 파일>
node tests/webgpu-vfg.cjs <Chrome for Testing 실행 파일> --vfg-small <bin 파일> <json 파일>
node tests/webgpu-vfg.cjs <Chrome for Testing 실행 파일> --vfg-high <backbone 파일> <flow 파일>
node tests/toolbar.cjs <60fps 미만 SDR MP4 파일> <Chrome for Testing 실행 파일>
node tests/bfcache.cjs <Chrome for Testing 실행 파일>
```

## 재생 벤치마크

```bash
node tests/benchmark.cjs <MP4 파일> <Chrome for Testing 실행 파일>
node tests/benchmark.cjs <MP4 파일> <Chrome for Testing 실행 파일> --vfg-small <bin 파일> <json 파일>
node tests/benchmark.cjs <MP4 파일> <Chrome for Testing 실행 파일> --vfg-high <backbone 파일> <flow 파일>
```

VFG 벤치마크는 임시 프로필에서 지정한 파일을 가져옵니다. RIFE로 전환되면 측정에 실패한 것으로 처리합니다.

`SMOOTHER_BENCH_TARGET`으로 목표 FPS를 60이 아닌 값으로 바꾸고, `SMOOTHER_BENCH_MODES`로 측정할 출력 방식을 고릅니다. 예를 들면 `canvasVideo,lowLatency,compatibility`입니다. 각 측정은 보간 프레임 하나가 어디에 시간을 쓰는지도 기록합니다. GPU 제출 전 CPU 작업, GPU가 끝날 때까지의 대기, 타임스탬프 쿼리로 잰 GPU 시간, GPU가 보간에 쓰는 시간의 비율입니다. GPU 스트림은 캡처 시간과 렌더 시간을 따로 기록합니다. macOS의 Metal에서는 이 방식의 타임스탬프 쿼리가 0을 반환하거나 측정 중 GPU 연결이 끊길 수 있습니다. Mac에서는 보간 평균과 렌더 p90을 GPU 큐 완료 시각으로 추정하며 앞선 렌더를 기다린 시간은 뺍니다. 캡처 GPU 시간처럼 하드웨어 쿼리가 필요한 값은 비워 둡니다. `SMOOTHER_BENCH_HEADED=1`을 지정하면 헤드리스 대신 주 모니터에 전체 화면 창을 띄웁니다. 미디어 시계보다 늦은 정도와 함께, 페이지의 원래 영상이 그 시계보다 늦는 정도를 재서 그 차이를 출력이 더한 지연으로 기록합니다. 이 측정은 벤치마크용 프로브에서만 켜집니다.

## NVIDIA SDK 비교

비교 테스트는 공식 NVIDIA SDK의 Low, Medium, High 모드와 같은 프레임으로 VFG Small과 High를 실행하고, 모든 결과 쌍 사이의 PSNR을 출력합니다. 첫 단계에는 NVIDIA GPU와 ffmpeg, 그리고 NVIDIA 라이선스가 적용되는 NVIDIA의 `nvidia-vfx` 패키지가 필요합니다. High는 960×544 그래프 쌍을 사용하세요. High가 SDK의 High 모드와 비교해 50dB 아래로 떨어지거나, Small이 더 이상 Low 모드와 가장 가깝지 않으면 테스트가 실패합니다.

```bash
uv run tools/vfg_sdk_reference.py <비어 있는 작업 폴더>
node tests/vfg-parity.cjs <Chrome for Testing 실행 파일> <작업 폴더> --vfg-small <bin 파일> <json 파일> --vfg-high <backbone 파일> <flow 파일>
```

## 재생 속도 변경

```bash
node tests/ratechange.cjs <오디오 트랙이 있는 MP4 파일> <Chrome for Testing 실행 파일> [확장 프로그램 폴더]
```

재생 속도 테스트는 사이트의 길게 눌러 2배속 재생을 흉내 냅니다. 페이지가 `playbackRate`를 1에서 2로 바꿨다가 되돌리는 동작을 길게 누르기와 짧은 반복으로 실행합니다. 변경마다 세션을 다시 만들었는지, 원래 영상이 보인 시간, 화면 갱신 사이의 가장 긴 공백, 보간 프레임이 돌아온 시점을 기록합니다. 영상은 63초 이상이어야 하고, 2배속을 36초 동안 유지하는 `SMOOTHER_RATECHANGE_SCHEDULE=longhold`에는 95초 이상이 필요합니다. 다른 확장 프로그램 폴더(예: 이전 커밋을 `git archive`로 푼 폴더)를 지정하면 그 버전을 측정합니다. `SMOOTHER_BENCH_HEADED`와 `SMOOTHER_BENCH_MODES`는 벤치마크와 같으며 기본 출력 방식은 GPU 스트림입니다. `SMOOTHER_RATECHANGE_REPEAT`는 측정을 반복하고, `SMOOTHER_RATECHANGE_OUT`은 JSON을 파일로 저장하며, `SMOOTHER_RATECHANGE_RAW=1`은 프레임 기록을 더하고, `SMOOTHER_RATECHANGE_CONSOLE_CHECK=1`은 끝에 일부러 오류를 기록해 오류가 수집되는지 보여 줍니다.

배속 테스트의 `pictureFps`는 페이지의 원본 영상을 포함해 화면에 보이는 영상의 갱신 빈도를 나타냅니다. 확장 프로그램의 출력만 집계하는 `outputFps`는 브라우저의 합성 프레임 카운터를 사용합니다. `outputCallbackFps`는 초당 콜백 횟수입니다. GPU 스트림에서 `generatedWrittenFps`는 대기열이 받은 보간본, `generatedDrawnFps`는 캔버스에 그린 보간본을 셉니다. `generatedFps`는 보간본으로 추정한 콜백만 세므로 실제 표시율을 구하는 데 사용할 수 없습니다.

## 자막과 로고 보호

```bash
node tests/static-overlay.cjs <Chrome for Testing 실행 파일> [기준 git ref, 기본값 dev]
```

재생 제어나 자원 관리만 수정했다면 변경 전 커밋을 기준으로 지정하고 `SMOOTHER_OVERLAY_EXPECT_IDENTICAL=1`을 설정해 모든 보간 결과가 픽셀 단위로 같은지 확인할 수 있습니다.

정지 자막 테스트는 ffmpeg로 120fps 1080p 클립을 만듭니다. 움직이는 배경 위에 영상에 박힌 자막·로고·캡션을 얹은 클립, 자막 없이 배경만 움직이는 클립, 정지 배경 위로 물체가 지나가는 클립입니다. 4프레임마다 하나를 입력으로 써서 30fps 영상처럼 보간하고, 그 사이의 실제 프레임과 비교한 PSNR을 영역별로 기준 버전과 현재 작업 트리에 대해 보고합니다. 원본 두 장과 그 사이 세 장을 나란히 놓은 비교 이미지도 남깁니다. ffmpeg와 한국어 글꼴(Windows의 맑은 고딕, 또는 `SMOOTHER_OVERLAY_FONT`·`SMOOTHER_OVERLAY_FONT_THIN`)이 필요합니다. `SMOOTHER_OVERLAY_DIR`은 클립과 결과를 둘 폴더, `SMOOTHER_OVERLAY_BACKGROUND`는 프랙털 대신 쓸 배경 이미지, `SMOOTHER_OVERLAY_CRF`는 x264 품질(기본 20)입니다.
