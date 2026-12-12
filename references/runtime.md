# 상태와 실행 명령

`node SKILL/scripts/fusion-state.mjs ACTION REPO_ROOT [INPUT.json|-]`. JSON 파일이나 stdin(`-`)을 받는다. `--executor NAME`은 init에서만 받는다.

| 동작 / 상태 | 입력 / 결과 |
|---|---|
| init | (프로젝트가 있으면 승인된 상태 + 현재 마일스톤의 계획된 작업 ID만, 팀 설정 고정) brief(+task_kind, difficulty), 선택 executor 또는 auto → PLAN, 기준 스냅샷, 고정된 설정, 배치 결과(`routing`) |
| begin (PLAN) | 기본 일꾼에게 lease와 dispatch |
| begin (REDO) | 같은 일꾼·같은 세션. `lead_feedback` 필수 |
| begin (ALTERNATIVE_REQUIRED) | `executor` 생략 시 배치 순서상 다음 일꾼, 지정 시 그 일꾼. `lead_feedback` 필수. 기존 세션이 있으면 재개 |
| begin (TAKEOVER_REQUIRED) | `takeover_reason` 필수. `executor`(지시형 후보 일꾼)와 수정 목록 `lead_feedback`을 주면 그 일꾼이 리드 테이크오버 예산으로 한 라운드를 돈다(지시형 테이크오버). `executor`를 빼면 리드가 lease를 받음 |
| finish | token, quiescent:true, 선택 result(생략하면 브리지의 result-N.json) → REVIEW 또는 RECOVERY_REQUIRED. 브리지가 남긴 세션 ID를 묶음 |
| review | 판정/근거/증거 → 다음 단계. `{"adopt":true}`면 보류된 위임 판정 채택. `lead-gated-adaptive`에서는 이 액션으로 VERIFY에 가지 않는다 |
| lead-decision | `LEAD_DECISION_REQUIRED`에서 `APPROVE\|REDO\|REDO_SAME_OWNER\|REASSIGN_TO_SONNET\|REASSIGN_OTHER\|ESCALATE\|BLOCK`, rationale, baseline_digest, contract_change. `APPROVE`는 VERIFY까지이고 CLOSE는 verify가 남긴다 |
| policy-approve | `LEAD_DECISION_REQUIRED`에서 init 때 받은 위임(`delegation`)이 있는 STANDARD 작업만. 컨트롤러가 조건을 전부 확인하면 `delegated-policy`로 승인하고 VERIFY로 간다. 부족하면 `POLICY_NOT_ELIGIBLE`과 이유만 돌려주고 상태를 바꾸지 않는다. 입력 없음. [universal-supervisor.md](universal-supervisor.md#위임-승인-재량권) |
| auto-recover | `EXECUTING`에서 재량권이 있는 작업만. 입력 `{error}`. 결과 없이 실패한 일시 장애를 컨트롤러 증거(종료 증명, 트리 불변)로 복구해 REDO로 보낸다. 작업당 2번. 조건이 안 맞으면 `AUTO_RECOVER_REFUSED`와 이유 |
| auto-substitute-review | `LEAD_DECISION_REQUIRED`에서 재량권이 있는 작업만. 못 끝낸 리뷰어 자리를 다른 회사의 설치된 리뷰어로 채우는 `delegate-review`를 연다. 못 고르면 `AUTO_SUBSTITUTE_REFUSED`와 이유 |
| design | PLAN에서 첫 라운드 전에만. 리드 설계 패킷 `{approach, edge_cases:[{id:"E1", case, expected, ac?}], checks?}`(엣지 케이스 1~30개). 컨트롤러가 `design.json`으로 고정하고 모든 구현 brief(`brief.design`)와 상담·리뷰 맥락(`context.design`)에 싣는다. 첫 begin 전에는 다시 불러 바꿀 수 있다. 난이도 medium·high 작업은 `next`가 begin보다 먼저 권한다. [delegation-protocol.md](delegation-protocol.md#리드-설계-패킷-design) |
| decide | decision → 같은 일꾼 REDO(예산 내) |
| verify | acceptance_satisfied:true, 실제 통과 테스트 → CLOSE. brief에 `acceptance_commands`가 있으면 컨트롤러가 직접 돌린 결과가 증거이고 `tests`는 선택이다(finish 직후 실행이 통과했고 트리가 그대로면 재사용). 무시된 파일이 바뀌어 실행을 건너뛰었으면 확인 후 `acceptance_trust_ignored:true`. 여기서 실패하면 REDO로 되돌린다. 최초 기준선과 비교해 허용 범위 밖 변경이 남아 있으면 거절한다. 알고 받아들일 때만 `allow_out_of_scope: [{path, reason}]`. brief에 `regression_tests`가 있으면 회귀 검사를 통과해야 닫는다(아래 regression) |
| regression | REVIEW·VERIFY. brief의 `regression_tests`로 바뀐 파일에 닿는 기존 시험을 컨트롤러가 돌린다. 오토파일럿은 수용 테스트를 처음 통과한 라운드, 앞선 검사가 통과하지 못한 뒤의 라운드, 테이크오버 라운드에서 위임 리뷰보다 먼저 부르고(REVIEW에서 돌리지 못하면 멈추지 않고 리뷰로 간다), VERIFY에 닿으면 리드를 부르기 전에 부른다. 이 라운드·트리의 통과 기록이 있으면 verify는 다시 돌리지 않는다. 회귀가 있으면 리뷰 없이 같은 일꾼에게 REDO(`Regression: <파일>`, `regression_feedback`), 리드 라운드면 `REGRESSION_FAILING`. 가까운 시험부터 돌리고 `budget_ms`(기본 10분)가 지나면 새 파일을 시작하지 않는다(`coverage:"partial"`, `not_run`). 기록은 `regression-N-<시각>.json` |
| recover | token(보유 시), quiescent:true, reason, 선택 `allow_out_of_scope: [{path, reason}]`(범위 밖에 남은 파일을 알고 받아들일 때; `.git/config` 등 공유 git 설정 4개만 `.git` 경로 중 예외로 받으며 [조건](recovery-protocol.md#범위-밖에-남은-파일)) |
| archive | quiescent:true, reason, token(보유 시) → ARCHIVED |
| consult | mode(advisor/committee), question, focus?, executors? → 읽기 전용 상담 dispatch. [consult.md](consult.md) |
| delegate-review | REVIEW에서 다른 모델에게 읽기 전용 리뷰를 맡김(executors? 생략 시 review.reviewers 순서, 구현자 제외) |
| consult-finish | quiescent:true → 위원별 결과. 트리가 바뀌었으면 답변 폐기 후 RECOVERY_REQUIRED |
| status | 기본은 전체 상태. `--summary`면 task_id·phase·owner·remaining·next_action만 출력하고 감시 필드는 넣지 않는다. `--monitor`는 별도 보기이며 `declares_success:false`와 라운드 모니터만 낸다. 두 플래그는 함께 쓸 수 없다 |
| monitor | 작업 디렉터리의 모니터를 읽기 전용으로 출력. `--once`(생략 가능) 또는 `--watch`. 잠금을 잡지 않고, 진행률을 내지 않으며, 작업 성공을 선언하지 않는다 |
| line | 작업 상태 한 줄(`HF ▸ 작업 │ 단계 │ 일꾼 라운드/상한 │ 다음 동작`). 상태 파일만 읽고 잠금을 잡지 않으며, 진행 중인 작업이 없으면 아무것도 출력하지 않는다. 프롬프트 위 띠와 UserPromptSubmit 훅이 같은 문장을 쓴다 |
| next | 지금 단계에서 칠 다음 명령 한 줄(`command_line`)과, token·baseline_digest처럼 컨트롤러가 아는 값을 미리 채운 입력 틀. 읽기 전용이고 상태를 바꾸지 않는다. 비워 둔 칸(`<...>`)만 채워 표준입력(`-`)으로 넘긴다 |
| report | 현재 작업의 라운드별 담당·판정·소요 시간·비용. 과거 작업은 입력에 task_id 지정 |
| autopilot | 초기화된 작업에서 begin → 브리지 → finish → 독립 위임 리뷰 → consult-finish를 반복. `acceptance_commands` 필수이고, classic 모드는 `review.auto_apply:true`도 필요하다. `review.strategy:"lead-gated-adaptive"`에서는 `auto_apply`를 요구하지 않는다(어차피 리드 게이트에서 멈춘다). VERIFY·LEAD_DECISION_REQUIRED·DECISION_REQUIRED·BLOCKED·TAKEOVER_REQUIRED 및 안전 확인 실패에서 리드에게 제어 반환. 입력 `{"max_steps":64}`(1~256, 기본 64). [운영 설명](operations.md#오토파일럿) |

명령줄 출력은 기본이 compact 보기다. `init`, `begin`, `finish`, `review`, `decide`, `verify`, `recover`, `grant-implement`, `lead-decision`, `consult-finish`는 리드가 다음 수를 두는 데 필요한 것만 남긴다(`begin`의 일꾼 지시문 전문과 프로브 결과, 상태의 설정·라우팅·세션 전체 등). 빠진 내용은 `omitted`에 적히고 `state.json`, `dispatch-N.json`에 그대로 있으며, 전부 보려면 `--full`을 붙인다. 한 작업의 init~lead-decision 출력은 약 23,500자에서 약 4,300자로 준다. `status`, `report`와 `run()` 반환값(오토파일럿, 테스트)은 바뀌지 않는다.

일꾼 begin은 lease와 시도를 쓰기 전에 CLI를 프로브한다. 반환된 `command`/`args`(executor-bridge)를 라운드당 한 번 실행한다. RESULT_READY 후에도 lease는 유지되고, 리드가 정지 확인 후 finish 한다.

예산: Grok 3, Antigravity 3, Sonnet 3, Luna 3, 리드 takeover 1 → 최대 13 변경 라운드. lease 획득 후 중단은 시도를 소모한다. 일꾼 소진 시 순서: 예산 있는 다른 일꾼 → (다른 일꾼이 없으면) 같은 일꾼 → 리드 takeover(허용 시) → BLOCKED.

지시형 테이크오버: 리드가 직접 고치면 턴마다 맥락 전체를 다시 읽어 비싸다(2026-12-09 large L01에서 테이크오버 구간이 리드 토큰의 standard 18%, lean 40%). 그래서 테이크오버 단계의 `next`와 오토파일럿 정지 묶음(`gate.takeover`)은 `directed_candidates`(맡을 수 있는 일꾼, 추천순)와 `recommended`를 싣는다. 리드는 그대로 적용할 수 있을 만큼 구체적인 수정 목록(`{file,line,comment}`)을 쓰고 `begin {executor, takeover_reason, lead_feedback}` 뒤 오토파일럿을 돌린다. 후보는 허용된 회사, 팀 파일에서 빠지지 않음, 설치·실행 가능 조건을 통과한 구현 일꾼이다. 일꾼 예산은 보지 않고, 리드 계열을 위해 남겨 둔 일꾼은 뒤로 간다. 추천 순서는 Grok, Terra, Sonnet, Haiku, Luna, Antigravity다(자기 셸이 있는 A급부터). `shell`은 후보마다 셸 범위를 적는다. `own`(Codex 계열, Grok)은 시험 명령을 스스로 돌리고, `rules`(Sonnet, Haiku)는 `executor_bash_rules`에 적은 명령만, `none`(헤드리스 agy)은 명령을 돌리지 못한다. 수정 목록에 시험 실행이 들어 있으면 `own` 후보를 고르거나 `executor_bash_rules`를 준다. 규칙 문장(`DIRECTED_RULE`)도 이것과, 라운드 예산이 바닥난 일꾼도 후보라는 점을 적는다(2026-12-10 large L02에서 리드가 Grok·Terra 예산이 바닥났다고 보고 셸 없는 Sonnet에게 시험 진단을 맡겨 두 라운드를 잃었다). 이 라운드는 리드 테이크오버 1회분을 쓰고(`attempts.lead`), 일꾼 지시문에 `LEAD_DIRECTED`(목록대로 적용, 재설계·범위 확대 금지, 틀린 항목은 unresolved로 보고)가 붙는다. 상태에는 `implementation_selection.source:'lead-directed'`와 `directed_takeovers`가 남는다. 리뷰와 수용 검사는 일반 일꾼 라운드와 같다. 반려되면 테이크오버 예산이 없으니 BLOCKED로 간다.

스키마 v4가 Opus 리드 구조다. `lead_target_model`은 설정한 Opus 모델 ID(기본 `claude-opus-5-5`), `lead_model:null`은 실제 호스트 모델이 확인되지 않았다는 뜻이다. 테스트: `node --test SKILL/tests/*.test.mjs`. 대역 CLI는 프로세스/프로토콜 동작만 검증한다.

## 설치되지 않은 일꾼, 끝난 작업, 정산 기록

- **설치 여부:** `external.available`에 있어도 CLI가 설치돼 있지 않으면 그 일꾼은 교체 후보와 "예산이 남았다"는 판단에서 빠진다. 컨트롤러 호출마다 새로 확인하므로 나중에 설치하면 바로 반영된다. 교체할 일꾼이 하나도 없으면 같은 단계에 갇히지 않고 takeover 또는 BLOCKED로 넘어간다. `status`의 `unavailable`에 사유가 나온다.
- **끝난 작업:** CLOSE, BLOCKED, ARCHIVED가 되면 다음 작업을 `init`할 수 있다. 막힌 작업을 정리하려고 archive를 거칠 필요가 없고, archive 해도 프로젝트에는 `blocked`/`closed` 결과가 그대로 남는다.
- **정산:** 작업이 CLOSE나 BLOCKED가 되는 순간(begin, review, decide, recover, verify 어느 경로든) 지표 기록, 프로젝트 마일스톤 갱신, 기억 후보 추출이 한 번 실행된다. 하나가 실패해도 나머지는 계속하고, 실패는 상태의 `metrics_error`, `project_error`, `memory_error`에 남는다. 이 필드가 있으면 router 학습이나 프로젝트 진행이 일부 빠진 것이니 확인한다.
- **선택 기능의 실패:** 기억 장부 기록이 실패해도 검증을 통과한 라운드는 버려지지 않는다(`memory_error`만 남는다).

상태별 허용 동작의 정본은 `scripts/state-policy.mjs`, 생성 문서는 [state-actions.md](state-actions.md)다. `npm run docs:states`로 문서와 스키마의 phase 목록을 생성한다. 오류·타임라인·잠금·작업 상한·병렬 worktree 사용법은 [operations.md](operations.md)를 참고한다.
