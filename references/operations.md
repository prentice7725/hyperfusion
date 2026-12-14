# 운영 명령과 작업 상한

## 입력·상태·타임라인

`verify`의 `verification.json`과 `report`는 `base-1` 대비 최종 `changed_files`와 `unattributed_changes`를 기록한다. PR 초안도 이 누적 순변경으로 작성하며, 되돌린 중간 변경은 최종 변경 목록에서 뺀다. 일꾼 라운드에 귀속되지 않는 파일은 별도 항목으로 표시해 구현 실적과 구별한다. 첫 `begin` 전에 있던 사용자 변경은 첫 일꾼 기준선에 보존한다.

컨트롤러·프로젝트·기억 쓰기 명령·router·metrics의 JSON 입력은 파일이나 stdin(`-`)으로 받는다. PowerShell 예:

```powershell
@{ token = $token; quiescent = $true } | ConvertTo-Json | node scripts/fusion-state.mjs finish $REPO -
node scripts/fusion-state.mjs status $REPO --summary
node scripts/fusion-state.mjs report $REPO
@{ task_id = 'previous-task' } | ConvertTo-Json | node scripts/fusion-state.mjs report $REPO -
node scripts/metrics.mjs --aggregate $REPO
```

`report`는 JSON으로 라운드별 담당·결과·판정·반려 기준·실행 시간·보고 비용을 반환한다. `lead_load`는 리드가 얼마나 직접 개입했는지를 이미 남은 산출물에서 세어 보여 준다: `decisions_by_lead`(리드가 명령으로 낸 lead-decision), `decisions_by_policy`(재량권 아래 컨트롤러가 승인한 판정), `reviews_recorded`(lead-decision 파일이 없는 classic 리뷰), `lead_packets`(리드가 직접 읽어야 했던 게이트), `recoveries_auto`/`recoveries_manual`, `delegation`(재량권 정책, 없으면 null). 재량권의 효과를 작업 단위로 비교하는 용도다. 이전 산출물에 시간·비용이 없으면 null이다. 전체 stdout/stderr는 포함하지 않는다. `--aggregate`는 저장소 경로 하나 또는 기존 지표 파일 목록을 받는다. worktree 지표는 해당 worktree 경로로 집계한다.

CLI 실패의 stderr는 `{code, message, next_action}` JSON이다. doctor는 체크 결과의 `error`에 같은 구조를 넣고, CLI 버전·도움말·누락 옵션은 제어 폴더의 `doctor/probes-*.json`에 보관한다. 출력의 `probe_file`로 찾는다. 도움말은 dispatch나 리드의 일반 상태 출력에 포함하지 않는다.

짧은 메타데이터 잠금은 pid·호스트·시각·토큰을 기록하고 최대 500ms 동안 재시도한다. 같은 호스트의 죽은 pid를 확인할 때만 치운다. 다른 호스트·살아 있는 프로세스·소유자 불명인 잠금은 자동으로 치우지 않는다. writer lease는 재시도·TTL 회수 대상이 아니다.

## 리드 가드 훅

"lease가 걸린 동안 리드는 트리를 수정하지 않는다"와 "일꾼 예산이 남으면 리드는 코드를 쓰지 않는다"를 Claude Code의 PreToolUse 훅으로 강제한다. `npm run guard:settings`가 이 PC의 절대 경로로 된 훅 설정을 출력하고, 그 `hooks` 항목을 `~/.claude/settings.json`(또는 대상 저장소의 `.claude/settings.json`)에 합친다.

훅은 `Edit`, `Write`, `MultiEdit`, `NotebookEdit`의 대상 파일이 속한 Git 저장소의 제어 폴더를 읽는다.

MCP 도구(`mcp__*`)도 같은 표로 판정한다. MCP 도구는 이름만으로 쓰기·코드 실행 여부를 알 수 없어서, 아래 허용 목록에 있는 읽기 전용 도구만 항상 통과하고 나머지는 작업 중에 막는다. 대상 파일 필드가 일정하지 않으므로 Bash 가드처럼 cwd의 저장소를 기준으로 본다.

- 기본 허용(서버 이름은 직접 등록 `mcp__<서버>__*` 또는 플러그인 등록 `mcp__plugin_<서버>_<서버>__*`):
  - Serena(`serena`): `find_symbol`, `find_referencing_symbols`, `get_symbols_overview`, `search_for_pattern`, `find_file`, `list_dir`, `read_file`. 편집·셸·메모리 쓰기 도구는 넣지 않았다.
  - GitHub(`github`): `get_me`, `get_file_contents`, `get_commit`, `list_commits`, `list_branches`, `list_tags`, `get_tag`, `list_releases`, `get_latest_release`, `get_release_by_tag`, `search_code`, `search_commits`, `search_repositories`, `search_issues`, `search_pull_requests`, `issue_read`, `list_issues`, `get_label`, `list_issue_types`, `list_issue_fields`, `pull_request_read`, `list_pull_requests`, `actions_get`, `actions_list`, `get_job_logs`, `get_check_run`. 생성·수정·코멘트·병합·푸시·워크플로 실행·시크릿 스캔 도구는 넣지 않았다.
  - Context7(`context7`): `resolve-library-id`, `get-library-docs`, `query-docs`.
  - Google Drive(`google_drive`, claude.ai 커넥터 이름 `Google_Drive`·`claude_ai_Google_Drive`): `search_files`, `list_recent_files`, `get_file_metadata`, `get_file_permissions`, `read_file_content`, `download_file_content`. 기준 문서(SoT)가 드라이브에 있는 프로젝트용이다. 생성·수정·복사·공유·휴지통 도구는 넣지 않았다.
  - GitHub는 claude.ai 커넥터 이름 `claude_ai_GitHub`도 받는다.
  - 같은 서버를 다른 이름으로 등록했다면 기본 허용에 걸리지 않으므로 아래 운영자 추가를 쓴다.
