# 결과 계약

필드: task_id, round, status, summary, files_read, files_changed, commands_run, tests, unresolved, risks, needs_lead_decision, recommended_next_action. 경로는 저장소 상대 경로이고 files_changed는 이번 라운드 변경만이다. 테스트는 실제로 돌린 `{command, status}`만 넣는다. 일꾼의 샌드박스·실행 환경이 막아서(권한 거부, 막힌 네트워크·프로세스 생성) 테스트가 돌지 못했으면 `status:"fail"`에 `environment_error`(무엇이 거부됐는지)를 함께 적는다. 아예 실행하지 못해 `not_run`으로 적은 테스트에 붙여도 받는다. Codex 일꾼의 이런 보고가 샌드박스 차단(`spawn EPERM` 등)이면 그 작업에서 Codex 일꾼을 더 쓰지 않는다([codex-runtime.md](codex-runtime.md)). 사유가 있는 실패는 `complete`와 함께 올 수 있지만 통과로 세지 않는다: 위임 승인(`policy-approve`)은 거절하고, 리드 패킷의 `environment_failures`에 올라 리드가 직접 확인한다. 수용 명령(`acceptance_commands`)은 컨트롤러가 직접 돌리므로 이 보고에 기대지 않는다. 자기 변경이 만든 실패에는 쓸 수 없다(사유 없는 `fail`은 여전히 `complete`와 모순이다). `pass` 테스트에 사유가 붙어 오면(예: 첫 실행은 EPERM, 재시도로 통과) 결과를 거절하지 않고 그 문장을 `environment_note`로 옮긴다. 통과는 통과로, 환경 실패는 `fail`·`not_run`으로만 센다. 결정을 묻지 않은 `failed` 결과의 통과하지 못한 테스트가 모두 `environment_error`를 적은 환경 실패이면 `blocked`로 다시 분류하고 원래 값은 `reported_status:"failed"`로 남긴다. 그러면 환경만 막힌 `blocked`와 똑같이 이 라운드의 컨트롤러 수용 실행이 종료 증명과 함께 통과해야만 리뷰어에게 가고, 위임 자동 승인은 여전히 `complete`만 받는다. 이 메모로 Codex 일꾼을 막지도 않는다. 원본 보고는 `raw-result-N.json`에 그대로 남는다. 비어 있는 값(`""`, 공백, `null`)은 "없음"으로 받는다: Codex의 구조화 출력은 선택 항목도 필수로 요구해서 해당 없는 테스트마다 빈 문자열을 낸다.

선택 필드 `repro_results`: `lead_feedback`의 ` [repro: …]` 항목을 시험으로 만들어 돌린 결과 최대 20개 `{finding, status: reproduced|not_reproduced|not_run, test}`. 그런 항목을 받은 라운드의 결과 틀에만 들어간다. 모양이 틀린 항목은 라운드를 실패시키지 않고 버린다.

선택 필드 `memory_candidates`: 다음 에이전트가 알아야 할 교훈 최대 3개 `{type: error|procedure|episode|fact, content, keywords?}`. 장부에 후보로만 올라가고, 리드가 승인해야 AnchorMind에 저장된다.

status: complete, blocked, needs_decision, failed. complete에는 실패 테스트, 미해결 항목, 리드 결정 요청이 있을 수 없다. needs_decision은 needs_lead_decision=true가 필요하다.

리드는 일꾼과 자식 프로세스가 모두 끝난 뒤 `{token, quiescent:true}`로 finish 한다. 컨트롤러가 현재 작업·라운드의 `result-N.json`을 직접 읽으며, result를 직접 전달하는 기존 입력도 지원한다. 리드 takeover는 브리지가 없으므로 result를 직접 전달해야 한다. 컨트롤러는 task_id/round, 선언된 변경 파일과 실제 스냅샷 차이, 범위, HEAD, index를 대조한다. 거짓 신고는 RECOVERY_REQUIRED이며 lease는 복구 때까지 유지된다. 테스트 통과는 컨트롤러가 증명하지 않으므로 리드의 독립 검증이 필수다.
