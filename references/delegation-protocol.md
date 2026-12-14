# 위임 계약 (brief)

리드가 모든 설계 결정을 소유한다. 정확한 상대 경로(glob 금지), 최소한의 관련 맥락, 라운드 간 바뀌지 않는 기준 ID를 쓴다.

`scope.allowed_expansion`, `forbidden_actions`, `evidence_required`는 생략하면 아래 예시의 고정값을 컨트롤러가 채운다. 직접 지정한 값이 필수 통제를 빼먹으면 거절한다. 간단한 brief는 task_id, objective, scope.paths, constraints, success_criteria, allowed_actions만 작성하면 된다.

```json
{
  "task_id": "HF-20261003-001",
  "objective": "중복 refresh 요청 제거. 리드가 auth refresh 흐름 확인함.",
  "scope": {"paths": ["src/auth", "tests/auth"], "allowed_expansion": "ask-lead"},
  "constraints": ["공개 API와 기존 미커밋 변경 보존"],
  "success_criteria": ["AC1: 동시 호출자가 refresh 하나를 공유", "AC2: 실패 시 in-flight 상태 초기화"],
  "allowed_actions": ["read", "edit", "test", "lint", "build"],
  "forbidden_actions": ["commit", "push", "deploy", "release", "scope-expansion"],
  "evidence_required": ["files_changed", "commands_run", "test_results", "remaining_risks"],
  "executor_bash_rules": ["Bash(npm test*)"],
  "task_kind": "code",
  "difficulty": "medium"
}
```

`prior_experience`(선택, 최대 12개 `{type, content, id?, assertion?}`)는 리드가 AnchorMind에서 찾아 SOT·Git과 대조한 과거 기억이다. 일꾼에게는 brief·저장소·lead_feedback보다 우선순위가 낮다고 명시해 전달된다. 기각된 기억과 비밀값은 넣을 수 없다([memory.md](memory.md)).

`verification`(선택, 리팩터링용): `{"kind":"preserve","protect":["spec/**"]}`. 수정 전에도 수용 명령이 통과하는 작업에서 red-first 대신 쓰는 증거 계약이다. `protect`는 테스트·픽스처 같은 보호 경로(앞쪽 디렉터리가 리터럴인 glob, 1~10개)이고, 작업 범위(`scope.paths`)와 겹치면 안 되며 실제 파일에 맞아야 한다. `acceptance_commands`와 `acceptance_baseline_green`(왜 이미 통과하는지)이 함께 필요하고, 명령이 실패하면 보존이 아니라 red-first 작업이므로 거절된다. 컨트롤러는 작업을 시작했을 때와 비교해 보호 경로의 파일이 하나라도 바뀌면(리드가 범위 밖 변경을 받아들였어도) 그 라운드를 막고 verify도 거절한다. init의 brief가 정본이라 이후 brief로는 풀 수 없다.

`change_profile`(선택, `PATCH`·`FEATURE`·`ARCHITECTURE`)은 이 작업이 들일 수 있는 변경의 종류를 정한다. 없으면 `PATCH`다. 지금은 보고에만 쓴다([change-report.md](change-report.md)).

`static_commands`(선택, 한 줄 명령 1~5개)를 적으면 컨트롤러가 린트·타입 검사 같은 정적 검사를 finish와 VERIFY에서 직접 돌린다. 수용 테스트와 반대로 손대지 않은 트리에서 **통과해야** 받는다(`STATIC_BASELINE_FAILING`, `STATIC_DIRTY`, `STATIC_UNVERIFIED`). 실패하면 리뷰 없이 같은 일꾼에게 되돌리고(`STATIC: <명령>`), 통과하지 않으면 CLOSE와 위임 자동 승인을 막는다. 일꾼이 규칙을 끄지 못하게 범위 밖 설정 파일을 `static_protect`(필수, glob 1~10개)에 적는다. `static_timeout_ms`는 명령당 제한 시간(기본 120000, 최대 600000)이다. 자세한 동작은 [static-gate.md](static-gate.md).

