# Camera Intelligence

A multi-camera monitoring console for IP cameras over **RTSP**, with real-time **person detection** and **fire detection**, on-screen region marking, audible alarms and **event video recording**.

## Features

- **Multi-camera live view.** Add cameras by IP address, RTSP port and display name, plus optional credentials and stream path. Each camera stream is converted to low-latency JPEG frames and delivered to the browser over one WebSocket.
- **Camera selection.** Tick devices in the device list to choose which cameras appear in the live view. Click a tile to select it. Double-click a tile (or use the expand button) for single view, and press `Esc` to return to the grid.
- **View filters:**
  - **All Cameras (n)** shows every configured camera.
  - **Alerting Only (n)** shows only cameras with an active alert. Cameras appear and disappear automatically as alerts start and clear.
- **Person detection.** Uses the COCO-SSD object detector (TensorFlow.js, GPU-accelerated through WebGL).
- **Fire detection.** Combines flame-colour analysis with flicker and persistence checks, so static red or orange objects don't trigger it.
- **Alerting:**
  - Detected regions are outlined on the video with their confidence.
  - The tile flashes red and shows an alert banner.
  - A synthesized alarm sounds: a siren for fire, a chime for a person. It repeats until the alert is acknowledged.
  - Each alert is added to the alert log with a snapshot.
  - A desktop notification appears when the console tab is in the background.
- **Video recording:**
  - **Automatic mode:** when a person or fire is detected, the camera records an MP4 clip for the configured length (default 5 minutes). If the alert is still active when the clip ends, a new clip starts.
  - **Manual mode:** recording starts only when an operator presses the **Record** button on a camera tile. In either mode, an operator can start a manual recording at any time and stop it early.
  - The **Recordings** tab lists every clip with its camera, trigger, time, length and size. You can play, download or delete clips there, and alert log entries link to their recording.
  - Recordings copy the camera's original video without re-encoding, so they keep full quality at little CPU cost. Old recordings are deleted automatically after the retention period.
- **Resilient streaming.** Streams reconnect automatically with backoff. The stall watchdog restarts frozen streams. Connection errors are shown in plain language, for example "Authentication failed" or "Connection timed out".

## Requirements

- Node.js 18.17 or later.
- A recent Chromium-based browser (Chrome or Edge) or Firefox. A GPU is recommended for person detection.
- Cameras reachable over RTSP from the machine running the server.

ffmpeg is bundled through `ffmpeg-static`, so you don't need to install it separately.

## Getting started

```bash
npm install
npm run fetch-model   # optional: download the person-detection model for offline use
npm start
```

Open **http://localhost:8080**, click **Add Camera**, and enter the camera details.

> Browsers block sound until you interact with the page. Click anywhere once after opening the console to enable alarm sound.

## Adding a camera

| Field | Description |
| --- | --- |
| Display name | The name shown in the console, for example *Warehouse — North Entrance*. |
| IP address / hostname | The camera's address, for example `192.168.1.64`. |
| RTSP port | Usually `554`. |
| Username / Password | The camera's credentials. They are stored on the server only and never sent back to the browser. |
| Stream path | Depends on the vendor (see the table below). Pick a suggestion or type your own. |
| Transport | TCP is recommended. Use UDP only if your camera requires it. |
| Frame rate | Frames per second delivered to the console (1–25). Lower values use less CPU and bandwidth. |

Common stream paths:

| Vendor | Main stream | Sub stream |
| --- | --- | --- |
| Hikvision | `/Streaming/Channels/101` | `/Streaming/Channels/102` |
| Dahua / Amcrest | `/cam/realmonitor?channel=1&subtype=0` | `/cam/realmonitor?channel=1&subtype=1` |
| Reolink | `/h264Preview_01_main` | `/h264Preview_01_sub` |
| TP-Link Tapo | `/stream1` | `/stream2` |
| Axis | `/axis-media/media.amp` | |

