# Changelog

## 1.6.2

**2Voice: the first door or gate press of a call opens.** On a new call, or a ring answered by a
door/gate press, the tone went out as soon as the call's media was up, before the station had
connected the entrance panel, and the station ignored it. Tried on a 1760/16 (fw 1.6.0-4): a tone
at +0.05 s opened nothing, one at +3 s opened. The station connects the panel when it starts sending
its own audio (1-2 s there), so the first tone of a call now waits for that audio plus
`door_open_2voice_tone_after_audio` (500 ms), and goes out at `door_open_2voice_tone_max_wait`
(3 s) at the latest. A press on a call already up (keep-alive, "… ready", the camera) is sent as
before. Measured there: about 2.3 s from a press during a ring to the tone.

- New option `door_open_2voice_dtmf`: `rfc2833` (the default, unchanged), `sip_info` or `both` (as
  CallMe Uin sends them). With `both` that 1760/16 acts on each copy and opens twice.
- SIP INFO requests the station sends during a call are logged (diagnostics only; that station
  sent none).

## 1.6.1

A large maintenance release. The add-on behaves like the official app in more places, recovers by
itself from failures that used to stop it, and keeps more of your installation out of its log and
off your network. **Nobody who works on the add-on has a 2Voice station:** the 2Voice changes are
tested against a stand-in for one only. If the door, the camera or "next camera" behaves differently
from 1.6.0 on your station, please open an issue with a `debug` log.

### Before you update

- **RTSP answers the Home Assistant host only.** go2rtc's RTSP port (`8554`, `go2rtc_rtsp_port`) now
  listens on the host itself: a recorder on another machine no longer reaches it, while
  `rtsp://127.0.0.1:8554/urmet_cam_<n>` still works on the host. The API port (`1984`) passes on
  only what the WebRTC card and go2rtc's stream pages use, for the add-on's own streams; watching
  from your LAN works as before.
- **Announcement URLs.** An address on the Home Assistant host (`localhost`, `127.0.0.1`), on Home
  Assistant's internal network or a link-local one is refused, also behind a redirect: use the
  host's address on your network, e.g. `http://192.168.1.10:8123/local/chime.mp3`. An `https://`
  server needs a certificate a browser accepts (a self-signed one is refused). The file is fetched
  whole before it plays (up to 32 MB within 20 s), so a stream that never ends, a radio station say,
  no longer plays.
- **A door or gate press is sent once, as in the app.** The add-on used to send the open request
  again by itself, up to three times, which could open a door twice, or 15 s and more after the
  press. Now a press that gets no reply within 15 s, or that the intercom refuses, fails
  (`open … FAILED` in the log), and you press again. The one repeat the app makes stays: a request
  that could not be delivered to an Ipercom gateway goes out again when a fresh lookup names
  another gateway.
- **Entities follow their options.** An entity whose option is off is removed from Home Assistant at
  the next start, and published again (as a new entity, without a name or area you gave it) when
  the option is back on: the doorbell events (`doorbell`), the "… hang up" and "… next camera"
  buttons and the Ipercom cameras' "… announce" entities (`video`), the "… microphone" switches
  (`two_way_audio`). They used to stay, looking usable and doing nothing. A feature that is on and
  fails to start keeps its entities.
- **A command the broker keeps is not a press.** A message published to a command topic with the
  *retain* flag was taken for a press at every start and every reconnect to the broker: a door
  opened with nobody there. Only a message sent at that moment is a command now; a kept one is
  named in the log and left alone. Home Assistant's own buttons never set the flag.
- **Posted a `debug` log before?** A line with `create_sip_account_no_mail_confirm` in it ends in the
  camera account's password: take such a log down. This version's logs leave it out (see *Security
  and privacy*).

### New

- **Activations.** Where the official app lists *Activations* (a staircase light, a second lock),
  each is now a `button` on the place's device: on an Ipercom gateway with software 8.0 or later,
  or a 2Voice 1760 station on firmware 1.2.0-10 or later (1760/16 family) or 4.3.0_98 or later
  (1760/31 family), and not at an "uncontactable" place. A press is one request, sent once, like a
  door press; a second press while the first waits for its answer is ignored. The lists are read
  once, at the end of the start; the log's `gateway(…) resolved` line now gives the gateway's
  software version, which decides this.
- **Cameras for an account with both Ipercom and 2Voice places.** Such an account had cameras for
  its Ipercom places only; the two families now share one camera service, as they share the app.
  The 2Voice places' cameras come after the Ipercom ones, so the streams you use keep their numbers
  (the log lists them at start), and each 2Voice place gets its "… hang up" and "… next camera"
  buttons and, with `two_way_audio`, its microphone switch.
