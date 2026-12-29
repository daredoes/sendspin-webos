# Sendspin WebOS: Music Assistant player for LG webOS 🎬🎵

A cinema-inspired **Music Assistant** player for LG webOS TVs. The on-screen UI is
beautiful and minimal — glowing progress bar, album-art-driven accent colors — but
the real change since the original is underneath: a **background audio daemon** now
holds the Music Assistant connection and plays audio that **mixes with whatever is
already on screen** (live TV / HDMI), and **keeps playing/connected even when the app
isn't in the foreground**.

> This is a heavily extended fork of the original [Sendspin Cinema](https://github.com/zonya/sendspin-cinema-webos) web app. The
> original was a single `index.html` that talked to Music Assistant directly from the
> browser. This version re-architects it into a resident daemon + thin UI (see below)
> and adds LAN setup, on-device audio decoding, persistence, full-remote navigation,
> and a keep-the-TV-awake option.

## Install from Homebrew Channel

The app is not in the main Homebrew Channel store. Add this repository instead (rooted TVs):

1. Open **Homebrew Channel** → **Settings** → **Add repository**.
2. Enter `https://github.com/daredoes/sendspin-webos/releases/latest/download/apps.json`
3. Install **Sendspin WebOS** from the list. Updates show up there too.
4. Open the app. If it shows **Enable full control**, select it. The service needs root to
   freeze the visualizer and to hold the no-signal power off timers.
5. Enter your MQTT broker to set up the rest from Home Assistant.

Version 2.0.0 changed the app ID to `work.daredoes.sendspinwebos`. If you have an older
install (`com.sendspin.webos`), install the new app, then uninstall the old one. Your settings
carry over.

**Uninstalling:** remove the app in the TV's app list. Within a minute the service restores
the power off settings and deletes the saved logins.

---

## ✨ Features

* **Background audio daemon.** A webOS JS Service (`work.daredoes.sendspinwebos.service`) holds
  a single, authenticated WebSocket to Music Assistant and stays resident via a
  keep-alive activity — playback and connection survive the UI being backgrounded.
* **Audio mixed with live TV.** Audio is decoded **on-device with gstreamer**
  (`gst-launch → pulsesink`) so it mixes with the current HDMI/TV picture instead of
  taking over audio focus.
* **Cinema aesthetic + dynamic colors.** Dark immersive background, glowing progress
  bar, and an accent color extracted from the album art (Vibrant.js).
* **Set up from your phone/laptop.** The service runs a small **LAN config web page**
  (and **mDNS discovery** of Music Assistant servers) so you can configure the TV with
  a real keyboard instead of the remote.
* **Full remote navigation.** D-pad navigation on both the setup screen (move between
  fields, pick scanned servers) and the now-playing screen (reach the gear + transport
  buttons), plus hardware media keys (Play/Pause/Stop/Next/Prev).
* **Keep TV awake.** Optional checkbox (in the app *and* the LAN page) that vetoes the
  webOS screensaver so an audio-only session doesn't blank the panel.
* **Config that survives reinstall & reboot.** Server, credentials, player name,
  default volume, keep-awake, and the volume mode are persisted on the TV's internal partition and
  restored on startup — the service reconnects on its own.
* **Separate or TV volume.** By default Music Assistant volume affects only this
  player's stream (on a square curve, without skipping the track), separate from the
  TV remote, with a configurable default applied to a fresh player. Turn on **Use TV
  volume** (in the app, on the LAN page via `POST /api/tvvolume`, or over Luna with
  `setTvVolume {"tvVolume":true}`) and Music Assistant volume and mute set the TV's
  own volume instead, the stream plays at full level, and remote changes show up in
  Music Assistant.

---

## 🧠 Architecture

The UI is a **thin Luna client**: it never talks to Music Assistant directly. It pushes
config + transport commands to the background service and renders the status the
service subscribes it to. The same service also serves the LAN config page, so the app
UI and the web page are two front-ends over one source of truth.

```mermaid
flowchart TD
    subgraph TV["LG webOS TV"]
        UI["index.html — thin UI<br/>(D-pad nav, media keys,<br/>keep-awake checkbox)"]
        WEB["LAN config page<br/>http://&lt;tv&gt;:3917<br/>(+ mDNS scan)"]
        SVC["work.daredoes.sendspinwebos.service<br/>(resident JS daemon)"]
        GST["gstreamer → pulsesink"]
        SS["tvpower screensaver veto<br/>(keep-awake)"]
        PERSIST["/media/internal<br/>persisted config"]
    end
    MA[("Music Assistant<br/>server")]
    PHONE["Phone / laptop<br/>browser on LAN"]

    UI -- "Luna: setServer / play / pause /<br/>setKeepAwake / status(subscribe)" --> SVC
    PHONE -- "HTTP /api/config /api/keepawake" --> WEB
    WEB --- SVC
    SVC <-- "authenticated WebSocket<br/>(Sendspin protocol, FLAC)" --> MA
    SVC -- "decoded PCM" --> GST
    GST -- "mixes with live HDMI/TV" --> TV
    SVC --- SS
    SVC --- PERSIST
```

**Repo layout**

| Path | What it is |
| --- | --- |
| `index.html` | The cinema UI (thin Luna client). |
| `services/work.daredoes.sendspinwebos.service/` | Background daemon: MA client (`sendspin-core.js`), gstreamer sink (`gst-sink.js`), LAN config server (`config-http.js`), mDNS discovery (`mdns-discover.js`), persistence (`persist.js`). |
| `native/audio-helper/` | Phase-1 research spike (C/PulseAudio) that proved background audio mixes with live HDMI. Not shipped — production uses gstreamer. |
| `package-ipk.sh` | Builds a **single IPK** containing both the app and the service. |
| `scripts/deploy-tv.sh` | One-command build → copy → install over root SSH (see below). |
| `docs/` | Design + progress notes for the daemon conversion. |

---

## 🚀 Installation

This is an unofficial app. On a rooted TV the easiest path is the Homebrew Channel; otherwise
build it and install via LG **Developer Mode**.

### Homebrew Channel (rooted TVs)

Each GitHub release publishes a Homebrew Channel repository index next to the IPK.

1. In Homebrew Channel, open **Settings** and add this extra repository:
   `https://github.com/daredoes/sendspin-webos/releases/latest/download/apps.json`
2. Find **Sendspin WebOS** in the app list and install it. Updates arrive the same way
   when a new release is published.

### Home Assistant over MQTT

Give the service your broker (in the app's settings, on the LAN page, or by request) and the TV appears in Home Assistant as one device, through MQTT
discovery: screen, visualizer screensaver and "Link music volume to TV volume" switches, visualizer and screensaver
buttons, foreground app, player status and SoC temperature sensors, and the Music Assistant
server, username, password and player name. So a new TV needs only the broker: install, enter
the broker, then connect it to Music Assistant from Home Assistant. A password set this way
crosses your broker in plain text, and setting a different server clears the stored login.
It reads `unavailable`
while the TV is in standby.

```sh
curl http://<tv-ip>:3917/api/mqtt -H 'X-Sendspin-Pin: <pin>' \
  -d '{"host":"<broker-ip>","port":1883,"username":"<user>","password":"<password>"}'
```

An empty `host` turns it off. The password is stored in plain text on the TV.

### Party mode

Off by default. Home Assistant gets one switch or select per setting. To change a TV's defaults,
put a JSON file at `/media/developer/sendspin-party.json`; a toggle set from Home Assistant wins
over the file from then on.

```json
{ "enabled": false, "screen": true, "qr": true, "toasts": true, "remote": false, "presets": "all",
  "keys": { "ok": "skip", "up": "volume_up", "down": "volume_down", "left": "preset_previous", "right": "preset_next" } }
```

`enabled` opens the visualizer and blocks the screensaver; `screen` keeps the panel on. The
`qr` and `toasts` draw the Music Assistant Party guest code and song messages
on the visualizer (the code needs guest access turned on in the Party plugin). `remote` makes the
`keys` above apply while the visualizer is on screen; actions are `skip`, `volume_up`,
`volume_down`, `preset_next`, `preset_previous` and `none`. `presets` is `all` or `favorites`.
This needs a visualizer build with party support.

### Visualizer screensaver

[projectM for webOS](https://github.com/daredoes/projectm-webos) (`com.daredoes.projectm`) is a
native MilkDrop-style visualizer that reacts to whatever the TV plays. Install or update it with
**Install visualizer** in this app's settings, which uses Homebrew Channel.

**Visualizer screensaver** (Settings): the service blocks the TV screensaver and both no-signal power off timers (after 15 minutes without a signal it shows the visualizer with the screen off instead),
opens projectM in screensaver mode instead, then turns the screen off. Any key other than the
arrows, or a pointer click, closes it and returns to the previous input.

When the TV asks to start its screensaver while an HDMI input has a picture, the service keeps the picture on screen.
The TV asks after an hour without remote input, even during a movie.

While the screen is off, the elevated service freezes projectM so it stops using the GPU.
Switching to another input or app turns the screen back on and closes projectM.

Open it on demand:

- **Home screen:** projectM's own tile.
- **Luna:** `luna-send -n 1 luna://work.daredoes.sendspinwebos.service/showVisualizer '{}'`
  (`{"screensaver":false}` opens it as a normal app).
- **Remote button** with [lginputhook](https://github.com/webosbrew/lginputhook): its `launch`
  action cannot pass parameters, so bind an `exec` action, for example in
  `/home/root/.config/lginputhook/keybinds.json`:
  `"398": {"action": "exec", "command": "luna-send -n 1 luna://work.daredoes.sendspinwebos.service/showVisualizer '{}'"}`
- **Home Assistant:** `webostv.command` with `command: system.launcher/launch` and
  `payload: {id: com.daredoes.projectm, params: {screensaver: true}}`.

### Headless speaker setup (screen off)

The background service keeps playing with the panel off and while the app is closed. To use
a TV as a speaker without the picture:

- Turn off **Keep TV awake** in the app or on the LAN config page. When it is on, the service
  turns the panel back on every time webOS blanks it.
- Blank the panel and keep audio:
  `luna-send -n 1 luna://com.webos.service.tvpower/power/turnOffScreen '{}'`. From Home
  Assistant, the `webostv.command` action with
  `command: com.webos.service.tvpower/power/turnOffScreen` does the same. Any remote button
  turns the panel back on.
- Standby (the power button) suspends the TV and drops the network, so the player goes
  offline. To play from standby, turn on the TV's wake-over-network setting (**Turn on via
  Wi-Fi** / **Mobile TV On**) and send a Wake-on-LAN packet first. The service resumes on
  its own after a wake. The TV can ignore a single packet, so resend it until the TV answers.

### Prerequisites (Developer Mode)
1. Install **Developer Mode** from the LG Content Store and log in; enable **Dev Mode
   Status** and **Key Server**. Note the TV's IP and passphrase.
2. Install [webOS CLI tools (ares-cli)](https://webostv.developer.lge.com/develop/tools/cli-introduction)
   and **Node.js** on your computer (the build bundles the service's `ws` dependency
   and transpiles the MA core).

### Build the IPK
```bash
./package-ipk.sh
# -> dist/work.daredoes.sendspinwebos_<version>_all.ipk  (app + service in one package)
```

### Install it

**Option A — ares-cli (dev key):**
```bash
ares-setup-device                       # add your TV (IP, port 9922, user 'prisoner')
ares-install -d <YOUR_DEVICE> dist/work.daredoes.sendspinwebos_*.ipk
```

**Option B — root SSH helper (`scripts/deploy-tv.sh`):**
If the dev SSH key isn't loaded (a common `ares-install` failure), use the bundled
script, which builds, copies, and installs over plain root SSH and streams the install
status:
```bash
scripts/deploy-tv.sh <TV_IP>                     # key auth: uses ~/.ssh/lgtv (or TV_KEY=path)
scripts/deploy-tv.sh <TV_IP> <ROOT_PASSWORD>     # password auth when there is no key file
SKIP_BUILD=1 scripts/deploy-tv.sh <TV_IP>        # reuse the existing dist/*.ipk
```
Key auth is the standard. A rooted TV with `/home/root/.ssh/authorized_keys` no longer gets
the placeholder `alpine` password at boot, so the password only works on TVs with no
authorized keys. The password path needs `sshpass`. See `.claude/skills/deploy-tv/SKILL.md`
for the why/gotchas.

---

## ⚙️ Configuration

You can configure the player two ways — both write to the same persisted config:

* **On the TV:** open the gear icon (D-pad ↑/↓/←/→ to reach it, **OK** to open), then
  enter the server, optional credentials, player name, default volume, and toggle
  **Keep TV awake**. You can **Scan** for Music Assistant servers to avoid typing an IP.
* **From a browser on the same network:** open the URL shown on the setup screen
  (`http://<tv-ip>:3917`) and configure with a real keyboard. The keep-awake checkbox
  here applies immediately.

### ⚠️ Make the player visible in Music Assistant
Music Assistant often hides newly discovered custom web players by default:
1. Open Music Assistant → **Settings → Players**.
2. Find the player name you entered (check the *Disabled* / *Hidden* list).
3. Open its settings and **uncheck "Hide this player in the user interface"**.
4. Your TV is ready to play music.

---

## 📝 Notes & limitations

* **Keep TV awake** blocks the webOS **screensaver / panel blanking**. It does **not**
  override the separate multi-hour *Auto Power Off* inactivity timer — disable that in
  **Settings → General → Auto Power Off** if you want truly indefinite playback.
  On-device investigation (2026-06): the timer is owned by `tvpowerd`
  (`com.webos.service.tvpower/power`); a client *can* register
  `registerPowerOffRequest` and there is a `cancelPowerOff` / "Always On" timer-skip
  path, but the cancel is an internal tvpowerd call with no documented client veto,
  and the only way to confirm a deferral is a 4-hour idle wait or a forced power
  cycle — too risky to ship blind (a wrong veto could leave the TV unable to power
  off). Left as a documented setting toggle until it can be verified on stable
  hardware. Notes: [`docs/AUDIO-CONCURRENCY.md`](docs/AUDIO-CONCURRENCY.md) covers the
  related audio-focus behaviour.
* Audio decoding relies on the TV's on-device **gstreamer** (the bundled Node is too old
  for WASM decoders). FLAC is validated; exotic codecs may need MA-side transcoding.
* The service is **jailed**: only `/media/internal` (and `/tmp`) are writable, which is
  where config is persisted.

---

## ☕ Support the Project
If this made your home theater better, consider buying me a coffee!

[![Buy Me A Coffee](https://img.shields.io/badge/Buy%20Me%20A%20Coffee-FFDD00?style=for-the-badge&logo=buy-me-a-coffee&logoColor=black)](https://buymeacoffee.com/daredoes)

## Releasing

`npm run release` picks the next version from the commit prefixes, tags it and publishes the
GitHub release. `npm install` turns on the hooks in `.githooks/`, which check the prefixes
and that a version tag matches `appinfo.json`.

## Credits

| Project | What is used | License |
|---|---|---|
| [Sendspin Cinema](https://github.com/zonya/sendspin-cinema-webos) by zonya | The original web app this is forked from | GPL-3.0 |
| [sendspin-js](https://github.com/Sendspin/sendspin-js) | The Sendspin client, `sendspin-lib.js` and the service core built from it | Apache-2.0 |
| [ws](https://github.com/websockets/ws) | WebSocket client bundled with the service | MIT |
| [Vibrant.js](https://github.com/jariz/vibrant.js) | Accent color from album art, `Vibrant.min.js` | MIT |
| [projectM](https://github.com/projectM-visualizer/projectm), in [projectm-webos](https://github.com/daredoes/projectm-webos) | The visualizer, downloaded as a separate app | LGPL-2.1 (library), GPL-3.0 (app) |
| [Music Assistant](https://music-assistant.io/) | The music server this plays from | Apache-2.0 |
| [Homebrew Channel](https://github.com/webosbrew/webos-homebrew-channel) | Install, updates and root elevation | GPL-3.0 |

Not affiliated with LG, Music Assistant or the projects above. Licensed under GPL-3.0; see
[LICENSE](LICENSE).
