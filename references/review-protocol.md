# 검수 프로토콜

리뷰 대상은 현재 라운드만이 아니라 첫 일꾼 시작 스냅샷(`base-1`) 대비 최종 누적 변경이다. 위임 문맥의 `changed_files`는 누적 목록, `round_changed_files`는 이번 라운드 목록이다. `unattributed_changes`는 어느 검증된 일꾼 라운드의 최종 내용에도 일치하지 않는 파일이며 복구 후 남은 라운드 밖 변경도 포함한다. 리드는 직접 리뷰할 때도 이 파일까지 확인한다. 위험 경로 검사도 누적 목록에 적용된다. 복구로 유지한 변경은 위임 정책의 자동 승인 대상이 아니고, 최종 검증은 누적 승인 근거 없이 이를 닫지 않는다.

변경이 끝난 뒤 리드가 실제 diff와 관련 내용을 독립적으로 본다. 일꾼의 요약은 단서일 뿐 증거가 아니다. 판정 입력:

```json
{"verdict":"redo","rationale":"...","blocking_criteria":["AC2"],"commands_run":["git diff","npm test"],"independent_diff_review":true}
```

- `pass` 외 판정은 `blocking_criteria`가 비어 있으면 거절된다. `pass`는 `blocking_criteria`를 생략해도 되고, 생략하면 빈 목록으로 본다.
- 입력이 모자라면 오류가 빠진 칸(`rationale`, `blocking_criteria`, `commands_run`)을 이름으로 알려 준다.
- `pass`는 결과 status가 complete일 때만 가능하다.

| 판정 | 다음 |
|---|---|
| pass | VERIFY. 리드가 수용 테스트를 직접 돌린다 |
| redo | 같은 일꾼, 같은 세션. 예산이 없으면 교체/takeover/BLOCKED |
| alternative (`escalate` 별칭) | 다른 일꾼. 생략 시 배치 순서상 다음 일꾼. 예산 있는 다른 일꾼이 없으면 거절 |
| decision | 리드가 설계/요구사항 결정 후 같은 일꾼 REDO |
| takeover | 모든 일꾼이 소진됐을 때만. 아니면 거절 |

## 수용 명령 없는 작업의 닫기 조건

`acceptance_commands`가 없으면 컨트롤러가 직접 돌린 증거가 없고, `verify`의 `tests`는 리드가 돌렸다고 적은 목록일 뿐이다. 그때는 이번 라운드를 통과시킨 리뷰(리드 리뷰, 위임 리뷰, 리드 게이트의 위임 판정) 가운데 구현자와 다른 계열이 하나는 있어야 닫힌다(R1·R3). 리드가 구현자와 같은 계열이면 리드의 pass는 REVIEW에서 바로 `SAME_FAMILY_REVIEW`로 거절되고(redo·alternative·decision은 그대로 낼 수 있다), 그래도 같은 계열의 승인만으로 VERIFY에 닿은 라운드는 `verify`가 `SAME_FAMILY_VERIFICATION`으로 거절하며 통과시킨 리뷰어와 계열을 알려 준다. 이 경우를 위해 `delegate-review`와 `consult-finish`는 VERIFY에서도 받는다. Claude 리드가 Grok·Luna 결과를 직접 리뷰한 것은 다른 계열이므로 그대로 닫히고, Sonnet·Haiku 결과나 takeover 결과는 `delegate-review`로 다른 계열의 통과를 받아야 한다. 구현과 검증을 같은 계열이 맡으면 같은 오해를 공유할 수 있어서다. 수용 명령이 있는 작업은 컨트롤러 실행이 증거라 이 조건이 붙지 않는다.

## 자동 교체 규칙

같은 일꾼이 연속 두 라운드에서 같은 `blocking_criteria`를 받으면, 예산 있는 다른 일꾼이 있을 경우 `redo`여도 ALTERNATIVE_REQUIRED로 넘어간다. 같은 실수를 세 번 시키지 않는다. 일꾼이 한 명뿐이면 예산 끝까지 같은 일꾼을 돌린다.

"같은 사유"는 문장이 아니라 **수용 기준 ID**로 판정한다. 반려 사유에 `AC2` 같은 ID가 있으면 ID만 비교하므로 `"AC2: 빈 입력에서 예외"`와 `"AC2 still broken"`은 같은 사유다. ID가 없으면 대소문자·문장부호·공백을 걸러낸 문장으로 비교한다. 그래서 반려 사유는 항상 기준 ID로 시작한다. 수용 테스트 실패는 `Acceptance: <명령>`으로 기록되어 같은 명령이면 같은 사유가 된다.

