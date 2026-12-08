# Smoother – 실시간 동영상 프레임 보간

Smoother는 Chrome과 Edge에서 동영상을 재생할 때 중간 프레임을 만들어 움직임을 부드럽게 합니다. 웹 동영상과 로컬 파일 모두 기기의 GPU에서 Practical-RIFE v4.25로 처리합니다.

**Chrome 웹 스토어 배포 예정**

<details>
<summary>개발자용 설치 방법</summary>

1. 이 저장소를 복제하거나 ZIP으로 내려받아 압축을 풉니다.
2. Chrome에서 `chrome://extensions`를 열고 **개발자 모드**를 켭니다. Edge에서는 `edge://extensions`를 엽니다.
3. **압축해제된 확장 프로그램을 로드**를 누르고 `manifest.json`이 있는 폴더를 선택합니다.
4. 이미 열려 있는 동영상 탭을 새로고침합니다.

</details>

## 사용법

- 웹 동영상을 재생하면 자동으로 보간을 시작합니다. 팝업에서 **자동 적용**을 끄면 원본 영상으로 돌아갑니다.
- 기본 목표는 원본 FPS의 두 배입니다. 팝업의 **목표 FPS**에서 원하는 값으로 바꿀 수 있습니다.
- PC에 저장된 영상은 팝업에서 **로컬 동영상 열기**를 눌러 재생합니다.

WebGPU를 지원하는 환경에서 SDR 영상을 보간합니다. HDR 영상과 DRM으로 보호된 영상은 원본으로 재생합니다.

[MIT 라이선스](LICENSE) · [RIFE 모델과 WebGPU 구현의 출처 및 라이선스](engine/SOURCES.txt)
