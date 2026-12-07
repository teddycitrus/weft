<a id="readme-top"></a>

<!-- PROJECT SHIELDS -->
<div align="center">

[![Contributors][contributors-shield]][contributors-url]
[![Forks][forks-shield]][forks-url]
[![Stargazers][stars-shield]][stars-url]
[![Issues][issues-shield]][issues-url]
[![MIT License][license-shield]][license-url]

</div>

<!-- PROJECT LOGO -->
<br />
<div align="center">
  <h3 align="center">weft</h3>

  <p align="center">
    A local screen recorder for product demos: record, trim, and export clean MP4s and README-ready GIFs.
    <br />
    <a href="https://github.com/teddycitrus/weft"><strong>Explore the docs »</strong></a>
    <br />
    <br />
    <a href="https://github.com/teddycitrus/weft/issues/new?labels=bug">Report Bug</a>
    &middot;
    <a href="https://github.com/teddycitrus/weft/issues/new?labels=enhancement">Request Feature</a>
  </p>
</div>

<p align="center">
  <img src="docs/weft-demo.gif" alt="weft cutting a recording, speeding it up and exporting a GIF" width="800">
</p>

<p align="center"><sub>weft recording itself: <code>weft run examples/weft.weft</code> cuts a stretch out of a recording, speeds it up, exports a GIF and circles the result. 6 seconds, 872 KB.</sub></p>

<!-- TABLE OF CONTENTS -->
<details>
  <summary>Table of Contents</summary>
  <ol>
    <li>
      <a href="#about-the-project">About The Project</a>
      <ul>
        <li><a href="#what-it-does">What It Does</a></li>
        <li><a href="#what-it-avoids">What It Avoids</a></li>
        <li><a href="#built-with">Built With</a></li>
      </ul>
    </li>
    <li><a href="#architecture">Architecture</a></li>
    <li>
      <a href="#getting-started">Getting Started</a>
      <ul>
        <li><a href="#prerequisites">Prerequisites</a></li>
        <li><a href="#installation">Installation</a></li>
      </ul>
    </li>
    <li>
      <a href="#usage">Usage</a>
      <ul>
        <li><a href="#the-app">The App</a></li>
        <li><a href="#sharing">Sharing</a></li>
        <li><a href="#drawing">Drawing</a></li>
        <li><a href="#command-line">Command Line</a></li>
      </ul>
    </li>
    <li><a href="#demo-scripts">Demo Scripts</a></li>
    <li><a href="#demos-recorded-by-an-agent">Demos Recorded By An Agent</a></li>
    <li><a href="#gifs-for-a-readme">GIFs For A README</a></li>
    <li><a href="#configuration">Configuration</a></li>
    <li><a href="#contributing">Contributing</a></li>
    <li><a href="#license">License</a></li>
    <li><a href="#contact">Contact</a></li>
  </ol>
</details>

<!-- ABOUT THE PROJECT -->
## About The Project

weft is a Loom-style recorder that runs entirely on your machine. Record your
screen, a single window or a browser tab with your camera and microphone, cut
out the mistakes, then send a friend a link or a file, or drop a GIF into a
README. There is no account, no upload, no time limit and no watermark.

It also does a few things screen recorders usually do not. It can record a
website in a clean, exact-size window with a drawn cursor and click effects,
play a short script against a site so the same demo can be re-recorded
identically whenever the UI changes, and let you draw on the screen while
recording. Scripts run headless, so a coding agent can record a demo of a
project in the background and hand back the video.

The whole tool is about 5,400 lines of JavaScript plus a 600-line C# drawing
overlay for Windows, with zero npm dependencies. It needs Node.js and ffmpeg,
and nothing runs in the background when it is closed.

<p align="right">(<a href="#readme-top">back to top</a>)</p>

### What It Does

