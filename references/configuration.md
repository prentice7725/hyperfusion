# 설정

적응형 리뷰(`lead-gated-adaptive`, External-First 배치) 설정 예시는 [hyperfusion.v03.config.example.json](../hyperfusion.v03.config.example.json), 실제 동작과 한계는 [universal-supervisor.md](universal-supervisor.md)를 따른다. 설정 파일이 없으면 아래 classic 기본값을 쓰고, 적응형 리뷰는 명시적으로 선택한다. 작업 감시는 설정과 상관없이 늘 켜져 있다.

대상 저장소 루트의 `hyperfusion.config.json`(선택)을 읽는다. 없으면 다음을 쓴다.
```json
{
  "lead": "opus",
  "lead_model": "claude-opus-5-5",
  "lead_takeover": true,
  "external": {"default": "auto", "available": ["grok", "antigravity", "sonnet"]},
  "executors": {"antigravity": {"sandbox": true}},
  "routing": {"rules": "기본 배치표(routing.md)", "learn": true, "min_samples": 3, "demote_below": 0.4}
}
```

- `default: "auto"`면 작업마다 router가 일꾼을 고른다([routing.md](routing.md)). 호출 시 `--executor`가 그 작업의 선택을 덮어쓴다. 설정은 init 때 상태에 고정되며 진행 중 작업에는 영향이 없다.
- `available`은 사용자가 고용한 일꾼 명단이다. 한 명만 넣으면 교체 없이 그 일꾼을 예산 끝까지 돌린다.
- `lead_takeover:false`면 모든 일꾼이 모두 소진됐을 때 리드가 코드를 쓰지 않고 BLOCKED로 끝난다.
- `executors.<이름>.timeout_ms`: 일꾼 한 번 실행의 상한. 기본값은 구현 라운드 2,400,000(40분), 리뷰·상담 1,200,000(20분)이다. 값을 주면 두 경우 모두 그 값을 쓴다. Windows에서 agy가 멈추는 문제가 있으면 짧게 잡는다.
- `executors.antigravity.sandbox:false`는 바깥 샌드박스 안에서 agy `--sandbox`가 시작되지 못할 때만 쓴다(`sandbox_apply: Operation not permitted`). 저장소 안의 설정 파일은 일꾼이나 복제한 저장소가 쓴 것일 수 있으므로, **운영자가 환경변수 `HF_ALLOW_UNSANDBOXED=1`을 직접 설정해야만** 받아들여진다(없으면 설정 오류). 허용해도 상담·리뷰는 항상 `--sandbox`로 실행한다. 끄면 구현 라운드의 agy 터미널 실행이 제한되지 않는다는 점을 사용자에게 알린다.
- `lead: sol|astra` 등 main 브랜치(Codex 리드) 설정은 거절한다. 조용히 변환하지 않는다.
- `lead_model`에는 `claude-opus-*`나 `claude-fable-*`를 적을 수 있다. 실제 리드는 호스트 훅이나 `HF_LEAD_MODEL`이 정하고, 적은 값과 계열이 다르면 init이 거절한다.

| 역할 | 누구 | 예산 |
|---|---|---|
| 리드 | Claude Opus 5.5 (호스트) | 계획·검수 무제한, 코드 작성은 takeover 1회 |
| 일꾼 | Grok (`grok`) | 3라운드 |
| 일꾼 | Antigravity (`agy`) | 3라운드 |
| 일꾼 | Sonnet (`claude --model claude-sonnet-5-5`) | 3라운드 |
| auto | 배치표 + 실적 + 설치 상태로 선택 | — |

## Fable 리드와 Opus 일꾼

Claude Code에서 리드가 Fable(`claude-fable-5-2`)이면 Opus가 일꾼이 된다. Fable을 쓸 수 있는 요금제(Max 등)에서만 생기는 경우다. 요금제를 직접 알아내지 않고, 호스트가 보고한 리드 모델로 판단한다. 리드가 Opus면 지금과 같고 Opus는 일꾼이 아니다.

- **리뷰·상담 전용.** `claude --model claude-opus-5-5`로 돌고, 리뷰 강도는 max다. `--executor opus`로 고를 수 없고 자동 배정도 받지 않는다.
- **리뷰어 명단.** init이 `review.reviewers` 끝에 Opus를 넣는다. 팀 파일이 Opus를 켜지 않았거나 벤더 정책이 Anthropic을 막으면 넣지 않는다. Opus 리드 작업에서는 명단에 있어도 뺀다.
- **누구를 리뷰하나.** 다른 회사 모델이 쓴 라운드만 리뷰한다. 적응형 리뷰는 계열 규칙(`family-rules-v1`)으로 자리를 정한다.
  - Terra·Luna(OpenAI) 라운드: Opus가 먼저 맡는다.
  - Grok·Antigravity 라운드: Sol이 먼저 맡는다.
  - Sonnet·Haiku·Opus·리드가 쓴 라운드: Opus는 리뷰하지 않는다.