참고 신호(점수 3 이상이면 전략·일꾼 적합성 재검토): 서브시스템 경계 3개 +2, 원인 불명 테스트 실패 +2, 복잡한 영속/동시성/마이그레이션 상태 +2, 파일 8개 +1, 약 400줄 변경 +1, 툴체인 영향 +1. 판정 입력의 `complexity` 객체로 넘긴다. 반복 회귀나 `complex_state`는 hard 신호다.

권한 거절은 권한 문제로 다룬다. 다른 일꾼에게 넘겨 우회하지 않는다. 검수는 수용 기준과 실질 위험을 입증할 만큼만 하고, 일꾼의 전체 실행 기록을 기계적으로 다시 읽지 않는다.

## 위임 리뷰 (`review.by: "delegate"`)

리드는 Opus 그대로 두고, 라운드 리뷰만 다른 모델에게 맡긴다. Opus가 diff를 정독하는 비용이 리드 토큰에서 가장 크기 때문이다.

```json
{"review": {"by": "delegate", "reviewers": ["sol", "sonnet", "antigravity", "grok", "luna"], "auto_apply": true}}
```

1. `finish` 후 REVIEW에서 `fusion-state.mjs delegate-review REPO [INPUT.json]`을 실행한다. 입력은 생략할 수 있다. `{"executors":["sol"]}`로 리뷰어를 지정할 수 있다.
2. 반환된 명령(브리지 `--consult <id>`)을 한 번 실행하고, `consult-finish REPO {"quiescent":true}`를 호출한다.
3. `auto_apply: true`(기본)면 리뷰어의 판정(pass/redo/alternative/decision), 반려 사유, 파일·줄 지적이 그대로 적용된다. `false`면 `pending_review`로 남는다. 리드가 `review {"adopt":true}`로 채택하거나 자기 판정을 내린다.

### 위험 경로

설정 `review.risk_paths`(기본: auth, migrations, `*.sql`, security, `.github/workflows`)에 맞는 파일을 라운드가 바꾸면 리드가 직접 확인한다. classic은 위임 리뷰의 pass를 `pending_review`(`reason:"risk_paths"`)로 남기고, adaptive는 그 라운드의 리뷰 계획을 중요 작업으로 올리며(`review-plan-N.json`의 `risk`, 패킷의 `risk_paths`) APPROVE에 `diff_reviewed`·`tests_checked`·`changed_scope`를 요구한다. 판정은 컨트롤러 기록(`validation-N.json`의 변경 파일)으로만 한다.

### 반려 근거

LLM 리뷰어는 맞는 코드를 결함으로 판정하는 편향이 있다. 그래서 위임 리뷰의 `redo`·`alternative`는 **줄 위치가 있는(line ≥ 1) blocker 또는 major 지적**이 하나 이상 있어야 그대로 적용한다.

