# 0027. 역할별 자동/수동 진행(수동 넘김) + 설정 화면(Stop 훅 최대 대기)

- 상태: 확정
- 날짜: 2026-11-27
- 출처: 261127-manual-handoff-settings plan-v3 (D1~D3)

## 맥락

기존 워크플로우는 모든 역할이 Stop하면 상태 머신(`evaluate`)이 판정한 넘김 동작(launch·block·resume-launch)을 즉시 실행한다. 사용자가 중간에 개입해 "여기까지 보고 다음 단계는 내가 확인한 뒤 넘기겠다"는 흐름을 만들 수 없었다. 또한 Stop 훅 최대 대기 시간(`hookTimeoutSec`)은 `aism.config.json`을 직접 편집해야만 바뀌어, UI에서 조정할 방법이 없었다.

## 결정

**G1 — 역할별 자동/수동 진행 (수동 넘김)**

- `Task.modes?: Partial<Record<Role, "auto" | "manual">>` — 역할별 진행 방식. 없으면 `auto`(D3).
- `auto`(기본): 지금과 동일 — Stop 시 평가 결과를 즉시 적용.
- `manual`: 그 역할 세션이 Stop하면 **다른 역할에게 넘기는 동작**(새 창 launch, 파킹 중인 상대에 block 전달, resume-launch)은 즉시 실행하지 않고 `Task.held`에 보류한다. 발신 세션에는 항상 `allow`를 주어 창이 사용자 입력 대기 상태로 멈춘다. UI에 `다음으로 진행` 버튼이 뜨고, 사용자가 누르면(`proceed`) 보류한 동작을 정규화 후 적용한다.
- `Task.held?: { from: Role; actions: Action[]; at: string } | null` — 보류한 넘김 묶음(작업당 최대 1묶음). 새 보류가 생기면 이전 것을 교체한다.
- **진행(`proceed`) 정규화** — 보류 중 대상 세션 상태가 바뀌었을 수 있어 적용 전 `deliver`(ADR 0026)와 같은 규칙으로 정규화: `parked`→그대로 block, `idle`·비PLANNER→`resume-launch`, `idle`·detached의 PLANNER 또는 `detached`·`working`·`unbound`→`undeliverable`. `launch` 대상에 이미 working 세션이 있으면 창 중복 방지를 위해 `undeliverable`로 바꾼다.
- **표시** — `held`가 있는 동안 발신 역할 배지는 `your-turn`(사용자 차례), TaskCard의 Status는 **`NEEDS_DECISION`으로 표시**한다. 단 **서버는 plan 파일의 `Status` 줄을 쓰지 않고 표시만 바꾼다** — plan 파일은 역할 세션 소유이고(ADR 0002·파일 계약), 서버는 파일을 쓰지 않는다. 상태 뷰에 `displayStatus: "NEEDS_DECISION" | null`을 추가하고 UI가 `displayStatus ?? snapshot.status`로 렌더한다.
- **API** — `POST /api/tasks/mode` `{task, role, mode}`(auto 전환 시 그 역할 `held`가 있으면 즉시 진행), `POST /api/tasks/proceed` `{task}`(held 없으면 409).
- **held 정리** — 대상 역할을 다시/이어서 띄우기(`relaunch`)하면 그 역할 대상 held 동작을 제거(사용자가 직접 진행한 것으로 간주). 작업 종료(`closeTask`) 시 `held` 폐기.

**G2 — 설정 화면 (Stop 훅 최대 대기)**

- UI에 `설정` 버튼(시작 화면 헤더·작업 화면 controls) + 모달. 필드: `Stop 훅 최대 대기(분)` — 정수, 범위 10~120 (D2).
- `GET /api/settings` → `{ hookWaitMin }`, `POST /api/settings` `{hookWaitMin}` → `updateConfigFile`로 `hookTimeoutSec = 분×60`, `parkLimitSec = hookTimeoutSec − 300` 저장(D2). 성공 시 메모리 `config` 갱신 + `Sessions.setParkLimit`.
- **반영 범위** — 새로 띄우는 세션부터 `settings.json` 훅 timeout이 바뀐다. 이미 열린 창은 옛 timeout을 유지하므로, 세션 정보에 실행 시 `hookTimeoutSec`를 기록하고 파킹 타이머는 `min(현재 parkLimitSec, 그 세션 hookTimeoutSec − 300)`로 잡는다(여유 300초).

## 결과

- 수동 모드로 둔 역할은 Stop하면 멈추고, 사용자가 `다음으로 진행`을 눌러야 다음 역할로 넘어간다. 그 동안 해당 역할 배지는 사용자 차례, TaskCard Status는 NEEDS_DECISION으로 보인다(plan 파일은 그대로).
- 설정 화면에서 Stop 훅 최대 대기(분)를 바꾸면 `aism.config.json`에 저장되고, 새로 띄우는 세션부터 적용된다.

## 검토한 대안

plan-v3 D1~D3에서 고른 선택지는 모두 **A**였다.

- **D1 — 수동 역할의 Stop 처리**: A(allow로 멈추고 `다음으로 진행`으로 넘김) 선택. 대안: 세션별 Stop을 전부 allow하고 사용자가 창에 직접 입력(=undelivered로 처리) — 버튼 한 번으로 넘기는 요구와 다름. 기각.
- **D2 — 설정 값 표현**: A(분 단위 하나, `parkLimitSec = hookTimeoutSec − 300`, 범위 10~120) 선택.
- **D3 — 모드 기본값**: A(작업마다 자동) 선택. 대안: 전역 설정(config)으로 — 기존 모델 선택이 작업 단위이고 요청이 "모델 선택 옆"이므로 작업 단위로. 기각.

## 장기

- 서버는 plan 파일 `Status`를 쓰지 않는다(ADR 0002·파일 계약). NEEDS_DECISION은 표시 전용(`displayStatus`)이다.
- `held`는 store에 저장되므로 서버 재시작 후에도 유지된다. 단 파킹은 사라지므로 `proceed` 정규화가 `resume-launch`/`undeliverable`로 바꾼다.