`regression_tests`(선택, `acceptance_commands`가 있어야 함)를 적으면 컨트롤러가 기존 시험을 돌린다. 오토파일럿은 수용 테스트를 처음 통과한 라운드, 앞선 검사가 통과하지 못한 뒤의 라운드, 테이크오버 라운드에서 위임 리뷰 전에 돌리고, VERIFY 직전에는 그 트리에서 통과 기록이 없을 때 돌린다. 형식은 `{files:[glob 1~5개], command:"{file} 자리가 하나 있는 한 줄 명령", concurrency?:1~8, file_timeout_ms?, budget_ms?, timeout_ms?}`이다(예: `{"files":["tests/*.test.mjs"],"command":"node --test --test-reporter=tap {file}"}`). JS 시험은 정적 import 그래프로 바뀐 파일에 닿는 것만 가까운 것부터(바뀐 모듈과 이름이 같은 시험, 그다음 import 거리), 다른 언어 시험은 glob에 맞는 것 전부를 그 뒤에 고른다. 첫 실행은 시간 예산(`budget_ms`, 기본 10분)이 지나면 새 파일을 시작하지 않고, 실패 재실행과 HEAD 비교는 그 두 배까지만 시작하고 하드 끝(`2×budget_ms + file_timeout_ms`, 기본 25분)에서 끊긴다. 재실행도 실패한 시험 이름 없이 시간 초과로 끝난 파일은 HEAD와 비교하지 않고 `timed_out`으로 남긴다. 못 돌린 파일(`not_run`)과 확인하지 못한 실패(`unconfirmed`, `timed_out` 포함)는 회귀로 세지 않고 기록에 `coverage:"partial"`로 남는다(나머지는 CI 몫). 수용 명령에 이름이 나온 파일은 뺀다. 고른 파일을 병렬(기본 `min(4, CPU-1)`)로 돌린 뒤 실패한 파일만 하나씩 다시 돌리고, 그래도 실패하면 HEAD의 추적 파일 사본에서 돌려 시작할 때부터 실패하던 시험을 가린다. 시작 때 통과하던 시험이 지금 실패할 때만 회귀로 보고 같은 일꾼에게 되돌린다. 일꾼은 여전히 전체 스위트를 돌리지 않고(`FULL_SUITE`), `regression_tests`가 있으면 수용 명령, 자기가 더한 시험, 바뀐 모듈과 이름이 같은 시험만 돌리고 나머지 기존 시험은 컨트롤러에 맡긴다(`CONTROLLER_REGRESSION`). 모든 구현 라운드는 제한 시간과 오래 도는 명령을 끊으라는 지시(`ROUND_TIME`)를 받는다. 첫 brief에 적으면 뒤 브리프가 빠뜨려도 이어받는다. 실행 전체가 수용 명령과 같은 감독 실행기 아래 한 명령으로 돌아 종료 증명과 트리 불변 검사를 받는다. HEAD 사본에는 무시된 파일(`node_modules` 등)이 없어서, 그것이 필요한 시험은 시작 쪽 실행이 실패해 회귀로 잡히지 않을 수 있다.

