# Urmet CallMe (Unofficial) - Home Assistant Add-on

Unlock Urmet **CallMe** (Ipercom and 2Voice) doors from Home Assistant, get doorbell-ring events, and
(optionally) stream the entrance cameras. It logs into the Urmet cloud with your app credentials,
**auto-discovers your entrances**, and exposes each door/gate as a Home Assistant `button` entity
via MQTT. Door-open + doorbell are pure TypeScript/Node; the optional **video** feature embeds
liblinphone + go2rtc (see below).

## Install (custom repository)

1. **Settings → Add-ons → Add-on Store → ⋮ (top-right) → Repositories** - paste this repo's URL and
   **Add**.
2. Find **Urmet CallMe (Unofficial)** in the store and **Install**. The first build takes a while (it
   pulls in liblinphone + ffmpeg + go2rtc); later updates are fast.
3. **Configuration** → set your `email` / `password` → **Start**. Needs the **Mosquitto broker**
   add-on (auto-detected) to publish entities.

(For local development you can instead push the `urmet_callme/` folder onto HA's local add-ons - see
`deploy-local.sh` - but end users install via the custom repository above.)

Your entrances appear automatically as `button` entities (one per door/gate, named from your own devices). The hardware is a momentary door strike with no state feedback, so pressing a button just pulses the relay open (buzzes the door). There's no locked/unlocked state to show - the door re-latches on its own - which is why it's a stateless button rather than a lock.

### Doorbell (event entity)

Each entrance/panel gets its own **doorbell `event` entity** (`device_class: doorbell`, named from your own devices - one _"… doorbell"_ per entrance) that fires a **`ring`** event when **that** panel rings - routed to the correct door by its topological code, so an automation can open the matching camera. The event's attributes include `caller`, `topological_code`, and `matched`. When the ring carries a `Subject` header, the event also has `caller_id` and `caller_type`, the calling device as the intercom names it. On a 2Voice station every ring comes from the indoor station, so its one doorbell fires for all entrance panels; `caller_id` is what tells them apart (for example `mcp` and `mcs` on a two-panel 1760/16). The add-on logs the id with each ring (`DOORBELL RING … [callingstation_caller mcs]`), so ring each panel once to learn its id, then condition on it:

```yaml
triggers:
  - trigger: state
    entity_id: event.casa_doorbell
conditions:
  - condition: template
    value_template: "{{ trigger.to_state.attributes.caller_id == 'mcp' }}"
``` Each ring is recorded in the HA logbook; automations trigger on the event.

**Important - this only works when your indoor monitor is set to "remote".** The panel forwards the ring to the CallMe account only in remote mode; in home mode it rings locally and nothing reaches the add-on (or the app). Set the monitor to remote for HA to receive doorbell rings.

The add-on never answers the doorbell call for the ring notification (no media needed), so your phone is undisturbed. Disable the feature with the `doorbell` option. The camera video stream is a separate, opt-in feature (see **Video** below). Past rings are visible in the doorbell event's history (HA logbook).

### Video (optional, experimental)

Set `video: true` to stream your entrance cameras into HA. The add-on embeds a real SIP/media
engine (liblinphone) plus **go2rtc**, and exposes one stream per camera. Video pulls in the heavier
media stack (liblinphone + ffmpeg + go2rtc), so the first build takes a while on modest hardware.

