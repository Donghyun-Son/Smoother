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

재시작 테스트와 GPU 모델 테스트, 재생 벤치마크에는 `playwright-core`와 Chrome for Testing이 필요합니다. `RIFE_PLAYWRIGHT`에 `playwright-core` 경로를 지정하세요. 재시작 테스트는 임시 프로필에서 구버전의 스크립트 목록을 등록한 뒤 확장을 업데이트하고 복원된 탭의 응답을 확인합니다. 뒤로/앞으로 캐시 테스트는 효과를 켠 상태와 끈 상태에서 페이지를 떠났다가 돌아오고, 그동안 오류가 기록되지 않았는지 확인합니다. 자막 테스트는 캔버스 출력 위에 영상의 기본 자막 트랙을 표시하고, 그린 자막을 Chrome이 직접 그린 자막과 비교합니다. 벤치마크에는 15초가 넘는 MP4 파일을 사용합니다.

```bash
node tests/restart.cjs <Chrome for Testing 실행 파일>
node tests/webgpu-models.cjs <Chrome for Testing 실행 파일>
node tests/webgpu-vfg.cjs <Chrome for Testing 실행 파일> --vfg-small <bin 파일> <json 파일>
node tests/webgpu-vfg.cjs <Chrome for Testing 실행 파일> --vfg-high <backbone 파일> <flow 파일>
node tests/toolbar.cjs <60fps 미만 SDR MP4 파일> <Chrome for Testing 실행 파일>
node tests/bfcache.cjs <Chrome for Testing 실행 파일>
node tests/captions.cjs <Chrome for Testing 실행 파일>
```

```bash
node tests/benchmark.cjs <MP4 파일> <Chrome for Testing 실행 파일>
node tests/benchmark.cjs <MP4 파일> <Chrome for Testing 실행 파일> --vfg-small <bin 파일> <json 파일>
node tests/benchmark.cjs <MP4 파일> <Chrome for Testing 실행 파일> --vfg-high <backbone 파일> <flow 파일>
```

VFG 벤치마크는 임시 프로필에서 지정한 파일을 가져옵니다. RIFE로 전환되면 측정에 실패한 것으로 처리합니다.

`SMOOTHER_BENCH_TARGET`으로 목표 FPS를 60이 아닌 값으로 바꾸고, `SMOOTHER_BENCH_MODES`로 측정할 출력 방식을 고릅니다. 예를 들면 `compatibility,lowLatency,canvas`입니다. 각 측정은 보간 프레임 하나가 어디에 시간을 쓰는지도 기록합니다. GPU 제출 전 CPU 작업, GPU가 끝날 때까지의 대기, 타임스탬프 쿼리로 잰 GPU 시간, GPU가 보간에 쓰는 시간의 비율입니다. 캔버스는 대신 캡처와 렌더 하나씩의 GPU 시간을 기록합니다. `SMOOTHER_BENCH_HEADED=1`을 지정하면 헤드리스 대신 주 모니터에 전체 화면 창을 띄우고, 트레이스로 Chrome이 화면의 영상에 NVIDIA 초해상도와 RTX HDR을 켜는 횟수를 셉니다. 미디어 시계보다 늦은 정도와 함께, 페이지의 원래 영상이 그 시계보다 늦는 정도를 재서 그 차이를 출력이 더한 지연으로 기록합니다. 이 측정은 벤치마크용 프로브에서만 켜집니다.

화면에 표시하는 문구는 `_locales`에 영어와 한국어로 들어 있습니다. 문구를 추가하거나 바꿀 때는 두 언어를 함께 고치세요.

</details>

## 사용법