`acceptance_commands`(선택, 한 줄 명령 1~10개)를 적으면 컨트롤러가 finish 직후와 VERIFY에서 직접 실행하고 종료 코드와 출력 해시를 기록한다. 실패하면 리뷰 전에 실패 출력과 함께 같은 일꾼에게 되돌린다. `acceptance_timeout_ms`(명령당, 기본 600000)와 `acceptance_artifacts`(실행되지 않는 테스트 산출물 글롭)를 함께 줄 수 있다. 명령은 brief에서만 받는다. 자세한 동작과 무시된 파일 검사는 [operations.md](operations.md#수용-테스트-자동-실행).

`task_kind`/`difficulty`는 배치 힌트다([routing.md](routing.md)). 종류가 섞인 작업은 쪼갠다.

`round_timeout_ms`(선택, 60000~7200000)는 이 라운드의 일꾼 시간 제한이다. 작업 크기는 리드가 가장 잘 아므로 라운드마다 정한다: 작은 수정은 줄여 멈춘 일꾼을 일찍 드러내고, 큰 작업은 기본 40분보다 늘린다. 계약 필드가 아니라 라운드마다 달라도 되고, 적지 않은 라운드는 기본값으로 돌아간다. 운영자가 설정에 적은 `executors.<이름>.timeout_ms`는 넘지 못하고(작은 쪽을 쓴다), 작업 경과 시간 예산도 그대로 적용된다. 실제로 적용한 값은 `launch-<N>.json`의 `timeout_ms`에 남는다. 리뷰·상담의 시간 제한은 바뀌지 않는다.

## 리드 설계 패킷 (`design`)

리드 토큰은 설계와 계획에 쓴다. 난이도 medium·high 작업은 첫 라운드 전(PLAN)에 `design` 명령으로 설계를 한 번 적는다. `next`가 begin보다 먼저 권하고, init·status의 `next_action`도 `design`을 가리킨다. 리드가 설계 없이 `autopilot`을 부르면 첫 라운드를 보내지 않고 `DESIGN_REQUIRED`로 멈추며, `design_step`에 `next`의 입력 틀을 같이 돌려준다. 쉬운 작업(low)에서는 권하지 않는다. 형식은 다음과 같다.

```json
{"approach":"구조, 바꿀 파일, 경계를 몇 줄로",
 "edge_cases":[{"id":"E1","case":"성공 기준이 함축하지만 적지 않은 경우","expected":"요구하는 동작","ac":"AC1"}],
 "checks":["일꾼이 더하거나 돌릴 시험, 시험 파일이 범위 밖이면 리뷰어가 코드로 확인할 항목"]}
```

- `edge_cases`가 핵심이다. 브리프가 직접 적지 않은 요구(예: "리드가 일꾼과 같은 모델이면 그 일꾼 자리를 내준다")를 여기에 적는다. 1~30개, id는 `E1` 꼴이고 `ac`는 선택이다.
- 컨트롤러는 설계를 `design.json`으로 고정하고 digest를 state에 둔다. 첫 begin 전에는 다시 불러 바꿀 수 있고, 그 뒤로는 바꿀 수 없다. init brief에는 넣을 수 없고, begin에 다른 설계를 넣으면 거절한다(지난 `brief-N.json`을 그대로 넘기면 같은 설계라 받는다).
- 모든 구현 brief에 `brief.design`과 `WORKER_DESIGN` 지시가 붙는다. 일꾼은 각 엣지 케이스를 처리하고, 범위가 허락하면 시험으로 덮으며, 못 한 항목은 id로 `unresolved`에 적는다.
- 모든 상담·리뷰 맥락에 `context.design`이 실리고, 리뷰에는 `REVIEW_DESIGN`이 붙는다. 처리되지 않은 엣지 케이스는 blocker이고 지적 문장을 `[E3]`처럼 항목 id로 시작한다. 이런 지적은 다시 하는 리뷰에서 `origin`이 `new`여도 막는다(설계는 계약의 일부라 follow-up으로 넘기지 않는다).
- 설계가 기록된 작업의 구현 라운드는 낮은 강도로 돈다(`DESIGNED_EFFORT`: Sonnet·Terra `low`). 운영자가 `reasoning_effort`를 적은 일꾼과 리뷰 강도는 바꾸지 않는다. Grok CLI는 medium 아래를 받지 않아 그대로다.

## 재지시 명령서 (`lead_feedback`)

PLAN 이후의 모든 일꾼 begin(REDO, ALTERNATIVE_REQUIRED)에는 비어 있지 않은 `lead_feedback` 문자열 배열이 필수다. 직전 반려의 `blocking_criteria`를 실행 가능한 명령으로 바꿔 쓴다.

```json
{"lead_feedback": [
  "AC2 미충족: src/auth/refresh.ts의 catch 블록에서 inFlight를 null로 되돌려라",
  "tests/auth/refresh.test.ts에 거절 후 재시도 케이스를 추가하고 통과시켜라",
  "공개 함수 시그니처를 바꾸지 마라. 지난 라운드에서 바꾼 것을 되돌려라"
]}
```

나쁜 예: `["다시 해봐"]`, `["테스트 고쳐"]`. 무엇을, 어디서, 어떤 기준으로가 없으면 명령이 아니다.

직전 리뷰를 그대로 넘기려면 `"lead_feedback": "@review"`를 쓴다. blocker·major 지적은 `{file, line, comment}`로, 반려 사유는 `Unmet: …`로 펼쳐진다. 위임 리뷰와 함께 쓰면 리드가 diff를 다시 읽지 않아도 된다.

위치를 정확히 짚을 때는 문자열 대신 `{file, line?, comment}`를 쓴다(Orca의 diff 주석 방식). 상담 결과의 findings를 그대로 옮기기 좋다.

```json
{"lead_feedback": [
  {"file": "src/auth/refresh.ts", "line": 42, "comment": "거절 시 inFlight를 null로 되돌려라"},
  "공개 함수 시그니처를 바꾸지 마라"
]}
```

## 교체 시

다른 일꾼에게는 현재 트리 상태, 이전 일꾼이 바꾼 것, 남은 반려 사유, 리드의 결정을 brief로 준다. 이전 일꾼의 대화 기록은 넘기지 않는다. 범위의 경로는 하위 항목을 포함한다. 생성 산출물이 테스트에 필요하면 범위에 넣는다. submodule은 거절한다.