- classic: 근거 없는 반려는 `auto_apply:true`여도 적용하지 않고 `pending_review`(`evidence:false`)로 남긴다. 리드가 `review {"adopt":true}`로 그대로 적용하거나 자기 판정을 낸다.
- adaptive: 기록에 `evidence:false`가 붙고 패킷의 `unsupported_rejections`에 남는다. 근거 없는 반려뿐이면 추천이 비어 있다. 리드는 REDO하거나, 직접 diff를 읽고 `overrule_reason`, `diff_reviewed:true`, `tests_checked`, `changed_scope`를 적어 APPROVE한다(`overruled_reviews`, 뒤집힌 자리는 `lead_filled_seats`). 근거가 있는 반려는 리드 혼자 뒤집지 못한다. 다른 의견이 필요하면 `LEAD_DECISION_REQUIRED`에서 구현자와 이미 판정한 리뷰어를 뺀 모델을 `executors`로 지정하고 `substitution_reason`을 적어 `delegate-review`를 다시 연다(라운드당 위임 리뷰 2회 한도 안). 교체된 반려는 지우지 않고 `superseded:true`로 남는다. 대체 리뷰어가 같은 digest에서 pass하면, 리드가 직접 diff를 읽고 `overrule_reason`, `diff_reviewed:true`, `tests_checked`, `changed_scope`를 적어 APPROVE할 수 있다. 대체 리뷰어도 반려하면 승인할 수 없다.
- 일꾼이 미완료로 보고해 컨트롤러가 바꾼 반려와 수용 테스트 실패 반려는 그 자체가 근거다.
- 전체 스위트·통합·크로스플랫폼 결과가 없다는 것은 지적이 아니다. 리뷰어 지시문(`REVIEW_EVIDENCE`, 리뷰와 자문)은 그 결과를 반려 근거로 쓰지도, 일꾼에게 돌리라고 하지도 말라고 한다. 그 결과는 컨트롤러가 `acceptance_commands`로, 나머지는 CI가 맡는다. 코드를 읽어 보일 수 있는 회귀는 여전히 지적이다.
- 막는 지적(blocker, major)에는 재현(`repro`)을 붙인다. 리뷰어 지시문(`REVIEW_REPRO`, 리뷰와 자문)은 지적을 일으키는 구체적인 입력이나 절차와 기대 결과를, 다음 일꾼이 실패하는 시험으로 옮길 수 있을 만큼 적으라고 한다. 리뷰어는 읽기 전용이라 돌려 보지 못하고 읽은 코드에서 끌어낸다. minor와 nit은 비워 둔다. 리뷰 결과 스키마는 모든 지적에 `repro` 칸을 두고(빈 문자열 가능), 검증은 문자열이면 받는다.
- 재현은 컨트롤러가 돌리지 않는다. 리뷰어가 쓴 명령은 모델 출력이라 일꾼 샌드박스 밖에서 실행하지 않는다. `@review`와 `@findings`로 넘어가는 지적에는 ` [repro: …]`가 붙고, 그런 항목을 받은 라운드의 일꾼에게만 `WORKER_REPRO` 지시문과 결과의 `repro_results` 칸이 붙는다. 일꾼은 고치기 전에 재현을 시험으로 써서 돌리고, 항목마다 `reproduced`(고치기 전에 실패), `not_reproduced`(고치기 전에 통과, 그 항목은 고치지 않는다), `not_run`(돌리지 못함)을 보고한다. 시험은 남긴다. 셸이 없는 일꾼(허용 규칙 없는 Claude, 헤드리스 agy)은 허용 밖 명령 하나로 결과 없이 끝나므로, 시험을 쓰되 돌리지 않고 `not_run`으로 보고하라는 `WORKER_REPRO_UNRUN`을 받는다. 리드는 재현 스크립트를 직접 쓰지 않고 게이트 묶음의 `repro`와 `repro_results`로 판정한다. 계기: 2026-12-09 large L01 standard에서 리드 토큰의 24%가 리드가 쓴 재현 스크립트였다.

### 경계값 확인

일꾼과 리뷰어는 같은 경계값 목록을 받는다(`scripts/adapters/common.mjs`의 `BOUNDARY_ITEMS`). 목록은 null과 undefined(빈 값을 키 생략으로 나타내는지 null로 나타내는지), 빈 문자열·배열·객체, 0·음수·한계 숫자, 모든 enum 값과 두 boolean, 월말·연말·윤일·시간대, 동시·반복 실행, ASCII가 아닌 글자다. 일꾼은 변경이 다루는 경계를 테스트로 확인하고, 브리프가 빈 값의 모양을 정하지 않았으면 주변 코드를 따르고 고른 모양을 summary에 적는다. 리뷰어는 성공 기준이 기대는 경계를 처리하지 않았으면 지적한다. 브리프가 모양을 열어 둔 경우(키 생략과 null 등)에는 코드가 고른 모양을 blocker가 아니라 minor 지적으로 남긴다. 계기는 L05다. 바이너리 항목을 `{text:null}`로 남긴 구현만 숨김 시험(`text === undefined`)에 떨어졌고, 리뷰어는 그 차이를 짚지 않았다.

### 수렴하지 않는 반려 (classic)

어떤 수용 기준(AC 번호, 없으면 정규화한 문장)이 앞선 라운드의 위임 리뷰에서 이미 두 번(`REVIEW_CONVERGENCE_LIMIT`) 이상 반려됐을 수 있다. 이번 위임 반려의 기준이 **모두** 그런 기준이면, `auto_apply:true`여도 그 반려는 적용하지 않는다. 대신 `pending_review`(`not_converging`: 기준, 반려된 라운드 수, 최근 6건의 이력)로 남긴다.
- 일꾼이 바뀌어도 센다.
- 리드가 직접 내린 판정은 세지 않는다.
- 처음 나온 기준이 하나라도 섞이면 전처럼 적용한다.

