---
description: Send a task to Archestra Agent Runtime and get an answer or a pushed GitHub branch.
argument-hint: "[@agent] [branch OWNER/REPO | resume TICKET] TASK"
disable-model-invocation: true
---

Call the Agent tool once with subagent_type `experimental-archestra-handoff:remote`. Pass the following
request verbatim as the prompt. Keep any leading `@agent`, `branch OWNER/REPO` or
`resume TICKET`. Never add a push request. Report the answer, ticket and any
verified GitHub link to the user. If unavailable, report the error and stop.

$ARGUMENTS
