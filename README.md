# lefed360

A mobile Command, Control and Communications (C3) app for coordinating
patrols in the field. It has two interfaces: Command (admin) and Patrol (user).

> Status: working prototype. Messages and positions currently sync only
> inside one device (demo transport). A server is needed to connect
> real phones.

## Features

**Map and tracking**
- Live map with MGRS grid readout, plus street, satellite and terrain layers
- Every team shown with its name and a NATO (APP-6) style symbol:
  role icon and echelon marks based on team size
- Tap a team for its men, names, role, status, last-seen time and MGRS position
- Movement trails and a team stack on the left to select, edit and create teams

**Command (admin)**
- Send orders to one patrol or all patrols
- Send a route from point A to point B
- Mark danger zones
- Edit and create teams, resolve requests, export the mission log (CSV)

**Patrol (user)**
- One-button Evac and Reinforcements requests
- Status updates: Moving, Halted, In contact, Low supplies
- Check-in timer with an overdue alert to command
- 9-line MEDEVAC request form

**Reports and hazards (☰ Mark menu)**
- Enemy unit sightings with role, size and strength
- Drone sightings, IEDs, minefields (drawn as areas) and AED locations
- Mark items as neutralized, cleared or completed

**Communications**
- Text, voice recordings and file/photo attachments

**Security and usability**
- PIN login (device-local), admin-only commands, night (red) mode,
  large touch-friendly buttons

## Project layout

- `app/src/main/assets/index.html`: the full web UI (single file)
- `app/src/main/java/com/c3/patrol/`: Kotlin shell: WebView, GPS
  foreground service, microphone, file picker, saving files to Downloads

## Build

1. Open the folder in Android Studio.
2. Connect a phone with USB debugging and press Run.

You can also open `index.html` directly in a mobile browser.

## Roadmap

- Server for real multi-device messaging (WebSocket or Firebase)
- Server-side accounts and permissions, encrypted communications
- Offline map tiles
- Delivery and read receipts, message priority, push alerts
- Operation replay
