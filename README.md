# PulseMeet — Full-Featured Video Chat Website

A modern, zero-build, real-time WebRTC video chat and collaboration web application built with Node.js, Express, Socket.IO, HTML5, CSS3, and modular ES JavaScript.

## Features

- **HD Multi-Party Video & Audio (WebRTC Mesh)**
  - Peer-to-peer WebRTC with deterministic glare handling, ICE buffering, automatic ICE restart, and live `getStats()` connection quality badges (latency, packet loss, bitrate).
  - Works gracefully in camera-only, audio-only, or spectator (no-device) mode.
- **Pre-Join Green Room**
  - Live camera/mic preview, real-time audio level bars, device selectors (camera, mic, speaker), mirror toggle, display name, avatar color picker, and real-time video effects.
- **Screen Sharing**
  - Share screen, window, or browser tab with optional system audio and automatic spotlight layout.
- **Real-Time Collaboration**
  - **Group Chat & Direct Messages (DM)** with typing indicators, emoji message reactions, clickable links, drag-and-drop file/image sharing (up to 5 MB), and `.txt` export.
  - **Collaborative Whiteboard** synced across all participants (pen, highlighter, line, rectangle, circle, text, eraser, color picker, brush size, undo, clear, save PNG).
  - **Live Polls** (single or multiple choice, animated live vote bars, host/creator close control).
  - **Shared Meeting Notes** (real-time synced collaborative notepad with `.md` export).
  - **Live Emoji Reactions** floating across the stage.
  - **Raise Hand Queue** with ordered queue display and audio chime.
- **Recording & Captions**
  - **Local Call Recording** via `MediaRecorder` (composites video tiles + mixes local/remote audio into downloadable `.webm`).
  - **Live Captions & Transcript** via Web Speech API with floating subtitles and downloadable `.txt` log.
- **Video Effects & Performance**
  - Real-time canvas video effects (Soft Blur, Studio Vignette, Warm, Cool, B&W, Bright, Vivid) sent to remote peers.
  - Picture-in-Picture (PiP), Audio-Only Saver mode, and selectable outgoing quality (`360p / 720p / 1080p`).
- **Host & Room Security Controls**
  - Optional room password, Waiting Room (Admit / Deny), Lock Meeting, Mute / Mute All, Disable Camera, Remove Participant, Make Co-Host, and End Meeting for All.
  - Automatic host reassignment if the host disconnects.
- **Polish & Accessibility**
  - Dark & Light studio themes, synthesized Web Audio notification chimes, responsive desktop/mobile layout, recent meetings history, and full keyboard shortcuts.

## Quick Start

```bash
npm install
npm start
```

Open [http://localhost:3000](http://localhost:3000) in your browser.

To test a multi-user call locally, click **Invite → Open Test Tab** or open the same meeting link in a second browser tab/window.

## Keyboard Shortcuts

| Key | Action |
|-----|--------|
| `M` | Mute / Unmute Microphone |
| `V` | Toggle Camera |
| `S` | Share Screen |
| `H` | Raise / Lower Hand |
| `C` | Toggle Chat Panel |
| `P` | Toggle Participants Panel |
| `W` | Toggle Whiteboard |
| `R` | Start / Stop Recording |
| `F` | Toggle Fullscreen |
| `?` | Show Shortcuts Modal |
| `Esc` | Close Modal / Whiteboard / Popover |

## Production / Remote Network Configuration

Public Google & Cloudflare STUN servers are configured by default. For users behind strict corporate/symmetric NATs, configure a TURN server using environment variables:

```bash
PORT=3000 \
TURN_URL=turn:your-turn-server.com:3478 \
TURN_USER=username \
TURN_PASS=password \
npm start
```

> **Note:** Browsers require `https://` (or `http://localhost`) for camera, microphone, and screen sharing access.
