# The recording in README.md: vhs templates/spaces/second-brain/demo.tape, from the root of the repository.
# Before it: a new all-in-one container named mirabase (docs/self-hosting.md, "The all-in-one image"), the mirabase CLI, and a
# folder of notes in ~/Notes that answers the second question.
Output templates/spaces/second-brain/demo.gif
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

Type `templates/spaces/install.sh second-brain --container mirabase`
Sleep 400ms
Enter
Sleep 11s
Hide
Type "clear"
Enter
Sleep 300ms
Show
Type `(cd ~/Notes && ls *)`
Sleep 400ms
Enter
Sleep 2s
Type `templates/spaces/install.sh second-brain --container mirabase --folder ~/Notes --ask "What caused the blossom end rot on the tomatoes?"`
Sleep 400ms
Enter
Sleep 10s