autopilot은 이때 `AUTOPILOT_PENDING_REVIEW`로 멈추고, 어떤 기준이 몇 라운드째인지 알린다. 응답에는 `decision_rule`이 붙는다. 리드는 지적과 diff를 직접 읽고, 지적 하나하나를 **brief에 적힌 수용 기준의 문구**에 대 본다.
- **기준이 이름 붙인 항목이 모두 됐고 남은 지적이 brief에 없는 새 경우뿐이면 통과시킨다.** `review {"verdict":"pass", …, "follow_ups":[…]}`에 그 지적을 적는다. `follow_ups`는 최대 20개, 각 500자 이하이고, PR 초안의 "후속 작업" 절에 모인다.
- **새 경우인지는 기준의 문구로 정한다.** 지적의 계기(플랫폼, git 설정, 인코딩)가 brief에 없다고 새 경우가 되지는 않는다. 기준의 문구가 그 입력을 이미 덮고(모든 파일, 삭제, 각 라운드) 지적이 평범한 입력에서 틀린 동작을 보이면, 이름 붙은 항목이 아직 안 된 것이다. 앞선 라운드에도 나온 지적이면 대개 이름 붙은 항목이다.
- **다시 돌려보내는 것**은 이름 붙은 항목이 아직 안 됐거나 회귀했을 때만이다. 이 경우 `unmet_stated_items`에 그 항목을 적어야 한다. `review {"adopt":true}`로 위임 판정을 채택할 때도, 리드 자신의 redo·alternative 등을 낼 때도 같다. 적지 않으면 `NOT_CONVERGING`으로 거절되고 상태는 그대로다.
- 수렴 보류가 아닌 평소의 반려에는 `unmet_stated_items`가 필요 없다.

배경: L01 run 10에서 Sol 한 명이 16라운드 연속으로 AC2를 반려했다. 매번 비밀값 가림(redaction)의 새 우회 경우였고, 일꾼 여섯이 돌아가며 고쳤다. 결과는 19라운드, 179분, 리드 2.2M이었다. 이 보류를 넣은 run 11에서는 5라운드부터 리드에게 넘어갔다. 그런데 리드가 AC1의 새 신호 유형마다 자기 판정으로 일곱 번 다시 돌려보냈다. 결과는 12라운드, 106분, 1.31M이었다. 그래서 다시 돌려보낼 때는 brief의 항목을 대야 하고, 범위 밖 지적은 `follow_ups`로 남기게 했다. 4회차 L05에서는 반대로 틀렸다. Sol이 1·4라운드에 같은 지적(`core.autocrlf=true`에서 LF로 저장된 깨끗한 파일의 diff가 빠짐)을 냈는데, 리드가 "brief에 없는 경우"로 보고 통과시켰다. AC2는 redo 라운드가 바꾼 파일 전부를 보여 달라는 기준이라 히든 AC2가 실패했다. 그래서 새 경우인지를 계기가 아니라 기준의 문구로 가리게 했다. adaptive는 원래 같은 기준이 두 번 반려되면 반려 위임을 쓰지 않고 리드 게이트로 간다.

### 보류 판정의 그림자 제안 (측정만)

위임 판정이 리드에게 보류되면 컨트롤러는 자기라면 무엇을 골랐을지 작업 폴더의 `shadow-<라운드>-<상담 ID>.json`에 적는다. 리드가 `review`(채택 포함)나 `lead-decision`으로 정하면 그 판정을 `shadow-…-decided.json`에 적고 제안과 비교한다. 판정을 대신하지 않는다. 어떤 종류의 보류를 컨트롤러에 넘겨도 되는지 정하기 전에, 그 일치율을 재는 기록이다. `tools/benchmark-report.mjs`가 과제마다 "Gates matched"로 센다.
- 규칙(`shadow-v1`):
  - 근거 없는 반려(`rejection_without_evidence`)와 수렴하지 않는 반려(`not_converging`)는 이번 라운드의 수용 테스트가 현재 트리에서 통과했으면 pass를 제안한다. 남은 지적은 `follow_ups`로 돌린다. 통과하지 않았으면 위임 판정을 그대로 제안한다.
  - 위험 경로의 pass(`risk_paths`)와 `auto_apply:false`로 보류된 판정(`manual`)은 위임 판정을 그대로 제안한다.
