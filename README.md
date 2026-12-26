# VDR Pilot Web

> **This repository is archived.** Since version 0.19.0 the web app is part of the plugin [vdrpilot](https://github.com/derlange2k/vdr-plugin-vdrpilot) and is developed there. Install the plugin and open `http://<vdr>:3080/`; neither this repository nor the option `--web` is needed any more.

A web app to control and watch [VDR](https://www.tvdr.de) (Video Disk Recorder) in the browser: on computers, phones and tablets. It is the counterpart of the iOS app VDR Pilot with the same features and needs the VDR plugin [vdrpilot](https://github.com/derlange2k/vdr-plugin-vdrpilot).

- **Now:** what's on every channel, now or at a chosen time, by channel group, with recording, switching, repeats and live TV on every tile
- **Search** in the programmes of all channels, by title or with descriptions, and for repeats of a programme
- **Programme guide** for each channel, set timers with lead and lag time
- **Timers:** all timers by day, also repeating ones; change, switch off and delete them
- **Live TV** with channel switching, audio track selection, full screen, picture in picture and AirPlay
- **Recordings:** preview pictures or short clips, free disk space, search, sort, details, stream, play on the TV, delete
- **Remote control** with the current TV picture and all keys
- **Settings:** find the VDR on the network, access through a reverse proxy with user and password, accent colour, previews, picture refresh and quality
- Light and dark appearance; English, German, Spanish, French and Italian

It is plain HTML, CSS and JavaScript. There is nothing to build and nothing is loaded from other servers.

## Requirements

- VDR with the plugin vdrpilot, version 0.18.0 or later recommended (default port 3080). With older versions some features are missing, see [below](#versions-of-the-plugin).
- A current browser: Safari, Chrome, Edge or Firefox. Browsers without H.264/AAC support, such as some Chromium builds, can't play the streams.

## Quick start

Since version 0.18.0 the plugin delivers the app by itself. On the VDR:

```sh
sudo git clone https://github.com/derlange2k/vdrpilot-web.git /opt/vdrpilot-web
```

Start the plugin with `--web`, e.g. in `/etc/vdr/conf.d/vdrpilot.conf` on Debian and Ubuntu, and restart VDR:

```ini
[vdrpilot]
--web=/opt/vdrpilot-web
```

Open `http://<vdr>:3080/`. The address of the device with the browser must be allowed in `vdrpilothosts.conf` in the plugin's configuration directory, or in `svdrphosts.conf` if that file doesn't exist.

Behind a reverse proxy add `--host=vdr.example.com` with its public name. The examples in the [plugin's README](https://github.com/derlange2k/vdr-plugin-vdrpilot#readme) need no further changes for this app.

### Update

Run `git pull` in the directory and reload the page.

## With its own server

`server.py` is an alternative for older versions of the plugin, or if the app shall run on another computer or let you choose the VDR in the settings. It needs Python 3.9 or later without additional packages:

```sh
git clone https://github.com/derlange2k/vdrpilot-web.git
cd vdrpilot-web
python3 server.py
```

Open `http://<address of this computer>:8080/` and choose the VDR in the settings.

The plugin must allow the address of the computer that runs `server.py`, not those of the browsers. Add it to `vdrpilothosts.conf` in the plugin's configuration directory, or to `svdrphosts.conf` if that file doesn't exist. On the VDR itself, `127.0.0.1` is sufficient if you enter this address as the VDR.

### Why a server?

The plugin rejects every request that comes from a web page it hasn't delivered itself, so that no website you visit can control your VDR. `server.py` delivers the app, passes its requests on to the plugin and does the same check itself: only its own pages may use it.

### Options

| Option | Meaning |
| --- | --- |
| `--bind ADDRESS` | address to listen on, default: all IPv4 addresses |
| `--port PORT` | default: 8080 |
| `--vdr URL` | sets the VDR, e.g. `http://vdr:3080`; it can't be changed in the app then. Also as environment variable `VDRPILOT_VDR` |
| `--config FILE` | file for the settings of the VDR, default: `~/.config/vdrpilot-web/config.json` |
| `--allow NETWORK` | who may use this server, e.g. `192.168.1.0/24`, can be repeated; default: private networks |
| `--host NAME` | additional host name this server is reached by, can be repeated. IP addresses, names without a dot and usual local names always work |
| `--verbose` | log every request |

### Start automatically

[deploy/vdrpilot-web.service](deploy/vdrpilot-web.service) is an example for systemd:

```sh
sudo git clone https://github.com/derlange2k/vdrpilot-web.git /opt/vdrpilot-web
sudo cp /opt/vdrpilot-web/deploy/vdrpilot-web.service /etc/systemd/system/
sudo systemctl enable --now vdrpilot-web
```

For an update run `git pull`, restart `server.py` and reload the page.

### HTTPS and access from outside

`server.py` has no login of its own: everyone in the allowed networks can use the VDR. From outside, use a VPN or a reverse proxy **with HTTPS and a login**. Start `server.py` with `--bind 127.0.0.1 --host vdr.example.com` then, with the public name of the proxy.

- Apache: [deploy/apache-proxy.conf](deploy/apache-proxy.conf)
- nginx: [deploy/nginx-proxy.conf](deploy/nginx-proxy.conf)

nginx has to send `X-Forwarded-Host`, as in the example; Apache does so by itself. The examples leave the addresses below `/s/` without a login. They contain a random secret that is only valid while a stream is running, and an Apple TV can't log in.

With HTTPS the app can also be installed to the home screen in all browsers, and the screen stays on while watching. Both need HTTPS in most browsers.

### Without server.py

With a plugin before version 0.18.0 behind an Apache reverse proxy, that Apache can deliver the app itself, see [deploy/apache-static.conf](deploy/apache-static.conf). The important part is to remove the `Origin` header for the app's own address, and only for this one:

```apache
SetEnvIf Origin "^https://vdr\.example\.com$" own_page
RequestHeader unset Origin env=own_page
```

Never remove the header unconditionally. Any website could control your VDR then.

The app has to be on the same host as the plugin's API. The VDR can't be chosen in the app in this case.

## Versions of the plugin

| Feature | Plugin |
| --- | --- |
| Descriptions in "Now", repeats | 0.10 |
| Changing timers, weekdays and next recording of repeating timers | 0.11 |
| Channel groups | 0.12 |
| Clips of recordings | 0.13 |
| Free disk space | 0.14 |
| Search in the whole programme guide | 0.17 |

## Differences from the iOS app

- With `server.py`, the address of the VDR is stored on the web server and applies to all browsers that use it. Without it, the VDR can't be chosen. All other settings are stored in each browser. The password for a reverse proxy is stored on the server, readable only by its user, and never sent back to a browser.
- AirPlay is only available in Safari.
- On iPhone and iPad the volume can only be changed with the device's buttons, and Safari on the iPhone has no full screen mode for web pages.
- Timers are set with the button next to a programme instead of swiping, lists are refreshed with a button instead of pulling.
- Preview pictures and clips are kept in each browser, clips only of the last 60 recordings shown.
- There are no widgets for the home screen.
- Haptic feedback is only available on Android.

## Keyboard shortcuts in the player

| Key | Live TV | Recording |
| --- | --- | --- |
| Space | pause, play | pause, play |
| ↑ ↓ | next, previous channel | |
| ← → | | 10 s back, 30 s ahead |
| Esc | close | close |

## Development

`public/` contains the app, `public/js/views/` one module for each screen. The German texts are the keys of the translations in `public/locales/`.

```sh
python3 -m unittest discover -s tests   # tests of server.py
python3 tests/mock_vdr.py --port 3999   # a pretended VDR with sample data
python3 server.py --vdr http://127.0.0.1:3999
```

With `--old` the pretended VDR behaves like version 0.8 of the plugin, `--clip FILE` sets the preview of its recordings.

## License

GPL-2.0-or-later, see [LICENSE](LICENSE). Contains [hls.js](https://github.com/video-dev/hls.js) 1.7.5, Apache License 2.0, see [public/vendor/hls.js-LICENSE.txt](public/vendor/hls.js-LICENSE.txt).
