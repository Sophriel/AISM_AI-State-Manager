# 0029. 역할별 권한은 roles/settings/<role>.json에서 관리한다

- 상태: 확정
- 날짜: 2026-12-12
- 대체: 0010의 결정 2 중 "`settings.json`의 `permissions` 키는 두지 않는다" (권한 모드 `--permission-mode` 전달은 유지)

## 맥락

로컬 엔드포인트(llama-server)를 쓰는 역할은 `auto`를 쓸 수 없다. 분류기 요청이 `ANTHROPIC_BASE_URL`로 가서 로컬 모델이 판정하게 되고, 쓸 수 있는 답이 나오지 않아 모든 쓰기 작업이 막힌다. 그래서 `acceptEdits`를 쓰는데, Bash 명령마다 권한 확인이 떠서 작업이 자주 끊긴다. 명령 종류가 다양해 하나씩 허용하는 방식으로는 줄지 않는다.

또 권한 관련 값이 흩어져 있었다 — 권한 모드는 `aism.config.json`의 `roles.<role>.permissionMode`, 보호 경로는 args의 `--disallowedTools`, allow/deny 규칙은 둘 곳이 없었다.

## 결정

1. **역할별 권한 파일** `roles/settings/<role>.json`을 둔다. 형식은 Claude Code settings 그대로다 (`permissions.allow/ask/deny`, 필요하면 `hooks`·`env` 등). 파일이 없으면 빈 설정으로 본다.
2. **런처가 세션 `settings.json`을 이 파일로부터 만든다.** 파일 내용을 바탕으로
   - PLANNER·VERIFIER에는 프로젝트 `protectedPaths`를 `permissions.deny`에 `Edit(<p>)`로 덧붙인다 (CODER 제외, 기존 규칙 유지).
   - AISM Stop 훅을 `hooks.Stop` 끝에 덧붙인다.
   - 파일의 기존 규칙·훅은 덮어쓰지 않는다.
3. **args에서 `--disallowedTools`를 뺀다.** 권한 규칙은 모두 settings.json으로 간다.
4. **권한 모드는 계속 `--permission-mode`로 전달한다** (0010). 문서상 `auto`·`bypassPermissions`는 일부 설정 파일에서 무시될 수 있어 CLI 플래그가 확실하다.
5. JSON 파싱 실패·객체가 아님은 세션 실행 시 파일 경로를 담은 오류로 알린다.

## 초기 내용

- PLANNER·VERIFIER: 플랜 폴더 쓰기 `Edit(.claude/plans/**)`·`Write(.claude/plans/**)` + 읽기 전용 Bash(`cd`, `git grep/ls-files/check-ignore/status/diff/log/show/rev-parse`, `ls`, `grep`, `rg`, `cat`, `head`, `tail`, `wc`, `echo`, `sed -n`) 허용. `git -C *`·`find`는 넣지 않는다 — 전자는 모든 git 하위 명령을, 후자는 `-delete`·`-exec`를 통과시킨다. 대신 `roles/_workflow.md`의 "Shell commands" 절이 프로젝트 루트에서 상대 경로로, 명령 하나씩 실행하도록 지시한다. 근거: 261212 세션 로그에서 PLANNER의 플랜 파일 `Write`가 auto 분류기에 막혔고, 두 역할이 주로 쓴 명령이 이것들이었다.
- CODER: 프로젝트 내 파일 `Read(./**)`·`Edit(./**)`·`Write(./**)`(세션 작업 디렉터리 = 프로젝트 루트 기준) + `Bash`·`PowerShell`·`WebFetch`·`WebSearch` 통째 허용 + 파괴적 명령(`rm -rf`, `git push`, `git reset --hard`, `git clean` 등) deny.

## 주의

- Bash 인자 패턴 deny는 명령 문자열 매칭이라 완전한 경계가 아니다. 1차 방어는 역할 규약과 작업 전 커밋이다.
- 보호 경로 `Edit(...)` deny는 Bash로 쓰는 것을 막지 못한다 (0008과 같음). VERIFIER에 `Bash`를 통째 허용하면 보호 경로가 사실상 무력해진다.
- 규칙 변경은 새로 띄우는 세션부터 반영된다.

## 알려진 한계

- `.claude/` 아래 쓰기(기본 `plansDir`인 `.claude/plans/` 포함)는 Claude Code 보호 경로라 allow 규칙으로 자동 승인되지 않는다 (bypassPermissions 제외). `Edit/Write(.claude/plans/**)` 규칙은 효과가 없을 수 있다. 대응(plansDir 이전 등)은 미정.