- **A급이 실패한 일.** 리드가 `lead-decision`의 `REASSIGN_TO_SONNET`을 내면 전문가 자리인 Opus가 승인을 받아 그 라운드를 구현한다. 승인이 없으면 Claude 어댑터가 Opus의 쓰기를 거절한다. 라운드 상한은 Sol APEX와 같은 별도 상한(3)이다.
- 적응형 리뷰가 아닌 설정에서도 Fable 리드로 init할 수 있다. 이때 리뷰는 지금의 Claude 리드 규칙을 따르고, Opus는 위임 리뷰 명단의 마지막 순번이다.

## 이 컴퓨터의 팀 파일 (`~/.hyperfusion/team.json`)

저장소 설정은 프로젝트마다 다르지만, 어떤 CLI가 설치·로그인돼 있는지는 컴퓨터마다 다르다. 팀 파일은 이 컴퓨터에서 쓸 일꾼과 일꾼별 모델·강도를 적는 운영자 파일이다. 저장소 밖에 둔다.

```sh
node scripts/setup-doctor.mjs <저장소> --write-team          # 설치된 CLI로 초안을 쓴다
node scripts/setup-doctor.mjs <저장소> --write-team --force  # 있는 파일을 초안으로 바꾼다
```

```json
{
  "version": 1,
  "members": {
    "terra": {"enabled": true, "model": "gpt-6.1-terra", "reasoning_effort": "medium"},
    "grok": {"enabled": false, "note": "미설치 또는 CLI 계약 불일치"},
    "antigravity": {"enabled": true, "model": "gemini-4-argon-high", "seats": ["implement"], "min_interval_s": 300},
    "sol": {"enabled": true}
  },
  "reviewers": ["sol", "sonnet"]
}
```

- 초안은 설치 점검(프로브)을 통과한 일꾼을 켜고, 나머지는 끄고 이유를 `note`에 적는다. 프로브는 CLI 옵션만 본다. 로그인, 남은 사용량, 그 계정에서 쓸 수 있는 모델은 확인하지 않으므로 사람이 고친다.
- 파일에 없는 일꾼은 쓰지 않는다. 새 CLI를 설치했으면 직접 추가하거나 `--write-team --force`로 다시 만든다.
- 초안에는 그때의 기본 모델 ID가 적힌다. 기본 모델이 바뀌어도(예: Sol `gpt-6.1-sol` → `gpt-6.2-sol`) 이미 있는 팀 파일은 적힌 모델로 계속 돈다. 새 모델을 쓰려면 `members.<이름>.model`을 고치거나 지운다. 구현 일꾼에게 다른 Codex 모델을 시험하려면 `members.terra.model`에 `gpt-6.2-sol`처럼 적는다(등록된 ID: `gpt-6.2-astra`, `gpt-6.2-sol`, `gpt-6-astra`, `gpt-6.1-sol`, `gpt-6.1-terra`, `gpt-6-luna`).
- 합치는 규칙:
  - `external.available`과 `review.reviewers`는 팀 파일이 켠 일꾼으로 좁힌다. 팀 파일로 일꾼을 늘릴 수는 없다.
  - 저장소 설정이 `review.reviewers`를 적지 않았으면 팀 파일의 `reviewers` 순서를 쓴다.
  - `model`과 `reasoning_effort`는 저장소 설정 파일이 그 일꾼에 적지 않았을 때 팀 파일 값을 쓴다. 내장 기본값보다는 팀 파일이 앞선다.
  - 켠 구현 일꾼이나 리뷰어가 하나도 남지 않으면 `TEAM_FILE_EMPTY`, 저장소 설정의 `external.default`를 팀 파일이 껐으면 `TEAM_FILE_CONFLICT`로 거절한다.
- 샌드박스 해제 같은 보안 완화와 리드 선택은 팀 파일로 할 수 없다. 모르는 키는 거절한다.
- `until`: 그 일꾼을 쓰는 마지막 날(`"2027-01-05"`, 이 컴퓨터의 날짜). 다음 날부터 새 작업에서는 꺼진 일꾼처럼 다룬다. 이미 돌고 있는 작업은 시작할 때의 팀을 그대로 쓴다. `setup-doctor`가 지난 일꾼과 일주일 안에 지날 일꾼을 경고한다.
- 다른 경로는 `HF_TEAM_FILE=<경로>`, 끄려면 `HF_TEAM_FILE=off`. `npm test`는 실제 팀 파일을 읽지 않도록 끈다.
- 설정은 init 때 상태에 고정된다. 적용 결과는 상태의 `configuration.team`(켠 일꾼, 뺀 일꾼, 채운 값)에 남는다.
- `setup-doctor`는 팀 파일을 실제 설치와 비교한다. 켰지만 설치되지 않은 일꾼이 있으면 경고하고, 출력의 `team.drift`에 둘 다 적는다.

### 팀 인터뷰

팀 파일을 손으로 고치는 대신 리드가 사용자에게 물어 정한다. 스크립트가 사실 확인과 검증과 쓰기를 맡고, 리드는 묻고 전한다.