| | |
| --- | --- |
| Record | Screen, window or tab (any desktop app), webcam, microphone and system audio. Countdown, pause, resume, restart, discard, and an always-on-top controls window |
| Record a website | Opens the site in its own window at an exact size such as 1280 x 720, with a drawn cursor, click ripples and shortcut badges |
| Record a desktop | `weft record` captures a monitor, a window or a region natively through ffmpeg, no browser involved |
| Draw | Pen, highlighter, arrow and box over the screen or the recorded page, toggled with Ctrl+Shift+D or the pen button. Strokes can fade out on their own |
| Script a demo | `weft run demo.weft` clicks, types and scrolls through a site like a person, circles and underlines things, and records it headless |
| Agent demos | `weft inspect` lists a page's selectors, `--sheet` writes a grid of frames to check the result, `--json` prints a summary. A bundled skill lets a coding agent record a project's demo without touching your screen |
| Edit | Trim, split and cut, crop with aspect presets, speed up to 2x, mute, undo and redo. The camera bubble can be moved, resized, reshaped or hidden after recording |
| Export | MP4 (H.264 and AAC), WebM (VP9 and Opus) and GIF, with progress and cancel |
| Share | Copy the video file itself to paste into Discord, Slack or iMessage, or turn on a share link: this computer, your local network, or a public `trycloudflare.com` link |
| Library | Thumbnails, rename, trash, drag-and-drop import of existing videos |

### What It Avoids

These are the complaints that come up most about Loom and similar tools, and
what weft does about each one.

| Complaint | What weft does |
| --- | --- |
| A recording was lost when the app crashed or the upload failed | Every track is written to local disk once a second as it records. An interrupted recording is rebuilt from whatever reached disk the next time weft starts |
| Choppy video, dropped frames, audio drifting out of sync | Capture uses the browser's or the GPU's hardware encoder. Exports convert to a constant frame rate and resample audio against its timestamps, so static screens and long recordings stay in sync |
| Downloaded files that will not play, or play without sound | MP4 exports are H.264 High, yuv420p, even dimensions, AAC stereo and `faststart`, which plays in QuickTime, iOS, Android, Discord, Slack and every browser |
| Resizing the captured window breaks the video | Every frame is fitted into a fixed output size, so the export never changes shape mid-video |
| Grainy or huge GIFs | Each GIF gets its own palette, ordered dithering that compresses well, and repeated frames are dropped so a static screen costs nothing |
| The camera bubble covers the thing you were showing | The camera is recorded as its own track and composited at export time, so it can be moved or hidden afterwards |
| Five-minute limits, watermarks, downloads behind a paywall | None. It is your file on your disk |
| A heavy desktop app that idles in the tray | One Node process while you use it, a browser tab for the UI, nothing at all when it is closed |
| A half-finished export that looks like a real file | Exports are written under a temporary name and renamed only when ffmpeg succeeds |

<p align="right">(<a href="#readme-top">back to top</a>)</p>

### Built With

* [![Node.js][node-shield]][node-url]
* [![FFmpeg][ffmpeg-shield]][ffmpeg-url]
* [![JavaScript][js-shield]][js-url]
* [![Chrome DevTools Protocol][cdp-shield]][cdp-url]
* [![HTML5][html-shield]][html-url]
* [![CSS3][css-shield]][css-url]

<p align="right">(<a href="#readme-top">back to top</a>)</p>

<!-- ARCHITECTURE -->
## Architecture

weft is one Node process. It serves the UI to your browser, receives recording
chunks over HTTP, keeps the library as plain folders on disk, and hands every
piece of media work to ffmpeg. Website recording and demo scripts drive Chrome
or Edge directly over the DevTools Protocol, using Node's built-in WebSocket.