- 일치 여부는 통과냐 되돌림이냐로만 본다. redo, alternative, decision은 모두 되돌림이다.
- 제안은 상태 파일에 넣지 않는다. `status`는 상태를 통째로 보여 주는데, 리드가 제안을 보고 따라가면 일치율이 부풀려진다.
- 판정이 거절되면(`NOT_CONVERGING` 등) 아무것도 적지 않는다. 기록이 실패해도 컨트롤러 동작은 그대로 진행한다.
- 보고서는 오토파일럿이 VERIFY에서 멈춘 것도 게이트로 센다. 제안은 verify이고, 과제가 VERIFY의 수용 실패(`review-<라운드>-verify.json`) 없이 닫히면 일치로 본다.
- 일치는 안전하다는 근거가 아니다. 히든 테스트가 실패한 과제에서 작업을 통과시킨 게이트(pass, verify)는 일치 여부와 상관없이 "hidden FAIL"로 따로 표시한다. 4회차 L05에서는 Sol이 옳게 반려한 `not_converging`을 제안과 리드가 함께 pass로 넘겼고, 히든 AC2가 실패했다.

## 옵트인 Adaptive Review (`review.strategy: "lead-gated-adaptive"`)

`strategy`가 없으면 위 위임 리뷰가 그대로다. 실패한 리뷰어의 다음 후보, `auto_apply`, 라운드당 재시도 상한도 바뀌지 않는다. `strategy`가 켜지면 `auto_apply`와 `review {"adopt":true}`는 판정을 적용하지 않는다.

최소 원칙은 하나다: **라운드를 구현한 모델은 그 라운드를 리뷰하지 않는다.** 나머지는 상황(한도, 장애)에 맞춰 바꾸고, 최종 판정은 리드가 한다.

`strategy`를 켜면 기본 리뷰어와 자리 수는 설정의 `reviewers` 순서가 아니라 **그 라운드의 실제 작성자**로 정해진다. 배정은 init의 `task_criticality`(`standard|important|apex`)와 `assignment_strategy`(`external_primary|dual_review`)로 컨트롤러 기록 `assignment.json`에 고정된다. 저장소 설정, 브리프, 워커 JSON으로 자리 수를 줄이거나 리뷰어를 바꿀 수 없다. 바꾸는 건 리드의 `delegate-review`뿐이며 사유가 남는다.

| 라운드 작성자 | 리뷰어 |
|---|---|
| grok, antigravity, haiku, sonnet, lead | sol. 추론 강도 medium |
| grok이 important, apex, `dual_review`, 또는 위험 경로 | sol medium + sonnet high |
| antigravity, haiku, 승인된 sonnet이 important, apex, `dual_review`, 또는 위험 경로 | sol medium + grok xhigh |
| luna가 important, apex, `dual_review`, 또는 위험 경로 | sonnet high + grok xhigh |
| luna | sonnet high |
| sol | 위임 리뷰어 없음. 라운드가 끝나면 `LEAD_DECISION_REQUIRED`에서 리드가 diff, 관련 테스트, 변경 범위를 확인하고 `lead-decision`을 남긴다 |

합의되지 않은 판정은 pass로 합치지 않는다. 리드의 `review` 명령으로 빠진 리뷰를 대신하지 않는다.

위 표는 새 Grok 사용 팀의 `cross-vendor-pairs-v1` 배정에 적용된다. init/begin의 `review_preview`는 잠정 계획이며 실제 위험 경로를 검사한 뒤 최종 라운드 계획을 고정한다. 두 리뷰어는 같은 digest를 서로의 판정 없이 병렬 검토한다. 이전 배정 및 Grok 미포함/금지 팀은 `legacy-v1` 규칙을 유지한다. [전체 규칙](review-pairs.md).

**리뷰어 교체.** 기본 리뷰어가 한도·장애로 끝내지 못하면 패널은 `reviewer_failed`로 게이트에 오른다. 리드는 그 게이트에서 `delegate-review`를 다시 부른다.

- 끝난 리뷰는 남고 빈 자리만 채운다. 실패한 리뷰어는 기본값에서 빠지며, 한도가 풀렸으면 이름을 적어 다시 쓸 수 있다.
- 기본 리뷰어가 아닌 모델은 `executors`와 `substitution_reason`으로 넣는다. 작성자 자신과 `lead`는 거절한다. 새 페어 정책은 구현자와 같은 벤더, 다른 리뷰어와 같은 벤더도 거절한다. 이전 정책은 같은 회사 모델을 허용하되 패킷의 `same_family_reviewers`에 남긴다.
- 라운드당 위임 리뷰 상한(2회)은 그대로다. 판정이 난 패널(누구도 실패하지 않은 라운드)은 다시 위임하지 않는다.
- 같은 일꾼이 직전 반려와 같은 수용 기준(AC ID)으로 또 반려되면 패킷의 `repeated_criteria`에 남고 추천이 `REASSIGN_OTHER`로 바뀐다. 그래도 같은 일꾼에게 `REDO`하려면 `keep_owner_reason`을 적는다. APEX(Sol) 라운드와 넘길 일꾼이 없을 때는 적용하지 않는다.
- 남은 리뷰어가 없으면 리드가 `lead-decision`에서 `diff_reviewed:true`, `tests_checked`, `changed_scope`를 적고 빈 자리를 직접 채워 APPROVE한다(`lead_filled_seats`). 끝낸 리뷰어 중 pass가 아닌 판정이 있으면 승인되지 않는다.

