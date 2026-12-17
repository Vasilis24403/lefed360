# Small field test (3–5 phones, ~1 hour)

Setup: server running (see server/README.md), Command account, 2+ patrol teams with PINs, one Command phone or laptop.

| # | Check | Pass when |
|---|-------|-----------|
| 1 | Each patrol logs in with callsign + PIN | Green dot in the header |
| 2 | Walk 200 m with screen OFF | Command sees the trail move every few seconds |
| 3 | Command sends an order to one team, app in background | That phone shows a notification, the other teams do not |
| 4 | Patrol presses REQUEST EVAC | Command gets a red alert within 2 s |
| 5 | Patrol turns on airplane mode, sends a message and a status, walks 100 m, airplane mode off | Message, status and the walked trail all arrive at Command |
| 6 | Command logs a minefield + IED; patrol tries to delete it | Patrol cannot; Command can |
| 7 | Saved map area, then airplane mode, pan/zoom there | Map still shows |
| 8 | Wrong PIN 5 times | Account locked, message says how long |
| 9 | Command deletes a team | That phone is logged out |
| 10 | Kill the app from recents on a patrol phone | Position sharing notification stays; Command still gets positions |
| 11 | Export mission log (CSV) | File in Downloads opens in a spreadsheet |
| 12 | Patrol A sends a MEDEVAC 9-line and a Call for fire | Command sees both; patrol B sees neither |
| 13 | Patrol A marks an enemy, IED, drone and minefield | Command AND patrol B see all four (notification if in background) |

Write down: phone model, Android version, battery % per hour, any delay over 5 s, places with no signal.