- **Places the app shows as "uncontactable".** The cloud marks an intercom without a power supply of
  its own (the app's "high rise block mode"), and the app places no call to it: it can ring you,
  and that is all. The add-on now does the same. The doorbell works; the buttons, announcements,
  microphone and the other entities that would start a call read *unavailable*, and the camera
  says `the place only receives calls`. A 2Voice place can still be acted on while it rings, as on
  the app's incoming-call screen. Such a place does not hold up the start. Each door, gate, camera
  and announcement entity now has a second availability topic, its place's
  (`urmet/callme/place/<place>/availability`). Not tried on such an installation.
- **A camera that cannot be shown says why.** On Ipercom the add-on now reads the gateway's answer
  to a camera request, as the app does: a refusal ends the attempt at once, with its reason; an
  accepted request gives the panel 25 s to call; no answer within 15 s ends it too. The WebRTC card
  shows the reason (`error … camera 0 is not available: the place refused the call: busy (result
  4)`) instead of waiting a minute for nothing, and so does a 2Voice camera, or a ringing panel
  whose ring has just ended or carries no picture. A request is sent once, as in the app (the
  second one a few seconds later is gone); a card whose picture was running still reconnects on
  its own. See DOCS, "When a camera cannot be shown".
- **Announcements play in turn.** An announcement sent while another one still played or waited
  replaced it, so of a quick second and third message only the first and the last were heard. They
  now play one after another, each to its end, in the order they were sent: per 2Voice place, and
  for all cameras of an Ipercom system (they share one call). One that fails lets the next one go;
  up to five can wait. Each one's audio is fetched when its turn comes and before its call is asked
  for, so one whose audio cannot be had no longer answers a ringing visitor or takes the camera from
  whoever watches it.
- **A login the cloud refuses is explained, and not sent again.** A wrong password used to end in
  three logins and `sipdata HTTP 302`, again at every watchdog restart. The add-on now asks the
  cloud why, as the app does, and tells a wrong email or password, an account never activated and
  one being deleted apart, in the log and on the **Open Web UI** page; it then waits, running and
  doing nothing, until it is restarted. A server error is never taken for a refusal. A running
  add-on whose login the cloud starts to refuse (a password changed in the app) stops at its next
  reconnect, its entities unavailable, instead of sending the old login every 25 s. The page also
  says when the add-on has no email and password yet.

### Recovers by itself

- **A failed start is tried again.** No network yet after a power cut, a server error from the cloud
  (`login HTTP 500`), an intercom that does not answer: each ended the add-on, which stayed
  stopped. It now tries again after 5, 10, 20 and 40 seconds and then once a minute, for as long as
  it takes, with a `cannot start yet (attempt …)` line each time and the latest reason on the
  **Open Web UI** page. A request to the cloud is given up after 20 s, as in the app. An Ipercom
  place that does not answer no longer fails the start when the account has a 2Voice place, or
  another Ipercom place answered with no entrances in its list: the add-on starts.
- **A place that did not answer at the start is asked again.** With several places, the add-on
  starts with the ones that answer, and one that did not had no door buttons, doorbells or
  activations until the add-on was restarted. It is now asked again after 30 seconds, then less and
  less often, at most every ten minutes, until it answers, and they appear then. Its cameras still
  come at the next start, so that the streams you use keep their numbers.
- **Home Assistant's MQTT broker is waited for.** A broker that was not there at start (Mosquitto not
  up yet, or its registration lost, as after the Supervisor's 2026.12.2 update) left the add-on
  without MQTT until a restart. It now asks again (`no MQTT broker yet (attempt …)`, with the
  Supervisor's answer). For `Service not enabled`, start the Mosquitto broker add-on, or restart
  it. A broker that refuses the connection once is now asked again too, and a failure that lasts
  is logged once, then every ten minutes.
- **Reconnects.** A reconnect answered with an empty device list no longer replaces your places
  (every press then failed with `unknown place`); a registration refresh that fails now rebuilds
  the session at once instead of letting the registration run out; a connection to Urmet's server
  that opens and is never answered is given up after 20 s instead of holding the add-on; an
  Ipercom gateway address that has gone stale is looked up again for every kind of request, not
  only for door presses.
- **The media helpers.** A camera opened after the camera helper restarted reused a call that no
  longer existed and stayed without a picture; a command sent to a 2Voice station helper just as it
  ended could end the whole add-on. Both are fixed.
- **A stop is a stop.** Stopped while it was not configured, still connecting or waiting after a
  refused login, the add-on was recorded as failed (exit code 143). A stop is now handled from the
  first moment, and a ring a 2Voice helper holds is hung up on the way out.

### Security and privacy

- **The media helpers check Urmet's certificate.** The add-on's own SIP client always did; the media
  helper, which carries the cameras and on 2Voice the door call itself, accepted any certificate.
  It now checks its chain and name against the system's authorities, as the app does. A server
  that fails is not talked to (`SSL handshake failed : X509 - Certificate verification failed`).
- **go2rtc's API is off the network.** Anyone on your LAN could replace or remove a camera's stream,
  push one into it, or have go2rtc fetch an address of their choosing from the host. go2rtc's API
  now answers the add-on alone, and the API port is the add-on's own filter (see *Before you
  update*). On a camera's WebSocket only the messages the card and go2rtc's pages send go on:
  go2rtc took an offer that named servers of the sender's choosing, and contacted them from the
  host.
- **The Web UI port answers Home Assistant only.** Its own port (`8098`) answered anyone on your LAN;
  it now serves Home Assistant's proxy only, as Home Assistant asks of such pages. The cameras stay
  watchable on your LAN through the API port, which the card needs.
- **Announcement audio is fetched by the add-on.** ffmpeg fetched it, checking no certificate and
  following any redirect, the host's own services included. The add-on now fetches it with the
  checks above and hands it to ffmpeg, which fetches nothing.
- **The log keeps your installation to itself.** It no longer has your login address (`<login>`),
  any part of a password, a request's token, the SIP accounts' names (`<channel account>`,
  `<OUT account>`, `<gateway account>`, `<instance account>`, `<camera account>`; a 2Voice
  station's MAC however it is written), public addresses (`<public address>`, also when written as
  IPv6) or your phones' push
  tokens (`<push token>`), in the add-on's lines and the media helpers' alike. Addresses on your
  own network stay. A media helper that cannot be started no longer prints its account and
  password, and no longer ends the add-on. DOCS, "Before you post a log", says what a log still has.
- **Secrets stay inside the add-on.** Home Assistant's token is no longer on ffmpeg's command line,
  where every process on the machine can read it, and the programs the add-on starts get neither
  the token, the Supervisor's socket nor a login in their environment.
- **Messages cannot end the add-on.** Anyone can send the add-on's SIP accounts a message: one whose
  text was `null`, or an introduction whose MAC was not text, ended the add-on. A malformed message
  from Urmet's server (a negative or huge `Content-Length`, a head that never ends) could loop or
  pile up memory, and SIP's short header names were not read. Each is now ignored or drops the
  connection, which comes back within 25 s. At a 2Voice place the cloud does not list, an
  introduction whose MAC had a NUL in it, or was 128 KiB long, ended the add-on at every start from
  then on: the MAC is kept as the station, and the station's helper cannot be started with it. The
  add-on now goes on without that helper, and starts it with the next station it learns.
- **The Supervisor's own socket.** The add-on talks to the Supervisor on the socket it gives each
  add-on since 2026.11.1, and uses the token only with an older Supervisor, which avoids the
  Supervisor's warning (a Repairs entry for a locally installed add-on).
- The image gets Node.js from NodeSource's repository, checked against NodeSource's signing key,
  instead of running their setup script.

### Doors, cameras and sound

- **2Voice presses keep their order.** A press opens the entrance the station shows; a "next camera"
  that waited together with a press used to go out first, so the press opened the next entrance.
  They now go out in the order they were made, one tone at a time: two presses in the same moment
  used to open only one, because the media library drops a tone that comes while it sends another.
- **A station's refusal no longer passes for a press that worked.** The 2Voice helper writes what a
  station says when it refuses a call into its log, among the lines the add-on reads its answers
  from, and those words could be read as an answer: a press that had failed was reported done, and
  the next press got the failure. Now only a whole line is an answer, the far end's words stay
  inside the log line that names them (in both media helpers), and at `debug` the media library's
  own lines no longer go among the answers.
- **Two calls at the same time got each other's picture.** Every media helper took its call's sound
  and picture on the same two ports, so two calls at once (at two 2Voice places, or a 2Voice press
  while an Ipercom camera is open) could swap pictures or lose one. Every call now gets ports of its
  own, picked at random, as in the app.
- **No beeps or busy tones in a camera's sound.** The media library played its own phone sounds (a
  busy tone, end-of-call beeps, a ring tone) into the camera's sound, and on 2Voice a viewer heard
  them. They are off.
- **Ipercom cameras.** A camera opened while the previous one's call ended could be cancelled by that
  hang-up; a panel's call that came after its camera was given up could end up in the next camera's
  stream; going back and forth between a ringing panel and a camera could show the wrong panel; an
  announcement or the viewer's voice could go in part to a ringing panel nobody had answered. All
  fixed: a ring that is only shown sends silence, and only the answered call takes the sound.