## 옵트인 구현 역할 (Sonnet / Sol)

`lead-gated-adaptive`가 아니면 Sonnet은 지금처럼 구현할 수 있고 Sol은 구현할 수 없다. 전략을 켠 작업은 다르다.

- 자동 배치, 교체, newcomer, explore는 Sonnet과 Sol을 고르지 않는다. `executor: "sonnet"`이나 `executor: "sol"`만으로 구현 권한이 생기지 않는다.
- `assignment_strategy: "sonnet_implementation"`은 `task_criticality: "important"`일 때만 init에서 Sonnet 구현 한 라운드를 연다. 강도는 high다.
- `assignment_strategy: "sol_apex"`는 `task_criticality: "apex"`일 때만 init에서 Sol 구현 한 라운드를 연다. sandbox는 `workspace-write`, 강도는 medium이다. 리뷰와 상담의 Sol은 `read-only`다.
- 그 라운드가 시작되면 승인은 소모된다. 다음 Sonnet 라운드는 `lead-decision`의 `REASSIGN_TO_SONNET` 또는 `REDO`가 만들거나, 게이트 밖에서 `grant-implement`에 `strategy: "reassign_to_sonnet"`이 있어야 한다. 다음 Sol 라운드는 같은 APEX 작업에서 `REDO` 또는 `grant-implement`의 `strategy: "sol_apex"`로 다시 승인해야 한다. APEX 작업을 Sonnet으로 바꾸지 않는다.
- 승인 기록은 `implement-grant-<revision>.json`이다. 상태와 기록이 다르면 라운드를 시작하지 않는다. 브리프나 워커 JSON의 같은 필드는 거절한다. 리드 결정이 승인을 만들어도 워커는 바로 시작하지 않는다.
- Sonnet이 구현한 중요한 라운드는 새 페어 정책에서 Sol+Grok, 이전 정책에서는 Sol이 리뷰한다. Sol이 구현한 라운드는 위임 리뷰어가 없고 리드 게이트로 간다.

## 옵트인 리드 최종 판정

`lead-gated-adaptive`에서 필수 리뷰가 끝나거나, 리뷰어가 리드뿐인 Sol 라운드가 끝나면 단계는 `LEAD_DECISION_REQUIRED`다. 컨트롤러는 diff 본문을 복사하지 않고 `lead-packet-<라운드>.json`에 파일 위치와 추천 액션만 남긴다. 모델은 호출하지 않는다.

`lead-decision` 입력은 `decision`, 비어 있지 않은 `rationale`, 그 라운드의 `baseline_digest`, `contract_change`(boolean)다. `decision`은 `APPROVE`, `REDO`(`REDO_SAME_OWNER`는 같은 의미), `REASSIGN_TO_SONNET`, `REASSIGN_OTHER`, `ESCALATE`, `BLOCK`이다. writer lease가 남아 있으면 거절한다. 트리가 라운드 digest와 다르면 `RECOVERY_REQUIRED`다.

