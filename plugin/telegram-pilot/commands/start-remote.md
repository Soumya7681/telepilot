---
description: Kick off the telegram-pilot remote-control loop for an already-running session (forces a turn so the Stop hook engages)
---

You are being handed off to remote control via the telegram-pilot plugin. This
message forces a turn so the Stop-hook loop can engage.

Remote control only takes effect if it has been started from Telegram with
/begin (or this session was launched with the piloted launcher). If it has not
been started, this turn simply ends normally and nothing is piloted.

Do not run any tools or take any action right now. Reply with exactly one short
line confirming you are ready and standing by. After that, wait: your next
instructions will arrive through the Stop hook (relayed from Telegram). Every
question is routed to Telegram too - tool permissions become Approve / Deny
buttons, and any AskUserQuestion is shown with one button per option (or a typed
reply) via the PreToolUse hook, so nothing ever waits at the desk. Sending /stop
from Telegram stops remote control and lets the session stop.