- 처음에는 보간이 꺼져 있습니다. 팝업의 데이터 처리 안내를 읽고 전원 버튼을 누르세요. Chrome에서 모든 사이트 접근을 허용하면 웹페이지와 삽입 플레이어에서 재생 중인 영상을 찾아 보간합니다. 전원 버튼을 다시 누르면 영상 탐색과 보간을 멈춥니다.
- 기본 목표는 원본 FPS의 두 배입니다. 화면 주사율이 원본 FPS와 같거나 낮아 프레임을 더 표시할 수 없으면 원본을 재생합니다. 배속 재생에서는 배속을 곱한 FPS로 판단합니다. 팝업의 **목표 FPS**에서 값을 직접 정하면 주사율과 관계없이 그 값을 따릅니다.
- **재생 설정 → 출력 방식**의 기본값은 **캔버스**입니다. 영상 프레임을 GPU에 한 번만 그리고, 원본과 중간 프레임을 영상 위의 WebGPU 캔버스에 표시합니다. 중간 프레임은 표시되는 크기로, 표시 직전에 만듭니다. **저지연 출력**과 **호환 출력**은 보간 영상을 별도의 영상 요소로 재생하며, 호환 출력은 영상을 인코딩하므로 50~220ms 정도 더 늦습니다. 캔버스를 쓸 수 없으면 호환 출력으로 재생하고 팝업에 이유를 표시합니다. 브라우저가 그리는 영상 자막은 캔버스 위에도 표시됩니다.
- 그래픽 드라이버는 캔버스를 영상으로 보지 않으므로 NVIDIA RTX Video Super Resolution과 RTX Video HDR이 적용되지 않습니다. **캔버스를 영상으로 (실험)**은 같은 프레임을 원본 크기로 만들어 `captureStream()`으로 영상 요소에서 재생하며, 인코딩은 하지 않습니다. 그러면 Chrome이 페이지의 원래 영상처럼 두 기능을 켭니다. 측정에서는 캔버스보다 0~20ms 늦었습니다.
- 프레임이 화면에 제때 나가지 못하면 GPU가 바쁜 경우 먼저 움직임을 낮은 해상도로 추정하고, 그다음 원본 한 장당 만드는 프레임 수를 줄이며, 그래도 부족하면 원본을 재생합니다.
- 팝업의 **재생 정보**에서 원본 해상도를 확인할 수 있습니다. **재생 설정 → 보간 최대 해상도**에서 1080p를 선택하면 한 프레임당 2,073,600화소까지 보간할 수 있습니다. 1920×1080과 세로 영상 1080×1920은 기준에 포함되고, 2560×900 영상은 화소 수가 기준을 초과해 원본으로 재생합니다. 재생 중 화질이 바뀌면 기준을 다시 적용하며, 기본값은 **2160p**입니다. 4K를 초과하면 오류가 발생할 수 있으며, 팝업에 경고가 표시됩니다.
- 현재 탭에 보간 영상이 표시되면 도구 모음 아이콘에 실제 출력 FPS가 초록색 숫자로 나타납니다. 측정값은 정수로 반올림하며, 첫 측정 전에는 **…**가 표시됩니다. 아이콘에 마우스를 올리면 원본과 실제 출력 FPS를 비교하거나 보간이 적용되지 않는 이유를 확인할 수 있습니다.
- 회색 **OFF**는 전체 전원이 꺼진 상태이고, 파란색 **ON**은 재생을 기다리거나 보간을 준비하는 상태입니다. 원본 영상을 표시하거나 해당 사이트에서 보간을 끈 경우에는 **–**, 오류가 발생하면 **!**가 표시됩니다.
- 팝업의 **현재 탭**에서도 재생 상태와 FPS를 확인할 수 있습니다. **이 사이트에서 사용**을 끄면 원본 재생으로 돌아가고 해당 사이트의 영상 탐색도 멈춥니다.
- 팝업의 **사이트 관리**에서 도메인 옆의 **다시 켜기**를 누르거나, 목록 위의 **모두 다시 켜기**를 눌러 꺼 둔 모든 사이트에서 보간을 다시 허용할 수 있습니다.
- **실행 취소**를 누르면 마지막 **모두 다시 켜기**로 해제한 사이트가 제외 목록으로 돌아갑니다. 사이트 관리 화면을 다시 열어도 실행 취소할 수 있고, 그사이에 개별 설정한 사이트는 마지막 선택을 유지합니다.

## VFG 모델 사용하기 (실험 기능)

