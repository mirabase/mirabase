# The recording in README.md: vhs templates/spaces/project-memory/demo.tape, from the root of the repository.
# Before it: a new all-in-one container named mirabase (docs/self-hosting.md, "The all-in-one image").
Output templates/spaces/project-memory/demo.gif
Set Shell bash
Set FontSize 15
Set Width 1240
Set Height 860
Set Padding 20
Set Framerate 10
Set TypingSpeed 30ms

Hide
Type "PS1='$ '; clear"
Enter
Sleep 500ms
Show

Type `templates/spaces/install.sh project-memory --container mirabase`
Sleep 400ms
Enter
Sleep 11s
Hide
Type "clear"
Enter
Sleep 300ms
Show
Type `templates/spaces/install.sh project-memory --container mirabase --no-agents --ask "How do I add an index in a migration without blocking bookings?"`
Sleep 400ms
Enter
Sleep 8s