- **Ipercom announcements** end with the call they were asked for: one whose call never came held the
  cameras for over a minute, and its clip could play on the next call, at another panel. One whose
  clip never comes is given up after 25 s, not 45 s.
- **The microphone on 2Voice.** Switching it on during a ring answers the ring, as the app's answer
  button does, but the helper hung up on the visitor the moment the call came up. That is fixed,
  and the helper no longer places a call of its own for the microphone when the ring is gone. So
  are three ways the viewer's voice could reach the station with the switch off: when the picture
  stopped and the call stayed, when the switch was turned on as its call ended, and after a helper
  restart.
- **An announcement could end the add-on.** An audio address with a control character in it (a NUL)
  ended the add-on. It is now refused, and nothing else in an announcement can end the add-on.

### Both media helpers rebuilt around tests

What each helper does with its calls is now a state machine with some 400 checks of its own, and
every build runs the compiled helpers through whole calls against stand-ins for Urmet's server, a
panel and a station. The everyday paths are as they were. What changed on purpose:

- **2Voice:** a press, a "next camera" or an announcement that waits for a call which then fails is
  failed with a reason (`open failed (the station ended the call)`), never kept for a later call;
  a press that has waited 30 s for its turn (behind a row of "next camera" presses) is failed too
  (`it waited too long for its turn`), rather than open the door late; more than 32 waiting are
  refused. A camera without a picture after 12 s stops without cutting a
  press, an announcement or your voice on the call. A "next camera" in the first 1.5 s of a call
  waits for it to settle, and one pressed while the camera waits for its own call goes to that
  call. One that must call the station again while the station rings fails (`the station is
  ringing`) instead of hanging up the visitor, and while the call is placed again the viewer is not
  taken for gone; your voice is then held back until you switch the microphone on again. Hanging up
  waits for a tone still going out. The tone that opens the station's sound (`4`) counts only once
  the call took it, and is tried again on that call if it did not; an announcement set not to open
  the sound no longer keeps the camera's or the microphone's `4` back; and a camera opened while a
  ring is held beside a call that is up shows that call.
- **Ipercom:** the helper itself holds the microphone back at the start of every call; a ring or a
  call given up as it arrives is no longer reported; a panel's name is passed on as one plain word;
  and a doorbell ring nobody answers is kept for 60 s, as in the app, not 30 s, so its camera can
  show it and answer it until then. A call whose sound and picture do not start within 20 s of its
  answer is ended (`its media did not start`) instead of holding the camera.
- **Both:** a burst of calls or messages can no longer make a helper lose the end of a call or a
  ring, after which it declined every one that came later.

### Configuration

- **`mqtt_url`.** An address without `mqtt://` (`core-mosquitto`, `core-mosquitto:1883`) ended the
  add-on or waited for ever; a password with `%` or `:` ended the add-on or was cut; a WebSocket
  address could be checked as one host and handed over as another. The add-on now reads the
  address once and hands the MQTT client its parts. An address it cannot use is named in the log,
  and Home Assistant's broker is used instead. A blank pasted in front is ignored, and Home
  Assistant's broker at an IPv6 address works.
- **Options are checked.** Two go2rtc ports set to the same number, or one to `8098`, are named in
  the log at start. Outside Home Assistant, a setting from the environment is checked like one from
  the Configuration tab (a port that was not a number used to reach go2rtc as `NaN`).

### Smaller changes

- All entities of a place name its device after the place (`Urmet <place>`); an Ipercom door's
  entities used to name it after the door. Entity ids do not change, and a name you gave the device
  stays.
- 2Voice accounts whose devices the cloud does not list: a ring no longer replaces the station the
  add-on knows (the app learns no station from a ring). It names one only while none is known, and
  only a caller whose account is a MAC; the add-on's own helper is no longer taken for a station.
- SIP login challenges are answered with the algorithm the server asks for (MD5 or SHA-256).
  Nothing changes with Urmet's server as it is today.
- The add-on's own IPv6 address is written in brackets in SIP messages, as SIP has it.
- No delivery receipts to the gateway, as in the app.
- The lists of entrances and activations are read as the app reads them: an answer of another kind
  fails the read, and the log says why in words. A refusal's reason is shown in fixed words and
  the result's number, never in text out of the answer.
- A place the cloud no longer lists after a reconnect reads *unavailable*, and its entities stay,
  with your names for them, until it is listed again; its buttons used to look available.
- Documentation: the doorbell section's example no longer swallows the two paragraphs after it.

## 1.6.0

- **Two-way audio (experimental; tested on an Ipercom panel, 2Voice untested).** New option `two_way_audio` (off by default,
  needs `video: true`): talk to the visitor from a camera card. Give the WebRTC Camera card
  `media: video,audio,microphone` and switch the camera's "… microphone" switch on (next entry).
  The add-on then plays your microphone out of the entrance panel: on 2Voice after opening
  the call's audio the way the official app's "open audio" does (the tone `4`), on Ipercom on the
  audio the camera's call was answered with (see `two_way_audio_open_at_start` below). During a doorbell ring, switching the microphone on answers the doorbell call, like
  the app's answer button. Home Assistant must be opened over HTTPS for the browser to hand out the
  microphone. Live sound is never queued: a backlog is dropped instead of being heard late. With the
  option on, a microphone on a camera stream reaches the panel from anywhere on your LAN for as long
  as that camera's microphone switch is on.
  Home Assistant's own Labs "Two-way audio" button does not apply (it needs a camera entity from an
  integration; these cameras are go2rtc streams). See DOCS, "Two-way audio".
- **A "… microphone" switch per camera** (with `two_way_audio`), the add-on's version of the app's
  microphone button. A card carries the microphone all the time and the switch decides whether the
  panel hears it: off, the add-on holds the microphone back (the panel hears nothing, no ring is
  answered); on, it goes through; off again mutes at once. Nothing in the card reconnects, so the
  picture, the sound and its volume stay as they are. **The microphone is off whenever a camera
  opens:** the switch belongs to the camera call, so every call starts with it off, it takes "on"
  only while its camera is being viewed, and it goes back to off by itself when the call ends, or
  when a card is opened on a call still up. Nothing is remembered between calls or across restarts.
- **Option `two_way_audio_open_at_start` (Ipercom, on by default).** With two-way audio on, a
  camera's call is answered with its audio open, and your microphone is held back at the add-on until
  its switch is on: switching it on interrupts nothing. The official Android app answers listen-only
  and opens the audio by renegotiating the call when its microphone button is pressed; set the option
  to `false` for that. Measured on a 4NP panel, whose firmware is built on a 2017 version of the SIP
  library: a renegotiation that changes nothing but the audio direction makes the panel stop and
  restart all its streams (no sound for 1.4 s, no picture for 2.4 s, not a packet lost), whoever
  asks; with the audio open from the answer, switching the microphone on, off and on again left both
  untouched. The cost: the panel's speaker is on, playing silence, during every camera view. A ringing
  doorbell is still answered only by switching the microphone on.