- 운영자 추가: 읽기 전용임을 직접 확인한 도구를 `HF_LEAD_MCP_ALLOW=mcp__server__tool,...`처럼 정확한 전체 이름으로 적는다. 와일드카드는 받지 않는다.
- 이 검사는 도구 이름 기준의 협조적 가드다. 허용된 도구가 실제로 읽기만 하는지, MCP 서버가 cwd 밖의 다른 저장소를 다루는지는 확인하지 않는다.

| 상태 | 판정 |
|---|---|
| 상태 없음, 또는 CLOSE·BLOCKED·ARCHIVED | 허용 |
| 일꾼이 writer lease를 잡고 있음 | 차단 |
| lease 없이 진행 중인 단계(PLAN, REVIEW, VERIFY, TAKEOVER_REQUIRED 등) | 차단, 다음 동작 안내 |
| takeover로 리드가 lease를 받음 | 허용 |
| 상태 파일을 읽을 수 없음 | 차단 |

같은 설정에 **Stop 훅**도 들어 있다. 리드가 턴을 끝내려 할 때 작업 폴더(cwd)의 저장소에 진행 중인 작업이 리드 차례 단계(PLAN, REVIEW, VERIFY, REDO, ALTERNATIVE_REQUIRED, LEAD_DECISION_REQUIRED, 끝나지 않은 상담)에 있으면 한 번 막고 다음 동작을 알려 준다. 이미 한 번 막혀 이어 가는 중(`stop_hook_active`)이면 통과시키므로, 사용자 판단이 필요해 멈추는 경우 이유를 보고하고 다시 끝내면 된다. 일꾼 실행 중(EXECUTING), DECISION_REQUIRED, TAKEOVER_REQUIRED, RECOVERY_REQUIRED, 종료 단계와 상태를 읽지 못한 경우는 막지 않는다.

같은 설정에 **SessionStart 훅**(`startup|resume|compact`)도 있다. 대화가 요약되거나 새 세션이 시작될 때 cwd의 저장소에 끝나지 않은 작업이 있으면 작업 id, 단계, 일꾼, 라운드, 다음 동작과 `fusion-state.mjs next` 명령을 컨텍스트에 한 번 넣어, 요약이 작업 상태를 잃어도 리드가 이어 가게 한다. 진행 중인 작업이 없거나 상태를 읽지 못하면 아무것도 넣지 않는다(세션 시작을 막지 않는다). 모델을 부르지 않는다.

같은 설정에 **UserPromptSubmit 훅**도 있다. 프롬프트를 보낼 때 cwd의 저장소에 끝나지 않은 작업이 있으면 작업 상태 한 줄(`HF ▸ 작업 │ 단계 │ 일꾼 라운드/상한 │ 다음 동작`)을 `systemMessage`로 사용자 화면에만 보여 준다. 모델 컨텍스트와 토큰에는 들어가지 않고, 아무것도 막지 않는다. 작업이 없거나 상태를 읽지 못하면 아무것도 내지 않는다. 훅을 이미 설치했다면 `npm run guard:settings` 출력의 `UserPromptSubmit` 항목을 더한다.

Git 저장소 밖의 파일(스크래치 패드의 입력 JSON 등)은 막지 않는다. 일꾼 Sonnet은 `--safe-mode`로 떠서 사용자 훅이 꺼지므로 이 훅에 막히지 않는다. Bash·PowerShell을 통한 쓰기는 검사하지 않는다. 그 경로는 기존 보호 파일 스냅샷과 라운드 diff 검사가 잡는다.

## 작업 상태 표시

사용자가 Opus만 상대해도 "지금 어디까지 왔나"를 바로 볼 수 있게 상태 한 줄을 세 곳에서 보여 준다. 세 곳 모두 `scripts/status-line.mjs`의 같은 문장이다.

```
HF ▸ HF-test │ REVIEW 리뷰 차례 │ grok 1/3 │ 다음 review or delegate-review
```

| 곳 | 쓰는 법 | 보이는 화면 |
|---|---|---|
| 명령 | `node scripts/fusion-state.mjs line REPO_ROOT` | 어디서나(터미널에서 직접) |
| UserPromptSubmit 훅 | `npm run guard:settings` 출력에 포함 | 훅 메시지를 보이는 화면. VS Code에서 보이는지는 확인이 필요하다 |
| 프롬프트 위 띠 | `mods/hf-status` 모드([설치](../mods/hf-status/README.md)) | 터미널·데스크톱 앱. 모드 API가 VS Code는 띠 자리를 보장하지 않는다고 적고 있다 |

일꾼 라운드는 `사용 / 상한`이고 상한에 닿으면 `상한`이 붙는다(상한에 닿은 일꾼에게는 `lead-decision`이 REDO를 받지 않고 교체를 요구한다). 상담이 열려 있으면 `상담 열림`이 붙는다. 진행 중인 작업이 없거나(CLOSE·BLOCKED·ARCHIVED 포함) 상태를 읽지 못하면 아무것도 보이지 않는다. 표시 때문에 작업이 멈추는 일은 없다: 상태 파일만 읽고, 잠금을 잡지 않고, 모델을 부르지 않는다.

## 수용 테스트 자동 실행

brief에 `acceptance_commands`를 넣으면 컨트롤러가 명령을 직접 실행한다.

**red-first.** 명령이 처음 정해질 때(init 또는 첫 begin) 일꾼이 손대기 전의 트리에서 한 번 돌려 **실패하는지 확인한다.** 처음부터 통과하는 수용 테스트는 맞는 결과와 엉터리 결과를 가르지 못한다(테스트 필터가 아무것도 잡지 않거나 이미 통과하는 테스트를 가리킨 경우). 그래서 모두 통과하면 `ACCEPTANCE_ALREADY_GREEN`으로 작업을 시작하지 않는다. 리팩터처럼 처음부터 통과해야 정상인 작업은 `acceptance_baseline_green`에 이유를 적는다. 결과는 `acceptance-baseline-*.json`과 상태의 `acceptance_baseline`(`red`, `green-acknowledged`, `unchecked`)에 남는다. 기준 실행이 트리를 바꾸면 `ACCEPTANCE_DIRTY`로 거절한다. 라운드가 시작된 뒤 명령을 바꾸면 손대지 않은 트리가 없으므로 `unchecked`로만 기록한다.

