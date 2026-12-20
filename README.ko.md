# HyperFusion

[English](README.md)

![HyperFusion](assets/hero.png)

리드 모델(Opus)이 코딩 작업 전체를 이미 구독 중인 일꾼 CLI 하나에 맡기는 Claude Code 스킬입니다. 일꾼은 Codex(Terra, Luna), Grok, Sonnet, Haiku 중에서 고릅니다. 리드는 실패하는 수용 테스트를 담은 짧은 작업지시서를 쓰고, 결과 diff를 한 번 검토합니다. 목표는 세 가지입니다.

- 구현에 쓰는 Claude 구독 한도를 줄인다.
- 품질은 Opus 혼자 할 때와 같게 유지한다.
- 시간은 Opus 혼자 할 때의 3배를 넘기지 않는다.

## 작업 흐름

1. 리드가 작업지시서를 씁니다. 작업 내용, 수용 명령, 보호할 시험 파일, 범위, 제한 시간이 들어갑니다.
2. `hf.mjs run`이 수정 전에 수용 명령이 실패하는지 먼저 확인합니다.
3. 팀 순서대로 쓸 수 있는 첫 일꾼을 고릅니다. 그 일꾼의 CLI가 없거나 사용량 한도에 걸렸으면 다음 일꾼으로 넘어갑니다.
4. 작업 본문의 개인정보를 가리고, 일꾼을 제한 시간 안에서 실행하며, 일꾼의 프로세스 트리를 감독합니다.
5. 보호한 시험 파일이 그대로인지 확인한 뒤, 수용 명령을 직접 돌리고 diff를 보고합니다.
6. 리드는 diff를 한 번 검토합니다. 한 번은 되돌려 보낼 수 있고, 이때 같은 일꾼 세션을 이어 씁니다. 그다음은 리드가 직접 마무리합니다.

## 설치

Node 24 이상과 Git이 필요합니다. `codex`, `grok`, `claude` 가운데 하나 이상이 설치되어 있고 로그인되어 있어야 합니다.

```powershell
git clone https://github.com/prentice7725/hyperfusion "$env:USERPROFILE\.claude\skills\hyperfusion"
node "$env:USERPROFILE\.claude\skills\hyperfusion\scripts\hf.mjs" doctor
```

설치한 뒤 Claude Code에게 HyperFusion으로 작업하라고 하면 됩니다. 자세한 절차는 [SKILL.md](SKILL.md)에 있습니다.

## 명령

| 명령 | 하는 일 |
|---|---|
| `hf.mjs doctor` | 설치된 CLI와 일꾼 목록을 보여 줍니다. |
| `hf.mjs team` | 일꾼 순서와 꺼진 이유를 보여 줍니다. |
| `hf.mjs team set NAME on\|off [--until DATE]` | 일꾼을 켜거나 끕니다. `--until`로 기한을 정할 수 있습니다. |
| `hf.mjs team lead MODEL\|default` | 리드를 바꿉니다. 리드가 Claude Fable이면 Opus도 일꾼으로 쓸 수 있습니다. |
| `hf.mjs run REPO BRIEF.json [--worker NAME]` | 작업을 실행합니다. |
| `hf.mjs run REPO --continue RUN --feedback FILE` | 결과를 한 번 되돌려 보냅니다. |
| `hf.mjs memory recall\|remember\|list\|forget REPO …` | 저장소별 메모를 다룹니다. 저장하기 전에 개인정보와 비밀값을 가립니다. |

## 1.0을 새로 만든 이유

0.36까지(태그 `v0.36.0-legacy`)는 13단계 상태 기계에 리뷰 좌석, 재작업 라운드, 복구 절차를 얹은 구조였습니다. 큰 과제 두 개로 마지막에 잰 결과는 이렇습니다.

| | HyperFusion 0.36 | Opus 혼자 |
|---|---|---|
| 리드 토큰(입력 환산) | 947K | 960K |
| 시간 | 187분 | 9분 |

같은 과제 묶음에서 일꾼은 리뷰어 없이 한 라운드만으로 숨김 시험을 통과했습니다. Terra 15/15, Sonnet 15/15, Grok 13/15였습니다.

그래서 1.0은 실행을 지키는 부분만 남기고 나머지는 뺐습니다. 남긴 것은 프로세스 감독, 보호 시험, 수정 전 실패 확인, 개인정보 가리기, 팀 파일, 메모리입니다. 스크립트는 99개 14,015줄에서 11개로 줄었습니다.

1.0은 아직 측정하지 않았습니다. 첫 측정을 마치면 결과 표를 채우겠습니다.

## 한계

- 일꾼 권한은 서로 지키기로 한 규칙일 뿐, 운영체제 수준의 격리는 아닙니다. Claude와 Grok 일꾼은 테스트 모양의 셸 명령만 쓸 수 있고, Codex는 자체 `workspace-write` 샌드박스 안에서 돕니다.
- 일꾼과 수용 명령은 리드의 비밀값이 빠진 환경변수로 실행됩니다.
- 요청하지 않으면 커밋하거나 푸시하지 않습니다.

MIT 라이선스.
