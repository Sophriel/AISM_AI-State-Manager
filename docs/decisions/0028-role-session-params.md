# 0028. 역할별 세션 파라미터 (autocompact 창 · effort)

- 상태: 확정
- 날짜: 2026-12-08
- 출처: 261208-role-session-params plan-v2

## 맥락

autocompact 컨텍스트 길이(`CLAUDE_CODE_AUTO_COMPACT_WINDOW`)와 effort 레벨(`CLAUDE_CODE_EFFORT_LEVEL`)을 엔드포인트 환경변수 묶음(`aism.config.json`의 `endpoints.*`)으로만 지정할 수 있었다. 역할(PLANNER / VERIFIER / CODER)마다 다른 값을 주고는 했다 — 예: CODER에는 더 큰 컨텍스트 창·높은 effort, PLANNER는 기본값.

## 결정

- `roles.<role>`에 선택 필드 `autoCompactWindow?: number`(정수, 10000~1000000)·`effort?: "low"|"medium"|"high"|"xhigh"|"max"`를 추가한다. 필드가 없으면 "지정 안 함" — 엔드포인트 묶음/Claude Code 기본값을 따른다.
- 런처는 이를 **env로** 전달한다. env.bat 순서: `MANAGED_ENV` 비움 → 엔드포인트 묶음 `set` → **역할 값 `set`** → AISM 변수 → `cd`. cmd `set`은 마지막 값이 유효하므로 **우선순위는 역할 > 엔드포인트 묶음 > 미지정**이다.
- 설정 창(SettingsDialog)에서 역할별로 지정한다 — 빈칸·"기본" = 지정 안 함(저장 시 키 삭제). `GET/POST /api/settings`가 `roles`를 다룬다. 새로 띄우는 세션부터 반영된다.
- **`--effort` 인자 기각 이유**: env `CLAUDE_CODE_EFFORT_LEVEL`이 `--effort` 인자보다 우선한다. 엔드포인트 묶음에 그 env가 있으면 args의 역할 값이 무시된다. env로 넘기면 엔드포인트 묶음과 같은 경로(env.bat)로 다루고 우선순위가 명확하다.

## 결과

- 설정 창에서 역할마다 autocompact 창·effort를 지정·저장할 수 있고, `aism.config.json`의 `roles.<role>`에 남는다. 새로 띄우는 세션(`--resume` 포함)부터 env.bat에 반영된다.
- 역할 값이 엔드포인트 묶음 값을 덮어쓴다.

## 검토한 대안

- **effort를 `--effort` 인자로 전달(args.txt)**: 기각 — env가 인자보다 우선해 엔드포인트 묶음 env가 있으면 역할 값이 무시된다.

## 장기

- `CLAUDE_CODE_EFFORT_LEVEL`은 `MANAGED_ENV`에 포함(세션 시작 전 비움) — 부모 셸에서 상속된 값이 새지 않는다.
- 모델(`ANTHROPIC_MODEL`) 등 다른 파라미터의 역할별 설정은 범위 밖이다.