- **Ipercom: opening the call's audio is retried.** The request that opens the audio (for an
  announcement, and now for the microphone) could not go out while a keyframe request of the add-on
  was still unanswered on the call, which is the case right after a viewer attaches. It was tried
  once and then given up, so an announcement to a camera being watched, or a microphone, could play
  to nobody. It is now repeated until it goes out, and keyframe requests wait meanwhile.
- **Camera: picture and sound now reach the viewer the way the official app plays them, as two
  independent streams.** The app receives the panel's video and sound separately and plays each as
  it arrives. The add-on used to strip their timing, pipe both through an ffmpeg per viewer and have
  it re-time, re-encode and combine them on one timeline. That tied the sound to the picture: the
  panel stops sending video for a moment now and then (about 2 s whenever the audio of a running
  call is opened, as an announcement does), ffmpeg passed no sound meanwhile
  and then released all of it at once, and the browser played it late: sound behind the picture, for
  many seconds. Now the media helper relays both streams straight to go2rtc with their own timing:
  the video exactly as the panel sent it (no re-encoding), the sound as Opus, and nothing in between.
  In a lab setup with the add-on's go2rtc and a browser, sound and picture stayed within 20 ms of
  each other, also through a 2.5 s video pause, during which the sound simply carried on. What you
  may notice:
  - the picture is the panel's own stream (its resolution and frame rate), and it arrives with less
    delay; while the panel pauses its video the picture holds and the sound keeps playing;
  - a camera opens without the black frames the add-on used to send first; the picture appears at
    the panel's first keyframe, as before;
  - 2Voice "next camera" with the sound on: the picture holds on the last frame during the re-dial
    instead of going black;
  - the stream carries H.264 and Opus. The AAC copy of the sound is gone; go2rtc's own players (WebRTC,
    and MSE in browsers that play Opus) and the WebRTC card are unaffected.
  Confirmed on an Ipercom installation (two panels, WebRTC card in the Home Assistant app), with the
  audio opened in the middle of a view: the picture held for the 1.6 to 2.5 s the panel paused its
  video, and sound and picture were in step afterwards. The 2Voice path uses the same code and is untested.
- **Camera: video packets lost on the way from the panel.** The add-on now does what the app's
  decoder does on a broken picture: it holds the last good picture, asks the panel for a new
  keyframe and resumes on it, instead of passing damaged frames on.
- **Echo cancellation off in the media helpers.** The media engine ran its echo canceller, which a
  phone needs between its loudspeaker and its microphone, on calls that have neither: the "speaker"
  is the stream to the viewer and the "microphone" is a clip or the viewer's own, already
  echo-cancelled by their browser. It took the panel's sound as its reference and worked on the
  outgoing voice with it (the first two-way audio test: "works, but low quality"). Announcements go
  through the same path.

## 1.5.0

- **Doorbell: which panel rang.** The `ring` event now carries `caller_id` and `caller_type` from the
  ring's `Subject` header when it has one. A 2Voice station's rings all come from the indoor station,
  so this is what tells its entrance panels apart (`mcp` / `mcs` on a two-panel 1760/16). Existing
  attributes and entity ids are unchanged.

## 1.4.0

