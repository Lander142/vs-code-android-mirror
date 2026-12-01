# Android Screen Mirror for VS Code

Mirror and control your Android device screen over USB directly inside a VS Code editor tab — powered by `scrcpy-server`, `ffmpeg`, and a zero-dependency local WebSocket canvas renderer.

## Features

- **Native VS Code tab**: runs inside an editor tab (compatible with Code - OSS and standard VS Code without requiring H.264 WebCodecs).
- **Low-latency streaming**: direct H.264 → MJPEG decoding streamed over local binary WebSocket with automatic frame dropping to prevent lag buildup.
- **Full mouse control**: left-click & drag for touch/swipes, right-click for **Back**, middle-click for **Home**, plus toolbar buttons (**Power**, **Back**, **Home**, **Recents**, **Maximize**, **Reconnect**).
- **Zero npm dependencies**: pure Node.js standard library.
- **Broad protocol support**: supports both `scrcpy` v3 and `scrcpy` v4 / v5+.

## Requirements

Install the following CLI tools and ensure they are in your `PATH`:

- **ADB** (`android-tools` / Android Platform Tools)
- **scrcpy** (provides `scrcpy` and `scrcpy-server`)
- **FFmpeg** (`ffmpeg`)

### Quick Dependency Install

- **Arch Linux:** `sudo pacman -S android-tools scrcpy ffmpeg`
- **Ubuntu / Debian:** `sudo apt install adb scrcpy ffmpeg`
- **macOS (Homebrew):** `brew install android-platform-tools scrcpy ffmpeg`
- **Windows (winget):** `winget install Genymobile.scrcpy Gyan.FFmpeg`

Enable **USB Debugging** on your Android device (on Xiaomi/POCO devices, also enable *USB debugging (Security settings)* to allow mouse input).

## Usage

1. Connect your Android device via USB and unlock the screen.
2. Click **Android Mirror** in the bottom-right status bar, or run `Android Mirror: Open Screen Tab (USB)` from the Command Palette (`Ctrl+Shift+P`).

## Extension Settings

| Setting | Default | Description |
|---|---|---|
| `androidMirror.deviceSerial` | `""` | Specific ADB serial (empty = auto-select USB device) |
| `androidMirror.scrcpyServerPath` | `""` | Custom path to `scrcpy-server` (empty = auto-detect) |
| `androidMirror.adbPath` | `"adb"` | Path to `adb` binary |
| `androidMirror.scrcpyPath` | `"scrcpy"` | Path to `scrcpy` binary |
| `androidMirror.ffmpegPath` | `"ffmpeg"` | Path to `ffmpeg` binary |
| `androidMirror.maxSize` | `1024` | Max video dimension in pixels (`320`–`2160`) |
| `androidMirror.bitRate` | `4000000` | H.264 bitrate in bps |
| `androidMirror.maxFps` | `60` | Maximum stream FPS (`15`–`120`) |
| `androidMirror.jpegQuality` | `7` | MJPEG quality (`2` sharpest – `15` fastest) |
| `androidMirror.stayAwake` | `true` | Keep phone screen awake while mirroring |

## Troubleshooting

Open **View → Output** (`Ctrl+Shift+U`) and select **Android Screen Mirror** to inspect `adb`, `scrcpy-server`, and `ffmpeg` logs.

## License

MIT