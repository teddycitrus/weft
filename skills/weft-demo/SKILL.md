---
name: weft-demo
description: Record a demo video or GIF of a project with weft, entirely in the background, and hand the files back in chat. Use when the user asks to demo, record, screencast or make a GIF or video of a project, website, app, feature or flow (for a README, a PR, or to send to someone).
---

# Record a project demo with weft

weft records websites in a headless browser: no window opens, nothing takes focus, audio is muted, and the user's screen, mouse and keyboard are never touched. The user keeps working while the demo is recorded.

Check the tool first: `weft doctor`. If `weft` is not found, run `npm link` in the weft checkout, or use `node <weft>/bin/weft.js`.

## 1. Run the project

- Find how it starts: README, `package.json` scripts (`dev`, `start`, `preview`), `Makefile`, `docker-compose.yml`, `manage.py`, and so on. Install dependencies if needed.
- Start it as a background process on a free port, then poll the URL until it answers (`curl -sf <url>` in a loop, up to about 60 seconds). A static site can be served with `python -m http.server <port>` from its build folder.
- Remember every process you start so you can stop it at the end.
- If the app needs a login, use test accounts from the project's own seed or fixture files, on localhost only.

## 2. Look at the page

```sh
weft inspect http://localhost:3000 --shot <scratch>/page.png
```

This lists headings, links, buttons and fields, each with a selector that matches exactly one element, and saves a screenshot. Read the screenshot. Inspect each page the demo will visit. Pick one flow that shows what the project is for, ideally 15 to 40 seconds long.

## 3. Write the script

Save it as `<scratch>/demo.weft`. One command per line:

```text
viewport 1280x720
goto http://localhost:3000
wait 1s
caption "Create a project in two clicks" 2s
click "text=New project"
type "input[name=title]" "Launch plan"
press Enter
wait-for ".project-card"
circle ".project-card"
wait 1.5s
```

| Command | Effect |
| --- | --- |
| `viewport WxH [@2x]` | page size; `@2x` for sharper text |
| `goto <url>` | open a page; recording starts after the first load |
| `wait <time>`, `wait-for <selector> [timeout]` | pause, or wait for an element |
| `click`, `move`, `hover <target>` | glide the cursor, click |
| `type <selector> "text"`, `type "text"` | type like a person |
| `press <key>` | `Enter`, `Tab`, `Escape`, arrows, `Ctrl+A` |
| `scroll <pixels or selector>` | smooth scroll |
| `drag <from> <to>` | press, glide, release |
| `caption "text" [time]` | caption pill at the bottom; `caption off` hides it |
| `circle`, `underline`, `box`, `highlight <target>` | draw on the page to point something out |
| `arrow <from> <to>` | draw an arrow pointing at `<to>` |
| `draw color <red/yellow/blue/green/white>`, `draw fade <time/off>`, `draw clear` | drawing settings |
| `eval "js"` | run JavaScript in the page |

Targets are CSS selectors from `weft inspect`, `text=Visible text`, or `x,y`. Keep it calm: waits of 0.5 to 1.5 seconds after each step, and a hold of about 1.5 seconds at the end. Use captions and drawings sparingly, one per idea.

## 4. Record

```sh
weft run <scratch>/demo.weft --dir <scratch>/weft-lib \
  --mp4 <out>/demo.mp4 --gif <out>/demo.gif --width 800 --gif-fps 12 \
  --sheet <scratch>/sheet.jpg --json
```

- Never pass `--headed`, and never use `weft web`, `weft record` or the weft app for this: those use the real screen.
- A failing step stops the run and names the line. Fix the selector with `weft inspect` and run again.
- `--json` prints a summary with each output's path, size and duration.

## 5. Check before sending

Read `sheet.jpg`, a grid of 12 frames from the result. Confirm the page loaded (no blank, error or 404 frames), every step visibly happened, and nothing important is cut off. If not, fix the script and record again.

GIF size: aim under 10 MB for a README. If it is larger, shorten the script, trim with `weft export <id> --trim 1-25 --gif out.gif`, lower `--width` or `--gif-fps`, or add `--gif-colors small`.

## 6. Deliver

- Put the final files where the user asked. If they did not say, use `~/Videos/Weft/demos/` (create it). For a README, use the project's `docs/` folder and add `![Demo](docs/demo.gif)`.
- Send the files in chat with the file-sending tool if one is available; otherwise give the full paths. Send the GIF when they asked for a GIF, the MP4 for sharing with people, and both when unsure.
- Stop every process you started, and delete the scratch files you no longer need.

## Desktop apps

There is no background path for native desktop apps: recording them means capturing the real screen. Say so and ask before running `weft record --window "<title>" --duration <sec>`. If the app has a web build or a dev server URL (Electron, Tauri, Flutter web), record that with `weft run` instead.
