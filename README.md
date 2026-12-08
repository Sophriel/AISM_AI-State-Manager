# AI State Manager

역할이 고정된 Claude Code 세션(PLANNER / VERIFIER / CODER)이 정해진 파일로 결과를 남기면, 서버가 다음 세션에 파일과 작업을 전달해 주는 로컬 오케스트레이터.

**목적**: 프로젝트 내에서 새로운 작업을 계획하고, 계획한 작업을 검증부터 구현까지 자동화.

## 설치

Windows + Node.js 22+, Edge(UI), Windows PowerShell 5.1(토스트 알림) 필요.

```bat
npm install
copy aism.config.example.json aism.config.json
npm run build
```

로컬 LLM을 사용하려면 `aism.config.json`의 `endpoints.local`을 사용할 로컬 LLM 서버로 수정.

## 실행

```bat
scripts\start_server.bat    # 서버 하나 (127.0.0.1:4400)
scripts\open_ui.bat         # UI 창 — 원하는 만큼 여러 개
```

**창 하나 = 작업 하나**. UI는 AISM 전용 Edge 프로필(`state/edge-profile`)을 써서 브라우저 알림 권한은 처음 한 번 다시 허용 필요.

## 사용 방법

프로젝트를 고르고 **새 작업** → 계획·검증·구현 자동 진행 → 테스트 후 커밋.

<details>
<summary>단계별 설명 보기</summary>

1. UI에서 프로젝트를 고르고(처음이면 **프로젝트 추가**로 등록) **새 작업** 클릭 — 작업 화면이 열림. PLANNER 모델을 고른 뒤 **PLANNER 세션 시작**을 누르면 PLANNER 세션이 새 터미널 창에 뜸.

   ![프로젝트 선택](docs/screenshots/1.png)

   - **1-1. 기존 폴더로 시작**: 프로젝트의 `.claude/plans` 폴더에서 `plan-v1.md`가 있는 작업 폴더 목록을 불러옴(다른 작업이 쓰는 폴더는 제외). 기존 폴더로 시작해도 PLANNER 창은 **PLANNER 세션 시작**을 눌러야 뜸.

     ![기존 폴더로 시작](docs/screenshots/1-1.png)

2. PLANNER 창에서 작업을 설명하면 PLANNER가 계획 작성. 결정이 필요하면 사용자를 호출함.

   ![새 작업 화면과 PLANNER 터미널](docs/screenshots/2.png)

3. VERIFIER가 계획 검증. REVISE면 PLANNER가 계획을 고쳐 다시 검증(5판째부터는 REVISE마다 사용자 중간 검토).

   ![VERIFIER 계획 검증](docs/screenshots/3.png)

4. 검증을 통과하면 PLANNER가 TODO 작성, CODER가 착수 전 검토. REVISE면 PLANNER가 TODO 수정.

   ![CODER 착수 전 검토](docs/screenshots/4.png)

5. 검토를 통과하면 사용자가 구현 지시, CODER가 구현. 막히면(BLOCKED) PLANNER로 돌아감.

   ![구현 지시 대기](docs/screenshots/5.png)

6. 구현이 끝나면 PLANNER가 결과를 검토하고 CODER가 커밋 계획 작성, Windows 토스트로 알림.
7. 사용자가 테스트 후 커밋 허가하면 CODER가 커밋(push는 직접). 테스트 피드백이 있으면 PLANNER가 Note로 정리해 다음 버전 계획으로 이어감.
8. UI의 **작업 종료**로 작업 마무리.

</details>

<details>
<summary>워크플로우 전체 보기</summary>

![AISM 워크플로우](docs/screenshots/flowchart.drawio.png)

</details>

### 옵션

- **프로젝트 제외**로 목록에서 뺄 수 있음(폴더·파일은 유지).
- **설정 → Stop 훅 최대 대기(분)**: 멈춘 세션이 다음 지시를 기다리는 최대 시간(10~120분). 넘기면 대기를 풀고, 이후 지시는 새 창에서 이어서 띄움. 새로 띄우는 세션부터 적용.
- `roleOverlay`(역할 오버레이 파일)에는 AISM으로 띄운 세션에만 필요한 지시(예: 역할별 쓰기 범위)를 넣음. 프로젝트 일반 규칙·지식은 대상 레포의 CLAUDE.md에 둠 — AISM 세션도 CLAUDE.md를 그대로 읽음.

### 역할별 모델 선택

작업 화면에서 역할마다 모델(엔드포인트) 선택 가능. 선택은 그 작업에만 적용되고, 그 역할을 다음에 띄울 때(다시·이어서 띄우기 모두) 고른 모델로 뜸. 긴 클라우드 대화를 로컬 모델로 이어서 띄우면 로컬 컨텍스트를 넘을 수 있어 다시 띄우기 권장.

### 병렬 작업

여러 작업 동시 진행 가능. 두 가지 순서를 지킴.

- **로컬 모델 대기열**: 로컬 모델을 다른 세션이 쓰는 중이면 그 모델로 가는 작업은 대기열에 들어가고, 사용이 끝나면 차례로 처리됨.
- **프로젝트별 코딩 잠금**: 같은 프로젝트에서 구현 지시를 받는 CODER는 한 번에 한 작업만. 다른 작업이 잠금을 갖고 있으면 그 작업의 CODER는 대기. 해제 시점은 git 프로젝트면 UI의 **커밋 완료** 버튼, git 아닌 프로젝트면 CODER DONE, 공통으로 작업 종료.

### 한계

- 로컬 세션에 직접 입력한 사용은 대기열이 모름(그 세션의 다음 Stop에서야 해제됨).
- 재시작 뒤 CODER를 다시 띄우지 않고 창에서 이어 가면 구현을 직접 지시해야 함.

## 개발

`npm run dev`(서버+웹 HMR 동시 실행) 후 Vite 주소를 직접 엶.

## 문서

| 문서 | 내용 |
|---|---|
| [docs/VISION.md](docs/VISION.md) | 왜 만드는지, 무엇을 만들고 무엇을 안 만드는지 |
| [docs/FEATURES.md](docs/FEATURES.md) | 기능 목록 (우선순위 포함) |
| [docs/decisions/](docs/decisions/) | 결정 기록 (ADR) |
| [docs/prior-art.md](docs/prior-art.md) | 검토한 기존 도구와 차이점 |
