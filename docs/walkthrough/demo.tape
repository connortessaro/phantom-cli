# VHS tape for a clip of the four-tab workspace. Run it through record-vhs.sh, which seeds
# fake data and starts VHS with a scrubbed environment; it sets the outputs with -o.
Require phantom

Set Shell zsh
Set Theme "Catppuccin Mocha"
Set FontSize 18
Set Columns 100
Set Rows 30
Set Padding 24
Set Framerate 30
Set TypingSpeed 60ms
Set WaitTimeout 15s

Hide
Type "clear"
Enter
Sleep 300ms
Show

Sleep 500ms
Type "phantom"
Sleep 400ms
Enter

# AGENT: pick an agent, see routing and the last 24 hours
Wait+Screen /LAST 24 HOURS/
Sleep 1.5s
Down
Sleep 600ms
Down
Sleep 600ms
Up 2
Sleep 1s

# PROVIDERS: walk the connected accounts
Tab
Wait+Screen /search providers/
Sleep 1s
Down
Sleep 1.2s
Down
Sleep 1.5s

# SETTINGS: tiers, sensitivity and data choices
Tab
Wait+Screen /SENSITIVITY/
Sleep 1.2s
Down 2
Sleep 1.5s

# REPORT: requests, tiers and models
Tab
Wait+Screen /RANGE/
Sleep 2s
Down
Sleep 1.5s
Up
Sleep 1s
Type "q"
Sleep 400ms