```mermaid
flowchart LR
    subgraph tab["Browser tab"]
        UI["weft UI<br/><sub>recorder, editor, library</sub>"]
        MR["MediaRecorder<br/><sub>screen, camera, mic</sub>"]
    end
    CLI["weft CLI<br/><sub>record, web, run, inspect, export</sub>"]
    subgraph server["weft server :4777"]
        API["HTTP API<br/><sub>chunks, edits, jobs</sub>"]
        WR["Web recorder<br/><sub>DevTools screencast</sub>"]
        JOBS["Export queue<br/><sub>one job at a time</sub>"]
        SHARE["Share routes<br/><sub>/s/id only</sub>"]
    end
    CH(["Chrome or Edge<br/><sub>controlled window</sub>"])
    FF["ffmpeg<br/><sub>remux, capture, encode</sub>"]
    LIB[("Library on disk<br/><sub>meta.json, tracks, exports</sub>")]
    INK["weft-ink.exe<br/><sub>Windows drawing overlay</sub>"]
    CF(["cloudflared<br/><sub>optional tunnel</sub>"])
    FR([Friends])

    MR -->|"1 s chunks"| API
    UI -->|"edits, export requests"| API
    API -->|"append in order"| LIB
    WR <-->|"frames, input events"| CH
    WR -->|"JPEG frames"| FF
    CLI --> WR
    CLI -->|"native screen capture"| FF
    JOBS -->|"filter graph"| FF
    FF -->|"mp4, gif, webm"| LIB
    SHARE --> LIB
    API -.->|"draw commands"| INK
    CLI -.->|"draw commands"| INK
    FR -.->|"public link"| CF
    CF -.-> SHARE
```

One screen recording, from the Record button to a link a friend opens:

```mermaid
sequenceDiagram
    participant UI as weft UI
    participant MR as MediaRecorder
    participant S as weft server
    participant FF as ffmpeg
    participant D as Library on disk
    UI->>UI: getDisplayMedia, camera, mic
    UI->>S: POST /api/recordings
    S->>D: folder + meta.json (status recording)
    loop every second
        MR->>S: chunk, track, sequence number
        S->>D: append to screen.part / camera.part
    end
    UI->>S: POST finish with camera offset
    S->>FF: remux without re-encoding
    FF->>D: screen.mp4, camera.mp4, thumbnail, filmstrip
    UI->>S: PATCH edits (trim, cuts, crop, camera)
    UI->>S: POST export mp4
    S->>FF: one filter graph: fps, crop, overlay, mix, cut, speed
    FF->>D: exports/title.mp4 (temp name, then renamed)
    UI->>S: share on, start tunnel
    Note over S,D: the friend can reach /s/id and its video, nothing else
```

Every recording goes through these steps:

1. Each source is its own track: the screen with system audio and microphone
   mixed in, and the camera as a separate video. Website mode records the page
   through the DevTools screencast instead, with the camera and microphone
   recorded in the weft tab and aligned by wall clock.
2. The browser sends a chunk every second with a sequence number. The server
   writes chunks strictly in order and exactly once, so out-of-order arrivals
   and client retries cannot corrupt the file. Failed uploads retry with
   backoff until they land.
3. On stop, each track is remuxed without re-encoding to add a duration and a
   seek index, H.264 into MP4 and VP8 or VP9 into WebM. A file with a damaged
   tail falls back to a tolerant re-encode.
4. On startup, any recording still marked as recording is rebuilt from its
   parts and flagged as recovered.

Every export applies one ffmpeg filter graph, in this order:

1. Convert to a constant frame rate.
2. Crop, using fractions of the frame, then fit and pad into a fixed even size.
3. Overlay the camera at its offset, through a circle, rounded or square alpha
   mask. The mask is rendered once as a one-frame source and reused for every
   frame.
4. Mix screen and microphone audio after resampling each against its timestamps.
5. Keep the trimmed ranges, joining them with split, trim and concat.
6. Apply speed with `setpts` and chained `atempo`.
7. Encode: H.264 or VP9, or for a GIF a generated palette with duplicate frames
   dropped (never more than one second at a time, so timing is preserved).
   The last frame is stretched to the exact edited length, so a still ending
   is held instead of lost. A
   GIF whose frames would take more than 1 GiB to buffer writes its palette in
   a first pass instead, which gives the same bytes with flat memory.