VFG Small과 VFG High는 브라우저에서 WebGPU로 실행되며, 두 모델 모두 `shader-f16`과 `Float16Array` 지원이 필요합니다. 비공식 구현이므로 NVIDIA SDK와 결과가 다를 수 있습니다.

1. 팝업에서 **재생 설정 → VFG 모델 관리**를 엽니다. 확장 프로그램에는 RIFE 가중치만 포함되어 있습니다. VFG 파일은 사용 권한이 있는 경우에만 가져오세요.
2. 원하는 모델 옆에서 **가져오기**를 누르고 서로 짝이 맞는 파일 두 개를 한 번에 선택하세요.
   - **VFG Small**은 `vfg-small.bin`과 `vfg-small.json`을 사용합니다. Smoother는 두 파일의 SHA-256 해시가 [webgpu-vsr의 563dcb6 버전](https://github.com/wyanzhao/webgpu-vsr/blob/563dcb6593d49c1f13968091d3d5e85baece30ec/extension/src/weights/vfg_loader.ts)에서 사용한 `FGX_Small` 파일과 일치하는지 확인합니다.
   - **VFG High**는 해상도가 동일하게 고정된 EMA32 FP16 ONNX 그래프 두 개가 필요합니다. 각 파일에 가중치가 포함되어 있어야 합니다. 예를 들어 16:9 영상에는 `vfg_ema32_backbone_640x384_fp16.onnx`와 `vfg_ema32_flow_640x384_fp16.onnx`를 함께 사용할 수 있습니다. 파일명의 해상도는 여백을 포함한 움직임 추정 영역의 크기입니다. 가로와 세로 모두 32의 배수여야 합니다.
3. 팝업의 **재생 설정 → 보간 모델**에서 **VFG Small** 또는 **VFG High**를 선택합니다. 재생 중에 **재생 정보 → 사용 중인 모델**에서 실제로 어떤 모델이 작동하는지 확인할 수 있습니다.

선택한 모델이 없거나 영상이나 기기와 호환되지 않는 경우, 실행에 실패하거나 재생 속도를 따라가지 못하는 경우에는 RIFE로 다시 시도하고 팝업에 이유를 표시합니다. **VFG 모델 관리**에서 **교체**하거나 **삭제**하면 이 브라우저 프로필에 저장된 사본에만 적용됩니다. Smoother는 가져온 파일을 업로드하지 않습니다.

[RTX 5090 재생 측정 결과](benchmarks/rtx5090-vfg-playback.json)에서 1080p 29.97→59.94fps 영상의 평균 보간 시간은 Small 5.38ms, RIFE 6.74ms, High 23.96ms였습니다. High는 640×384 그래프로 측정했습니다. 960×544 그래프는 같은 영상에서 재생 속도를 따라가지 못해 RIFE로 전환됐습니다.

같은 GPU의 [캔버스 출력 측정](benchmarks/rtx5090-gpu-pipeline.json)에서 29.97→59.94fps 영상은 페이지의 원래 영상보다 RIFE 1080p·4K에서 50~51ms, Small에서 55ms, High에서 65ms 늦게 표시됐습니다. 이전 기본값인 호환 출력은 1080p에서 100~120ms, 4K나 High에서 약 270ms를 더했습니다.

## 지원 환경

- **macOS** — Apple M1 이상을 탑재한 Mac
- **Windows** — 외장 GPU를 탑재한 PC
- **Linux (실험적 지원)** — 외장 GPU를 탑재한 PC

보간에는 브라우저의 WebGPU 하드웨어 가속이 필요합니다. 실제 출력 FPS는 GPU 성능과 영상 해상도에 따라 달라집니다. HTTPS 페이지에서 SDR 영상을 보간하며, HDR 영상과 DRM으로 보호된 영상, 영상통화 같은 실시간 스트림은 원본으로 재생합니다.

[개인정보처리방침 원문](store/privacy.ko.html) · [MIT 라이선스](LICENSE) · [RIFE 모델과 WebGPU 구현의 출처 및 라이선스](engine/SOURCES.txt)