Opening a second entrance on 2Voice, the way the official app does it
([#20](https://github.com/a-blaho/ha-urmet-callme/issues/20)).

- **2Voice: entrances by name on 1760 stations with newer firmware (untested on hardware).** The app
  lists a 1760 station's entrances and opens each with a cloud message (no call, no camera switching)
  from firmware 1.5.0-13 (1760/15, /16, /18, /19, /941) or 5.0.0-4 (1760/31, /32, /33). The add-on
  now asks such a station for its firmware at start and, where the app would, publishes a door/gate
  button per listed entrance, like Ipercom. The in-call door/gate buttons stay. Other 2Voice stations
  are unchanged.
- **2Voice: "next camera" works without anyone watching.** With video on, "… ready" now opens the
  camera call (sound off, like the app's camera screen) instead of a door-only call, and "… next
  camera" switches whatever call the station helper holds. An automation can do ready → next camera
  → gate, as you would in the app. The switch is still unconfirmed: the station gives no
  acknowledgement, in the app too.
- **2Voice: the app's 3 s pause after a camera switch.** The app hides its door slider and next arrow
  for 3 s after each switch. A door/gate press or another "next camera" during that pause now waits
  for it to end instead of going out while the station is still switching.
- **2Voice: "next camera" refuses to cut an announcement.** During an announcement, or with the sound
  open on a call that shows no picture, a switch would have re-dialled and cut the call. It now fails
  with a log line instead.

- **Ipercom: announcements ([#24](https://github.com/a-blaho/ha-urmet-callme/issues/24)).** With
  `video: true`, each Ipercom camera gets a **"… announce"** `notify` entity that speaks a TTS message
  or plays an audio URL out of that entrance panel, like the 2Voice ones. The clip plays on the
  panel's camera call (placed for it if nobody is watching), after opening the call's audio the way
  the official app's "open audio" does (a re-INVITE with two-way audio). The camera receiver holds the
  call until the clip has played; other cameras cannot be opened meanwhile. The panel switches its
  speaker on a few seconds after the audio opens, so the clip waits `announce_ipercom_delay` seconds
  (new option, default 5) first. Tested on an Ipercom panel.
- **Ipercom: an announcement during a doorbell ring answers the ring.** A ringing panel ignores camera
  calls, so the camera receiver now also registers the doorbell account, holds the ring and, when an
  announcement goes to that panel, answers it like the app does and plays the clip on it. Answering
  stops the phones ringing. This makes an automatic reply to a ring possible (needs `video: true`).
- **Ipercom: the camera works during a ring.** Opening the camera of a ringing panel used to wait for a
  call the panel never places. It now shows the ring itself, like the app's "view camera": the picture
  streams while the call keeps ringing, so the phones keep ringing too, and a snapshot on the doorbell
  event needs no separate call.
- The `announce_tts_engine`, `announce_tts_language` and `announce_max_seconds` options now apply to
  Ipercom announcements too.
- **2Voice: fixed the check behind the camera during a ring.** 1.2.0 looked at the call's own parameters,
  which are empty before an answer, so it probably always reported "no video on the ring call". It now
  reads the station's offer, as the official app does. The same fix made this work on an Ipercom panel;
  not yet confirmed on a 2Voice station.

## 1.2.0

- **2Voice: the camera works during a ring, like the app's "view camera"
  ([#19](https://github.com/a-blaho/ha-urmet-callme/issues/19)).** A ringing station refuses new
  calls, so opening the camera during a ring used to hang up the add-on's call (cutting an
  announcement short) and then get declined anyway. The camera now shows the ring call itself, as the
  official app's incoming-call screen does: the station streams the picture while the call keeps
  ringing, so the phones keep ringing too, and a face-recognition automation gets a picture right
  away. An announcement or door press then answers that same call, and the picture stays. Not yet
  confirmed on a station.
- **2Voice: a door press during a ring now opens the door.** 1.0.20 answered the ring for it but never
  sent the tone: the call's media came up while it was being answered, and that was then forgotten.
- **Reconnects now refresh the places' credentials.** After a SIP reconnect the add-on re-read
  `get_my_devices` but handed the new data to a fresh set of places, while the 2Voice door helper, the
  camera and announcements kept the old ones; rotated channel credentials or a changed station only
  took effect after a restart. The existing places are updated in place now, a doorbell listener
  that has to reconnect re-reads them instead of re-registering its old password, and a 2Voice
  helper whose channel account or station changed is restarted with the new values.
- **A doorbell listener whose first registration fails is retried** on the maintenance tick instead
  of being dropped until the next restart.
- The connection probe no longer writes to a dead socket, so a dropped SIP connection is reconnected
  without a spurious `socket error` line every 25 s first.
- The add-on's own SIP client now presents the official app's User-Agent, as the media helpers already
  did.
- **2Voice: one helper per station.** The door opener (`opendoor`) and the camera receiver's 2Voice
  mode (`recv`) are merged into one `station` process per 2Voice place, which owns the single call to
  the station: door and gate tones, "ready", announcements, the held doorbell ring and the camera all
  ride that one call. Before, two processes registered the same channel account and had to hand the
  call back and forth (release before a camera call, tone on whichever held it). Visible effects: one
  SIP binding per place instead of two; opening the camera while a door call is up re-uses that call
  instead of hanging it up and placing another (instant picture); a viewer coming back within the
  keep-alive rides the still-open call. Log lines are now tagged `[station]` instead of `[opendoor]`
  and `[recv]`/`[video2v]`. Needs confirmation on a 2Voice station (the maintainer has only Ipercom).
- Cleanup, no behaviour change: the `opendoor` helper's single-shot and no-keep-alive modes are gone
  (`door_open_2voice_keepalive: 0` still means a fresh call per press; the call is held half a second
  for the tone to land), `recv`'s dev-only knobs are gone, the FIFO paths and the helper command
  alphabet are each defined once, MQTT entities are published through one routine (ids unchanged),
  the SIP client, the helper protocol, the MQTT bridge and the 2Voice helper lifecycle (spawn, restart, respawn, replies) have unit tests, the CallMe client is split
  into the session, the Ipercom gateway protocol, the doorbell listeners and the phase-B station
  discovery, the Ipercom video service tracks its one call as one explicit state instead of nine
  fields, and the camera account is minted through the session already logged in instead of a second
  cloud login.
- **Hardening of the camera stream producer.** `stream.sh` now accepts only the arguments the add-on
  itself generates (a camera index, the control port, go2rtc's RTSP output and that camera's two
  FIFOs). go2rtc's API is reachable on the LAN without authentication and lets a client add a stream
  that runs the script; before, such a stream could point ffmpeg at any file or URL in the container.
- **2Voice fixes found in review** (unverified on a station): a door or pre-warm call placed after an
  announcement no longer opens the station's sound (`4`) on its own; "next camera" without a camera
  picture is a no-op again instead of hanging up and re-dialing whatever call the helper holds; the
  camera sound option also applies when the camera joins a call that is already up; a camera asked
  for during an announcement keeps its targets until its own call comes up.
- **Readable logs with video on.** The media helper's per-second audio level line (`[atap] audio
~1s: …`) now prints only at `log_level: debug`; it used to run at every level for the whole call.
  `debug` no longer dumps liblinphone's full trace, which at ~100 lines a second pushed the add-on's
  own lines out of the Supervisor log window in under a minute: it logs liblinphone's warnings
  instead, and the full trace is a developer switch (`RECV_TRACE` / `STATION_TRACE`).

## 1.1.0

- **2Voice: "next camera" now switches on the live call, like the app
  ([#20](https://github.com/a-blaho/ha-urmet-callme/issues/20)).** The station only takes its
  next-camera tone `3` while the call's sound is off, and the add-on used to open the sound (`4`) on
  every camera call, so each switch had to call the station again: several seconds of black, the
  station's relays clicking, a card that sometimes needed a reconnect, and one more `3` (and 1.5 s)
  for every press. The camera call now keeps the sound off, as the official app does, and a press
  sends one `3` on the call you are watching. An announcement on the camera call opens the sound
  first (`announce_open_audio`). After that, or with the new `video_2voice_audio` option, a switch
  still re-dials, but it now stops after the station's four positions instead of adding a `3` per
  press.
- **Behaviour change: the 2Voice camera stream no longer carries the entrance sound by default.**
  Turn on `video_2voice_audio` to keep it; "next camera" then works by calling the station again.

## 1.0.21

- **2Voice: the picture no longer freezes after "next camera"
  ([#20](https://github.com/a-blaho/ha-urmet-callme/issues/20)).** While the add-on calls the station
  again, nothing reached the stream for several seconds, so the stream stopped and the dashboard card
  froze until the page was reloaded. The add-on now sends a black picture and silence until the new
  call's video arrives, so the stream keeps running and the card switches to the new camera on its
  own. The picture goes black for a few seconds during a switch. Not yet confirmed on a station.

## 1.0.20

- **2Voice: an announcement during a ring now answers the ring
  ([#19](https://github.com/a-blaho/ha-urmet-callme/issues/19)).** The 1.0.17 fallback never ran: the
  held ring call keeps the sound device, so the door helper couldn't even try its own call, and the
  announcement timed out after 50 s. While a ring is held, an announcement or door/gate press now
  answers it straight away. The "… ready" button doesn't answer a ring.

## 1.0.19

- **2Voice: "next camera" waits before re-dialling
  ([#20](https://github.com/a-blaho/ha-urmet-callme/issues/20)).** In 1.0.18 the new call went out
  about 100 ms after the old one ended, and the station declined it because it hadn't released the
  line yet. The switch now waits 2.5 s before calling again. If the station still declines, it
  retries twice, waiting longer each time. The picture pauses longer during a switch as a result.
  Not yet confirmed on a station.

## 1.0.18

- **2Voice: "next camera" re-dials to switch, the way the station allows it
  ([#20](https://github.com/a-blaho/ha-urmet-callme/issues/20)).** 1.0.17 sent the station's
  next-camera tone `3` on the live call, and the station ignored it: the official app only allows a
  switch while the call's sound is still closed, and the add-on opens it (tone `4`) at the start of
  every call. A press now places the camera call again and sends `3` once per switch before opening
  the sound, then carries on as before. The picture pauses for a few seconds while this happens; the
  stream stays up, and door/gate presses made meanwhile wait for the new call. Not yet confirmed on
  a station.

## 1.0.17

- **2Voice: "next camera" button for stations with more than one entrance panel
  ([#20](https://github.com/a-blaho/ha-urmet-callme/issues/20)).** Only the first panel's camera
  could be shown. With video on, each 2Voice place now gets a **"… next camera"** button that sends
  the app's next-camera tone `3` on the live camera call, and asks the station for a fresh picture so
  the stream does not stall on the switch. While another panel is shown, the door/gate buttons open
  that panel's door and gate. Not yet confirmed on a station.
- **2Voice: announcements and door presses now work while the station rings
  ([#19](https://github.com/a-blaho/ha-urmet-callme/issues/19)).** A ringing station refuses every
  new call (486 Busy), so an auto-reply to a ring failed until the ring timed out. When that happens
  the add-on now answers the ring call and plays the announcement (or sends the door/gate tone) on
  it. Answering takes the call, so the CallMe app stops ringing; it only happens when the add-on's own
  call is refused. Not yet confirmed on a station.
- **2Voice: opening the camera while an announcement starts no longer drops it.** The camera call has
  to end the door helper's call first, which cut the clip; it is now played again from the start on
  the camera call.
- **Fewer options on the Configuration page.** Only login, doorbell, video and log level are shown by
  default; the go2rtc ports, 2Voice call timings and announcement settings keep their defaults and
  appear under "Show unused optional configuration options". Values you already set are kept.

## 1.0.16

- **Announcements on 2Voice (experimental, [#19](https://github.com/a-blaho/ha-urmet-callme/issues/19)).**
  Each 2Voice place gets a **"… announce"** `notify` entity that plays a message out of the door
  station's speaker - one-way "talk-out", for answering the door without answering it ("Leave the
  parcel at the door"). Text is spoken by a Home Assistant TTS engine (`announce_tts_engine`,
  `announce_tts_language`; the add-on now asks for Home Assistant API access for this), and an
  http(s) audio URL is played as-is. The clip rides the door helper's call (with the app's "open
  audio" tone `4` first, `announce_open_audio`) or, while the camera is open, the camera call; it is
  cut at `announce_max_seconds`. Every step is logged at `info` - source, route, call setup,
  negotiated audio direction, levels per second, dropouts, clipping and RTP packets sent - so a
  report can tell "the station got nothing" apart from "it got the clip but did not play it". Not
  yet confirmed on a station: please report how it behaves on yours in #19.
- The door helper's silence source is now paced by the clock rather than one block per timer tick
  (the camera helper already worked this way), so real audio does not drift when the timer runs late.
- Updated the `mqtt` client library to 5.16.1.

## 1.0.15

- **Entrance discovery failed with `configuration_read_req: SIP send status 404` on some Ipercom
  installations.** The gateway lookup answers with the gateway's SIP address, and installations
  differ in how they write it: some send the bare `user@sip.urmet.com`, others the full
  `sip:user@sip.urmet.com`. The add-on always prepended `sip:`, so on the latter the next request
  went to `sip:sip:user@sip.urmet.com`, which the server answers with 404 -- login, registration and
  the gateway lookup all succeeded and then no entrances appeared. The scheme is now added only when
  it is missing. Diagnosed and reported by a user; not yet re-tested on such an installation, so if
  discovery still fails there, please open an issue with a `log_level: debug` log.
- **Door and gate on the live camera call are confirmed on a 2Voice station** (the 1.0.14 change):
  the gate opened and the video continued uninterrupted. The documentation no longer marks it as
  unconfirmed.
- Updated the `mqtt` client library to 5.16.

## 1.0.14

- **Door and gate work while the camera is open (2Voice).** On 2Voice the camera and the door are
  the same call: the station carries its video on the `auto_insertion` call the door tone is sent
  on, and the official app unlocks by sending the tone on the call it is viewing. The add-on used to
  place a _second_ call to the station for a press while the camera call was up, and the two could
  only collide there. A door/gate press now goes out as a tone on the live camera call when one is up
  (a press during call setup is queued until the media runs) and falls back to the door helper's own
  call when no camera call is up. In the other direction, a camera about to call first releases a
  call the door helper is holding (a "… ready" pre-warm, or the keep-alive after an unlock), and
  "… ready" is a no-op while the camera is up. Ipercom is unaffected: its door command is a cloud
  message, independent of the camera call. Not yet confirmed on a 2Voice station -- if a press during
  a preview fails, please open an issue with a `log_level: debug` log.
- **"… hang up" button** per place with a camera (with `video: true`). Ends the place's live camera
  call now, rather than ~10 s after the last viewer left, and on 2Voice also releases a call the door
  helper is holding. Meant for automations and for a dashboard that hides the camera at the same
  moment: a card still showing the camera reconnects on its own and places a new call.
- The 2Voice camera teardown's SIGTERM backstop could never fire (it checked a flag Node sets after
  any signal, including the hang-up signal sent just before it). Fixed.

## 1.0.13

- **Camera audio was playing seconds behind the picture; its buffer is now tight.** Measured on a
  real installation: the audio timeline began 4.3 s before the video timeline and both then advanced
  at real time, so the visitor was heard 4.3 s late for the entire call, with no samples lost at all.
  The cause is that a large input queue hides latency rather than only absorbing hiccups -- whatever
  is queued is older than what arrives next, and the transcode loop consumes audio at the rate its
  output timeline advances, so a backlog accumulated before the video timeline starts never drains.
  The audio input queue drops from 512 packets (up to ~32 s) to 32 (~2 s); video keeps 512. For a
  doorbell a brief gap beats hearing someone seconds late.
- Note this is a deliberate trade: with the tight queue a stall that previously went unnoticed can
  now cause a short audible gap instead. If you see `dropped=` rising mid-call in the `[atap]` lines
  at `log_level: debug`, please report it -- that is the signal this went too far.

## 1.0.12

- **The per-second audio diagnostic line now carries a timestamp too.** 1.0.11 timestamped the
  helper's log lines but missed two whose format string sat on the following line, and one of them
  was `[atap] audio ~1s: ...` -- the very line you correlate against when chasing delayed or
  dropped camera audio. It was also the last line still going to stderr rather than stdout, so its
  position relative to the timestamped lines was not reliable. (The other missed one is the usage
  text, which correctly stays untimestamped on stderr.)

## 1.0.11

- **The media helper's log lines now carry a timestamp**, and all of them go to one stream. The
  control plane stamps every line it writes and liblinphone stamps its own, but the helper's
  `[recv]`, `[atap]` and `[tap]` lines carried none, so in an add-on log there was no way to tell
  when "audio started", "first keyframe" and "ffmpeg attached" happened relative to each other.
  That ordering is exactly what is needed to diagnose a camera whose audio is delayed or drops out,
  and it could previously only be guessed at from neighbouring liblinphone lines. `[atap]` also used
  to go to stderr while `[recv]` went to stdout, which are buffered separately, so their relative
  order in the log was not even reliable; everything is on stdout now.

## 1.0.10

- **The camera stream ran at half speed, and that is what killed the audio.** Raw Annex-B H.264
  carries no timestamps, so ffmpeg built the timeline from a frame count at an assumed 25 fps while
  the panel actually delivers about 12.5, leaving the media clock advancing at ~0.5x. Two
  consequences: the picture fell further behind real time the longer you watched, and the transcode
  loop consumed the audio FIFO at half the rate the media helper fills it, so the backlog overflowed
  and every buffer was dropped. That is what is heard as the sound dying a few seconds into a call
  while the picture keeps updating. Every frame is now stamped from the wall clock
  (`setpts=RTCTIME`) before the constant-framerate step. `-use_wallclock_as_timestamps 1` is meant
  to do exactly this and does on ffmpeg 8, but is a no-op for raw H.264 on the ffmpeg 6.1 this image
  ships (measured: 0.53x with it, 1.00x with setpts), and unlike declaring a fixed input rate it
  stays correct at whatever rate the panel happens to send (0.99-1.00x at 6, 13 and 25 fps).
  Measured over a 3-minute call on a real panel: 25 fps at 1.00x with no audio dropped at all,
  against audio that previously died after ~9.5 s (1.0.8) or ~53 s (1.0.9).
- The producer now logs its own throughput every 30 s when `log_level: debug` is set (`fps=`,
  `speed=`). That is what identified the bug above: a `speed=` below 1.0x means the stream is
  falling behind real time and something downstream must be discarded to keep up.

## 1.0.9

- **Camera audio went silent a few seconds into every call** (all panel types; present at least as
  far back as 1.0.6). ffmpeg reads each input on its own thread into a queue that is only 8 packets
  deep by default. That was too shallow here: a few seconds in, the demux thread stopped draining
  the media helper's audio FIFO, so every decoded buffer was refused with EAGAIN and dropped. The
  panel's audio was arriving and being decoded correctly the whole time and simply thrown away,
  which is why the picture kept updating while the sound died, and why the stream still _looks_
  healthy: the resampler fills the gap with silence. Both inputs now get a 512-packet queue.
  Measured on a real panel: audio used to stop for good after about 9.5 s, and now streams cleanly
  for about 50 s, after which any drop recovers instead of sticking. ffmpeg diagnosed this itself
  once its output was visible: `Thread message queue blocking; consider raising the
thread_queue_size option (current value: 8)`.
- **The camera stream no longer uses the removed `-vsync` option.** It had been there since the
  first release and worked only because the image's ffmpeg (6.1) still tolerates the deprecated
  spelling. On ffmpeg 7 or newer the option is gone and the producer dies instantly with
  `Unrecognized option 'vsync'`, so every camera would go black the moment the base image moved.
  It now uses `-fps_mode cfr`, verified accepted on the image's own ffmpeg.
- **Diagnostics for silent-audio reports.** `log_level: debug` now also shows the stream producers'
  own ffmpeg messages (go2rtc forwards an exec producer's stderr only when asked for it), and the
  PCM tap reports when its FIFO stops or resumes being drained, at any log level. The ffmpeg
  warning that identified the bug above was invisible on every installation until this was added.
- The camera re-encode uses `ultrafast` instead of `veryfast`, measured ~1.7x cheaper for the same
  bitrate ceiling.
- `deploy-local.sh` now asks the box which directory it serves local add-ons from. Newer Supervisors
  migrated from `/addons` to `/local_apps` and build only from the latter, so deploying to `/addons`
  reported success, logged `Build ... done`, and silently kept running the previous image.

## 1.0.8

- **Diagnostics for the "video plays but the audio is silent" case.** `log_level: debug` now also
  shows the stream producers' own ffmpeg messages (go2rtc forwards an exec producer's stderr only
  when asked for it), and the PCM tap reports when its FIFO stops or resumes being drained, at any
  log level. Together these say whether ffmpeg is alive, what it is complaining about, and whether
  anything is reading the audio the panel sends.
- **The camera stream no longer uses the removed `-vsync` option.** It has been there since the
  first release and works only because the image's ffmpeg (6.1) still tolerates the deprecated
  spelling. On ffmpeg 7 or newer the option is gone and the producer dies instantly with
  `Unrecognized option 'vsync'`, so every camera would go black the moment the base image moved.
  It now uses `-fps_mode cfr`, verified accepted on the image's own ffmpeg.
- The camera re-encode uses `ultrafast` instead of `veryfast`, measured ~1.7x cheaper for the same
  bitrate ceiling. That is headroom, **not** a fix for the silent-audio report, whose cause is
  still open.

## 1.0.7

- **2Voice camera audio** (the "video works but the sound is silence" report on 2Voice stations).
  Two things were unlike the official app's camera call: the add-on offered audio recvonly, which
  the station answered with sendonly (liblinphone then reported _PausedByRemote_ right after
  _Connected_) and never sent audio for, and the station keeps its microphone closed until the
  viewer "opens the audio", which the app does by sending an in-call DTMF `4` (`1`/`2` are door
  and gate, `3` the next camera). The camera call now offers audio sendrecv like the app and sends
  the open-audio digit once the streams are running. Ipercom panels were never affected. This
  mirrors the app's behaviour from its code and has not yet been confirmed on a 2Voice station:
  if your camera is still silent, please open an issue with a `log_level: debug` log of one call.
- **Audio diagnostics.** The negotiated audio/video direction is logged for every camera call, every
  mid-call direction change from the panel is logged, each call ends with an audio RTP packet total
  (0 received = the panel sent nothing), and `log_level: debug` adds a 5-second audio RTP/RTCP
  counter line plus liblinphone's SIP trace.

## 1.0.6

- **Camera switching is now consistent** (Ipercom video). Switching between two cameras used to
  take anywhere from 5 s to never (a 60 s "unavailable" from go2rtc), because the previous call was
  almost never hung up: the hang-up signal to the media helper was sent only once per helper
  lifetime (a Node `ChildProcess.killed` misuse), so the panel kept the old call, put it on hold
  when the next camera's call arrived, and that zombie on-hold call blocked every following camera
  request for minutes. Fixed: the hang-up is sent every time, the control plane waits for the helper
  to confirm the call is really over before placing the next one (the app's BYE → 200 OK → next
  request sequence), the helper declines a second call instead of pausing the live one, and the
  slot bookkeeping no longer lets a re-call of the same camera skip the switch path. Measured on a
  real panel: a switch now shows video in 7–8 s every time (it was 7 s on a good run and 60 s+
  on a bad one).
- **Instant flip-back.** Re-opening a camera within ~10 s of leaving it reuses the still-live call
  (with a keyframe nudge) instead of hanging up and re-calling: video in ~2.5 s instead of ~7 s.
- The go2rtc producer script now `exec`s ffmpeg. go2rtc stops producers with SIGKILL, so the old
  "hang up on exit" step never ran; teardown is the helper's reader-idle timer, as it always was
  in practice, and no orphaned ffmpeg is left behind.
- Switch timing is logged at `info` (BYE round-trip, re-call gap, time to media) for diagnosis.
- **Earlier picture on a cold open / switch.** The media helper's black priming stream (which lets
  ffmpeg and go2rtc set up the track before the panel's first keyframe) could not start until the
  panel's first packet arrived, which _is_ the keyframe, so it bought ~30 ms. The tap now runs as a
  pump filter and primes from the moment the call's media starts, ~2 s earlier.
- **Withheld INVITE is retried once.** When the panel does not send the camera call within 8 s
  (typically the Urmet app briefly holding that camera), the add-on cancels the ringing attempt and
  re-calls once, instead of leaving the viewer black until go2rtc's 60 s producer timeout.
- **Clean shutdown.** Stopping the add-on now waits for the media/door helpers to send their
  in-dialog BYEs (up to 2.5 s) and for the retained MQTT "offline" to be acknowledged before the
  process exits. Previously the exit raced both: entities could stay "available" after a stop, and
  an un-BYE'd camera call stayed busy on the panel until its session timer.

- Camera/door request bodies are now logged at `debug` (the `info` line keeps only the request type
  and gateway).
- Repo: CI on pull requests and pushes (type-check, unit tests, helper compile, version/changelog
  and shellcheck guards), a release-tag/version guard, Dependabot, and the first unit tests.

- **Hardened the embedded go2rtc** - with video on, its API listens on the host network without a
  password (the WebRTC card cannot send one), and a bare go2rtc API lets anyone on the LAN run a
  command inside the add-on (an `exec:`/`echo:` stream). go2rtc now loads only the modules the add-on
  uses, registers only the API paths the card and the stream pages need (no config editor, log,
  restart or exit endpoints), and may only run the add-on's own stream script. Its config is also
  regenerated on every (re)start so a tampered file never survives. The cameras remain viewable
  from the LAN as before; go2rtc's config/log pages are gone from the ingress panel.
- **go2rtc is pinned (1.9.14) and checksum-verified** in the image instead of `latest`, so a
  future go2rtc release cannot silently change behaviour (or drop the hardening keys) in a rebuild.
- **Accounts with several Ipercom places** - entrances are now discovered on **every** Ipercom
  place, not just the first, and each camera call goes to its own place's gateway. Previously a
  second apartment/building got no door buttons, and on a mixed 2Voice + Ipercom account video
  could try to resolve a gateway on the 2Voice place and fail. A place whose gateway is unreachable
  is skipped with an error instead of blocking the others.

## 1.0.5

- **Stable SIP instance id for the liblinphone helpers** - liblinphone was inventing a new
  `+sip.instance` UUID on every start (its config lives in `/tmp` and is wiped with the container),
  so each restart _added_ a registrar binding instead of replacing ours. Dead contacts lingered for
  the full expiry and Flexisip forked incoming calls to all of them. Both the 2Voice door helper
  (`opendoor`) and, with video on, the media receiver (`recv`) now get a deterministic UUID derived
  from the account, like the Node SIP client already does - and the two use distinct ids so the door
  and video helpers on a shared 2Voice account never displace each other's binding.
- **No more fatal `sipdata HTTP 302` on start** - right after a (re)install the SIP-data fetch could
  redirect before the login session settled, and the add-on treated it as fatal. It now re-logs in
  and retries a couple of times, so it rides out the transient case instead of needing a restart.

## 1.0.4

- **Phase-B door-open is audio-only** - 1083/58A-family stations (the `mac` header path) accept an
  audio-only unlock INVITE, so the persistent helper no longer builds an H.264 graph that is discarded
  anyway. This markedly lowers memory use on small hosts (it was OOM-killing the add-on on a 1 GB
  Raspberry Pi 3). Cloud-listed 2Voice keeps the video offer (`auto_insertion`); some of those panels
  403 audio-only.
- **Clean shutdowns are logged** - SIGTERM/SIGINT now print the signal, so a stop requested by
  Supervisor is distinguishable from a crash in the log.
- **Audio-level diagnostics for the camera stream** (`log_level: debug`) - the PCM tap now logs a
  once-per-second line with the buffer count, average/peak sample level, bytes written and dropped
  count, to pin down one-way-audio issues (silent input from the panel vs. audio not reaching go2rtc).

## 1.0.3

- **2Voice video on the 1083/58A family (experimental)** - the 2Voice video call now dials with the
  `mac` header, like door-open, so phase-B stations that reject `auto_insertion` (486 Busy) can stream.
  The panel sends its H.264 on that same call. Video remains off by default (`video: true` to enable).
- **Device discovery + real names for 1083/58A devices** - on start the add-on now asks the shared
  account for an introduction (the same request the app sends), and the device answers with its MAC
  and a human name. That names the place properly and gives its station account directly, rather than
  only inferring it from the SIP registration census (which stays as a fallback).
- **Cloud-listed 2Voice camera calls** now send no `auto_insertion` header, matching the app's camera
  call (`auto_insertion` is the door-open path only). Phase-B keeps the `mac` header.

## 1.0.2

- **2Voice CallMe call-forwarding devices (1083/58A family)** - accounts whose cloud device list is
  empty now get a 2Voice place built from the instance SIP account. The station is taken from the SIP
  registration census and persisted, and door/gate open uses the `mac` header those devices require.
  Cloud-listed Ipercom and 2Voice systems keep the existing `auto_insertion` / `open_door_req` paths.
- **More diagnostics on this path** (visible with `log_level: debug`) - the SIP binding census, where
  a station was learned (census / ring / disk) and whether its account is MAC-shaped, which door-open
  header goes out (`mac` vs `auto_insertion`), and the SIP status a station returns on rejection - so
  the new-device path can be verified from a log.

## 1.0.1

- **Fix camera video on some systems** - the image is back on Ubuntu 24.04. The 1.0.0 image moved to
  Debian, whose newer mediastreamer stack broke the video tap (the camera call connected but no frames
  reached go2rtc). Door-open/doorbell were unaffected.
- **Better diagnostics for unsupported models** - when an account returns no entrances, the log now
  shows the (secret-masked) shape of the cloud device response, so new models can be added.

## 1.0.0

Initial public release.

- **Door and gate unlock** for Ipercom panels - entrances are auto-discovered and exposed as Home
  Assistant `button` entities over MQTT (a press is a momentary strike release).
- **Doorbell events** - a `device_class: doorbell` event entity per panel that fires when it rings
  (requires the indoor monitor set to "remote").
- **2Voice support** - for non-Ipercom 2Voice systems, door/gate unlock plus a "ready" pre-warm
  button for an instant open, enabled automatically when a 2Voice system is detected.
- **Video (optional)** - one-way live video and audio from the entrance cameras, via an embedded
  liblinphone receiver + go2rtc, viewed with the WebRTC Camera card. One camera at a time.
- **Camera panel** in the Home Assistant sidebar (via ingress): the live go2rtc camera view when
  video is enabled; blank otherwise.
