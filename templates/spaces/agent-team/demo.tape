# The recording in README.md: vhs templates/spaces/agent-team/demo.tape, from the root of the repository.
# Before it: a new all-in-one container named mirabase (docs/self-hosting.md, "The all-in-one image") with a fresh
# installation: templates/spaces/install.sh agent-team --container mirabase
Output templates/spaces/agent-team/demo.gif
Set Shell bash
Set FontSize 15
Set Width 1240
Set Height 760
Set Padding 20
Set Framerate 10
Set TypingSpeed 30ms

Hide
Type "PS1='$ '; clear"
Enter
Sleep 500ms
Show

Type `templates/spaces/agent-team/team.sh play`
Sleep 400ms
Enter
Sleep 16s
Hide
Type "clear"
Enter
Sleep 300ms
Show
Type `templates/spaces/agent-team/team.sh review --container mirabase`
Sleep 400ms
Enter
Sleep 6s
Type "a"
Sleep 500ms
Enter
Sleep 5s