- `APPROVE`는 필수 리뷰가 모두 같은 digest에서 pass일 때만 `VERIFY`로 간다. 하나라도 실패하거나 갈리면 pass로 합치지 않는다. Sol 라운드는 추가로 `diff_reviewed:true`, 비어 있지 않은 `tests_checked`, 비어 있지 않은 `changed_scope`가 있어야 한다. `APPROVE`는 `CLOSE`가 아니다. `verify`와 수용 증거가 그대로 필요하다.
- `REDO`는 같은 작성자의 다음 라운드다. Sonnet이나 Sol이면 소모된 승인 자리에 새 한 라운드 승인을 남기고, 시작은 `begin`이 한다. **작성자가 라운드 상한에 닿았으면(일꾼당 3라운드, Sol APEX는 상한 도달) `REDO`를 받지 않는다.** 받아 두면 REDO 단계에서 다음 `begin`이 `round cap reached`로 막혀 갇히기 때문이다. 대신 `LEAD_DECISION: <일꾼> has no round budget left`와 함께 남은 길(`REASSIGN_OTHER`의 후보, `REASSIGN_TO_SONNET`, `ESCALATE`, `BLOCK`)을 알려 주고 아무것도 기록하지 않는다. 리드 패킷도 이 경우 추천을 `REDO`에서 `REASSIGN_OTHER`(후보가 없으면 그다음 길)로 바꾸고 `note`에 이유를 적는다.
- `REASSIGN_TO_SONNET`은 `ALTERNATIVE_REQUIRED`와 Sonnet 승인, `required_reviewer:"sol"`이다. 다음 `begin`은 그 Sonnet에 묶인다. APEX Sol 작업에서는 거절한다.
  - 이름과 달리 넘겨받는 쪽은 리드 계열이 정하는 전문가 자리다. Fable 리드에서는 Opus가 승인을 받는다. 그 라운드는 다른 회사 모델(Sol)이 리뷰한다. → [Fable 리드](configuration.md#fable-리드와-opus-일꾼)
- `REASSIGN_OTHER`의 선택 작성자는 grok, antigravity, haiku, luna다. 빠지면 기존 교체 순서를 쓴다.
- `ESCALATE`는 `DECISION_REQUIRED`, `BLOCK`은 `BLOCKED`다.

### 지적별 처분 (`finding_dispositions`, 선택)

리드는 판정과 함께 이번 라운드 지적을 하나씩 분류할 수 있다. 리드 패킷의 `finding_summary.displayed[].id`(`F-…`)를 쓴다.

```json
{"decision":"REDO","rationale":"AC1 fails on empty input","baseline_digest":"…","contract_change":false,
 "finding_dispositions":[{"finding_id":"F-…","bucket":"act","reason":"empty input crashes"},
                         {"finding_id":"F-…","bucket":"dismissed","reason":"the caller validates input upstream"}]}
```

| bucket | 뜻 | 다음 일꾼에게 |
|---|---|---|
| `act` | 이번 작업에서 고친다 | 리드 메모와 함께 전달 |
| `consider` | 실제 문제지만 고칠지 다음 일꾼이 판단한다 | 전달 |
| `noted` | 기록만 한다 | 전달하지 않음 |
| `dismissed` | 기각. 가정일 뿐이거나 리뷰어가 문맥을 몰랐다 | 전달하지 않음 |
| `contract_misread` | 리뷰어가 아니라 브리프·수용 기준이 모호했다. 다음 라운드 전에 계약을 고친다 | 전달 |

- 모든 항목에 사유가 필요하다. 기각 사유는 리드 판단을 사용자가 되짚을 수 있게 하는 신뢰 장치다.
- 이번 라운드 digest에서 끝난 리뷰의 지적만 받는다. 없는 ID, 중복, 다른 키는 거절하고 아무것도 기록하지 않는다.
- `act`가 하나라도 있으면 APPROVE는 거절된다.
- 처분은 관찰 기록이다. 승인 조건, 근거 있는 반려, 필수 리뷰 자리는 바꾸지 않는다. 반려 기준(`Unmet:`)은 처분과 관계없이 전달된다.
- 지표 `review_dispositions.by_reviewer`가 리뷰어별 처분 수와 `actionable_rate`(act+consider / contract_misread를 뺀 전체)를 센다. 리뷰어 순서를 실적으로 정할 근거로 쓴다.

기록은 `lead-decision-<라운드>.json`이다. 기준선 digest, 계약 변경 여부, 사유, 그리고 `usage-<라운드>.json`이 있으면 그 사용량을 담는다. 파일이 없으면 사용량을 0으로 만들지 않는다. 오토파일럿은 이 단계에서 멈춘다.

규칙:
- **자기 작업은 자기가 리뷰하지 않는다.** 리뷰어는 그 라운드를 구현한 일꾼과 달라야 한다. 리드가 takeover로 직접 쓴 코드도 다른 모델이 리뷰한다.
- **리뷰어 우선순위:** 기본 순서는 Sol(GPT-6.1 Sol via Codex, 리드와 다른 계열이라 교차 검증에 가장 유리) → Sonnet → Antigravity → Grok → Luna이다. 설치 안 된 리뷰어는 건너뛴다. `strategy`가 없으면 Sol은 리뷰·상담만 하고 구현 lease는 받지 않는다. 옵트인 APEX 라운드는 위의 구현 역할을 따른다. 프로젝트가 있으면 승인된 팀의 리뷰어 순서를 쓴다.
- **리뷰는 읽기 전용이다.** 상담과 같은 장치로 돌고, 전후 스냅샷이 다르면 판정을 버리고 RECOVERY_REQUIRED로 간다.
- **리뷰어에게 결론을 주지 않는다.** 위임 리뷰의 `last_result`는 상태, 바꾼 파일, 일꾼이 인정한 미해결 항목만 담고 요약·테스트 보고·위험 평가는 `claims_withheld`로 키 이름만 남긴다. `recent_reviews`는 이전 반려 기준만 담는다. 테스트는 컨트롤러가 직접 돌린 `controller_acceptance`로 판단한다.
- **리뷰어는 수용 테스트 본문도 본다.** `verification.protect`로 보호된 수용 테스트는 리드가 일꾼보다 먼저 쓰고 보호돼 있어 diff에 나오지 않는다. 위임 리뷰(`review` 모드)는 `context.acceptance_tests`로 그 파일들의 본문(합계 12,000자 상한, 잘린 파일은 직접 읽으라고 알림)·해시·수용 명령을 받고, 테스트가 objective와 모든 AC를 충실히 검사하는지도 판정한다. AC를 검사하지 않는 테스트, 동어반복 단언, 잘못된 이유로 통과하는 테스트는 테스트 파일의 줄을 가리키는 지적이며, 일꾼이 고칠 수 없으므로 `decision`으로 보고한다. AC와 테스트를 같은 모델(리드)이 썼을 때 공유하는 오해를 다른 계열이 걸러 내려는 것이다. 상담(advisor, committee)은 원인 분석에 필요하므로 전체 보고를 받는다.
- **리드 전용 판정:** 리뷰어는 `takeover`를 낼 수 없다. `decision`을 내면 DECISION_REQUIRED가 되어 설계 판단은 리드가 한다. 리드가 `decide`로 남긴 결정(`decision-N.json`)은 `contract_change:true`인 `lead-decision`처럼 다음 위임 리뷰어의 `context.contract_corrections`에 들어간다(`source:"lead decide"`). 리뷰어는 결정된 계약을 기준으로 판정하고, 이미 결정된 사항만 다시 들어 반려하지 않는다.
- **미완료 보고:** 일꾼이 미완료(`blocked` 등)라고 보고한 라운드는 리뷰어가 pass를 줘도 redo(`worker reported …`)로 바뀐다. 리드가 직접 리뷰하는 단계에서도 pass는 거절되므로, `next`는 diff 전체를 읽으라고 하지 않는다. 일꾼의 `unresolved` 항목을 `blocking_criteria`로 채운 redo 입력을 내준다(일꾼이 결정을 물었으면 `decision`). 리드는 `git diff --stat`와 그 항목이 가리키는 파일만 확인한다.
- **수동으로 이어 간 라운드의 리뷰:** 오토파일럿이 멈춘 뒤(복구 등) 리드가 라운드를 손으로 이어 갔어도, 오토파일럿을 쓸 수 있는 작업(수용 명령이 red로 확인됐고 `review.auto_apply:true` 또는 `strategy:"lead-gated-adaptive"`)이면 `next`는 완료 결과의 REVIEW에서 `autopilot`을 내준다. 오토파일럿이 독립 리뷰어를 돌리고 리드 게이트나 VERIFY에서 멈춘다. 리드가 diff를 직접 읽는 것은 오토파일럿이 거절할 때(`fallback`)뿐이다.
- **판정 형식:** pass가 아닌데 반려 사유가 비어 있는 판정은 형식 오류로 버린다. 리뷰어가 실패하면 다음 리뷰어를 부르거나 리드가 직접 본다. 라운드당 위임 리뷰는 2회까지이고, 상담 예산(4회)과는 별개다.
- **보류되는 판정:** 적용할 수 없는 판정(예: 교체할 일꾼이 없는데 alternative)은 강제하지 않는다. 사유와 함께 보류하고 리드가 결정한다.
- **리드의 덮어쓰기:** 리드는 언제든 `review`로 자기 판정을 내릴 수 있다. 위임 판정을 덮어쓰면 `overrode`로 기록되고 metrics의 `lead_overrides`에 집계된다.
- **최종 관문:** VERIFY(수용 테스트 직접 실행)는 여전히 리드 몫이다. 위임 리뷰가 pass를 내도 리드가 테스트를 돌려 통과해야 CLOSE다.

다음 라운드 지시: `begin`에 `"lead_feedback": "@review"`를 주면 직전 리뷰의 blocker·major 지적이 `{file, line, comment}`로, 반려 사유가 `Unmet: …`로 그대로 전달된다. 리드가 diff를 다시 읽고 지시를 쓰지 않아도 된다.
