# Smoother – 실시간 동영상 프레임 보간

[English](README.md)

Smoother는 Chrome과 Edge에서 웹 동영상을 재생할 때 기기의 GPU로 중간 프레임을 만들어 움직임을 부드럽게 합니다. 기본 모델인 Practical-RIFE v4.25는 확장 프로그램에 포함되어 있습니다.

**Chrome 웹 스토어 배포 예정**

<details>
<summary>개발자용 설치 방법</summary>

1. 이 저장소를 복제하거나 ZIP으로 내려받아 압축을 풉니다.
2. Chrome에서 `chrome://extensions`를 열고 **개발자 모드**를 켭니다. Edge에서는 `edge://extensions`를 엽니다.
3. **압축해제된 확장 프로그램을 로드**를 누르고 `manifest.json`이 있는 폴더를 선택합니다.
4. 같은 폴더에 새 버전을 덮어썼다면 확장 프로그램 관리 화면에서 Smoother의 **새로고침** 버튼을 누른 뒤 열려 있던 동영상 탭을 새로고침합니다. 브라우저만 재시작하면 이전 버전의 백그라운드 코드가 남을 수 있습니다.

`manifest.json`의 버전을 올려 `main`에 푸시하면 GitHub Actions가 테스트를 실행하고 웹 스토어용 ZIP을 만들어 해당 버전의 [릴리스](https://github.com/Donghyun-Son/Smoother/releases)에 올립니다. 로컬에서는 `tools/package.sh`로 같은 ZIP을 만들 수 있습니다.

단위 테스트는 Node.js만 있으면 실행됩니다. `main`에 푸시하거나 풀 리퀘스트를 열면 GitHub Actions에서도 실행됩니다.

```bash
node --test tests/*.test.cjs
```

재시작 테스트와 GPU 모델 테스트, 재생 벤치마크에는 `playwright-core`와 Chrome for Testing이 필요합니다. `RIFE_PLAYWRIGHT`에 `playwright-core` 경로를 지정하세요. 재시작 테스트는 임시 프로필에서 구버전의 스크립트 목록을 등록한 뒤 확장을 업데이트하고 복원된 탭의 응답을 확인합니다. 뒤로/앞으로 캐시 테스트는 효과를 켠 상태와 끈 상태에서 페이지를 떠났다가 돌아오고, 그동안 오류가 기록되지 않았는지 확인합니다. 벤치마크에는 15초가 넘는 MP4 파일을 사용합니다.

```bash
node tests/restart.cjs <Chrome for Testing 실행 파일>
node tests/webgpu-models.cjs <Chrome for Testing 실행 파일>
node tests/webgpu-vfg.cjs <Chrome for Testing 실행 파일> --vfg-small <bin 파일> <json 파일>
node tests/webgpu-vfg.cjs <Chrome for Testing 실행 파일> --vfg-high <backbone 파일> <flow 파일>
node tests/toolbar.cjs <60fps 미만 SDR MP4 파일> <Chrome for Testing 실행 파일>
node tests/bfcache.cjs <Chrome for Testing 실행 파일>
```

```bash
node tests/benchmark.cjs <MP4 파일> <Chrome for Testing 실행 파일>
node tests/benchmark.cjs <MP4 파일> <Chrome for Testing 실행 파일> --vfg-small <bin 파일> <json 파일>
node tests/benchmark.cjs <MP4 파일> <Chrome for Testing 실행 파일> --vfg-high <backbone 파일> <flow 파일>
```

VFG 벤치마크는 임시 프로필에서 지정한 파일을 가져옵니다. RIFE로 전환되면 측정에 실패한 것으로 처리합니다.

비교 테스트는 공식 NVIDIA SDK의 Low, Medium, High 모드와 같은 프레임으로 VFG Small과 High를 실행하고, 모든 결과 쌍 사이의 PSNR을 출력합니다. 첫 단계에는 NVIDIA GPU와 ffmpeg, 그리고 NVIDIA 라이선스가 적용되는 NVIDIA의 `nvidia-vfx` 패키지가 필요합니다. High는 960×544 그래프 쌍을 사용하세요. High가 SDK의 High 모드와 비교해 50dB 아래로 떨어지거나, Small이 더 이상 Low 모드와 가장 가깝지 않으면 테스트가 실패합니다.

```bash
uv run tools/vfg_sdk_reference.py <비어 있는 작업 폴더>
node tests/vfg-parity.cjs <Chrome for Testing 실행 파일> <작업 폴더> --vfg-small <bin 파일> <json 파일> --vfg-high <backbone 파일> <flow 파일>
```

`SMOOTHER_BENCH_TARGET`으로 목표 FPS를 60이 아닌 값으로 바꾸고, `SMOOTHER_BENCH_MODES`로 측정할 출력 방식을 고릅니다. 예를 들면 `canvasVideo,lowLatency,compatibility`입니다. 각 측정은 보간 프레임 하나가 어디에 시간을 쓰는지도 기록합니다. GPU 제출 전 CPU 작업, GPU가 끝날 때까지의 대기, 타임스탬프 쿼리로 잰 GPU 시간, GPU가 보간에 쓰는 시간의 비율입니다. GPU 스트림은 대신 캡처와 렌더 하나씩의 GPU 시간을 기록합니다. `SMOOTHER_BENCH_HEADED=1`을 지정하면 헤드리스 대신 주 모니터에 전체 화면 창을 띄웁니다. 미디어 시계보다 늦은 정도와 함께, 페이지의 원래 영상이 그 시계보다 늦는 정도를 재서 그 차이를 출력이 더한 지연으로 기록합니다. 이 측정은 벤치마크용 프로브에서만 켜집니다.

```bash
node tests/ratechange.cjs <오디오 트랙이 있는 MP4 파일> <Chrome for Testing 실행 파일> [확장 프로그램 폴더]
```

재생 속도 테스트는 사이트의 길게 눌러 2배속 재생을 흉내 냅니다. 페이지가 `playbackRate`를 1에서 2로 바꿨다가 되돌리는 동작을 길게 누르기와 짧은 반복으로 실행합니다. 변경마다 세션을 다시 만들었는지, 원래 영상이 보인 시간, 화면 갱신 사이의 가장 긴 공백, 보간 프레임이 돌아온 시점을 기록합니다. 영상은 63초 이상이어야 하고, 2배속을 36초 동안 유지하는 `SMOOTHER_RATECHANGE_SCHEDULE=longhold`에는 95초 이상이 필요합니다. 다른 확장 프로그램 폴더(예: 이전 커밋을 `git archive`로 푼 폴더)를 지정하면 그 버전을 측정합니다. `SMOOTHER_BENCH_HEADED`와 `SMOOTHER_BENCH_MODES`는 벤치마크와 같으며 기본 출력 방식은 GPU 스트림입니다. `SMOOTHER_RATECHANGE_REPEAT`는 측정을 반복하고, `SMOOTHER_RATECHANGE_OUT`은 JSON을 파일로 저장하며, `SMOOTHER_RATECHANGE_RAW=1`은 프레임 기록을 더하고, `SMOOTHER_RATECHANGE_CONSOLE_CHECK=1`은 끝에 일부러 오류를 기록해 오류가 수집되는지 보여 줍니다.

배속 테스트의 `outputFps`는 브라우저의 합성 프레임 카운터를 사용합니다. `outputCallbackFps`는 초당 콜백 횟수입니다. GPU 스트림에서 `generatedWrittenFps`는 대기열이 받은 보간본, `generatedDrawnFps`는 캔버스에 그린 보간본을 셉니다. `generatedFps`는 보간본으로 추정한 콜백만 세므로 실제 표시율을 구하는 데 사용할 수 없습니다.

```bash
node tests/static-overlay.cjs <Chrome for Testing 실행 파일> [기준 git ref, 기본값 dev]
```

재생 제어나 자원 관리만 수정했다면 변경 전 커밋을 기준으로 지정하고 `SMOOTHER_OVERLAY_EXPECT_IDENTICAL=1`을 설정해 모든 보간 결과가 픽셀 단위로 같은지 확인할 수 있습니다.

정지 자막 테스트는 ffmpeg로 120fps 1080p 클립을 만듭니다. 움직이는 배경 위에 영상에 박힌 자막·로고·캡션을 얹은 클립, 자막 없이 배경만 움직이는 클립, 정지 배경 위로 물체가 지나가는 클립입니다. 4프레임마다 하나를 입력으로 써서 30fps 영상처럼 보간하고, 그 사이의 실제 프레임과 비교한 PSNR을 영역별로 기준 버전과 현재 작업 트리에 대해 보고합니다. 원본 두 장과 그 사이 세 장을 나란히 놓은 비교 이미지도 남깁니다. ffmpeg와 한국어 글꼴(Windows의 맑은 고딕, 또는 `SMOOTHER_OVERLAY_FONT`·`SMOOTHER_OVERLAY_FONT_THIN`)이 필요합니다. `SMOOTHER_OVERLAY_DIR`은 클립과 결과를 둘 폴더, `SMOOTHER_OVERLAY_BACKGROUND`는 프랙털 대신 쓸 배경 이미지, `SMOOTHER_OVERLAY_CRF`는 x264 품질(기본 20)입니다.

화면에 표시하는 문구는 `_locales`에 영어와 한국어로 들어 있습니다. 문구를 추가하거나 바꿀 때는 두 언어를 함께 고치세요.

</details>

## 사용법

- 처음에는 보간이 꺼져 있습니다. 팝업의 데이터 처리 안내를 읽고 전원 버튼을 누르세요. Chrome에서 모든 사이트 접근을 허용하면 웹페이지와 삽입 플레이어에서 재생 중인 영상을 찾아 보간합니다. 전원 버튼을 다시 누르면 영상 탐색과 보간을 멈춥니다.
- **Alt+Shift+V**를 누를 때마다 전체 보간이 켜지거나 꺼집니다. Mac에서는 **Option+Shift+V**입니다. 사이트별 예외와 통계 표시 설정은 그대로 유지됩니다. 사이트 접근 권한이 없으면 먼저 권한 안내 화면이 열립니다.
- 팝업의 **목표 FPS**에서 숫자를 누르면 바로 적용됩니다. **직접 입력**에서 1~240 사이의 소수도 지정할 수 있습니다. **자동 (2×)**을 누르면 기본값으로 돌아갑니다.
- 기본 목표는 원본 FPS의 두 배입니다. 화면 주사율이 원본 FPS와 같거나 낮아 프레임을 더 표시할 수 없으면 원본을 재생합니다. 배속 재생에서는 배속을 곱한 FPS로 판단합니다. YouTube나 Instagram에서 길게 눌러 2배속으로 재생하는 것처럼 재생 중에 배속이 바뀌어도 보간은 끊기지 않습니다. 빨라진 원본보다 많은 프레임을 화면에 표시할 수 없으면 같은 출력으로 원본 프레임을 보여 주다가 배속이 돌아오면 바로 보간을 이어 가고, 그 배속이 30초 넘게 이어지면 페이지의 원래 영상을 재생합니다. 팝업의 **목표 FPS**에서 값을 직접 정하면 주사율과 관계없이 그 값을 따릅니다.
- **재생 설정**에서 배수 맞춤을 켜면 고정 목표가 원본 FPS의 정수배와 아주 가까울 때만 조정합니다. 목표가 60 fps이고 원본이 29.97 fps라면 정확히 두 배인 59.94 fps에 맞춰 원본 프레임 사이마다 한 장씩 넣습니다. 원본이 24 fps라면 두 배인 48 fps와 세 배인 72 fps 모두 60 fps와 차이가 커서 60 fps를 유지합니다. 이 설정은 **자동(2×)**에 영향을 주지 않습니다.
- **목표 FPS**, 배수 맞춤, 보간 모델, 출력 방식, 보간 최대 해상도 옆의 ⓘ에 마우스를 올리면 설명이 나타납니다. 클릭하면 설명이 열린 채로 유지됩니다. 다시 클릭하거나 **Esc**를 누르면 닫힙니다.
- **재생 설정 → 출력 방식**에서 **GPU 스트림**과 **프레임 직접 출력**은 모두 인코딩을 생략해 지연을 줄입니다. 기본값인 GPU 스트림은 GPU 캔버스에 그린 영상을 스트림으로 재생해 프레임 복사를 줄입니다. GPU 스트림이 끊기면 개별 프레임을 동영상 트랙에 한 장씩 넣는 프레임 직접 출력을 시도해 보세요. 두 방식 중 선택한 방식을 시작할 수 없으면 **호환 출력**으로 전환하고 팝업에 이유를 표시합니다. 호환 출력은 영상을 인코딩하므로 지연이 늘 수 있습니다.
- 프레임이 화면에 제때 나가지 못하면 GPU가 바쁜 경우 먼저 움직임을 낮은 해상도로 추정하고, 그다음 원본 한 장당 만드는 프레임 수를 줄이며, 그래도 부족하면 원본을 재생합니다.
- 팝업의 **재생 정보**에서 원본 해상도를 확인할 수 있습니다. **재생 설정 → 보간 최대 해상도**에서 1080p를 선택하면 한 프레임당 2,073,600화소까지 보간할 수 있습니다. 1920×1080과 세로 영상 1080×1920은 기준에 포함되고, 2560×900 영상은 화소 수가 기준을 초과해 원본으로 재생합니다. 재생 중 화질이 바뀌면 기준을 다시 적용하며, 기본값은 **2160p**입니다. 4K를 초과하면 오류가 발생할 수 있으며, 팝업에 경고가 표시됩니다.
- 현재 탭에 보간 영상이 표시되면 도구 모음 아이콘에 실제 출력 FPS가 초록색 숫자로 나타납니다. 측정값은 정수로 반올림하며, 첫 측정 전에는 **…**가 표시됩니다. 아이콘에 마우스를 올리면 원본과 실제 출력 FPS를 비교하거나 보간이 적용되지 않는 이유를 확인할 수 있습니다.
- 회색 **OFF**는 전체 전원이 꺼진 상태이고, 파란색 **ON**은 재생을 기다리거나 보간을 준비하는 상태입니다. 원본 영상을 표시하거나 해당 사이트에서 보간을 끈 경우에는 **–**, 오류가 발생하면 **!**가 표시됩니다.
- 팝업의 **현재 탭**에서도 재생 상태와 FPS를 확인할 수 있습니다. **이 사이트에서 사용**을 끄면 원본 재생으로 돌아가고 해당 사이트의 영상 탐색도 멈춥니다.
- 팝업에서 **영상 위에 통계 표시**를 켜거나 **Ctrl+Shift+S**(Mac에서는 **Command+Shift+S**)를 누르면 전체 화면에서도 재생 통계를 볼 수 있습니다. 같은 단축키나 스위치로 닫을 수 있고, 패널에 닫기 버튼이 보이면 그 버튼으로도 닫을 수 있습니다.
- 팝업에는 브라우저에 실제로 지정된 두 단축키가 표시됩니다. 다른 확장 프로그램이 같은 키를 사용해 **단축키 미지정**으로 나오면 팝업 상단의 **단축키 설정**에서 다른 조합을 선택하세요.
- 팝업의 **사이트 관리**에서 도메인 옆의 **다시 켜기**를 누르거나, 목록 위의 **모두 다시 켜기**를 눌러 꺼 둔 모든 사이트에서 보간을 다시 허용할 수 있습니다.
- **실행 취소**를 누르면 마지막 **모두 다시 켜기**로 해제한 사이트가 제외 목록으로 돌아갑니다. 사이트 관리 화면을 다시 열어도 실행 취소할 수 있고, 그사이에 개별 설정한 사이트는 마지막 선택을 유지합니다.

## RIFE 설정

**RIFE 설정 → 자동 최적화**는 기본으로 켜져 있습니다. 보간을 켜면 별도 설정 없이 세 기능을 모두 사용해 시작하고 재생 성능에 맞춰 부하를 조절합니다. **목표 FPS → 자동 (2×)**은 보간 배수를 선택하는 별도 설정입니다.

두 측정 구간 연속으로 출력이 목표의 98%에 못 미치면 움직임 계산을 재사용하고, 그래도 부족하면 자막·로고 보호를 끕니다. 중간 프레임이 한 장이면 움직임 재사용은 건너뜁니다. 장면 전환 감지는 출력이 목표의 92%에 못 미치거나 원본 처리가 밀릴 때만 끕니다. 이때 목표는 화면 주사율을 넘지 않게 계산합니다. 약 12초 동안 안정적으로 재생되면 한 단계씩 복원합니다. 잠시 배속을 높였다가 되돌리면 그동안 낮춘 설정을 복원합니다. **Ctrl+Shift+S**로 통계창을 열면 현재 조정된 기능을 확인할 수 있습니다.

자동 최적화를 끄면 아래 세 기능을 직접 조절할 수 있습니다. 이전에 저장한 수동 설정과 자동 최적화를 끈 선택은 업데이트 후에도 유지됩니다. VFG에서 RIFE로 자동 전환할 때도 적용됩니다.

- **프레임마다 움직임 계산**을 켜면 보간할 시점마다 움직임을 따로 추정합니다. 끄면 원본 두 장의 중간 시점에서 한 번만 추정하고, 각 시점에 맞게 이동 거리와 혼합 비율을 조절합니다. GPU 부하가 줄지만 빠른 움직임이나 물체가 겹치는 부분이 왜곡될 수 있습니다.
- **자막·로고 보호**는 영상에 포함된 자막과 로고의 흔들림을 줄입니다. 끄면 이 영역을 찾는 연산과 관련 GPU 메모리 사용을 생략합니다.
- **장면 전환 감지**는 장면이 갑자기 바뀌면 다음 원본이 나올 때까지 이전 장면을 유지합니다. 끄면 서로 다른 장면이 섞일 수 있습니다.

GPU 스트림에서 원본의 3~5배로 보간하고 프레임마다 움직임을 계산할 때는 GPU 메모리가 허용하는 범위에서 여러 시점을 병렬로 처리합니다. 예를 들어 24fps 영상의 목표를 120fps로 맞추면 중간 시점 네 개를 함께 계산합니다. 이 영상을 2배속으로 재생하면 초당 원본 48장과 보간본 192장이 목표입니다. 실제 출력은 장치와 화면 주사율에 따라 달라집니다.

[RTX 5090에서 4K 24fps 영상을 2배속으로 재생한 결과](benchmarks/rtx5090-4k24-2x.json)에서 브라우저의 36초 구간 평균 출력은 기존 157.1fps, 병렬 처리 237.1~237.4fps, 움직임 재사용 238.2fps였습니다. 합성 영상과 헤드리스 Chromium으로 측정한 값입니다. 배속 테스트에서 수동 설정을 재현하려면 `SMOOTHER_RIFE_AUTO_OPTIMIZE=0`을 지정하세요. `SMOOTHER_RIFE_PER_FRAME_MOTION`, `SMOOTHER_RIFE_OVERLAY_PROTECTION`, `SMOOTHER_RIFE_SCENE_DETECTION` 중 하나를 `0`으로 설정해도 수동 모드로 전환되어 해당 기능이 꺼집니다.

[실제 YouTube 4K 24fps 재생 측정](benchmarks/rtx5090-youtube-4k24-2x.json)에서는 120fps 목표로 2배속을 14초간 유지했을 때 두 영상의 평균 출력이 세 기능을 모두 켠 수동 모드에서 221.2~223.2fps, 자동 최적화에서 231.3~232.6fps였습니다. 두 영상 모두 240fps를 계속 유지하지는 못했습니다. 별도의 36초 시험은 영상 시각 약 60초에 플레이어가 대기 상태가 되어 중단됐습니다.

재현하려면 `node tests/youtube-ratechange.cjs <Chrome for Testing 실행 파일> Ar62gUwmjz4 auto 14`를 실행하세요. 세 기능을 모두 켠 수동 설정은 `manual`, 움직임 재사용만 켠 설정은 `shared`입니다. 영상 ID는 `3xEed2FQxO4`도 사용할 수 있습니다. 재생 중 해상도가 바뀌거나 원본이 멈추면 측정을 중단합니다. `SMOOTHER_YOUTUBE_OUT`에 JSON 경로를 지정하면 구간별 기록을 저장합니다.

## VFG 모델 사용하기 (실험 기능)

VFG Small과 VFG High는 브라우저에서 WebGPU로 실행되며, 두 모델 모두 `shader-f16`과 `Float16Array` 지원이 필요합니다. 비공식 구현이므로 NVIDIA SDK와 결과가 다를 수 있습니다.

1. 팝업에서 **재생 설정 → VFG 모델 관리**를 엽니다. 확장 프로그램에는 RIFE 가중치만 포함되어 있습니다. VFG 파일은 사용 권한이 있는 경우에만 가져오세요.
2. 모델명 아래의 **파일 안내**를 펼쳐 파일명을 확인하세요. **가져오기**를 누르고 서로 짝이 맞는 파일 두 개를 한 번에 선택하세요.
   - **VFG Small**은 `vfg-small.bin`과 `vfg-small.json`을 사용합니다. Smoother는 두 파일의 SHA-256 해시가 [webgpu-vsr의 563dcb6 버전](https://github.com/wyanzhao/webgpu-vsr/blob/563dcb6593d49c1f13968091d3d5e85baece30ec/extension/src/weights/vfg_loader.ts)에서 사용한 `FGX_Small` 파일과 일치하는지 확인합니다.
   - **VFG High**는 해상도가 동일하게 고정된 EMA32 FP16 ONNX 그래프 두 개가 필요합니다. 각 파일에 가중치가 포함되어 있어야 합니다. 예를 들어 16:9 영상에는 `vfg_ema32_backbone_640x384_fp16.onnx`와 `vfg_ema32_flow_640x384_fp16.onnx`를 함께 사용할 수 있습니다. 파일명의 해상도는 여백을 포함한 움직임 추정 영역의 크기입니다. 가로와 세로 모두 32의 배수여야 합니다.
3. 팝업의 **재생 설정 → 보간 모델**에서 **VFG Small** 또는 **VFG High**를 선택합니다. 재생 중에 **재생 정보 → 사용 중인 모델**에서 실제로 어떤 모델이 작동하는지 확인할 수 있습니다.

압축해제된 확장 프로그램으로 설치한 경우에는 `manifest.json` 옆의 `local-models` 폴더에서 VFG 파일을 가져올 수도 있습니다. git은 이 폴더를 무시하고 `tools/package.sh`도 넣지 않으므로, 파일은 그 컴퓨터에만 남습니다. 폴더에 파일과 파일 이름을 적은 `models.json`을 두고 확장 프로그램을 새로고침하세요. Smoother는 목록에 있는 모델 중 아직 설치되지 않은 모델을 **가져오기**와 같은 검사를 거쳐 가져옵니다. 모델 관리 화면에서 삭제한 모델은 다음에 새로고침할 때 다시 들어옵니다. 다른 High 그래프로 바꾸려면 `models.json`을 고치고, 설치된 High 모델을 삭제한 뒤 새로고침하세요.

```json
{
  "vfg-small": ["vfg-small.bin", "vfg-small.json"],
  "vfg-high": ["vfg_ema32_backbone_640x384_fp16.onnx", "vfg_ema32_flow_640x384_fp16.onnx"]
}
```

선택한 모델이 없거나 영상이나 기기와 호환되지 않는 경우, 실행에 실패하거나 재생 속도를 따라가지 못하는 경우에는 RIFE로 다시 시도하고 팝업에 이유를 표시합니다. **VFG 모델 관리**에서 **교체**하거나 **삭제**하면 이 브라우저 프로필에 저장된 사본에만 적용됩니다. Smoother는 가져온 파일을 업로드하지 않습니다.

[RTX 5090 재생 측정 결과](benchmarks/rtx5090-vfg-playback.json)에서 1080p 29.97→59.94fps 영상의 평균 보간 시간은 Small 5.38ms, RIFE 6.74ms, High 23.96ms였습니다. High는 640×384 그래프로 측정했습니다. 960×544 그래프는 같은 영상에서 재생 속도를 따라가지 못해 RIFE로 전환됐습니다.

[SDK 비교 결과](benchmarks/rtx5090-vfg-sdk-parity.json)에서는 같은 프레임을 Smoother와 공식 NVIDIA SDK 1.3으로 보간했습니다. VFG High는 SDK의 High 모드와 평균 57.6dB로 일치했습니다. VFG Small은 Low 모드와 가장 가까웠지만(39.8dB), 그 차이가 SDK의 Medium 모드와 High 모드 사이의 차이(39.7dB)와 비슷해서 같은 모델이라고 확인되지는 않았습니다. Medium 모드에 해당하는 모델은 Smoother에 없습니다.

같은 GPU의 [GPU 스트림 측정](benchmarks/rtx5090-canvas-video.json)에서 RIFE로 29.97→59.94fps 영상을 재생하면 GPU 스트림은 페이지의 원래 영상보다 1080p에서 37ms, 4K에서 42ms 늦게 표시됐고, 호환 출력은 97ms와 270ms를 더했습니다.

## 지원 환경

- **macOS** — Apple M1 이상을 탑재한 Mac
- **Windows** — 외장 GPU를 탑재한 PC
- **Linux (실험적 지원)** — 외장 GPU를 탑재한 PC

보간에는 브라우저의 WebGPU 하드웨어 가속이 필요합니다. 실제 출력 FPS는 GPU 성능과 영상 해상도에 따라 달라집니다. HTTPS 페이지에서 SDR 영상을 보간하며, HDR 영상과 DRM으로 보호된 영상, 영상통화 같은 실시간 스트림은 원본으로 재생합니다.

[개인정보처리방침 원문](store/privacy.ko.html) · [MIT 라이선스](LICENSE) · [RIFE 모델과 WebGPU 구현의 출처 및 라이선스](engine/SOURCES.txt)
