# MusicSync

Run: `npm install` then `npm start` (or `pm2 start ecosystem.config.js`). Open the printed LAN address on phones.

## yt-dlp
The server finds yt-dlp by itself at startup (YTDLP env var, ./bin, winget, pip, scoop, choco, PATH, `python -m yt_dlp`).
If none is found it downloads the official build into `./bin`. The console prints which one it uses.
To update a downloaded copy: `bin\yt-dlp.exe -U`.

## Add files
Drag & drop audio/video files anywhere on the page, or tap "Add files" (works from the phone too).
Files are copied into `cache/` and appended to the shared queue. Delete `cache/` any time to free space.
Supported: mp3, m4a, aac, wav, ogg, opus, flac · mp4, m4v, webm, mkv, mov (mkv/mov play only if the browser supports the codec; H.264/AAC is safest).


## YouTube links
Paste any YouTube / YT Music link (video, Shorts, youtu.be, playlist) and press **Play now** or **Add to queue**.
Turn on **🎬 Video** to download the video too (up to 720p, H.264 preferred so Android plays it); it starts once downloaded.
Videos need ffmpeg (YouTube serves picture and sound separately). The server finds it (winget, scoop, choco, PATH, ./bin)
or downloads it once into ./bin/ffmpeg (~200 MB) the first time you ask for a video. Or install it yourself: `winget install Gyan.FFmpeg`.
Everything lands in the normal queue and plays on the shared sync clock (offsets, mute, drift correction).
A watch link that also has &list= plays just that video; a /playlist link adds the whole playlist.
"Load playlist" is the original import (replaces the queue). Live streams can't be synced.

## Video
Video tracks run through the same sync engine as songs (drift / offset / mute). Untick "Show video on this device" to play just the sound there.
Each device downloads the current video (and the next video in the queue) completely into the browser and plays from that copy,
so Wi-Fi hiccups don't pause it. Files over 1.5 GB just stream. When a video has to resync, it jumps slightly ahead by the
device's measured seek time instead of chasing (the old cause of the pause loop).
Video drift within ±60 ms is left alone, up to 400 ms is fixed by a small speed change, and only bigger drift causes a jump
(at most once per 3 s). If the phone's browser blocks playback, a "Tap to play video" button appears.
Tap the drift/ping line under the title to see a log of video events (useful if a device still pauses).
