# Screen Recorder

Record your screen with your face in a circle in the corner, trim it, and share it. It works like Loom, but it runs on your own Mac and has no time limit.

## What it does

- Records a tab, a window or your whole screen, with your camera and microphone
- Floats your camera in a circle above every window when you share your whole screen, so you always see where it is in the recording
- Moves and resizes the camera circle, or records only the screen or only the camera
- Pauses and resumes, with floating controls that stay on top of other windows
- Saves to disk every two seconds, so length is limited only by disk space and a crash keeps what you recorded
- Trims the start and end, removes quiet starts, endings and pauses, and cuts any part in the middle
- Records at your screen's full resolution, up to 4096 x 2304
- Finds filler words such as “um”, “uh”, “like” and repeated words, checks that each cut leaves the words around it intact, and lets you choose what goes
- Speeds up the video from 1.1x to 1.5x while keeping your voice at its normal pitch
- Shares on YouTube, downloads an MP4, or sends it to Dropbox

## Start it

You need a Mac with [Node.js](https://nodejs.org) 20 or newer and Google Chrome.

```bash
npm install
```

```bash
npm start
```

Chrome opens at http://localhost:4747. You can also double-click `start.command` in Finder.

The first time you record, macOS asks you to let Chrome use your camera, microphone and screen. For the screen, turn on Google Chrome in System Settings, Privacy & Security, Screen & System Audio Recording, then reopen Chrome.

The floating camera is a small Mac app in `mac/`, built the first time you start. It needs Apple's command line tools (`xcode-select --install`), and macOS asks once to let Screen Recorder Camera use your camera. Without it, your camera is added to the video but not shown on your screen.

Recordings are kept in `Movies/Screen Recorder` on your Mac. Nothing is uploaded unless you choose Dropbox.

## Filler words

**Find filler words** in the editor uses the speech recognition built into macOS 26 or newer. Your recording never leaves your Mac. The app tries each cut on a short clip and listens to the result, and suggests it only if the words on both sides are still there. English only.

## Share on YouTube

**Share on YouTube** prepares the file and shows it in Finder. Open YouTube from the button that appears, drag the file in, choose Unlisted, and copy the link.

The upload goes through YouTube's own page because YouTube locks videos sent by personal apps as private. Videos over 15 minutes need a [verified account](https://www.youtube.com/verify).

## Quality

An unedited recording is shared exactly as it was recorded. An edited one is encoded once more at a quality that looks identical. It is not mathematically lossless, and YouTube always compresses what you upload. Recording at best quality gives YouTube the most to work with. At that setting an hour can take up to 27 GB, though most screens need far less.

## Share with Dropbox

If the Dropbox app is installed, **Save to Dropbox** copies the video into `Dropbox/Screen Recordings` and shows it in Finder. Right-click it and choose Copy Dropbox link.

To get a link automatically, open **Dropbox settings** in the editor and follow the steps there once. You create your own free Dropbox app and paste its app key. The sign-in is stored only on your Mac, in `~/.screen-recorder`.

## Keyboard shortcuts in the editor

| Key | Action |
| --- | --- |
| Space | Play or pause |
| Left, Right | Move one second |
| Left, Right on a teal end | Trim by a tenth of a second, or one second with Shift |
| Delete | Cut the selected part |
| Command Z | Undo |

## Tests

```bash
npm test
```