```powershell
node scripts/team.mjs detect  <저장소>                              # 설치된 CLI, 지금 팀, 물을 것
node scripts/team.mjs propose <저장소> answers.json                 # 구성안과 이유, 지금 파일과의 차이(쓰지 않는다)
node scripts/team.mjs apply   <저장소> answers.json --confirm <digest>   # 사용자가 본 구성안일 때만 쓴다
```

- **묻는 것은 스크립트가 알 수 없는 것뿐이다.** 설치된 CLI마다 쓸지와 구독이 끝나는 날, agy의 인증 방식, 우선순위(`balanced`·`speed`)다. 구독은 CLI 단위라 질문도 CLI 단위다(`codex` 하나가 Luna·Terra·Sol이다).
- **언제 다시 묻나.** `detect`의 `interview.needed`가 true일 때다: 팀 파일이 없다, 켠 일꾼이 설치돼 있지 않다, 설치됐는데 정한 적 없는 일꾼이 있다, `until`이 지났거나 일주일 안이다.
- **답 파일.** `{"clis": {"codex": {"use": true}, "grok": {"use": true, "until": "2027-01-05"}, "claude": {"use": true}, "agy": {"use": false}}, "priority": "balanced", "members": {"haiku": {"enabled": false}}}`. 설치된 CLI마다 답이 있어야 하고, 빠진 CLI를 조용히 켜거나 끄지 않는다. `members`로 일꾼별로 끄거나 모델·강도·자리를 정한다.
- **구성안이 정하는 것.**
  - `until`은 그 CLI의 일꾼 모두에 들어간다.
  - 모델은 사용자가 정한 것만 적는다. 적지 않은 일꾼은 내장 기본값을 따르므로 기본 모델이 바뀌면 따라간다.
  - `speed`면 Grok을 리뷰 자리에서 뺀다(리뷰는 `xhigh`로 돈다).
  - agy는 `auth`를 묻는다. `personal`(개인 요금제 로그인)이면 끈다. 구글 측 답변에 따르면 다른 에이전트가 그 로그인으로 agy를 구동하는 것은 약관 위반이다. 그래도 쓰려면 `accept_tos_risk: true`를 적고, 그 경우 경고가 붙는다. `api-key`면 켜되 agy가 실제로 어느 로그인을 쓰는지는 확인하지 않는다.
  - 구현 일꾼이나 리뷰어가 하나도 남지 않으면 거절한다(`TEAM_EMPTY`). 리뷰어가 한 회사 모델뿐이면 경고한다.
- **쓰기에는 확인이 필요하다.** `apply`는 `propose`가 낸 `digest`를 요구한다. 답이 달라지면 digest도 달라지므로, 사용자에게 보여 주지 않은 구성은 쓸 수 없다. 이전 파일은 `team.json.bak`으로 남고, 답은 팀 파일의 `interview`에 기록된다.
- **할 수 없는 것은 그대로다.** 리드 선택과 샌드박스 해제 같은 보안 완화는 답 파일로도 못 한다(모르는 키는 거절).

### 자리 제한과 호출 간격

구글이 스크립트로 `agy`를 부른 계정을 약관 위반으로 정지한 사례가 있어 둔 장치다. 정지를 막는다는 보장은 없다. 보고된 모양(짧은 호출의 반복, 동시 실행)을 줄일 뿐이다. 설계와 근거는 [worker-pacing.md](worker-pacing.md).

- `seats`: 일꾼이 맡을 자리(`implement`, `review`, `consult` 중 하나 이상). 없으면 셋 다다. 구현 자리가 없으면 구현 명단에서, 리뷰 자리가 없으면 리뷰어 명단에서 빠진다. 상담·리뷰 자동 선택은 건너뛰고, 리드가 이름으로 고르거나 필수 리뷰어이면 `SEAT_POLICY`로 거절한다(리뷰어 수를 줄이지 않는다). 꺼진 일꾼에 적거나, `reviewers`에 든 일꾼에 `review`가 없으면 거절한다. 팀 파일에만 둔다.
- `min_interval_s`: 0~3600초. 1 이상이면 그 CLI를 이 컴퓨터에서 한 번에 하나만 띄우고, 앞 실행이 끝난 시각부터 이 시간만큼 쉰 뒤 띄운다. 단위는 CLI다(Sonnet·Haiku는 `claude`, Terra·Luna·Sol은 `codex`). 같은 CLI의 값 중 가장 큰 값을 쓴다. 기다림은 일꾼 실행 제한 시간에는 넣지 않고 작업 경과 시간 상한(`max_wall_ms`)에는 넣는다. 상한을 넘기면 띄우지 않는다(`PACING_DEADLINE`). 기다린 시간은 실행 봉투의 `paced_ms`에 남는다.
- `setup-doctor --write-team`이 새로 쓰는 팀 파일에는 설치된 antigravity에 `"seats": ["implement"]`, `"min_interval_s": 300`이 들어간다. 이미 있는 팀 파일은 바꾸지 않고, antigravity에 간격이 없으면 doctor가 경고한다.
- 기록은 `~/.hyperfusion/pacing/`에 둔다(`HF_PACING_DIR`로 바꾼다). CLI별 마지막 실행(`<cli>.json`), 잠금(`<cli>.lock`), 계정 정지 기록, agy 모델 목록이다.