After a recording is saved, its thumbnail, filmstrip and waveform are built by
three ffmpeg runs in parallel.

Drawing uses one line protocol (`mode on`, `tool arrow`, `color #e5484d`,
`fade 3`, `undo`, `clear`) whether the strokes go over the desktop or over a
recorded page:

```mermaid
flowchart LR
    KEY(["Ctrl+Shift+D<br/><sub>or the pen button</sub>"])
    UI["weft UI<br/><sub>pen, tools, colors</sub>"]
    API["POST /api/ink"]
    SSE["GET /api/ink/events<br/><sub>server-sent events</sub>"]
    INK["weft-ink.exe<br/><sub>layered window over every monitor</sub>"]
    WR["Web recorder"]
    PAGE["Page overlay<br/><sub>canvas in a closed shadow root</sub>"]
    SCR["weft run script<br/><sub>circle, arrow, highlight</sub>"]

    KEY --> INK
    KEY --> PAGE
    UI --> API
    API -->|"stdin line"| INK
    API --> WR
    WR -->|"window.__weft.ink"| PAGE
    SCR --> PAGE
    INK -->|"stdout state"| SSE
    PAGE -->|"__weftInkNotify binding"| SSE
    SSE --> UI
```

* The overlay window lets clicks through until drawing is turned on, never
  takes focus, and is captured by ffmpeg like any other window.
* Only the changed rectangle of the overlay is redrawn on each mouse move.
* The overlay exits when its stdin closes, so it cannot outlive weft.

The edit model (`src/export.js`) is the same module in Node and in the browser,
so the editor preview and the export agree on what was kept.

Hard limits and guarantees:

* The server listens on `127.0.0.1` unless started with `--lan`.
* Everything except `/s/<id>` needs a loopback connection with a `localhost`
  Host header and no forwarding headers. Requests through a tunnel or the LAN
  only ever see recordings you shared, and only their share page, video and
  poster.
* Cross-origin POSTs from other sites open in your browser are refused.
* Exports run one at a time. Chunks are capped at 256 MB and JSON bodies at 1 MB.
* A GIF export buffers at most 1 GiB of frames before switching to two passes.
* Deleting a recording moves it to `.trash` in the library rather than erasing it.

<p align="right">(<a href="#readme-top">back to top</a>)</p>

<!-- GETTING STARTED -->
## Getting Started

### Prerequisites