| 시점 | 동작 |
|---|---|
| finish 직후(결과가 complete일 때) | 실행 후 `acceptance-N-finish.json`에 종료 코드, 소요 시간, 출력 SHA-256과 끝부분 4KB를 남긴다. 실패하면 리뷰 없이 실패 출력을 붙여 같은 일꾼에게 REDO로 돌린다(같은 실패 반복 시 일반 반려처럼 교체). 리드 takeover 라운드는 기록만 하고 리드가 판정한다 |
| VERIFY | finish 실행이 통과했고 트리와 무시된 파일이 그대로면 그 결과를 재사용한다. 아니면 다시 실행한다. 실패하면 REDO로 돌린다 |

### 정적 검사 관문

brief에 `static_commands`와 `static_protect`를 넣으면 컨트롤러가 수용 테스트 앞에서 정적 검사(린트, 타입 검사)를 같은 감독 실행기로 돌린다. 시작 전 트리에서 통과해야 하고, finish에서 실패하면 수용 실패와 함께 한 번의 재지시로 같은 일꾼에게 되돌린다. 기록은 `static-N-finish.json`, 지표는 `static_returns`, `static_ms`, `static_config_changes`다. 보호 설정 파일이 바뀌면 돌리지 않고 리드에게 올린다. 자세한 규칙은 [static-gate.md](static-gate.md).

brief에 `regression_tests`를 넣으면 컨트롤러가 위임 리뷰 전(수용 테스트를 처음 통과한 라운드, 앞선 검사가 통과하지 못한 뒤의 라운드, 테이크오버 라운드)과 VERIFY 직전에 바뀐 파일에 닿는 기존 시험을 병렬로 돌리고, 실패만 순차로 다시 돌려 HEAD와 비교한다. 리드 토큰은 쓰지 않는다. 오토파일럿은 VERIFY에 닿으면 `regression`을 먼저 부르고, 회귀가 있으면 리드에게 오지 않고 같은 일꾼에게 돌아간다. 기록은 `regression-N-<시각>.json`(가까운 순서의 선정 파일, 예산 때문에 못 돌린 `not_run`과 확인하지 못한 `unconfirmed`, 재실행도 이름 없이 시간 초과로 끝나 HEAD와 비교하지 않은 `timed_out`, `coverage`, 병렬에서 실패했다가 순차로 통과한 `flaky`, 시작 때부터 실패하던 `pre_existing`, `regressions`, 실행마다 단계·시간·시간 초과를 적은 `runs`, 하드 끝 `hard_limit_ms`)이고 `verification.json`의 `regression`에 연결된다. 대형 벤치마크 브리프에는 채점과 같은 `tests/*.test.mjs` 선정이 들어 있다. 프로세스 트리를 검사하는 시험은 병렬로 돌면 서로 흔들 수 있어서(`scripts/run-tests.mjs`) 병렬 결과는 증거로 쓰지 않고 순차 재실행 결과만 쓴다.

### AC 추적표와 PR 초안

brief에 `acceptance_map`을 넣으면 수용 기준 ID와 그 기준을 증명하는 수용 명령이 이어진다.

```json
{"success_criteria":["AC1: 재시도 3회","AC2: 로그 한 번"],
 "acceptance_commands":["npm test -- retry"],
 "acceptance_map":{"AC1":["npm test -- retry"]}}
```

- 키는 `success_criteria`에 나오는 AC ID여야 하고, 명령은 `acceptance_commands`의 문자열을 그대로 옮겨야 한다.
- 매핑된 명령이 실패하면 반려 사유가 `AC1 Acceptance: <명령>`이 된다. 같은 AC로 두 번 반려되는 일꾼은 교체 규칙에 걸린다.
- CLOSE 때 AC별 판정을 `verification.json`의 `ac_table`과 상태의 `ac_table`에 남긴다. `PASS`는 컨트롤러가 실행한 명령이 모두 통과한 기준, `REVIEWED`는 명령 없이 리뷰로만 확인된 기준이다. 매핑된 명령이 통과하지 않은 기준이 있으면 CLOSE하지 않는다(`AC_NOT_PROVEN`).
- CLOSE 때 제어 폴더의 작업 디렉터리에 `pr-draft.md`(제목, 변경 파일, AC 표, 라운드별 판정, 남은 위험)를 쓴다. 저장소에는 쓰지 않고 커밋·푸시도 하지 않는다. `report`가 경로(`pr_draft`)와 `ac_table`을 돌려준다.

`status --summary`에 마지막 실행 결과가 나온다. 컨트롤러가 되돌린 라운드는 리뷰 기록의 `reviewed_by`가 `controller`이고 지표에는 `acceptance_returns`로 센다.

일꾼이 미완료라고 보고한 라운드는 자동으로 되돌리지 않고 증거로만 리드에게 보인다. 예외는 `failed`이면서 리드에게 묻지 않은(`needs_lead_decision:false`) 결과다. 질문이 없으므로 수용·정적 검사가 실패하면 같은 일꾼에게 한 번 되돌리고, 리뷰 기록에 `worker_status:"failed"`를 남긴다. 수용 테스트가 통과했는데 일꾼이 덜 끝냈다고 `failed`로 보고한 경우도 한 번 되돌린다. 이때는 일꾼 자신의 보고(`summary`, `unresolved`)가 `blocking_criteria`의 "Unfinished by the worker's own report: …"로 명령서가 된다. 승인하지는 않는다(4회차 L02 1라운드). 같은 일꾼이 바로 다음 라운드에도 `failed`를 내면 다시 되돌리지 않고 리드에게 올린다. `blocked`와 `needs_decision`은 그대로 리드에게 간다.