**계정 정지 차단기**는 팀 파일과 상관없이 항상 켜져 있다. 실행의 stderr나 CLI 오류 메시지, `agy models` 조회 출력에 계정 정지 문구가 있으면 그 CLI를 이 컴퓨터의 모든 저장소에서 설치되지 않은 것처럼 다룬다(`ADAPTER_UNAVAILABLE: ACCOUNT_SUSPENDED`). 진행 중인 라운드는 사용량 한도와 같은 길로 다른 일꾼에게 넘어가고, 리드에게 알림이 간다. 자동으로 풀지 않는다. 계정이 복구된 것을 확인한 뒤 `node scripts/setup-doctor.mjs REPO --clear-suspension agy`로 푼다. 지금 문구 목록에는 구글 문구만 있다.

**agy 모델 목록**(`agy models`)도 서버에 닿는 호출이라 항상 줄인다. 목록을 이 컴퓨터 단위로 6시간 넣어 두고 같이 쓰며, 설치 명단·배치 후보·재검증처럼 아무것도 띄우지 않는 확인은 새로 조회하지 않는다.

## 모델과 작업 상한

`executors.sonnet.model`은 실제 `--model` 인자로 전달한다. Grok·Antigravity의 model은 설치된 CLI가 정확한 `--model` 옵션을 광고할 때만 전달하고, 지원하지 않으면 preflight에서 거절한다. `lead_model`은 `claude-opus-*` 모델 ID를 받으며 기본값은 `claude-opus-5-5`다. 대상 모델 ID를 설정해도 호스트 모델 자체를 바꾸지는 않는다.

`routing.half_life_days`는 실적 반감기(기본 90일), `routing.explore_every`는 강등된 일꾼을 첫 후보로 다시 쓰는 주기(기본 10, 0이면 비활성)다. `limits`로 작업 단위 상한을 설정한다: `{"max_cost_usd": 1.5, "max_wall_ms": 900000}`. init brief의 `limits`가 같은 키를 덮어쓰고, 진행 중 작업의 상한은 고정된다. 비용의 미측정 값과 단일 라운드 초과 한계는 [operations.md](operations.md)를 참고한다.

## 리뷰 주체

`"review": {"by": "lead" | "delegate", "reviewers": ["sol","sonnet","grok"], "auto_apply": true}`. 기본은 `lead`(Opus가 직접 리뷰)다. `delegate`면 다른 모델이 읽기 전용으로 판정하고 그 판정이 적용된다. `strategy: "lead-gated-adaptive"`에서는 `auto_apply`가 판정을 VERIFY로 넘기지 않는다. Codex 팀원 설정은 `executors.sol` / `executors.luna`의 `model`과 `reasoning_effort`(minimal|low|medium|high|xhigh)로 한다. 기본 모델은 sol `gpt-6.1-sol`, luna `gpt-6-luna`이다. 실행 파일은 `HF_CODEX_BIN`. 자세한 건 [review-protocol.md](review-protocol.md).

`review.risk_paths`는 바뀌면 리드가 직접 확인해야 하는 경로 글롭이다. 기본은 `["**/auth/**","**/migrations/**","**/*.sql","**/security/**",".github/workflows/**"]`, `[]`이면 끈다. 라운드의 변경 파일이 하나라도 맞으면 classic에서는 위임 리뷰의 pass를 `auto_apply`여도 바로 적용하지 않고, adaptive에서는 그 라운드를 [중요 작업의 독립 페어](review-pairs.md)로 리뷰하며 APPROVE에 리드의 직접 리뷰(`diff_reviewed`, `tests_checked`, `changed_scope`)를 요구한다. 설정은 init 때 고정되며 기록된 작업 등급(`assignment.json`)은 바꾸지 않는다.

## 기억 계층

`"memory": {"workspace": "<프로젝트별 이름>", "recall_limit": 8, "enabled": true}`. workspace가 없으면 꺼진다. 외부 서버 없이 `~/.hyperfusion/memory/<workspace>.json`에 저장한다(`HF_MEMORY_DIR`로 위치 변경). 자세한 건 [memory.md](memory.md).

## 알림

