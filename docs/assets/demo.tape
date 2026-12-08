# VHS tape for the README demo. Run it through docs/assets/record-demo.sh, from the repository root.
Output docs/assets/demo.gif
Set Shell "bash"
Set FontSize 17
Set Width 1280
Set Height 580
Set TypingSpeed 40ms
# Played back at twice the recorded speed (the README says so): the memory step waits for background processing.
Set PlaybackSpeed 2
Set Theme "GitHub Dark"
Set Padding 24
Set WindowBar Colorful

# A plain "$ " prompt, so the Wait lines below can tell when a command has finished. Starting the stack is hidden: the
# recording opens on the demo itself (the README shows the start commands as text).
Hide
Type `export PS1='$ '` Enter
Type "docker compose -f compose.quickstart.yml up -d --wait" Enter
Wait@120s /^\$ ?$/
# The recording shows the whole loop, so it connects the stand-in; the starter itself chooses no answer model.
Type "./scripts/setup-models.sh --stack starter --provider stand-in --yes" Enter
Wait@120s /^\$ ?$/
Type `eval "$(docker compose -f compose.quickstart.yml exec -T engine node dist/starter/main.js env)"` Enter
Wait@30s /^\$ ?$/
Type "clear" Enter
Sleep 500ms
Show

Type "docker compose -f compose.quickstart.yml exec engine node dist/starter/main.js demo" Enter
Wait+Screen@90s /Done\./
# A still image of the finished demo.
Sleep 2s
Screenshot docs/assets/demo.png
Sleep 12s