일꾼이 리드에게 물은 라운드(`needs_lead_decision:true` 또는 `needs_decision`)를 리뷰나 `decide` 없이 넘기면, 다음 `begin`은 `WORKER_QUESTION_UNANSWERED`로 거부하고 `next`는 `decide`를 권한다. 수용 검사가 다른 이유로 막혀 `recover`로 REDO가 된 경우가 그렇다. 리드는 REDO·ALTERNATIVE_REQUIRED에서도 `decide {decision}`으로 답할 수 있고, 단계는 바뀌지 않는다. 답은 다음 일꾼 지시의 맨 앞에 "Lead answer to the question round N asked: …"로 간다. 질문이 더는 해당하지 않으면 그렇게 답한다. 5회차 L03에서 2라운드 Terra가 보호 테스트와 브리프 중 무엇을 따를지 물었는데, 수용 검사가 다른 세션의 프로세스에 막혀 `recover`가 REDO로 넘기면서 아무도 질문을 읽지 않았다. 리드의 3라운드 지시는 같은 테스트와 다시 충돌했고, 3라운드는 30분 뒤 같은 질문을 다시 했다.

테스트 실행은 저장소 코드 실행이다. 그래서 다음을 지킨다.

- 명령은 리드가 쓴 brief에서만 받는다. 저장소의 `hyperfusion.config.json`은 일꾼이 고칠 수 있으므로 명령 출처가 아니다.
- 일꾼과 같은 걸러진 환경변수로 실행한다. 리드의 비밀값은 넘어가지 않는다. `CI=1`, `PYTHONDONTWRITEBYTECODE=1`을 붙인다.
- 스냅샷이 보지 않는 무시된 파일(`node_modules/dep/index.js`, `dist/` 등)은 라운드 시작 때 목록과 메타데이터(크기, 수정·변경 시각, 모드, inode)를 남기고 실행 직전에 비교한다. 바뀐 것이 있으면 실행하지 않고 `skipped`로 리드에게 보인다. 리드가 확인한 뒤 `verify`에 `acceptance_trust_ignored:true`를 주면 실행한다. 무시된 파일이 20만 개를 넘으면 비교할 수 없어 같은 방식으로 건너뛴다.
- 실행되지 않는 테스트 산출물(`coverage/`, `.nyc_output/`, `.pytest_cache/`, `test-results/`, `node_modules/.cache/`, `*.log`, `.coverage`)은 비교에서 뺀다. 빌드 산출물처럼 실행되는 것은 기본으로 빼지 않는다. 일꾼의 빌드가 `dist/`를 다시 만드는 작업이면 brief의 `acceptance_artifacts`에 알고 적는다(예: `["dist/**"]`). 일꾼이 그 폴더에 코드를 심어 컨트롤러 권한으로 실행되게 할 수 있어서 기본으로는 빼지 않는다. 건너뛴 기록의 `reason`과 `ignored_changes`가 어떤 파일 때문인지 알려 준다.
- 저장소 전체에 같은 산출물(예: 일꾼의 `npm test`가 매 라운드 바꾸는 vitest 기록 `node_modules/.vite/vitest/`, 테스트가 읽지 않는 `dist/`)이 반복해서 건너뜀을 만들면, 운영자가 환경변수 `HF_ACCEPTANCE_IGNORED_ALLOW=dist/**,node_modules/.vite/vitest/**`를 그 저장소의 세션에만 켠다([configuration](configuration.md#보안-관련-환경변수)). 근거는 그 저장소의 테스트와 설정이 해당 폴더를 읽지 않는다는 운영자의 확인이다. `node_modules/` 전체나 모든 무시 파일은 열 수 없고, 그 밖의 무시 파일 변경은 계속 건너뛰며 리드가 `acceptance_trust_ignored:true`로 넘긴다. 켠 라운드의 수용 기록에는 `operator_ignored_allow`가 남는다. 작업 도중에 켜도 기존 기준 기록이 어긋나지 않는다(허용 경로는 양쪽에서 같이 뺀다).
- 리팩터링처럼 수정 전에도 명령이 통과하는 작업은 `verification: {"kind":"preserve","protect":["spec/**"]}`와 `acceptance_baseline_green`으로 연다. red-first 대신 컨트롤러가 보호 경로(테스트·픽스처)의 파일이 작업을 시작한 뒤 하나도 바뀌지 않았음을 finish와 verify에서 확인한다. 일꾼이 테스트를 약하게 고쳐 통과시키는 길을 막는 장치라서, 보호 경로는 `scope.paths` 밖에 있어야 하고 리드가 범위 밖 변경을 받아들여도 풀리지 않는다. autopilot은 이 작업의 baseline이 `green-acknowledged`면 시작한다(waiver만 있고 `verification`이 없으면 예전처럼 거절).
- 명령이 추적 파일이나 무시되지 않은 새 파일을 만들면 RECOVERY_REQUIRED가 된다. 테스트 출력은 `.gitignore`에 넣는다.
- 기준 트리 검사·finish·verify의 수용 명령 모두 별도 감독 프로세스에서 실행한다. 실행 전 프로세스 목록과 실행 중 관측을 바탕으로 PID·생성 시각을 비교한다. 부모가 먼저 끝나도 잔존 자손이나 출처를 확인할 수 없는 새 고아 프로세스가 있으면 성공으로 처리하지 않는다. 조회 실패나 감독 프로세스 중단도 RECOVERY_REQUIRED로 처리하며, finish의 writer lease는 유지한다.
- 제어 디렉터리의 `locks/acceptance.json`은 실행 중 표식이다. 종료 증거가 없으면 남겨 두고 새 init·begin·verify를 막는다. 리드가 남은 프로세스를 중지한 뒤 `recover` 또는 `archive`에 `quiescent:true`와 사유(lease가 있으면 token도)를 제공해야 해제된다. 검증에서 성공 기록을 재사용하려면 그 기록에도 종료 증거가 있어야 한다.

변경 시각 비교는 수정 시각만 되돌린 위장은 잡지만 내용 해시는 아니다. 일꾼 CLI가 저장소 안 무시된 위치에 자기 파일을 쓰면 매번 건너뛰게 되므로 그 경로를 `acceptance_artifacts`에 적는다.

프로세스 관측은 OS 격리가 아니다. 새 고아 프로세스가 다른 작업에서 생겼어도 출처를 확인할 수 없으면 멈추며, 관측 사이에 다른 기존 프로세스로 재연결된 자손까지 완전히 추적하지는 못한다. 협조적 테스트를 전제로 하며 악성 저장소 코드에는 별도 OS 격리가 필요하다.

## 재검수 라운드 diff

REDO 뒤 리드가 같은 누적 diff를 처음부터 다시 읽지 않도록, 2라운드부터 이번 라운드가 바꾼 줄만 보는 읽기 전용 보기가 있다.

```sh
node scripts/fusion-state.mjs round-diff REPO
```

- begin은 라운드를 시작할 때 HEAD와 다른 파일(수정·삭제·추적되지 않은 파일)의 내용을 제어 폴더의 `round-base-N.json`에 남긴다. 텍스트 파일만, 파일당 512KiB·합계 4MiB까지 저장하고 나머지(바이너리, 크기 초과, 심볼릭 링크)는 `omitted`로 기록한다. 기록에 실패해도 라운드는 막지 않는다.
- `round-diff`는 라운드 시작 스냅샷(`base-N.json`)과 지금 트리를 비교해, 바뀐 파일마다 저장한 내용(없으면 HEAD)과의 unified diff를 낸다. 라운드 중에 생긴 파일은 `added`, 바이너리는 `binary`, 기준이 없거나 편집량·줄 수 상한을 넘으면 `unavailable`과 사유를 낸다. 출력 크기는 기본 60,000자이며 넘친 파일은 경로만 `omitted`에 남는다(`{"char_budget":N}`로 조정).
- 1라운드, 기준 기록이 없는 작업(이전 버전에서 시작), 기록과 라운드 스냅샷이 맞지 않는 경우는 `available:false`와 사유(`FIRST_ROUND`, `ROUND_BASE_NOT_RECORDED`, `ROUND_BASE_MISMATCH`)만 낸다.
- 결과는 `authoritative:false`다. 승인·CLOSE는 여전히 누적 diff(`git diff HEAD`)와 모든 성공 기준을 대상으로 하며, 이 보기는 어디를 다시 읽을지 고르는 데만 쓴다. 파일 쓰기·모델 호출·상태 변경은 하지 않는다.

## 리드 게이트 묶음

오토파일럿이 리드가 읽고 정해야 하는 자리에서 멈추면, 판정에 필요한 것을 한 묶음으로 결과의 `gate`에 싣는다. 해당 정지는 `AUTOPILOT_PENDING_REVIEW`, `AUTOPILOT_WORKER_INCOMPLETE`, `AUTOPILOT_ACCEPTANCE_UNVERIFIED`, `LEAD_DECISION_REQUIRED`, `DECISION_REQUIRED`, `TAKEOVER_REQUIRED`, `BLOCKED`다. `VERIFY`와 `CLOSE`에는 싣지 않는다. 오토파일럿 없이 진행한 작업에서는 같은 보기를 직접 부른다.

```sh
node scripts/fusion-state.mjs gate-packet REPO
```

- `pending_review`: 보류된 위임 판정의 이유(`not_converging`, `rejection_without_evidence`, `risk_paths`), 반려 기준, 수렴 보류면 앞선 반려 라운드 수와 판정 규칙(`decision_rule`).
- `findings`: 이번 라운드 리뷰 지적을 심각도 순으로 8개까지(넘친 수는 `omitted`). 지적마다 위치, 이슈, 제안, 같은 파일·같은 기준으로 앞 라운드에 나온 적이 있으면 그 라운드, 리뷰어가 적은 재현(`repro`), 그리고 지적한 줄 앞뒤 3줄(`code`, 지적한 줄은 `>`로 표시)이 붙는다. 코드는 리뷰한 스냅샷(`post-N.json`)과 해시가 같은, 범위 안의 일반 텍스트 파일에서만 읽고 비밀값은 가린다. 그렇지 않으면 `code_missing`에 이유를 적는다.
- `takeover`: `TAKEOVER_REQUIRED`로 멈췄을 때만. 지시형 테이크오버 후보(`directed_candidates`), 후보별 셸 범위(`shell`: `own`·`rules`·`none`), 추천(`recommended`), 규칙(`rule`). 리드는 `next`를 따로 부르지 않고 수정 목록을 써서 begin한다([런타임](runtime.md)).
- `worker_report`: 일꾼이 보고한 상태, 미해결 항목, 위험, 요약, 그리고 재현을 시험으로 돌린 결과(`repro_results`, [검수 프로토콜](review-protocol.md)의 반려 근거). `acceptance`: 이번 라운드 수용 명령별 결과(수용을 돌리지 않은 라운드에는 없다). `round_changed_files`, 최근 6건의 `review_history`, `evidence` 패킷의 신호 10개까지.
- 결과는 `authoritative:false`다. 모델 호출·파일 쓰기·상태 변경을 하지 않고, 컨트롤러 검사는 그대로 적용된다. 그림자 제안은 일치율을 부풀리지 않도록 싣지 않는다.
- 오토파일럿 출력은 한 줄 JSON이다. 리드가 `tail -40`처럼 끝만 읽어도 묶음이 잘리지 않는다.
- 계기: 2026-12-09 `worker_brief` large L01에서 리드 토큰의 87~93%가 오토파일럿 정지 뒤에 쓰였다. 정지마다 6~14턴을 작업 폴더 목록, 리뷰·결과 JSON 파싱, 지적한 소스 줄 읽기에 썼고, 턴마다 100~190K 문맥을 다시 읽었다. 같은 기록으로 만든 묶음은 15KB였고 지적 8개 모두에 코드 줄이 붙었다.

## 비용·시간 상한

설정의 `limits` 또는 init brief의 `limits`:

```json
{"limits": {"max_cost_usd": 1.5, "max_wall_ms": 900000}}
```

init 시각부터 전체 경과 시간을 세고, 구현·상담·리뷰의 보고된 비용을 합산한다. 상한에 도달하면 다음 begin은 BLOCKED로 정산되고 새 일꾼을 시작하지 않는다. 브리지도 실행 직전 검사하고, 일꾼 timeout을 남은 시간으로 줄인다. 수용 테스트의 기준 트리 검사·finish·verify 역시 명령마다 남은 시간을 검사하고 timeout을 줄인다. 기한이 지나면 후속 명령을 실행하거나 이전 성공 증거를 재사용해 CLOSE하지 않는다. 정지가 확인되면 BLOCKED로 정산하고 lease를 해제하며, 정지가 불확실하면 RECOVERY_REQUIRED에서 lease와 실행 중 표식을 유지한다. 이미 나온 결과의 범위·스냅샷 검사는 계속 수행할 수 있다.

시간 상한은 새 작업과 수용 명령 실행을 제한한다. 프로세스 조회·트리 중지·종료 재확인에 필요한 시간은 안전을 위해 기한 이후에도 사용할 수 있으므로 CLI의 반환 시간이 상한과 같지는 않다.

비용은 청구액이 아니라 CLI 보고액이다. Antigravity와 보고되지 않은 비용을 0으로 추정하지 않으며 `budget.cost_complete:false`로 표시한다. 보고된 비용만으로 상한에 도달해도 다음 호출은 막는다. 실행 중의 비용은 실시간으로 알 수 없어 한 라운드가 비용 상한을 넘길 수 있다. 시간 제한은 컨트롤러 호출과 감독 중인 프로세스에 적용되며 리드의 대화 자체를 종료하지 않는다.

## 독립 worktree 병렬 작업

```sh
node scripts/worktree.mjs create REPO task-A
node scripts/worktree.mjs create REPO task-B
node scripts/worktree.mjs list REPO
```

반환된 각 `workspace`에서 init부터 검수까지 실행한다. 각 worktree의 상태·스냅샷·writer lease는 별도 제어 디렉터리에 저장되어 병렬 실행할 수 있다. 시작점은 원본 저장소의 HEAD이며 미커밋 소스 변경은 복사하지 않는다. 로컬 `hyperfusion.config.json`만 정책 보존을 위해 복사한다.

원본 프로젝트의 승인·마일스톤을 worktree 사이에서 자동 정산하지 않는다. 각 worktree는 독립 작업이고 사용자가 승인한 계획에 따라 리드가 조정한다. 기억 워크스페이스를 공유하려면 기존 `memory.mjs bind` 절차를 거친다. worktree 경쟁의 승자 선택, 자동 merge, 자동 commit은 구현하지 않는다. 실제 변경을 원본에 반영하기 전에 결과를 각각 검수한다.

종료 후 `remove REPO TASK_ID INPUT.json|-`에 `{"quiescent":true}`를 넘긴다. 남은 writer, 상담, 미완료 상태 또는 Git 변경·미추적 파일이 있으면 삭제하지 않는다. 강제 삭제 없이 변경을 보존한다. 작업 제어 기록은 삭제하지 않는다.

## 실제 CLI 스모크

```powershell
$env:HF_LIVE = '1'
$env:HF_LIVE_EXECUTOR = 'sonnet'
npm run test:live
```

임시 저장소에서 파일 하나를 실제 모델로 고치고 finish·review·verify까지 확인한다. HF_LIVE가 1일 때만 실행하며 기본 테스트와 CI에서는 건너뛴다. 지정한 CLI의 설치·인증과 모델 호출 비용이 필요하다. HF_LIVE_EXECUTOR는 grok·antigravity·sonnet·luna 중 하나다.


### doctor 계약 스모크

`node setup-doctor.mjs REPO --smoke`는 설치된 일꾼마다, `--smoke=grok,haiku`는 지정한 일꾼만, **임시 저장소에서** 아주 작은 작업 하나(`hf-smoke.txt`를 `ok`로 바꾸기)를 실제로 시킨다. CLI 플래그, 출력 형식, 결과 계약, 실제 파일 변경, finish 검증까지 지금 설치된 CLI 버전으로 통과하는지 본다. 깨지면 `smoke` 검사가 실패하고 어느 일꾼이 어느 단계(`init`, `begin`, `execute`, `finish`, `output`)에서 깨졌는지 나온다. 실제 모델을 부르므로 비용이 들고, 대상 저장소와 그 제어 폴더는 건드리지 않는다. CLI 업데이트 뒤 아침에 한 번 돌리면 누가 고장 났는지 바로 나온다. Sol은 구현하지 않으므로 대상이 아니다.

## 외부 전송 마스킹

브리지가 원본 dispatch를 재검증한 다음, 모델로 보내기 직전에 공통 마스킹을 적용한다. 구현과 상담·리뷰 모두 적용되며 stdin, Grok prompt 파일, Antigravity `-p` 인자를 처리한다. 이메일, IPv4/IPv6, 알려진 API 키·JWT·Bearer 토큰·PEM 개인키, 비밀번호·키·비밀값 할당을 `[REDACTED:종류]`로 바꾼다.

한국·일본 개인 식별번호도 같은 방식으로 가린다. 전각 숫자·전각 하이픈·장음 부호(`ー`)는 반각으로 접어서 찾고, 원문의 같은 위치를 바꾼다. 숫자는 영숫자·하이픈과 붙어 있으면 보지 않는다(해시·버전·경로 조각).

| 종류 | 조건 |
|---|---|
| `rrn` 주민·외국인등록번호 | 생년월일이 유효하고, 하이픈·공백이 있거나 체크섬이 맞거나 앞 30자 안에 `주민`·`외국인등록`이 있을 때. 2020년 10월 이후 번호는 체크섬이 없어서 붙여 쓴 13자리는 키워드가 필요하다 |
| `my-number` 마이넘버 | 12자리. `マイナンバー`·`個人番号` 키워드가 있거나, 4-4-4로 나뉘고 검사용 숫자가 맞을 때 |
| `phone` | 한국 휴대폰·070·지역번호, 일본 070/080/090/050·10자리 유선(`03-1234-5678`, `03(1234)5678`), `+82`·`+81`. 구분자는 같은 문자로 써야 한다 |
| `card` | 14–19자리, Luhn과 카드사 BIN 표를 통과할 때 |
| `bank-account` | 하이픈 있는 10–14자리 + 은행·`계좌`·`口座` 키워드, 또는 일본 7자리 + `口座`·`普通`·`当座` 키워드 |
| `passport` | 한국 `M12345678`·`M123A4567`, 일본 `TK1234567`. `여권`·`旅券`·`パスポート`·`passport` 키워드 필요 |
| `driver-license` | 한국 지역코드 2-2-6-2, 일본 12자리 + `免許` 키워드 |
| `residence-card` 재류카드 | 영문 2 + 숫자 8 + 영문 2 |
| `pension-number` 기초연금번호 | 4+6자리 + `年金` 키워드 |

JSON 값은 필드 이름도 키워드로 본다. `{"passport":"M12345678"}`은 가려지고 `{"note":"M12345678"}`은 그대로 간다. 이름·주소는 찾지 않는다(정규식으로 가릴 수 없다). 경로·작업 ID 필드에 전화번호 같은 식별번호가 있으면 다른 민감 패턴과 같이 `REDACTION_UNSAFE`로 거절한다. brief, diff, 이전 결과, prior_experience에 포함된 JSON과 다시 인코딩된 JSON도 처리한다. 원본 객체는 바꾸지 않는다.

이미지 해상도 표기 파일명(`icon@16.png`, `logo@2x.png`, `hero@1.5x.webp`)은 이메일로 보지 않는다. `@` 뒤가 "해상도 표기 + 이미지 확장자"이면 그런 주소는 존재할 수 없다. 좁게 잡아서 `alice@example.com.txt`처럼 실제 이메일이 든 파일명은 그대로 마스킹하고, 경로 필드에서는 `REDACTION_UNSAFE`로 거절한다. 그 밖의 `이름@버전.확장자` 파일명은 아직 이메일로 보일 수 있다.

비밀번호 등 민감값 할당은 값 안에 이미 `[REDACTED:…]`가 있어도 전체를 가린다. 키가 먼저 일부만 가려졌거나 사용자가 표식을 입력했어도 나머지 값이 전송되지 않는다.

작업 ID·필수 경로·CLI 규칙을 가리면 결과의 출처나 파일 접근이 깨질 수 있다. 그런 필드에서 민감 패턴을 찾으면 `REDACTION_UNSAFE`로 실행을 거절한다. 이름·경로를 정리한 뒤 새 요청을 작성해야 한다. 저장소 설정으로 마스킹을 끌 수 없다. 환경변수는 기존 허용 목록을 유지하며, 도움말 프로브에도 같은 필터를 적용한다. CLI 자체 인증에 필요한 벤더 변수와 운영자가 `HF_ENV_PASS`로 허용한 값은 유지한다.

`redaction-<라운드 또는 상담>.json`에는 종류별 개수만 기록한다. 원본 dispatch·brief·결과·envelope는 로컬 감사 기록으로 보존되므로 제어 디렉터리의 접근 권한도 관리해야 한다. 패턴 필터는 모든 비밀을 판별하는 DLP가 아니다. CLI가 Read/Grep 등의 도구로 저장소 파일을 직접 읽거나 세션에 이미 남아 있는 내용에는 이 필터가 적용되지 않는다. 회사 코드 전체의 외부 전송을 막아야 한다면 파일 접근·격리·벤더 정책을 별도로 적용해야 한다.

## 오토파일럿

오토파일럿은 `acceptance_baseline`이 `red`인 작업만 진행한다. `green-acknowledged`나 `unchecked`면 `AUTOPILOT_ACCEPTANCE_NOT_RED`로 멈춘다(실질적인 관문이 수용 테스트이기 때문이다). 단, `verification:{kind:"preserve"}` 작업은 반대로 `green-acknowledged`(수정 전에도 통과 + 보호 경로 불변)일 때만 진행한다.

리드가 범위·수용 기준·`acceptance_commands`를 정해 init한 작업에서 실행한다. classic 리뷰에서는 `review.auto_apply:true`가 필수이고(`review.strategy:"lead-gated-adaptive"`는 어차피 리드 게이트에서 멈추므로 요구하지 않는다), 리뷰 설정이 lead여도 이 명령을 호출하면 다른 모델에게 리뷰를 위임한다. 독립 리뷰어가 설치되지 않았거나 판정을 적용할 수 없으면 리드에게 제어를 반환한다.

```sh
node scripts/fusion-state.mjs autopilot REPO
```

JSON 파일 또는 stdin(`-`)으로 `{"max_steps":64}`를 줄 수 있다(기본 64, 1~256). 별도 데몬은 아니며 명령이 실행되는 동안 begin → 브리지 → finish → delegate-review → 리뷰 브리지 → consult-finish를 반복한다. 각 호출은 한 단계다. 재지시에는 최신 brief와 `lead_feedback:"@review"`를 사용하고, 교체 대상은 기존 컨트롤러가 선택한다.

**게이트에 답한 뒤에는 다시 켠다.** 오토파일럿이 리드 게이트에서 멈춰도 리드가 답하고 나면 다음 라운드는 다시 오토파일럿에 맡긴다. REDO·ALTERNATIVE에서 그대로 켜면 리뷰 지적을 넘겨 begin한다. 리드가 직접 지시(`lead_feedback`)를 쓰려면 begin한 뒤 켠다. 그러면 일꾼 실행부터 이어 간다. REVIEW에서 켜면 독립 리뷰부터 돈다(위임 리뷰 설정이어도 같다). `next`는 이 단계들에서 오토파일럿을 `prefer` 또는 `action`으로 낸다. 계기는 2026-11-29 L02 4회차다. 1라운드 뒤 오토파일럿이 멈추자 리드가 2~8라운드의 begin, 브리지, finish, 리뷰 위임, 리뷰 브리지, consult-finish를 손으로 돌렸다. 리드 메시지 76개, 입력 환산 966K로 그 과제 리드 비용(1150K)의 84%였다.

VERIFY, LEAD_DECISION_REQUIRED, DECISION_REQUIRED, BLOCKED, TAKEOVER_REQUIRED, RECOVERY_REQUIRED, CLOSE, ARCHIVED에서 멈춘다. `lead-gated-adaptive`는 위임 리뷰가 만장일치여도 여기서 멈추고 `lead-decision`을 기다린다. 최종 verify·설계 결정·takeover·복구는 리드가 한다. 실패한 수용 테스트는 기존 규칙대로 피드백을 붙여 재시도하지만, 무시된 실행 입력 변경으로 테스트를 건너뛴 경우에는 멈춘다. 트리·HEAD/index·범위 검사, 라운드/리뷰 예산과 비용·시간 상한을 그대로 적용한다. 비용 상한은 보고된 비용만 계산하며, 보고되지 않은 비용은 보장하지 못한다.

**재량권(delegation)이 있는 작업.** 리드가 init에서 `delegation:{policy:"standard-auto",reason}`을 준 STANDARD 작업은 오토파일럿이 리드 게이트에서 멈추지 않고 이어 간다: 컨트롤러가 조건을 전부 확인했을 때만 `policy-approve`로 라운드를 승인하고(`authority.source: delegated-policy`로 기록), `verify`까지 진행해 CLOSE에 닿는다. 일꾼이 결과 없이 일시 장애로 끝났고 종료 증명·트리 불변·예산이 맞으면 `auto-recover`로 되돌려 REDO에서 다시 시도한다(작업당 2번까지, 권한·로그인·한도 실패는 제외). 한도에 걸린 구현 라운드는 재량권이 없어도 같은 증거가 맞으면 되돌려 다른 CLI의 일꾼에게 넘긴다([한도](failure-protocol.md#사용량요금-한도-provider_limit)). 리뷰어가 한도·장애로 못 끝냈으면 `auto-substitute-review`로 다른 회사 모델에게 다시 맡긴다. 조건이 하나라도 부족하면 승인하지 않고 이유와 함께 리드 게이트에 남는다. 규칙 전문은 [universal-supervisor](universal-supervisor.md), 재량권이 실제로 얼마나 개입을 줄였는지는 `report`의 `lead_load`로 본다.

**반려 위임(redo_delegation)이 있는 작업.** 승인 권한과 별개로, 리드가 init에서 `redo_delegation:{reason,max_redos}`(1~2, 기본 2)를 준 STANDARD 작업은 필수 리뷰어 전원이 AC ID와 파일·줄 근거를 들어 redo라고 하면 컨트롤러가 같은 일꾼에게 돌려보낸다. 오토파일럿은 그대로 다음 라운드로 이어 가고, 조건이 하나라도 부족하면 리드 게이트에서 멈춘다. 조건과 패킷의 `delegated_redos`는 [universal-supervisor](universal-supervisor.md#반려-위임).

오토파일럿 브리지는 프로세스 표를 관측하고 PID와 생성 시각으로 자손을 추적해 `quiescence-*.json`에 정지 증거를 남긴다. 확인 불가·잔존 자손·불확실한 종료에서는 자동 finish하지 않고 writer lease 또는 open_consult를 유지한다. 리뷰어 증명이 남은 프로세스를 적고 실패했으면 `executor-bridge.mjs <repo> --recheck-consult <상담 ID>`로 그 프로세스가 사라졌는지 다시 확인한다(오토파일럿은 한 번 자동으로 한다). 통과하면 `consult-finish`가 이어진다([실행 런타임](executor-runtime.md)). 관측 사이에 부모 연결을 끊고 빠져나간 프로세스까지 완전히 추적하는 OS 격리는 아니다. 그런 실행이 가능한 회사 환경에서는 별도 프로세스 격리가 필요하다.

동시 실행은 `autopilot.lock`으로 막으며, 실행 장부는 작업 폴더의 `autopilot-<UUID>.json`에 남긴다. 반환값은 `NEEDS_LEAD`, 현재 단계, 중단 사유, 수행 단계 수와 다음 동작을 담는다. 단계 상한·중단·전송 실패 후에는 status와 장부를 확인한다. 기존 launch 표식이나 open_consult가 있으면 재실행하거나 결과만 보고 자동 finish하지 않는다. 리드가 정지를 확인하고 finish/consult-finish 또는 recover한 후 다시 실행한다. 자동 commit·push나 프로젝트 승인·범위 확대는 하지 않는다.

## 호스트 회계 훅 갱신

0.21.0부터 `npm run guard:settings` 출력에는 `lead-usage.mjs --hook`이 들어 있다. 기존 PreToolUse/Edit·Write 가드와 Stop 가드를 보존하면서 SessionStart/UserPromptSubmit/PreToolUse(Bash)의 연결 명령 및 Stop/SessionEnd/StopFailure의 수집 명령을 병합한다. 기존 설치에서도 UserPromptSubmit만 추가하는 것으로는 자동 회계가 켜지지 않는다. transcript를 복사하지 않고 종료된 작업의 지표를 업데이트하며, 실패한 수집은 종료를 막지 않는다. 수동 관측과 scope·파일럿 조건은 [metrics-policy](metrics-policy.md)를 따른다.