**Tip:** for large camera walls, use the camera's **sub stream**. It is lower resolution and greatly reduces CPU load, and detection accuracy is still good.

To confirm a URL before adding it, open it in VLC: *Media → Open Network Stream*, for example `rtsp://admin:password@192.168.1.64:554/Streaming/Channels/101`.

## Settings

Open **Settings** (the gear icon) to adjust:

- **Person confidence threshold** (default 60%). Raise it to reduce false alarms.
- **Fire detection sensitivity:** Low, Medium or High.
- **Analysis rate per camera:** how many frames per second are analysed for each camera.
- **Clear alert after:** how many seconds without a detection before an alert clears.
- **Alarm volume** and **Repeat alarm until acknowledged**.
- **Recording mode:** Automatic or Manual.
- **Recording length (minutes):** 1–60, default 5.
- **Automatically record on:** person detection, fire detection, or both.
- **Keep recordings for (days):** default 30; 0 keeps recordings indefinitely.

Recording settings are stored on the server, so every open console shares them. Detection and alarm settings are stored per browser. The **Auto recording / Manual recording** indicator in the toolbar shows the current mode; click it to change the settings.

Use the speaker icon in the top bar to mute alarm sound. Visual alerts continue while sound is muted.

## Server configuration

Set these environment variables before `npm start`:

| Variable | Default | Description |
| --- | --- | --- |
| `PORT` | `8080` | HTTP port. |
| `HOST` | `127.0.0.1` | Bind address. Use `0.0.0.0` to allow access from other machines on your network. |
| `DATA_DIR` | `./data` | Where `cameras.json` and `settings.json` are stored. |
| `RECORDINGS_DIR` | `<DATA_DIR>/recordings` | Where MP4 recordings are saved. |
| `FFMPEG_PATH` | bundled | Path to a system ffmpeg build. |
| `STREAM_WIDTH` | `960` | Width in pixels that frames are scaled to. |
| `STREAM_JPEG_QUALITY` | `6` | Frame quality, from 2 (best) to 31 (smallest). |
| `LOG_LEVEL` | `info` | `debug`, `info`, `warn` or `error`. |

> **Security:** the console has no login. Keep the default `HOST=127.0.0.1`, or expose it only on a trusted network or behind a reverse proxy with authentication.

## Architecture

```
IP cameras ──RTSP──▶ ffmpeg (one per camera) ──JPEG frames──▶ Node.js server
                                                                 │  REST API  (/api/cameras, /api/recordings, /api/settings)
                                                                 │  WebSocket (/ws): frames + status + recording updates
                                                                 ▼
                                  Browser console: live grid, person/fire analysis, alarms, alert log
```

- `server/`: Express API, camera and settings storage, the ffmpeg stream manager, and the recorder. The recorder runs a separate ffmpeg process for each recording and writes fragmented MP4, so files stay playable even if the server stops abruptly.
- `public/js/detection/`: person detector (COCO-SSD), fire detector (colour, flicker and persistence) and the analysis scheduler.
- `public/js/`: grid rendering, alert tracking, alarm sound and the UI controller.

## Limitations

- Analysis runs **in the browser**, so alerts are raised only while at least one console window is open.
- Automatic recording is triggered by detections in the browser, so it also needs a console window open. Recording itself runs on the server.
- A recording starts when the alert is raised. There is no pre-event buffer, so the second or two before detection is not included.
- Each recording opens a second RTSP connection to the camera. Most cameras allow several connections, but check your camera's limit.
- Recordings keep the camera's codec. H.264 plays in any browser. H.265 (HEVC) clips may not play in the browser, so download them and open them in VLC.
- The alert log is kept in memory and clears when the page reloads.
- Fire detection is a computer-vision heuristic. It can miss smoke-only fires and may react to fire-like scenes such as fireplaces or flickering orange light. It complements a certified fire alarm system and **must not replace one**.
- Person detection needs the model files. Without `npm run fetch-model`, the console downloads them from Google's CDN on first load, so it needs internet access at that point.