환경변수 `HF_NOTIFY_URL`을 설정하면 일꾼 라운드·상담이 끝날 때, 그리고 BLOCKED·TAKEOVER_REQUIRED·DECISION_REQUIRED가 될 때 그 URL로 POST 한다. [ntfy](https://ntfy.sh) 주소(예: `https://ntfy.sh/내-비밀-토픽`)를 쓰면 휴대폰 앱으로 바로 받는다. 본문은 작업 ID, 일꾼, 라운드, 상태 같은 고정 형식뿐이다. 일꾼이 쓴 요약이나 오류 문장, 코드, 출력은 보내지 않는다(외부 서비스에 남을 수 있다). 평문 `http://`는 localhost에서만 허용하고, 그 밖은 `https://`여야 한다(꼭 필요하면 `HF_NOTIFY_ALLOW_HTTP=1`). 대상 저장소 설정 파일로는 켤 수 없다(저장소 내용이 외부 전송을 결정하지 못하게). 토픽 이름은 추측하기 어렵게 정한다.

환경변수 `HF_GROK_BIN`, `HF_AGY_BIN`, `HF_CLAUDE_BIN`은 실행 파일 경로다(공백 포함 가능). 셸 명령이나 추가 인자가 아니다.

## 보안 관련 환경변수

| 변수 | 의미 |
|---|---|
| `HF_STATE_DIR` | 제어 폴더의 부모 위치(아래 참고) |
| `HF_ENV_PASS` | 일꾼 프로세스에 추가로 넘길 환경변수 이름(쉼표 구분). 기본은 실행에 필요한 변수와 그 일꾼 벤더의 인증값(`XAI_*`, `ANTHROPIC_*`, `GOOGLE_*`, `OPENAI_*` 등)만 넘어간다. `GITHUB_TOKEN`, `AWS_*`, DB 주소는 넘어가지 않는다 |
| `HF_BASH_POLICY=permissive` | `executor_bash_rules`의 "검증 명령 모양" 제한만 푼다. 셸 메타문자, 인터프리터, 네트워크 도구는 계속 거절 |
| `HF_ALLOW_UNSANDBOXED=1` | `executors.antigravity.sandbox:false`를 받아들인다 |
| `HF_AGY_ALLOW_UNLISTED_MODEL=1` | `executors.antigravity.model`이 `agy models` 목록에 없어도 실행한다(agy가 조용히 기본 모델로 돌 수 있다). 목록이 늦게 갱신되는 새 모델을 쓸 때만 켠다 |
| `HF_CODEX_HOME` | `quota-policy.mjs collect-codex`가 Codex 세션 기록을 찾을 위치(기본 `CODEX_HOME`, 없으면 `~/.codex`) |
| `HF_NOTIFY_ALLOW_HTTP=1` | 로컬이 아닌 평문 http 알림 주소를 허용 |
| `HF_ACCEPTANCE_IGNORED_ALLOW` | 수용 테스트의 "무시된 파일이 바뀌었는지" 비교에서 뺄 디렉터리 하위 glob(쉼표 구분, 최대 8개). 예: `dist/**,node_modules/.vite/vitest/**`. 저장소의 설정 파일로는 켤 수 없고 환경변수만 받는다(일꾼이 고칠 수 있는 파일이 자기 감시를 풀면 안 된다). `/**`로 끝나고 디렉터리 이름에 와일드카드가 없어야 하며, `node_modules` 전체나 의존성 폴더(`node_modules/dep/**`)는 거절한다. `node_modules/` 아래는 `.`으로 시작하는 캐시 폴더만 된다. 이 저장소에서만 켜려면 그 저장소의 세션 환경에만 넣는다 |

## 제어 폴더 위치

상태·brief·스냅샷·lease·지표는 작업 폴더 밖 `~/.hyperfusion/state/<저장소 이름>-<경로 해시>/`에 저장된다(`HF_STATE_DIR`로 부모 폴더 변경). 일꾼의 편집 도구가 닿지 못해야 범위 검사가 의미가 있기 때문이다. 예전 버전이 만든 `<저장소>/.fusion/`은 `node fusion-state.mjs migrate REPO`로 옮긴다(해시 검증 후 원본 삭제). 옮기기 전에는 새 작업이 `LEGACY_CONTROL_DIR`로 거절된다. 위치는 `node control-dir.mjs path REPO`로 확인한다.

## 일꾼 능력과 모델

`executors.<이름>.caps`: 그 일꾼이 맡을 수 있는 작업 능력(`code`, `tests`, `refactor`, `ui`, `docs`, `image-gen`). 생략하면 기본값을 쓴다. `executors.<이름>.model`: 같은 CLI로 부를 모델. 기존 CLI의 새 모델은 이 두 줄로 지정하지만 새 CLI에는 검증된 어댑터가 필요하다([routing.md](routing.md#능력caps으로-거르기)). `routing.newcomer_every`(기본 4, 0이면 끔)는 실적 없는 일꾼에게 가끔 첫 기회를 주는 주기다.

## 공통 벤더 허용 정책 (0.22.0)

`allowed_vendors:["anthropic","openai"]`는 구현·리뷰·상담 후보를 함께 제한한다. 생략하면 기존 풀을 유지하며 빈 배열은 모든 일꾼을 차단한다. 이름은 `anthropic`, `openai`, `xai`, `google`만 받고 중복·오타는 거절한다. 빈 `HF_ALLOWED_VENDORS`나 빈 목록 항목은 설정 오류다. 전체 차단은 저장소의 `allowed_vendors:[]`로 명시한다. 운영자 환경변수 `HF_ALLOWED_VENDORS=anthropic,openai`와 교집합으로 적용하므로 저장소에서 상한을 넓힐 수 없다. 자동 배치·명시 지정·실행 직전 bridge에서 재검사하고, 미허용 팀원은 팀 초안에서 제외한다.

CLI registry의 기본 벤더 기준이며 임의 model override의 실 제공자, CLI 내부 MCP·프록시·추가 네트워크 요청 또는 이미 실행 중인 호스트 리드는 검증하거나 차단하지 않는다. 방화벽·DLP 대신이 아니다. 업무상 외부 전송을 완전히 막아야 하면 별도의 운영자 네트워크·CLI 정책도 필요하다.

## 일꾼 코딩 정책 (`coding_policy`)

`"coding_policy":"ponytail"`을 넣으면 컨트롤러가 구현 라운드의 일꾼 지시문 끝에 고정된 코딩 정책을 덧붙인다. 생략하면 지시문은 이전과 같다. 리뷰·상담 지시문에는 붙이지 않는다.

- 정책 본문은 `assets/coding-policies/ponytail.md`다. [Ponytail](https://github.com/DietrichGebert/ponytail)의 `AGENTS.md`(커밋 `09c434a`, MIT, `assets/coding-policies/ponytail.LICENSE`)에서 가져왔고, 결과 JSON과 충돌하는 "답변 끝에 산문을 쓰라"는 문장과 `shortcut:` 주석 형식, 원본 저장소 전용 문장을 뺐다.
- 생략·미확인 항목과 위험은 산문이 아니라 결과의 `risks`에 적게 한다. `unresolved`는 `complete`와 함께 쓸 수 없으므로 쓰지 않는다.
- 브리프의 범위·성공 기준·`lead_feedback`·결과 규칙이 정책보다 우선한다고 함께 지시한다. 리드 브리프의 `coding_policy` 키는 무시하고 작업 설정 값만 쓴다.
- 프롬프트에 정책 id·SHA-256·출처를 남기고, 작업 지표에 `coding_policy`를 기록한다. 효과는 `benchmark.mjs compare-repeated`로 정책을 켠 쪽과 끈 쪽을 짝지어 재야 하며, Ponytail이 공개한 수치는 이 프로젝트의 절감 근거가 아니다.
- 알 수 없는 이름은 설정 오류로 거절한다.

## 일꾼 지시문 무게 (`worker_brief`)

`"worker_brief":"lean"`을 넣으면 구현 라운드의 일꾼 지시문에서 일하는 방법을 정한 문장을 뺀다. 생략하거나 `"standard"`면 지시문은 이전과 같다. 실행기별로 다르게 주려면 `"worker_brief":{"opus":"lean","terra":"standard"}`처럼 이름과 값을 짝짓는다(적지 않은 실행기는 `standard`). 리뷰·상담 지시문은 바뀌지 않는다.

- 남기는 것은 경계와 계약이다: 영어 사용, 저장소 지시문이 범위를 넓히지 못한다는 것, 비밀 파일 금지, `lead_feedback`은 명령이라는 것, 커밋·푸시·범위 밖 편집 금지, 전체 스위트는 `acceptance_commands`에 있을 때만 돌린다는 것, 브리프가 틀렸으면 `needs_decision`으로 묻는 것, 반환 전 프로세스 정리, 수용 명령 안내, 결과 형식과 결과 규칙. 표준 지시문과 같은 문장을 쓴다.
- 빼는 것은 방법이다: 바꾼 곳을 덮는 테스트를 돌리라는 것, 같은 실패가 두 번이면 멈추라는 것, 점검할 경계값 목록, "계획자가 아니라 일꾼"이라는 문장. 지시문 문장의 분량은 표준의 3분의 2쯤이다.
- 권한은 그대로다. 범위, 쓰기 임대, 발송 검증, 수용 테스트, 스냅샷 검사는 지시문이 아니라 컨트롤러가 강제하므로 `lean`이어도 달라지지 않는다. 리드 브리프의 `brief_style` 키는 무시하고 작업 설정 값만 쓴다.
- `coding_policy`와 함께 쓸 수 있다. 정책은 가벼운 지시문 뒤에도 붙는다.
- 기본값이 아니고 모델 등급에 따라 자동으로 고르지도 않는다. 근거가 된 Freehand 논문(arXiv 2612.02442)은 최상위 모델은 짧은 지시문에서 더 잘하고 아래 등급 모델은 촘촘한 지시문에서 더 잘한다고 보고했지만, 그 수치는 이 프로젝트의 측정이 아니다. 어느 실행기에 `lean`을 줄지는 `benchmark.mjs compare-repeated`로 켠 쪽과 끈 쪽을 같은 케이스로 짝지어 잰 뒤에 정한다([파일럿 기준](benchmark-pilot.md)의 `statistics`). 두 쪽은 같은 커밋이므로 `implementation_ref`는 같게 두고, 비교 정보의 `variant`에 설정 차이를 적는다(예: `"worker_brief=standard"`와 `"worker_brief=lean"`). 실행기별로 재려면 두 쪽 모두 그 실행기로 고정한다. 작업 지표에 `worker_brief`가 기록된다.
- 모르는 값이나 모르는 실행기 이름은 설정 오류로 거절한다.
- 측정(2026-12-08~09): core 10케이스 × terra·sonnet에서는 차이가 없었다. large L01 한 쌍에서는 lean 쪽이 전체 스위트를 돌리다 라운드 두 개(65분)를 버렸고 숨긴 시험에 실패했다. 그때 lean은 전체 스위트 문장까지 뺐다. 지금은 그 문장을 남긴다. 다시 재기 전에는 `standard`를 권한다.

## Codex 캐시·네트워크와 턴 상한

`HF_CODEX_WRITABLE_ROOTS`는 이미 있는 절대 디렉터리의 JSON 배열, `HF_CODEX_NETWORK_ACCESS`는 `0` 또는 `1`이다. 구현에만 적용하며 읽기 전용 리뷰·상담에는 전달하지 않는다. 저장소의 동명 실행기 옵션은 권한을 넓히지 못한다. 홈 전체, 상태·CLI 설정·스킬·Git 메타데이터와 겹치는 경로(부모·자식·링크 포함)는 거절한다. 캐시는 스냅샷 검증 밖이므로 소스나 인증 폴더를 허용하지 말 것. [Codex 운영 안내](codex-runtime.md)를 따른다. `HF_CODEX_WINDOWS_SANDBOX`(`mxc`, `elevated`, `unelevated` 중 하나)는 Windows에서 Codex 샌드박스 방식을 고르며 구현·리뷰·상담 모두에 적용된다([Codex 운영 안내](codex-runtime.md)의 Windows sandbox).

구현 라운드의 시간 제한은 리드가 brief의 `round_timeout_ms`(1분~2시간)로 라운드마다 정할 수 있다([위임 규약](delegation-protocol.md)). `executors.<이름>.timeout_ms`를 적어 두면 그 값이 상한으로 남아 brief가 넘지 못한다. 둘 다 없으면 40분이다.

Claude/Grok만 `executors.<이름>.max_turns` 및 `max_turns_by_difficulty:{low:20,medium:40,high:80}`를 받는다(1~1000, 명시 상한 우선). 생략 시 Claude 일꾼은 40, Grok 구현 실행은 60(리뷰·상담은 40)이며 supervisor 시간·라운드 예산은 바뀌지 않는다. Codex/AGY에 이 옵션을 주면 지원하지 않는 계약으로 거절한다. 리뷰·상담(읽기 전용) 실행에는 `consult_max_turns`(1~1000)가 우선한다. 바뀐 파일을 모두 읽다가 `stop_reason: tool_use`로 끝나는 리뷰어에게 구현 상한과 따로 더 큰 상한을 줄 때 쓴다.

Haiku(`haiku`)는 Sonnet과 같은 Claude Code CLI(`HF_CLAUDE_BIN`)를 `--model claude-haiku-5-5`로 부른다. 세션과 시도 예산은 Sonnet과 따로다.

`executors.<이름>.reasoning_effort`: 일꾼의 추론 강도. 일꾼 CLI마다 플래그와 받는 값이 다르다.

| 일꾼 | CLI 플래그 | 값 |
|---|---|---|
| Sonnet, Haiku (Claude Code) | `--effort` | `low`, `medium`, `high`, `xhigh`, `max` |
| Antigravity Gemini (agy) | effort를 포함한 `--model` 슬러그(모델이 없으면 보내지 않음) 또는 custom/Claude 모델의 `--effort` | `low`, `medium`, `high` |
| Grok | `--reasoning-effort` | `medium`, `high`, `xhigh` (Grok 4.7) |
| Terra, Luna, Sol (Codex) | `-c model_reasoning_effort=…` | `minimal`, `low`, `medium`, `high`, `xhigh` |

구현 기본값은 A급 Terra `medium`, Grok `medium`, Sonnet `medium`, B급 Luna `xhigh`, Haiku `max`, Antigravity `gemini-4-hydrogen-high`이다. 리뷰 자리는 Sol `xhigh`, Sonnet `max`, Grok `xhigh`로 구현 강도와 따로 간다(클래식 위임 리뷰도 같다). Grok 구현과 상담은 모든 난이도에서 `medium`이며, 리뷰 자리 강도는 전역 기본값이나 이후 구현 라운드를 바꾸지 않는다. 운영자가 강도를 직접 적은 일꾼은 클래식 리뷰에서도 그 값을 쓴다. 설정에 값을 적으면 일반 기본값을 덮어쓰고, `null`을 적으면 일반 플래그를 넘기지 않고 CLI 기본값을 쓴다(필수 리뷰 역할의 강도는 해제하지 않음). 목록 밖의 값은 `EFFORT_UNSUPPORTED` 설정 오류다. 설정했는데 설치된 CLI 도움말에 그 플래그가 없으면 조용히 무시하지 않고 `ADAPTER_UNAVAILABLE`로 거절한다. CLI가 받아들이는지는 `setup-doctor.mjs --smoke`로 확인한다.

Grok 구현 기본값은 2026-11-27부터 `medium`이다(전에는 `high`). 단독 일꾼 시험에서 같은 조건 짝인 L01은 시간 43%, 비용 57%가 줄고 숨김 시험 결과가 같았으며, L02는 high가 60분 제한에 걸린 반면 medium은 37.9분에 끝났다(숨김 시험 하나 실패). 과제당 1회라 다음 L01~L05 벤치마크에서 다시 보고, 통과율이나 재작업 라운드가 나빠지면 되돌린다. 예전처럼 돌리려면 `executors.grok.reasoning_effort:"high"`(또는 팀 파일 `members.grok.reasoning_effort:"high"`)를 적는다. 이미 `high`를 적은 설정과 팀 파일은 그대로 `high`로 돈다. 리뷰 자리는 어느 쪽이든 `xhigh`다(클래식 위임 리뷰는 운영자가 적은 값을 쓴다). `low`처럼 목록 밖의 값은 설정 단계에서 `EFFORT_UNSUPPORTED`로 거절된다. 진행 중 작업의 고정된 설정은 변경하지 않으니 새 작업을 init한다. CLI 기본값으로 위임하는 `null`은 `medium` 지정과 다르다.

## AGY 모델 계열과 effort 분리 (Argon)

```json
{"executors":{"antigravity":{"sandbox":true,"model":"gemini-4-argon","reasoning_effort":"high"}}}
```

`model`은 모델 계열이고 `reasoning_effort`는 추론 강도다. 위 설정은 `--model gemini-4-argon-high` 하나로 전달하며 중복 `--effort`를 넣지 않는다. `model:"gemini-4-argon-medium"`처럼 완성된 Gemini 슬러그를 주면 suffix의 effort를 기록하고 자동 난이도 조정으로 덮어쓰지 않는다. 명시적으로 `reasoning_effort:"high"`를 함께 주면 `EFFORT_CONFLICT`로 거절한다. `null`도 이미 고정된 suffix를 지우지는 않는다. suffix 없는 모델과 effort null은 그대로 CLI에 전달하고 사용량 강도를 미측정으로 남긴다.

`model`이 없으면 effort를 보내지 않는다. agy는 강도를 모델 ID에서 읽고, 모델을 정하지 않은 실행에 준 `--effort`는 효과가 확인되지 않는다. 기본 강도(Antigravity `high`)와 난이도별 자동 강도는 모델이 없으면 빠지고 CLI 기본값으로 돌며, dispatch·사용량 기록의 강도도 `null`(미측정)이다. 운영자가 모델 없이 `reasoning_effort`만 적으면 `EFFORT_NEEDS_MODEL` 설정 오류다(`models_by_difficulty`가 있으면 허용하고, 그 표에 없는 난이도는 같은 방식으로 강도가 빠진다).

Gemini headless는 `low|medium|high`를 받는다. `xhigh`는 거절하며, Enterprise AGY의 `claude-opus-*`/`claude-sonnet-*` 지정 모델은 공식 문서에 따라 별도 `max`를 허용한다. custom/Claude 모델에는 Gemini suffix를 만들어 붙이지 않고 기존 `--effort`를 유지한다. [headless CLI](https://www.antigravity.google/docs/cli/headless/)와 [Enterprise model/effort](https://www.antigravity.google/docs/enterprise)를 기준으로 한다.

선택한 실제 Gemini 슬러그를 `agy models`로 검사한다. 없는 슬러그는 lease·시도 소모 전에 `MODEL_UNLISTED`로 거절하고 다른 모델로 자동 다운그레이드하지 않는다. 목록 조회 실패는 기존대로 `unverified`, 운영자 `HF_AGY_ALLOW_UNLISTED_MODEL=1`은 `skipped`로 기록한다. 모델 목록에 있다는 것은 계정 인증·잔량이나 실제 추론 성공의 증명이 아니다.

구현 작업의 모델 계열도 난이도별로 고를 수 있다(AGY 전용, suffix 없는 모델 계열만 허용):

```json
{"executors":{"antigravity":{"sandbox":true,"models_by_difficulty":{"low":"gemini-3.8-flash","medium":"gemini-3.8-flash","high":"gemini-4-argon"}}}}
```

매핑에 없는 난이도와 상담·리뷰는 기본 `model`을 사용한다. External-First 기본 effort는 low/medium/high이며, 명시적 effort 또는 pinned 모델은 우선한다. classic은 기존 기본 effort high를 유지하므로 필요하면 명시한다. 실제 계정 목록에 해당 effort 슬러그가 없으면 실패한다. 이 옵션은 기본 설정이나 계정의 AGY 설정을 변경하지 않는다.

dispatch·사용량에 `model`, `model_family`, `reasoning_effort`를 따로 기록하고 `usage_by_model_effort`로 분리한다. dispatch 선택 근거이며 실제 제공자 모델 인증이나 청구액이 아니다. 모델 미지정 호출은 family를 null로 유지한다.