* [Node.js](https://nodejs.org/) 22 or newer
* [ffmpeg](https://ffmpeg.org/download.html) on your PATH, or set `WEFT_FFMPEG`

  ```sh
  winget install Gyan.FFmpeg      # Windows
  brew install ffmpeg             # macOS
  sudo apt install ffmpeg         # Debian, Ubuntu
  ```
* Chrome, Edge, Chromium or Brave, for the recorder UI, website recording and scripts
* Optional: [cloudflared](https://developers.cloudflare.com/cloudflare-one/connections/connect-networks/downloads/) for public share links

### Installation

```sh
git clone https://github.com/teddycitrus/weft.git
cd weft
npm link          # puts `weft` on your PATH; there is nothing to install
weft doctor       # checks node, ffmpeg, the hardware encoder and the browser
```

Without `npm link`, run `node bin/weft.js` in place of `weft`.

<p align="right">(<a href="#readme-top">back to top</a>)</p>

<!-- USAGE -->
## Usage

### The App

```sh
weft
```

This starts the server and opens `http://localhost:4777`.

1. **New recording.** Choose *Screen, window or tab* for anything on your
   desktop, or *Website* to record a URL in a clean window. Pick a camera and
   microphone; the level meter shows the mic is live.
2. **Record.** After the countdown, use the floating controls (or the weft tab)
   to pause, resume, restart, discard or stop. Ending the share from the
   browser's own bar also stops cleanly.
3. **Edit.** The editor opens when you stop. Drag across the timeline to select
   a range and press Delete to cut it, or split at the playhead with S and click
   a piece to select it. Drag the yellow handles to trim. Click a cut to restore
   it. Crop with C. Drag the camera bubble where you want it.
4. **Export or share.** Export writes MP4, WebM or GIF. Share prepares an MP4 of
   the current edit for you.

| Key | Action |
| --- | --- |
| Space | Play or pause |
| S | Split at the playhead |
| Delete | Cut the selection |
| I, O | Trim start or end to the playhead |
| Left, Right | Step one second, five with Shift |
| comma, period | Step one frame |
| C | Crop |
| E | Export |
| Ctrl+Z, Ctrl+Shift+Z | Undo, redo |

### Drawing

Turn on *Draw on screen* in the recorder (it is on by default), then press
Ctrl+Shift+D or click the pen in the recording controls. On Windows the strokes
go over the whole desktop; in website mode they go over the recorded page. The
controls show the current tool, color, undo and clear.

| Key while drawing | Action |
| --- | --- |
| P, H, A, B | Pen, highlighter, arrow, box |
| 1 to 5 | Red, yellow, blue, green, white |
| Ctrl+Z or Backspace | Undo the last stroke |
| C or Delete | Clear everything |
| Esc or right-click | Stop drawing; clicks reach the apps underneath again |

Demo scripts can also set a fade with `draw fade 3s`, after which all strokes
fade out together three seconds after the last one.

### Sharing

From the Share dialog:

* **Copy video file** puts the MP4 itself on the clipboard. Paste it straight
  into Discord, Slack, iMessage, WhatsApp or an email.
* **Share link** turns on a page with a player and a download button. The
  local link works on this computer; start weft with `--lan` for a link that
  works on your network.
* **Create public link** starts a Cloudflare quick tunnel and gives you an
  `https://<random>.trycloudflare.com/s/<id>` link that works anywhere while
  weft is running. Only recordings you shared are reachable through it.

### Command Line

```sh
# Native desktop capture: monitor, window or region, with a microphone
weft devices
weft record --window "Visual Studio Code" --audio "Microphone Array" --mp4 vscode.mp4
weft record --region 0,0,1280,720 --duration 20   # --no-draw to skip the overlay

# Record a website by hand in a clean 1440 x 900 window, stop with Enter
weft web localhost:3000 --size 1440x900 --gif demo.gif

# Play a scripted demo headlessly and export it
weft inspect localhost:3000 --shot page.png      # selectors a script can use
weft run examples/todo.weft --gif todo.gif --mp4 todo.mp4 --sheet sheet.jpg --json

# Convert or edit any video file, no library needed
weft export screen-recording.mov --trim 2-31 --cut 10-14 --speed 1.5 --out clip.mp4
weft export clip.mp4 --width 720 --gif-fps 12 --out clip.gif

# Re-export a library recording
weft list
weft export mxdlu26bb954be --gif out.gif
```

Everything recorded from the command line lands in the same library, so it can
be opened and edited in the app afterwards. `weft --help` lists every option.

<p align="right">(<a href="#readme-top">back to top</a>)</p>

<!-- DEMO SCRIPTS -->
## Demo Scripts

A `.weft` file is one command per line. Recording starts once the first page
has loaded, so a video never opens on a blank screen. The cursor glides along a
slight arc with easing, clicks land on element centers, and typing has an
uneven, human rhythm.

```text
viewport 1280x720 @2x
goto https://demo.playwright.dev/todomvc/
caption "Add a few todos" 1.8s
type ".new-todo" "Record the demo"
press Enter
click ".todo-list li:nth-child(1) .toggle"
click "text=Completed"
wait 1.5s
```

| Command | Effect |
| --- | --- |
| `viewport WxH [@2x]` | Page size, and pixel density for sharper output |
| `goto <url>` | Open a page and wait for it to load |
| `wait <time>` | Pause: `500ms`, `1.5s` or `2` |
| `wait-for <selector> [timeout]` | Wait until an element exists |
| `move <target>`, `hover <target>` | Glide the cursor to an element or `x,y` |
| `click <target>` | Glide and click |
| `type <selector> "text"` | Click a field and type into it |
| `type "text"` | Type into whatever has focus |
| `press <key>` | `Enter`, `Tab`, `Escape`, arrows, or combos like `Ctrl+A` |
| `scroll <pixels or selector>` | Smooth wheel scroll; negative scrolls up |
| `drag <from> <to>` | Press, glide and release |
| `caption "text" [time]` | Show a caption pill; `caption off` hides it |
| `circle`, `underline`, `box`, `highlight <target>` | Draw around, under or over an element, hugging its text |
| `arrow <from> <to>` | Draw an arrow pointing at `<to>` |
| `draw <on, off, undo, clear>` | Drawing mode by hand |
| `draw <pen, highlighter, arrow, box>` | Pick a tool |
| `draw color <name or #hex>`, `draw fade <time or off>` | Stroke color, and fading |
| `eval "js"` | Run JavaScript in the page |

Targets are CSS selectors, `text=Something` for visible text, or `x,y`
coordinates. A failing step stops the run and names the line.

<p align="right">(<a href="#readme-top">back to top</a>)</p>

<!-- AGENT -->
## Demos Recorded By An Agent

`weft run` needs no window, no focus and no audio device, so a coding agent can
record a demo while you keep working. `skills/weft-demo/SKILL.md` is a skill
for Claude Code and similar agents. Copy it into your skills folder, then ask
for a demo of a project. The agent:

1. Starts the project on a free port and waits for it to answer.
2. Runs `weft inspect <url> --shot page.png` to see the page and get selectors
   that match exactly one element.
3. Writes a `.weft` script for one flow, with captions and drawings.
4. Runs `weft run demo.weft --mp4 demo.mp4 --gif demo.gif --sheet sheet.jpg --json`.
5. Reads the contact sheet to confirm every step happened, re-records if not,
   and sends back the files.

Desktop apps are the exception: recording them means capturing the real
screen, so the skill asks first.

<p align="right">(<a href="#readme-top">back to top</a>)</p>

<!-- GIFS -->
## GIFs For A README

A GIF for a README is mostly a size problem. What helps, in order:

1. **Shorter.** Trim the start and end and cut idle stretches. Every second matters more than any setting.
2. **Narrower.** 640 to 800 pixels wide reads well on GitHub.
3. **Fewer frames.** 10 to 15 fps is plenty for UI.
4. **Colors.** *Sharp* suits UI and text, *Smooth* suits gradients and video, *Small file* halves the palette for busy content.

Static UI compresses extremely well because repeated frames are dropped: the
TodoMVC example script exports to about 480 KB at 800 pixels, and the demo at
the top is 872 KB for 6 seconds at full 1280 x 720 and 24 fps. Moving 3D
scenes are the worst case: a 12-second walkthrough of a WebGL site comes to
5.5 MB at only 640 pixels and 10 fps.

<p align="right">(<a href="#readme-top">back to top</a>)</p>

<!-- CONFIGURATION -->
## Configuration

| Setting | Default | Notes |
| --- | --- | --- |
| `WEFT_HOME` or `--dir` | `~/Videos/Weft`, else `~/.weft` | Where the library lives |
| `--port` | `4777` | App port |
| `--lan` | off | Listen on all interfaces so share links work on your network |
| `WEFT_FFMPEG`, `WEFT_FFPROBE` | from PATH | Explicit ffmpeg binaries |
| `WEFT_BROWSER` | auto | Chrome, Edge, Chromium or Brave binary |
| `WEFT_CLOUDFLARED` | auto | cloudflared binary, also found in `~/bin` and winget links |
| `WEFT_DEBUG` | off | Log every request |

Each recording is a folder with `meta.json`, the track files, `thumb.jpg`,
`strip.jpg` and an `exports` folder, so the library can be backed up, synced or
cleaned out with ordinary file tools.

<p align="right">(<a href="#readme-top">back to top</a>)</p>

<!-- CONTRIBUTING -->
## Contributing

Contributions are welcome. Fork the repo, create a feature branch, and open a
pull request.

```sh
git checkout -b feature/your-feature
git commit -m "Add your feature"
git push origin feature/your-feature
```

Please run the checks first:

```sh
npm run lint        # syntax check of every file
npm test            # unit tests plus real ffmpeg pipeline tests
node scripts/e2e.js # drives Chrome with a fake camera and mic through a full recording
```

`node scripts/bench.js` times every export format and preview step (wall
time, CPU time, peak memory, output size) on generated 1080p fixtures, or on
your own files with `--screen` and `--camera`. Use it to show a change is
faster, and compare outputs with ffmpeg's `ssim` filter to show it is not
worse.

Please keep it dependency-free. Anything that needs a package is a sign the
work belongs in ffmpeg or the browser instead.

<p align="right">(<a href="#readme-top">back to top</a>)</p>

<!-- LICENSE -->
## License

Distributed under the MIT License. See `LICENSE` for more information.

<p align="right">(<a href="#readme-top">back to top</a>)</p>

<!-- CONTACT -->
## Contact

Project Link: [https://github.com/teddycitrus/weft](https://github.com/teddycitrus/weft)

<p align="right">(<a href="#readme-top">back to top</a>)</p>

<!-- MARKDOWN LINKS & BADGES -->
[contributors-shield]: https://img.shields.io/github/contributors/teddycitrus/weft.svg?style=for-the-badge
[contributors-url]: https://github.com/teddycitrus/weft/graphs/contributors
[forks-shield]: https://img.shields.io/github/forks/teddycitrus/weft.svg?style=for-the-badge
[forks-url]: https://github.com/teddycitrus/weft/network/members
[stars-shield]: https://img.shields.io/github/stars/teddycitrus/weft.svg?style=for-the-badge
[stars-url]: https://github.com/teddycitrus/weft/stargazers
[issues-shield]: https://img.shields.io/github/issues/teddycitrus/weft.svg?style=for-the-badge
[issues-url]: https://github.com/teddycitrus/weft/issues
[license-shield]: https://img.shields.io/github/license/teddycitrus/weft.svg?style=for-the-badge
[license-url]: https://github.com/teddycitrus/weft/blob/main/LICENSE
[node-shield]: https://img.shields.io/badge/Node.js-339933?style=for-the-badge&logo=nodedotjs&logoColor=white
[node-url]: https://nodejs.org/
[ffmpeg-shield]: https://img.shields.io/badge/FFmpeg-007808?style=for-the-badge&logo=ffmpeg&logoColor=white
[ffmpeg-url]: https://ffmpeg.org/
[js-shield]: https://img.shields.io/badge/JavaScript-F7DF1E?style=for-the-badge&logo=javascript&logoColor=black
[js-url]: https://developer.mozilla.org/en-US/docs/Web/JavaScript
[cdp-shield]: https://img.shields.io/badge/Chrome_DevTools_Protocol-4285F4?style=for-the-badge&logo=googlechrome&logoColor=white
[cdp-url]: https://chromedevtools.github.io/devtools-protocol/
[html-shield]: https://img.shields.io/badge/HTML5-E34F26?style=for-the-badge&logo=html5&logoColor=white
[html-url]: https://developer.mozilla.org/en-US/docs/Web/HTML
[css-shield]: https://img.shields.io/badge/CSS3-1572B6?style=for-the-badge&logo=css3&logoColor=white
[css-url]: https://developer.mozilla.org/en-US/docs/Web/CSS