**View the cameras with the [WebRTC Camera](https://github.com/AlexxIT/WebRTC) card (HACS), not a
Generic Camera.** HA's built-in Generic Camera / `stream` (HLS) worker re-pulls the stream through
its own ffmpeg and can't handle it (it aborts on RTP timestamp discontinuities) - WebRTC via go2rtc
is the path that works.

1. Install **HACS**, then add the **WebRTC Camera** integration (AlexxIT/WebRTC) and restart HA.
2. Add a card (one per camera), pointing it at the **add-on's own go2rtc**:

   ```yaml
   type: custom:webrtc-camera
   url: urmet_cam_0 # and urmet_cam_1, …
   server: http://homeassistant.local:1984 # the add-on's go2rtc (use your API port if you changed it)
   mode: webrtc
   ```

   `mode: webrtc` forces the live path (you'll see "Live Broadcast", not a seek bar). This works both
   on your LAN and remotely (the Home Assistant app routes the card's go2rtc connection through your
   HA connection when you're away, e.g. via Nabu Casa).

   **Already run your own go2rtc add-on?** It owns ports `1984`/`8554`/`8555`, so set
   `go2rtc_api_port` / `go2rtc_rtsp_port` / `go2rtc_webrtc_port` in this add-on's **Configuration**
   options (turn on **Show unused optional configuration options** to see them) to free ports (e.g. `11984`/`18554`/`18555`) and point the card's `server:` at the API port
   you set. Both go2rtc instances then coexist.

   **Point the card at the add-on's go2rtc (`server: …:1984`), not at HA's built-in go2rtc via a
   `url: rtsp://…:8554` source.** The add-on's go2rtc waits for the video track before answering, so
   the first open comes up cleanly; routing through HA's go2rtc instead was unreliable (intermittent
   black on a fresh open, needing a page refresh). The add-on runs with **host networking** precisely
   so its go2rtc advertises a reachable WebRTC address - without that the media path can't connect and
   you get a black screen ~half the time.

Audio plays after a **one-click unmute** (browser autoplay policy) - telephone quality (8 kHz
G.711 upsampled), enough to hear a visitor. go2rtc's own stream pages at `http://<your-ha-host>:1984`
also play every stream (handy for testing); its config/log/add-stream pages are disabled (see below).

**What is reachable on your LAN.** With video on, the add-on's go2rtc listens on the host network
without a password (the WebRTC card cannot send one), so it is locked down instead: only the
modules and API paths the card and the stream pages need are enabled, the stream list and player
pages work but the config editor, log, restart and exit endpoints do not exist, and the only
program go2rtc is allowed to run is the add-on's own stream script. Anyone on your LAN can still
*watch* the cameras through port `1984`/`8554`, exactly as they could through the card, so keep
the add-on on a trusted network. The API port is not something to forward from the internet.

**Audio works fully on desktop browsers.** On **mobile** (the HA companion app _and_ mobile
browsers), unmuting can freeze the feed and reload it back to muted - a known limitation of the
WebRTC card on mobile ([AlexxIT/WebRTC issues](https://github.com/AlexxIT/WebRTC/issues)), not the
add-on (the same stream unmutes fine on desktop). Video on mobile is reliable; audio on mobile isn't.

**Note on the picture:** each call starts with several seconds of black while the entrance camera
warms up, then the image appears - so give a freshly-opened camera ~10 s. At night the scene may
also simply be dark.

**One camera at a time.** The door system serves **one video call at a time**, so the add-on shows
one camera at a time. Opening a camera takes about 5–6 s to the first picture (the panel's INVITE
plus its keyframe), and switching to the other camera about 6–7 s: the add-on hangs up the current
call, waits for the panel to confirm, and places the next one, the same sequence the official app
uses. Going **back** to a camera you left less than ~10 s ago is faster (~2 s) because the call is
still up and is reused. So:

- If you want **both** cameras, put them on **separate dashboard views/tabs** so only one streams
  at a time. Two always-visible cards aren't recommended - they would keep displacing each other,
  and only one can be live.

The stream includes **one-way audio** (hear the visitor); two-way (talk-back) is not implemented yet.
On 2Voice the station's sound stays off on a camera call, as in the official app, unless you turn on
`video_2voice_audio` (which makes "next camera" slower, see below).
You can speak *to* the visitor with an announcement instead (see
[Announcements](#announcements-experimental)): on 2Voice and, with video on, on Ipercom.

**"… hang up" button.** With video on, each place with a camera gets a **"… hang up"** `button` that
ends its live camera call immediately (on 2Voice it also releases a call the door helper is holding).
Without it a call ends on its own about 10 s after the last viewer leaves, which is the normal way to
"hang up": close the view. The button is for automations (ring → show the camera → open the door →
hang up) and for dashboards that hide the camera at the same moment, e.g. a conditional card driven by
a toggle, or a popup that closes. A card that is **still showing** the camera reconnects on its own and
places a new call a few seconds later, so pressing hang up while keeping the card open does not stick.

**"… next camera" button (2Voice).** A 2Voice station with more than one entrance panel shows them
one at a time on the same camera call, and the official app switches between them with an in-call
tone. With video on, each 2Voice place gets a **"… next camera"** `button`: open the camera first, then
press it to move to the next panel. Like the app, the add-on sends the station's next-camera tone (`3`)
on the call you are watching, so the picture changes within a second or two. The station only switches
while the call's sound is off. When the sound is on (`video_2voice_audio`, or after an announcement on
the camera call), a press **calls the station again** instead: a few seconds of black, and the
station's relays click. While a panel is shown, the door/gate buttons open *that* panel's door and gate
(the tone goes on the camera call). A door/gate press with the camera closed always reaches the first
panel, and a new camera call always starts on it. The station may cycle through empty positions as
well (a 1760/16U with two cameras cycles four: two cameras, then a frozen and a black picture), so keep
pressing to get back to the first panel. The button does nothing when no call is up (the log says so)
([#20](https://github.com/a-blaho/ha-urmet-callme/issues/20)).

Like the app, each switch is followed by a **3 s pause** (the app hides its door slider and next arrow
meanwhile): a door/gate press or another "next camera" during it waits until the pause is over, then
goes out on the panel now shown.

**Opening another entrance from an automation (2Voice).** Nobody has to watch the stream: with video
on, the **"… ready"** button opens the camera call itself (sound off, like the app's camera screen), and
"… next camera" switches *that* call. So an automation can do what you would do in the app - open the
camera, switch to the entrance, open it:

```yaml
- action: button.press
  target: { entity_id: button.urmet_garden_ready }        # the camera call comes up
- delay: 6                                                # call set-up + a steady picture
- action: button.press
  target: { entity_id: button.urmet_garden_next_camera }  # the station shows the next entrance
- action: button.press
  target: { entity_id: button.urmet_garden_gate }         # sent once the 3 s switch pause is over
```

(Use your own entity ids; `door_open_2voice_prewarm_hold` must cover the whole sequence, 15 s by
default.) The station gives no acknowledgement of a switch, and it sometimes ignores one; the official
app has the same blind spot and relies on you looking at the picture. If an entrance does not open,
look at the stream once to see which panel the station really shows. Where your station lists its
entrances by name (newer 1760 firmware, see below), use those buttons instead: they need no switching.

**Door / gate while watching.** On Ipercom the door command is a cloud message, independent of the
camera call, so unlocking never disturbs the picture. On 2Voice the camera and the door are the *same*
call, and a door/gate press while the camera is open is sent as a tone on that call (the official app
does exactly this) - see the 2Voice section below.

### Door-open on 2Voice models (experimental)

The default door-open path is for **Ipercom** panels (it sends a cloud command). **2Voice** systems
(model codes `1083/83`, `1083/58*`, `1722/58*`, `9854/58*`, `1760/*`) open the door a different way -
by placing a short call to the door station and sending an "open" tone. The add-on **auto-detects**
your model from the cloud, so 2Voice door-open is enabled automatically for a detected 2Voice system -
there is no option to set (just like Ipercom doors).

Some CallMe call-forwarding devices (the 1083/58A family) are not listed by the cloud device API.
The add-on then builds a 2Voice place from your SIP account, takes the station name from the SIP
registration census, and opens with a `mac` header instead of `auto_insertion`. That unlock call is
audio-only (no H.264) -- those stations accept it, and it is much cheaper on small hosts. Cloud-listed
2Voice systems are unchanged (they still get a video offer; some of those panels reject audio-only).

Any 2Voice entrance on your account appears as a **door `button`**. Pressing it registers your channel
account, places a silent `auto_insertion` call to the station, sends the door tone, and hangs up (this
reuses the embedded liblinphone engine, so it works whether or not `video` is on).

Each 2Voice place gets a **door** button (DTMF `1`) and a **gate** button (DTMF `2`) - use whichever
your installation has wired.

**Entrances by name (1760 stations, newer firmware).** A 1760 station on firmware **1.5.0-13** or later
(1760/15, /16, /18, /19, /941 and their U versions) or **5.0.0-4** or later (1760/31, /32, /33 and U
versions) lists its entrances to the official app, which then opens each one directly with a cloud
message, with no call and no camera switching. The add-on does the same: at start it asks the station
for its firmware version and, where the app would, adds a door/gate button per listed entrance (named
after the entrance, e.g. "Back gate gate"), next to the in-call door and gate buttons, which stay. The
log says what it found (`2Voice place … entrance(s) opened by message`) or why not. This is the app's
path, but it is untested on real 1760 hardware so far: if a listed entrance does not open, please
report it with a `log_level: debug` log.

**Local (LAN) door-open, no cloud (opt-in, 1760 stations).** By default every open goes through the
Urmet cloud, same as the app. If you set `local_door_open_ip` to your station's LAN address, e.g.
`192.168.0.50` (and, rarely, `local_door_open_port` - default `5060`), the add-on sends that same
door/gate message **directly to the station** instead, cutting out cloud round-trip latency; if the
local send fails for any reason (station unreachable, wrong IP, timeout) it falls back to the cloud
path for that press, so a misconfigured IP degrades gracefully rather than breaking the button. Find
your station's IP from your router's DHCP client list (look for the Urmet/intercom device name) or
your network scanner of choice. This only applies
to a 1760 station whose firmware already supports entrances-by-name (above) - older firmware keeps
using in-call tones, which this option does nothing for. Confirmed on real 1760/16 hardware
(fw 1.6.0-4).

**"… ready" (pre-warm) button.** The very first press after a while is slower (~5 s), because placing
the call to the entrance takes a couple of seconds before the open tone can be sent; presses on an
already-open call are near-instant. Each 2Voice place therefore also gets a **"… ready"** button that
opens the call ahead of time (no tone) and holds it for `door_open_2voice_prewarm_hold` seconds, so a
door/gate press right after is instant. Trigger it from any automation - for example a doorbell ring,
or opening your entry dashboard - so the call is already up when you unlock. If you don't press within
the hold window, the call releases on its own.

**With video on (2Voice).** The camera stream and the door open are the *same* call to the station, so
the add-on never holds two. While the camera is open, a door/gate press sends its tone on the live
camera call (as the app does when you unlock while viewing), so the picture stays up; a press during
the camera's call setup waits for the media and goes out then. When no camera call is up, the press
uses the door helper's own call as before. A camera about to connect first releases a call the door
helper is holding (a "… ready" pre-warm, or the short keep-alive after an unlock), and "… ready" does
nothing while the camera is up - the call is already there. This mirrors the app's behaviour and is
confirmed on a cloud-listed 2Voice station: the gate opened and the video continued uninterrupted. If
a press during a preview does not open the door on yours, please open an issue with a
`log_level: debug` log (the `[station] sent DTMF …` line shows the tone going out).

**Experimental / what to check:** the call is _meant_ to be silent (it should open the door without
ringing your indoor monitor). If you test this, watch that your monitor stays quiet. Set
`log_level: debug` and the add-on log shows each step (`[station] …`) for troubleshooting.

### Announcements (experimental)

Each 2Voice place, and with `video: true` each Ipercom camera (entrance panel), gets a
**"… announce"** `notify` entity that plays a short message out of the panel's speaker - one-way, no
microphone: "Leave the parcel at the door", "Be right down". Call it with `notify.send_message`:

```yaml
action: notify.send_message
target:
  entity_id: notify.front_door_announce
data:
  message: Please leave the parcel at the door, thank you.
```

- **Text** is spoken by one of Home Assistant's TTS engines (Piper, Google Translate, Home Assistant
  Cloud, ...). Set `announce_tts_engine` to choose one, otherwise the first one found is used (the
  log says which). `announce_tts_language` picks the language; without it the engine speaks Home
  Assistant's default language, so an English sentence on a Slovak system comes out in a Slovak voice.
- **An `http://` or `https://` URL** of an audio file (mp3, wav, ogg, ...) is played as-is, e.g. a
  pre-recorded chime or message.

**On 2Voice:** when nobody is watching the camera, the add-on places the same silent `auto_insertion`
call the door button uses, sends the station the "open audio" tone (`4`, as the app does before you
talk; `announce_open_audio`), plays the clip into the call, and then holds the call for
`door_open_2voice_keepalive` seconds, so a door press right after is instant. While the camera is
being viewed the clip goes out on the camera call instead, after the same "open audio" tone (from then
on, "next camera" on that call has to call the station again); if you open the camera while an
announcement is starting, it is played again from the start on the camera call. A new announcement
replaces one still playing, and clips are cut at `announce_max_seconds`.

**While the station is ringing** (someone just pressed the bell), it refuses every new call. An
announcement - or a door/gate press - sent during the ring then **answers the ring call** and plays on
it instead, so an automation can reply to a visitor right away ("Please leave the parcel in the
lockers"). Answering takes the call, so the CallMe app on your phones stops ringing, just as when
someone answers it. The "… ready" (pre-warm) button never answers a ring.

**The camera during a ring** shows the ring call itself, the way the official app's "view camera"
button on its incoming-call screen does: the station streams the picture while the call keeps ringing,
so your phones keep ringing too (this needs `video: true`). An announcement or door press then answers
that same call, and the picture stays. When the ring ends, the stream stops; opening the camera again
places a normal camera call.

Confirmed on a cloud-listed 2Voice station
([issue #19](https://github.com/a-blaho/ha-urmet-callme/issues/19)); the camera during a ring is new and
not yet confirmed. Please report how it behaves on yours there, with the add-on log of one announcement -
every step is logged at the default `info` level (see [Logging](#logging)).

**On Ipercom** ([issue #24](https://github.com/a-blaho/ha-urmet-callme/issues/24)) an announcement plays
on that panel's **camera call**, so it needs `video: true`; the entity is named after the camera. If
the camera is not being viewed, the add-on calls it for the clip (exactly as opening the camera does).
It then opens the call's audio the way the official app's "open audio" button does (the call is
renegotiated with two-way audio), waits `announce_ipercom_delay` seconds (default 5: the panel switches
its speaker on only a few seconds after the audio opens, and anything played before that is lost),
plays the clip, and hangs up about 10 s after the clip ends if nobody is watching. So an Ipercom
announcement is heard about 8-10 s after it is sent. If the start of your messages is cut off, raise
the delay; if your panel speaks sooner, lower it. If you are watching that camera, the clip goes out on the call you are watching. If you
are watching *another* camera, that view is switched to the announcing panel (there is one camera call
at a time), and other cameras cannot be opened until the clip has played. `announce_open_audio` does
not apply to Ipercom. **During a doorbell ring** a panel ignores camera calls, so an announcement to the ringing panel
**answers the ring call** and plays on it instead, so an automation can reply to a visitor right away.
Answering takes the call, so the CallMe app on your phones stops ringing, just as when someone answers
it. An announcement to another panel does not disturb the ring.

**The camera during a ring** shows the ring call itself, the way the official app's "view camera" button
on its incoming-call screen does: the panel streams the picture while the call keeps ringing, so your
phones keep ringing too, and an automation can take a snapshot on the doorbell event without a separate
call. Like any camera call it starts black: the picture appeared about 10 s after the camera was opened
on a tested panel, so a snapshot automation should keep the stream open and wait that long (a ring lasted
about 30 s there). An announcement then answers that same call. When the ring ends, the stream stops; opening the
camera again places a normal camera call.

## Options

The Configuration page shows the everyday options. The rest are optional, with sensible defaults; turn
on **Show unused optional configuration options** to set one.

| Option                                         | Notes                                                                                                                                          |
| ---------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------- |
| `email`, `password`                            | Your Urmet CallMe app login                                                                                                                    |
| `doorbell`                                     | Expose a doorbell `event` entity per panel (default `true`; requires monitor set to "remote")                                                  |
| `video`                                        | Stream entrance cameras via embedded liblinphone + go2rtc (default `false`)                                                                    |
| `video_2voice_audio`                           | 2Voice: open the station's sound on every camera call, for the entrance sound; "next camera" then re-dials (default `false`)                   |
| `door_open_2voice_keepalive`                   | 2Voice: seconds to keep the call open after an unlock so a follow-up (e.g. door → gate) is instant (default `4`; `0` = a fresh call per press) |
| `door_open_2voice_prewarm_hold`                | 2Voice: seconds a **"… ready"** (pre-warm) button press keeps the call open, so a following door/gate press is instant (default `15`)          |
| `local_door_open_ip`                           | 2Voice: send door/gate opens straight to this station LAN IP instead of the cloud, with cloud fallback (opt-in; default: cloud only)           |
| `local_door_open_port`                         | Port for `local_door_open_ip` (default `5060`)                                                                                                  |
| `announce_tts_engine`                          | Announcements: TTS entity for spoken messages, e.g. `tts.piper` (default: the first one Home Assistant has)                                    |
| `announce_tts_language`                        | Announcements: language code for spoken messages (default: the engine's)                                                                       |
| `announce_open_audio`                          | 2Voice announcements: send the "open audio" tone (`4`) before the clip, as the app does (default `true`)                                       |
| `announce_max_seconds`                         | Announcements: cut clips at this length (default `30`, max `120`)                                                                              |
| `announce_ipercom_delay`                       | Ipercom announcements: seconds of silence before the clip, while the panel's speaker switches on (default `5`, `0`-`15`)                      |
| `mqtt_url` / `mqtt_username` / `mqtt_password` | Optional; omit to use the HA MQTT service automatically                                                                                        |
| `log_level`                                    | `debug` / `info` (default) / `warn` / `error`                                                                                                  |

## Logging

Everything is logged to the add-on log, timestamped and tagged by component
(`[main] [cloud] [callme] [sip] [mqtt] [video]`, plus `[recv]` from the video receiver):

- `info` (default): login, SIP registration, gateway resolution, discovered entrances, every open (which door + result), MQTT connect, reconnects, inbound calls.
- `debug`: full SIP request/response trace, cloud HTTP calls, message bodies - useful for diagnosing. Inbound calls (if the panel ever forwards to this account) log a `[sip] INBOUND CALL: …` line. With video on, the media helper also logs liblinphone's warnings, the audio level reaching the FIFO once a second (`[atap] audio ~1s: …`) and the audio RTP/RTCP counters every 5 s (`[recv] audio rtp: …`); every camera call logs its negotiated directions and ends with an audio packet total, so a silent camera can be told apart as "the panel sent no audio" versus "audio arrived but was not decoded". liblinphone's full SIP/media trace is not part of `debug` (at a hundred lines a second it pushes everything else out of the log); a developer build gets it with `RECV_TRACE=1` / `STATION_TRACE=1` in the container's environment.

Announcements are logged step by step at `info`, numbered (`[announce] #3 …`) so one can be followed
through the log:

- `[announce]`: the request, the TTS engine and rendered clip (or the URL), what ffmpeg found in the
  source (`source: Stream #0:0: Audio: …`), when the call started taking the audio, and a closing
  `done` / `FAILED` line with the reason.
- `[station] announce: …`: the station helper's side - placing or reusing the call, `audio (media up):
  PCMU/8000, our direction sendrecv, station offered …` (we can only be heard when our direction allows
  sending), the open-audio tone, and the audio RTP packets sent after each clip.
- `[recv] announce …` (Ipercom): the camera receiver's side - waiting for the panel's call or riding
  the one up, `opening the call's audio (re-INVITE, audio sendrecv)`, the `negotiated audio direction`
  after it (`sendrecv` = the panel accepted to hear us), `holding the clip … ms` (the delay), and how
  the announcement ended.
- `[station] ring: …`: a doorbell ring the helper holds unanswered, and whether an announcement or door
  press during it answered it. `[station] camera: …`: the camera showing the ring call, the call
  already up, or a camera call placed for it.
- `[atap] talk-out: …`: when the clip reached the call, a level line per second while it plays, and a
  summary - audio length, peak level, clipping, and dropouts (gaps where the source was slower than
  real time) - with a plain-language warning when the clip is very quiet, clips, or stutters.

Passwords/tokens are redacted.

## How it works

Pure Node SIP-over-TLS over one persistent connection: REGISTER → `get_gateway_sip_address_req` (dynamic gateway) → `configuration_read/residentDoors` (entrances) → `open_door_req`. Door-open needs no media. The connection is reused for all requests (Flexisip only trusts requests on the registered connection).

Video (when enabled) reuses that control plane to place camera calls (`call_device_req`, routed to a single shared dedicated account via the split-account trick - one video call at a time) but hands the actual media to an embedded **liblinphone** receiver - the only stack that makes the panel's relay stream - which taps the H.264 and feeds it to **go2rtc**. A per-camera **ffmpeg** re-encodes the tapped stream to a clean constant-framerate stream (the raw stream is timestamp-less, so a passthrough copy played back at a broken framerate).
