# Urmet CallMe (Unofficial) - Home Assistant Add-on

Unlock Urmet **CallMe** (Ipercom and 2Voice) doors from Home Assistant, get doorbell-ring events, and
(optionally) stream the entrance cameras. It logs into the Urmet cloud with your app credentials,
**auto-discovers your entrances**, and exposes each door/gate as a Home Assistant `button` entity
via MQTT. Door-open + doorbell are pure TypeScript/Node; the optional **video** feature embeds
liblinphone + go2rtc (see below).

## Install (custom repository)

1. **Settings → Add-ons → Add-on Store → ⋮ (top-right) → Repositories** - paste this repo's URL and
   **Add**.
2. Find **Urmet CallMe (Unofficial)** in the store and **Install**. The first download takes a while
   (the image carries liblinphone, ffmpeg and go2rtc, whether or not video is on); later updates
   download less.
3. **Configuration** → set your `email` / `password` → **Start**. Needs the **Mosquitto broker**
   add-on (auto-detected) to publish entities. If the log says `no MQTT broker yet`, the add-on is
   waiting for it: start the Mosquitto broker add-on, or restart it if it is running (that registers
   it with Home Assistant again); the add-on then goes on by itself.

(For local development you can instead push the `urmet_callme/` folder onto HA's local add-ons - see
`deploy-local.sh` - but end users install via the custom repository above.)

Your entrances appear automatically as `button` entities (one per door/gate, named from your own
devices). The hardware is a momentary door strike with no state feedback, so pressing a button just
pulses the relay open (buzzes the door). There's no locked/unlocked state to show - the door
re-latches on its own - which is why it's a stateless button rather than a lock.

On Ipercom a press is one request to the intercom, sent once, as the official app does. If the
intercom refuses it or does not answer within 15 seconds, the add-on logs it (`open … FAILED` and
the reason) and leaves it at that: it does not try again by itself, so a door never opens twice, or
long after the press. Press again.

### Activations (a staircase light, other switches)

Some installations have more to switch than their entrances: a staircase light, a second lock, a
garden light. The official app lists these as **Activations**, and the add-on makes each one a
`button` entity on the place's device, named the way the intercom names it. The default activation
of a 1760/16 2Voice station, which the station calls `A-007`, is named *Staircase light*, as in the
app. A press is one request to the intercom, sent once, like a door press. A press that comes while
the one before is still waiting for its answer is ignored, as on the app's screen. The log has the
outcome (`activate … OK`, or `FAILED` and the reason).

They are there only where the app shows them: an Ipercom system whose gateway runs software 8.0 or
later, or a 2Voice 1760 station on firmware 1.2.0-10 or later (1760/16 family) or 4.3.0_98 or later
(1760/31 family). No other model has them, an installation with none has no such buttons, and
neither has a place the app shows as "uncontactable" (below). The add-on reads the lists once, at
the end of its start, so that an intercom that is slow to answer holds nothing else up. The log
says what it found (`… N activation(s): …`) and, for Ipercom, the gateway's software version
(`gateway(…) resolved = … software …`). After a change to the installation, restart the add-on.
Like the app, the add-on checks the place again at every press: one that no longer offers
activations (the cloud has since marked it "uncontactable", say) gets no request, and the log says
why.

### When the add-on cannot connect

At start the add-on logs in to the Urmet cloud and asks your intercom for its entrances. When that
fails for a reason that can pass (no network yet after a power cut, the cloud not answering or
answering with a server error, the intercom not reachable), the add-on stays up and tries again:
after 5, 10, 20 and 40 seconds, then once a minute, for as long as it takes. The log has a
`cannot start yet (attempt …): …; trying again in … s` line for every attempt, and **Open Web UI**
shows the latest reason until the add-on is connected. The entities stay unavailable until then.

With several places, the add-on starts once it has something to show: the entrances of one Ipercom
place (a list without any counts), or any 2Voice place, which needs none. An Ipercom place that does
not answer then is asked again after 30 seconds, 1, 2 and 5 minutes, and then every 10 minutes,
until it answers (the log says so at start: `… the add-on starts without its entrances, and asks for
them again until the place answers`). Its door and gate buttons, its doorbells and its activations
appear when it does, without a restart. Its cameras come at the next start of the add-on: a camera's
stream number is its place in the list the start makes, and the streams you use keep theirs.

A place that is no longer in your account (removed in the app, say) is noticed at the next
reconnect to Urmet: its entities then read *unavailable*. They are not removed, so the names and
settings you gave them stay, and they work again if the place comes back.

When the cloud refuses the login, the add-on does not try again, because it would only send the
same login over and over. The log and the **Open Web UI** page say which it is and what to do:

- **wrong email or password:** correct them under **Configuration** and restart the add-on;
- **the account is not active:** open the activation link Urmet sent you by e-mail, then restart
  the add-on;
- **the account is being deleted:** enter another account under **Configuration** and restart.

Until you restart it the add-on shows as running and does nothing. The same page says so when the
add-on has no email and password yet.

The same happens to an add-on that is already running when the cloud starts to refuse its login,
for example after you changed the password in the app. It goes on working until it next has to
reconnect to Urmet (its connection is dropped from time to time, every few days on the
installation measured), and at that reconnect it stops: the entities become unavailable, and the
log and the **Open Web UI** page say why. Correct the configuration and restart the add-on.

The add-on reaches Urmet's cloud and Urmet's SIP server over TLS and checks the server's
certificate against the public certificate authorities every time, on the connections that set up
the camera and 2Voice calls too. A server that fails the check is not talked to. At start that is
one more reason the add-on tries again; for a camera or a 2Voice call the log has `SSL handshake
failed : X509 - Certificate verification failed`. It should not happen on an ordinary network. If
it does, look at the date and time of the Home Assistant machine first: with a wrong clock every
certificate looks run out or not yet valid.

### A place the app shows as "uncontactable"

Some intercoms are installed without a power supply of their own; Urmet's app calls it *high rise
block mode*. The cloud marks such a place, the official app shows it as an *uncontactable
location* and offers no call to it: the intercom can ring you, and that is all. The add-on reads
the same mark, at start and every time it reconnects to Urmet, and treats the place the same way:

- its **doorbell** works as usual;
- its **door and gate buttons, announcements, microphone switch** and the other entities that
  would start a call read *unavailable* in Home Assistant, the add-on places no call to it, and a
  card with its **camera** shows `error` and `… the place only receives calls` instead of waiting
  for a picture;
- a **2Voice** place can still be acted on **while it rings**. For as long as the add-on holds the
  ring, the place's entities are available: a door or gate press or an announcement answers the
  ring, as on the app's screen for an incoming call, and the camera shows it. When the ring is over
  they are unavailable again;
- it has no **activations**, as in the app: the add-on does not ask for them, and a press of one
  that was listed before the place was marked is not sent, ringing or not.

The log names such a place at start (`… the cloud lists it as one that only receives calls`). The
start does not depend on such a place: if its intercom does not answer, the add-on gives up on it
after the usual wait (about 15 seconds) and starts without its entrances, and does not ask again. A
2Voice place's doorbell works all the same; an Ipercom place's doorbells come with its entrances,
so it has none until its intercom answers at a start of the add-on.
The mark is Urmet's and says how the device was installed; the add-on does not set it and cannot
change it. If it is not what you expect, Urmet's customer service is the place to ask.

An automation that opens the door when such a place rings should press the button a moment after
the doorbell event (a `delay` of a second, or a `wait_template` on the button's state), not in the
same instant: the button becomes available when the add-on holds the ring, which can be a
fraction of a second after the event. Nobody who works on the add-on has such an installation, so
this is built from the app's behaviour and not yet tried on one: if you have one, a `debug` log of
a ring and a press is very welcome.

### Doorbell (event entity)

Each entrance/panel gets its own **doorbell `event` entity** (`device_class: doorbell`, named from
your own devices - one _"… doorbell"_ per entrance) that fires a **`ring`** event when **that**
panel rings - routed to the correct door by its topological code, so an automation can open the
matching camera. A 2Voice station has one doorbell for all its panels (see below). The event's
attributes include `caller`, `topological_code`, and `matched`. When the ring carries a `Subject`
header, the event also has `caller_id` and `caller_type`, the calling device as the intercom names
it.

Each ring is recorded in the HA logbook; automations trigger on the event.

**Is it still ringing?** Beside each doorbell there is a **"… ringing" `binary_sensor`**, on from the
ring until the ring's call is over. It is on by the time the doorbell event fires, so an automation
the event triggers can have it as a condition. The call is over when:

- nobody answered, and the panel gave up (about a minute on the stations seen so far);
- someone answered it: on another device (the indoor monitor, the CallMe app on a phone), or, on a
  2Voice place, the add-on itself: a press of the place's own door or gate button, or an
  announcement, during the ring. A door press on Ipercom, and one of a button named after an
  entrance, is sent as a message beside the call: the door opens, and the ring goes on;
- the add-on's connection to Urmet closed, so that it can no longer tell;
- and at the latest two minutes after the ring, should none of these reach the add-on.

The intercom does not say which of these it was (the log has `doorbell ring over (call canceled)`
for the first two). Check the sensor before acting on a ring that may be over: on a 2Voice place, its
own door button pressed during the ring opens the panel that rings, and pressed after it calls the
first panel (see below). The sensor is off at every start of the add-on, and it goes with the doorbell
when the `doorbell` option is off.

**Important - this only works when your indoor monitor is set to "remote".** The panel forwards the
ring to the CallMe account only in remote mode; in home mode it rings locally and nothing reaches
the add-on (or the app). Set the monitor to remote for HA to receive doorbell rings.

The add-on never answers the doorbell call for the ring notification (no media needed), so your
phone is undisturbed. Disable the feature with the `doorbell` option. The camera video stream is a
separate, opt-in feature (see **Video** below). Past rings are visible in the doorbell event's
history (HA logbook).

**2Voice: which panel rang.** Every ring of a 2Voice station comes from the indoor station, so the
place has one doorbell, which fires for all its entrance panels. `caller_id` gives the kind of panel
that rang: on the 1760 stations seen so far, `mcp` is the main panel and `mcs` a secondary one. With
one secondary panel that tells the two apart. With two it does not: both ring as `mcs`, and the
event does not say which of them it was
([#20](https://github.com/a-blaho/ha-urmet-callme/issues/20)). The add-on logs the id with each ring
(`DOORBELL RING … [callingstation_caller mcs]`), so ring each panel once to see what yours send, then
condition on it:

```yaml
triggers:
  - trigger: state
    entity_id: event.casa_doorbell
conditions:
  - condition: template
    value_template: "{{ trigger.to_state.attributes.caller_id == 'mcp' }}"
```

**2Voice: opening the door of the panel that rings.** For this you do not need to know which panel it
is. Press the place's own **door** or **gate** button while it rings (not one named after an
entrance). The add-on answers the ring and sends the door or gate tone on that call, as the slider on
the app's call screen does, so the tone goes to the panel that is calling.

- Answering takes the call: the CallMe app on your phones stops ringing.
- The press has to come during the ring. A later one places a new call, which starts on the first
  panel. The place's "… ringing" sensor tells whether it still rings.
- In an automation, press it about a second after the event. A press that comes before the add-on
  holds the ring places a call of its own, which a ringing station refuses, and the press fails.
- A call that was up before the bell rang (an open camera, "… ready") takes the press instead, and
  the tone goes to the panel that call shows.
- The door opens about two to three seconds after the press: the tone waits until the station has connected
  the panel. Before 1.6.2 it did not wait, and a station could ignore it.

An owner of a 1760/16 with several secondary panels has confirmed this (fix of 1.6.2). On another model,
try it with each panel before you rely on it, and please report what you see.

### Video (optional, experimental)

Set `video: true` to stream your entrance cameras into HA. The add-on embeds a real SIP/media
engine (liblinphone) plus **go2rtc**, and exposes one stream per camera. Both are in the image
either way. With video on, go2rtc runs, and so does the camera helper of an Ipercom intercom (a
2Voice station's helper runs either way: it opens the doors), which takes more memory and
processor time.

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
   options (turn on **Show unused optional configuration options** to see them) to free ports (e.g.
   `11984`/`18554`/`18555`) and point the card's `server:` at the API port you set. Both go2rtc
   instances then coexist.

   **Point the card at the add-on's go2rtc (`server: …:1984`), not at HA's built-in go2rtc via a
   `url: rtsp://…` source** (the RTSP port answers only the host itself, see below). The add-on's
   go2rtc waits for the video track before answering, so the first open comes up cleanly; routing
   through HA's go2rtc instead was unreliable (intermittent black on a fresh open, needing a page
   refresh). The add-on runs with **host networking** precisely so its go2rtc advertises a reachable
   WebRTC address - without that the media path can't connect and you get a black screen ~half the
   time.

**Which stream is which camera.** The streams are numbered from `urmet_cam_0`: first the entrance
panels of your Ipercom places, in the order the intercom lists them, then one for each 2Voice
place. The log names them at every start (`video ready: … urmet_cam_0 = Front, urmet_cam_1 =
Garage`). An account with places of both kinds has the cameras of all of them. The Ipercom
cameras share one call, so one of them is on at a time (see below); every 2Voice place has a call
of its own, so its camera can be watched beside an Ipercom one or another 2Voice place's.

Audio plays after a **one-click unmute** (browser autoplay policy) - telephone quality (the intercom
call's own 8 kHz sound), enough to hear a visitor. go2rtc's own stream pages at
`http://<your-ha-host>:1984` also play every stream (handy for testing); its config/log/add-stream
pages are disabled (see below).

**Sound that starts on its own.** Where the browser or app does allow sound without a tap, the card
can still open muted: it watches whether it is on screen, that makes it try to play before the stream
has arrived, and it mutes itself when that first try is cancelled. Adding `intersection: 0` to the
card turns the watcher off, and the sound then starts by itself. Confirmed in the Home Assistant app
on an iPad, with **Audio** unticked under its Settings → Companion App → Debugging → WKWebView Media
Playback. The card then keeps streaming when it is scrolled out of view, so give it a view of its own.

**What is reachable on your LAN.** With video on, the API port (`1984`) answers on the host network
without a password (the WebRTC card cannot send one). go2rtc itself is not on it: its API answers
the add-on alone, and the port is the add-on's own, which passes on only what the card and go2rtc's
stream pages ask for, and only for the add-on's streams (`urmet_cam_<n>`). Through it nobody can
change, add or remove a stream, put a picture of their own into one or make go2rtc fetch anything;
the config editor, log, restart and exit endpoints are not there, and the only programs go2rtc is
allowed to run are the add-on's own stream script and, with `two_way_audio`, its microphone script.
Anyone on your LAN can still *watch* the cameras through that port, exactly as they could through
the card, so keep the add-on on a trusted network. The API port is not something to forward from the
internet. The RTSP port (`8554`) answers the host itself only: something that runs on the Home
Assistant host can take a camera at `rtsp://127.0.0.1:8554/urmet_cam_<n>`, nothing on another
machine can.
The **Open Web UI** page has a port of its own (`8098`), and that one answers Home Assistant
only: opened directly, it says so and shows nothing.
With `two_way_audio` on, a stream can also carry a microphone. The entrance panel hears it only
while that camera's microphone switch is on, and the switch is a Home Assistant entity that is off
except during a camera call in which someone turned it on. For as long as it is on, though, a
microphone on that camera's stream is passed on wherever on your LAN it comes from, which is why
the option is off by default.

**Audio works fully on desktop browsers.** On **mobile** (the HA companion app _and_ mobile
browsers), unmuting can freeze the feed and reload it back to muted - a known limitation of the
WebRTC card on mobile ([AlexxIT/WebRTC issues](https://github.com/AlexxIT/WebRTC/issues)), not the
add-on (the same stream unmutes fine on desktop). Video on mobile is reliable; audio on mobile isn't.

**Note on the picture:** each call starts with several seconds of black while the entrance camera
warms up, then the image appears - so give a freshly-opened camera ~10 s. At night the scene may
also simply be dark.

**One camera at a time (Ipercom).** An Ipercom system serves **one video call at a time**, so the
add-on shows one of its cameras at a time. Opening a camera takes about 5–6 s to the first picture
(the panel's INVITE plus its keyframe), and switching to the other camera about 6–7 s: the add-on
hangs up the current call, waits for the panel to confirm, and places the next one, the same
sequence the official app uses. Going **back** to a camera you left less than ~10 s ago is faster
(~2 s) because the call is still up and is reused. So:

- If you want **both** cameras, put them on **separate dashboard views/tabs** so only one streams
  at a time. Two always-visible cards aren't recommended - they would keep displacing each other,
  and only one can be live.

**When a camera cannot be shown (Ipercom).** The entrance's gateway answers the add-on's request
for a camera before the panel calls, and the add-on reads that answer the way the official app does.
When the gateway refuses (the camera is busy, the panel cannot be reached, …), the card shows
`error` and the reason as soon as the gateway has said so, for example
`… camera 0 is not available: the place refused the call: busy (result 4)`, and the add-on's log has
the same reason. When the gateway accepts and the panel then does not call within 25 s, or the
gateway does not answer within 15 s, the attempt ends the same way. The add-on does not ask a second
time by itself, and neither does the app: open the camera again. Only a card whose picture was
already running when its call ended reconnects on its own. The same line appears when the one camera
call is in use: `another camera was opened in its place a moment ago` (two cards displacing each
other) or `an announcement is playing on another camera`.

The stream carries the visitor's sound (**one-way audio**) by default. To talk back from the card,
turn on [two-way audio](#two-way-audio-experimental).
On 2Voice the station's sound stays off on a camera call, as in the official app, unless you turn on
`video_2voice_audio` (which makes "next camera" slower, see below) or talk.
You can also speak *to* the visitor with an announcement (see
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
tone. With video on, each 2Voice place gets a **"… next camera"** `button`: open the camera first,
then press it to move to the next panel. Like the app, the add-on sends the station's next-camera
tone (`3`) on the call you are watching, so the picture changes within a second or two. The station
only switches while the call's sound is off. When the sound is on (`video_2voice_audio`, or after an
announcement on the camera call), a press **calls the station again** instead: the picture holds for
a few seconds, and the station's relays click. While a panel is shown, the door/gate buttons open
*that* panel's door and gate (the tone goes on the camera call). A door/gate press with the camera
closed reaches the first panel, unless the bell is ringing (see [Doorbell](#doorbell-event-entity)),
and a new camera call always starts on the first panel. The station may cycle through empty positions
as well (a 1760/16U with two cameras cycles four: two cameras, then a frozen and a black picture), so
keep pressing to get back to the first panel. The button does nothing when no call is up (the log
says so)
([#20](https://github.com/a-blaho/ha-urmet-callme/issues/20)).

Like the app, each switch is followed by a **3 s pause** (the app hides its door slider and next arrow
meanwhile): a door/gate press or another "next camera" during it waits until the pause is over, then
goes out on the panel now shown. Presses and switches go out in the order you made them, one at a
time, so a door press made before a "next camera" opens the entrance that was shown when you pressed.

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
uses the door helper's own call as before. A camera opened while the door helper has a call up shows
that call when it carries a picture (a ring that was answered, a camera call, or a door call with
video, as a cloud-listed station's is); a call with sound only (a "… ready" pre-warm, or the short
keep-alive after an unlock) is ended for the camera's own call, once what uses it is done (an
announcement that plays, a press that waits for it), and "… ready" does nothing while the camera is
up - the call is already there. This mirrors the app's behaviour and is
confirmed on a cloud-listed 2Voice station: the gate opened and the video continued uninterrupted. If
a press during a preview does not open the door on yours, please open an issue with a
`log_level: debug` log (the `[station] sent DTMF …` line shows the tone going out).

**Experimental / what to check:** the call is _meant_ to be silent (it should open the door without
ringing your indoor monitor). If you test this, watch that your monitor stays quiet. Set
`log_level: debug` and the add-on log shows each step (`[station] …`) for troubleshooting.

### Two-way audio (experimental)

Set `two_way_audio: true` (together with `video: true`) to talk to the visitor from the camera card,
the way the official app's microphone does. It is new in 1.6.0 and so far **confirmed on one Ipercom
panel only; 2Voice is untested**. Please report how it behaves on yours, with the add-on log of one
conversation.

Two things are needed on the Home Assistant side, both browser rules rather than the add-on's:
**Home Assistant must be opened over HTTPS** (browsers and the companion app give a page the
microphone only then), and you have to allow the microphone when the browser asks.

Each camera gets a **"… microphone"** `switch` entity: the add-on's version of the app's microphone
button. (Options take effect when the add-on is restarted; with `two_way_audio` or `video` off, the
add-on removes these switches from Home Assistant at its next start, so none is left that does
nothing.) Give the card the microphone and put the switch next to it:

```yaml
type: custom:webrtc-camera
server: http://homeassistant.local:1984
url: urmet_cam_0
mode: webrtc
media: video,audio,microphone
```

```yaml
type: tile
entity: switch.front_door_microphone # the camera's "… microphone" switch
tap_action:
  action: toggle
```

**The microphone is off whenever a camera opens.** The switch belongs to the camera call you are
watching, as the button in the app does. Every call starts with it off, you switch it on to talk,
and it goes back to off by itself when the call ends: you closed the card, the panel ended the call,
or someone opened the other camera. It also goes off when a card is opened on a call that is still
up (the add-on keeps a call for 10 seconds after its last viewer left). Nothing is remembered from
one call to the next or across a restart, so nobody opens a camera and finds the microphone live.
For the same reason the switch takes "on" only while its camera is being viewed; pressed at any
other time it drops back to off.

While the switch is off the add-on holds your microphone back: the panel hears nothing, and a ring
the camera is showing is not answered. Turning it on does what is described below, and turning it
off again mutes you at once. Nothing in the card reconnects either way, so the picture and the sound
you hear carry on. Your browser shows its microphone as in use for as long as the card is open, also
while the switch is off: the sound then gets as far as the add-on and is dropped there. If you would
rather the browser kept its microphone to itself until you talk, give the card two streams, the
second one with the microphone (the mode label in the card's corner switches between them, see
[the card's README](https://github.com/AlexxIT/WebRTC#two-way-audio)); the card reconnects on each
switch, and the microphone switch still decides whether the panel hears you:

```yaml
type: custom:webrtc-camera
server: http://homeassistant.local:1984
streams:
  - url: urmet_cam_0 # watch and listen
    mode: webrtc
  - url: urmet_cam_0 # the same, with your microphone
    mode: webrtc
    media: video,audio,microphone
```

**Ipercom: the call's audio is open from the start.** With two-way audio on, the add-on answers a
camera's call with the audio already open and holds your microphone back until its switch is on.
Switching it on, off and on again then changes nothing on the call, so neither the picture nor the
sound you hear is interrupted. This is `two_way_audio_open_at_start`, on by default. What it costs:
the panel's speaker is on, playing silence, during every view of the camera (also from a card
without a microphone) instead of only once you talk.

The official Android app does it the other way round: it answers listen-only and opens the audio,
with a renegotiation of the call, when you press its microphone button. Set
`two_way_audio_open_at_start: false` for exactly that. On the panels measured so far, whose firmware
is built on a 2017 version of the SIP library, that renegotiation makes the panel stop and restart
all its streams: the sound is gone for about 1.4 s and the picture holds for about 2.4 s, at the
moment you start talking. That is the panel's doing and happens whoever asks; a panel on newer
firmware may not do it. A ringing doorbell is not affected either way: it is answered only when you
switch the microphone on. On 2Voice the audio is opened with a tone, not a renegotiation, and
`video_2voice_audio` opens it on every camera call.

What the add-on does when you switch the microphone on is what the app does:

- It makes sure **the call's audio is open**, the app's "open audio" button: the tone `4` on 2Voice;
  on Ipercom it is open already, from the answer (with `two_way_audio_open_at_start: false` it is
  opened now, by a renegotiation, as in the app). Your microphone then goes to the panel's speaker
  until you switch it off or the call ends. As in the app, the call's audio stays open until the
  call ends.
- **During a doorbell ring** the camera shows the ring without answering it. Switching the microphone
  on then **answers the doorbell call**, like the app's answer button, so your phones stop ringing.
- **Ipercom:** the panel switches its speaker on a few seconds after the audio opens (about 5 s on
  the panel tested for announcements). With the audio open from the start that has usually passed by
  the time you talk; right after opening a camera, wait a moment before you speak.
- **2Voice:** once the audio is open, "next camera" has to call the station again (see above).
- An announcement sent while you talk plays instead of your microphone until it is over.
- Your voice is not buffered: when sound piles up (while the audio is still opening, or on a slow
  connection) the add-on drops the oldest of it rather than let the visitor hear you late.
- One microphone per camera at a time. Talking rides the camera view and never places a call of its
  own, so it ends when the camera call ends, for example when someone opens the other camera on
  Ipercom; the switch is then off again, and the next call starts silent.

While you talk, your device plays the visitor's sound next to its open microphone. Browsers cancel
that echo fairly well; if the visitor hears themself, use headphones.

**Home Assistant's own "Two-way audio" (Labs, 2026.11)** does not apply here: its talk button appears
only on a camera *entity* whose integration declares the feature, and this add-on's cameras are go2rtc
streams, not entities. The WebRTC Camera card is the way to talk.

In the log, a conversation shows as
`[video]`/`[2voice] microphone switch of …: on, until this call ends` (2Voice:
`on, until this view ends`; `off` when you switch it off, `off again, …` when the call took it along
or a card was opened anew, and `stays off` when it was pressed with no camera on view),
`microphone on …: through to the panel` or `opening the call's audio`, the helper's
`[recv]`/`[station] microphone: …` lines (the open-audio step, or the ring it answered), and
`[atap] microphone: audio arriving …`, a level line every 10 s, and a closing `session over`
summary: how much audio arrived, its peak level, and how much was dropped as backlog. A peak near 0%
means the browser sent silence (a muted or wrong microphone); no `audio arriving` line at all means
the browser sent nothing (no HTTPS, or the microphone was not allowed). The `format check` line
after the summary says whether the browser sent the audio format the add-on asked for; a
`FORMAT MISMATCH` there means distorted sound at the panel and is worth reporting.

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
  pre-recorded chime or message. The add-on fetches the whole file before it plays (up to 32 MB,
  within 20 seconds, following up to 5 redirects), so a stream that never ends (a radio station)
  is not played. The server of an `https://` one must have a certificate a browser would accept
  for its name: one that does not (a self-signed one, say) is refused, and the log says why. An
  address on the Home Assistant host itself (`localhost`, `127.0.0.1`), on Home Assistant's
  internal network (Home Assistant itself excepted) or a link-local one is refused, also when a
  redirect leads there. Addresses on your own network work: for a file in Home Assistant's `www`
  folder, use the host's address on your network, e.g. `http://192.168.1.10:8123/local/chime.mp3`.

**One at a time.** An announcement sent while another one plays, or waits to, waits its turn:
announcements to the same 2Voice place, or to any camera of your Ipercom system (they share the one
camera call), play one after another, each to its end, in the order they were sent. Each one's
audio is fetched (or its text spoken) when its turn comes, before the intercom is called for it, so
one whose audio cannot be had (an address that is gone) calls nobody: it does not answer a visitor
who is ringing, nor take a camera from whoever watches it. One that fails lets the next one go: at
once when its audio cannot be had, and as soon as its call is known not to come, which a 2Voice
station does not say: there the next one waits up to 50 s. Up to five can wait; one sent while five
are waiting is dropped, and the log says so (`dropped, 5 announcements are waiting their turn
already`).

**On 2Voice:** when nobody is watching the camera, the add-on places the same silent call the door
button uses, sends the station the "open audio" tone (`4`, as the app does before you talk;
`announce_open_audio`), plays the clip into the call, and then holds the call for
`door_open_2voice_keepalive` seconds, so a door press right after is instant. While the camera is
being viewed the clip goes out on the camera call instead, after the same "open audio" tone (from then
on, "next camera" on that call has to call the station again). A camera opened while a clip plays
shows that call when it carries a picture, and otherwise comes up once the clip is over. Clips are
cut at `announce_max_seconds`.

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

Confirmed on a cloud-listed 2Voice station ([issue
#19](https://github.com/a-blaho/ha-urmet-callme/issues/19)); the camera during a ring is new and not
yet confirmed. Please report how it behaves on yours there, with the add-on log of one announcement
- every step is logged at the default `info` level (see [Logging](#logging)).

**On Ipercom** ([issue #24](https://github.com/a-blaho/ha-urmet-callme/issues/24)) an announcement
plays on that panel's **camera call**, so it needs `video: true`; the entity is named after the
camera. If the camera is not being viewed, the add-on calls it for the clip (exactly as opening the
camera does). It then opens the call's audio the way the official app's "open audio" button does
(the call is renegotiated with two-way audio), waits `announce_ipercom_delay` seconds (default 5:
the panel switches its speaker on only a few seconds after the audio opens, and anything played
before that is lost), plays the clip, and hangs up about 10 s after the clip ends if nobody is
watching. So an Ipercom announcement is heard about 8-10 s after it is sent. If the start of your
messages is cut off, raise the delay; if your panel speaks sooner, lower it. If you are watching
that camera, the clip goes out on the call you are watching. If you are watching *another* camera,
that view is switched to the announcing panel (there is one camera call at a time), and other
cameras cannot be opened until the clip has played (with several in line, until the last one has).
`announce_open_audio` does not apply to Ipercom. **During a doorbell ring** a panel ignores camera
calls, so an announcement to the ringing panel **answers the ring call** and plays on it instead, so
an automation can reply to a visitor right away. Answering takes the call, so the CallMe app on your
phones stops ringing, just as when someone answers it. An announcement to another panel does not
disturb the ring, and none of its clip reaches the ringing panel.

**The camera during a ring** shows the ring call itself, the way the official app's "view camera"
button on its incoming-call screen does: the panel streams the picture while the call keeps ringing,
so your phones keep ringing too, and an automation can take a snapshot on the doorbell event without
a separate call. Like any camera call it starts black: the picture appeared about 10 s after the
camera was opened on a tested panel, so a snapshot automation should keep the stream open and wait
that long (a ring lasted about 30 s there). An announcement then answers that same call. When the
ring ends, the stream stops; opening the camera again places a normal camera call.

## Options

The Configuration page shows the everyday options. The rest are optional, with sensible defaults; turn
on **Show unused optional configuration options** to set one.

Options take effect when the add-on is restarted. An entity that belongs to an option exists only
while the option is on: the doorbell events and their "… ringing" sensors (`doorbell`), the "… hang up" and "… next camera" buttons
and the Ipercom cameras' "… announce" entities (`video`), the "… microphone" switches
(`two_way_audio` with `video`). With the option off the add-on removes them from Home Assistant at
its next start, so none is left that does nothing, and publishes them again when it is back on
(as new entities: a name or area you gave one in Home Assistant is not kept).

| Option                                         | Notes                                                                                                                                          |
| ---------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------- |
| `email`, `password`                            | Your Urmet CallMe app login                                                                                                                    |
| `doorbell`                                     | Expose a doorbell `event` entity and a "… ringing" `binary_sensor` per panel (default `true`; requires monitor set to "remote"). `false` removes the entities |
| `video`                                        | Stream entrance cameras via embedded liblinphone + go2rtc (default `false`)                                                                    |
| `video_2voice_audio`                           | 2Voice: open the station's sound on every camera call, for the entrance sound; "next camera" then re-dials (default `false`)                   |
| `two_way_audio`                                | With `video`: talk to the visitor from a camera card with a microphone, while the camera's "… microphone" switch is on; it is off at the start of every call (default `false`) |
| `two_way_audio_open_at_start`                  | Ipercom, with `two_way_audio`: answer camera calls with the audio open, so the microphone switch only mutes and unmutes and nothing pauses; `false` = listen-only until the microphone is switched on, as in the Android app (default `true`) |
| `go2rtc_api_port` / `go2rtc_rtsp_port` / `go2rtc_webrtc_port` | With `video`: the ports of the add-on's go2rtc (defaults `1984`, `8554`, `8555`). The card connects to the API port; RTSP answers the host itself only. Change them when another go2rtc already uses them (see *Video*) |
| `door_open_2voice_keepalive`                   | 2Voice: seconds to keep the call open after an unlock so a follow-up (e.g. door → gate) is instant (default `4`; `0` = a fresh call per press) |
| `door_open_2voice_prewarm_hold`                | 2Voice: seconds a **"… ready"** (pre-warm) button press keeps the call open, so a following door/gate press is instant (default `15`)          |
| `door_open_2voice_tone_after_audio`            | 2Voice: milliseconds after the station's first audio on a new or answered call before its first door/gate tone; the station connects the panel then, and a tone sent earlier is lost (default `500`) |
| `door_open_2voice_tone_max_wait`               | 2Voice: milliseconds after the call is connected that the first door/gate tone goes out at the latest, even with no station audio heard (default `3000`; `0` = at once, as before 1.6.2) |
| `announce_tts_engine`                          | Announcements: TTS entity for spoken messages, e.g. `tts.piper` (default: the first one Home Assistant has)                                    |
| `announce_tts_language`                        | Announcements: language code for spoken messages (default: the engine's)                                                                       |
| `announce_open_audio`                          | 2Voice announcements: send the "open audio" tone (`4`) before the clip, as the app does (default `true`)                                       |
| `announce_max_seconds`                         | Announcements: cut clips at this length (default `30`, max `120`)                                                                              |
| `announce_ipercom_delay`                       | Ipercom announcements: seconds of silence before the clip, while the panel's speaker switches on (default `5`, `0`-`15`)                      |
| `mqtt_url` / `mqtt_username` / `mqtt_password` | Optional; omit to use the HA MQTT service automatically. An address names its scheme (`mqtt://host:1883`, `mqtts://host:8883`): one that does not is named in the log, and the HA MQTT service is used. A login written in the address (`mqtt://user:password@host:1883`) goes before `mqtt_username` / `mqtt_password`, which are the simpler place for it |
| `log_level`                                    | `debug` / `info` (default) / `warn` / `error`                                                                                                  |

## Logging

Everything is logged to the add-on log, timestamped and tagged by component (`[main]`, `[cloud]`,
`[sip]`, `[ipercom]`, `[mqtt]`, `[video]`, `[2voice]`, `[announce]` and a few more); the media
helpers' lines are tagged `[recv]` (the Ipercom cameras), `[station]` (a 2Voice station) and `[tap]`,
`[atap]`, `[pub]` (the picture, the sound and the stream on their way to go2rtc):

- `info` (default): login, SIP registration, gateway resolution (with the gateway's software
  version), discovered entrances and activations, every open and every activation (which one +
  result), MQTT connect, reconnects, inbound calls.
- `debug`: full SIP request/response trace, cloud HTTP calls, message bodies - useful for
  diagnosing. Inbound calls (if the panel ever forwards to this account) log a
  `[sip] INBOUND CALL: …` line. With video on, the media helper also logs liblinphone's warnings,
  the panel's sound on its way to the viewer once a second (`[atap] audio ~1s: …`: its level, and
  how much of it went out and how much was dropped because go2rtc was not reading) and the audio
  RTP/RTCP counters every 5 s (`[recv] audio rtp: …`); every camera call logs its negotiated
  directions and ends with an audio packet total, so a silent camera can be told apart as "the panel
  sent no audio" versus "audio arrived but was not decoded". liblinphone's full SIP/media trace is
  not part of `debug` (at a hundred lines a second it pushes everything else out of the log); a
  developer build gets it with `RECV_TRACE=1` / `STATION_TRACE=1` in the container's environment.

The camera's way to the viewer is logged at `info` by the media helper:

- `[pub] camera stream open to go2rtc …` when a viewer's stream starts, and `[pub] camera stream
  closed: …` when it ends, with who ended it (go2rtc, when its last viewer left, or the call) and how
  much was sent.
- `[tap] RTP #0 …` to `#11`: how the call's video begins (parameter sets, keyframes, frames).
- `[tap] the panel sent no video for … ms`: the panel paused its picture for a second or more. A panel
  on older firmware does, for about 2.4 s, whenever the audio of a call that is already up is opened:
  for an announcement on a camera being watched, or for the microphone with
  `two_way_audio_open_at_start: false`. The sound is a stream of its own on the way to you.
- `[tap] video packets were lost …`: the picture is held until the panel's next keyframe, which the
  add-on asks for.
- With `debug`, a line per second each for the video (`[tap] video ~1s: … pictures … longest gap …`)
  and the sound (`[atap] audio ~1s: … relayed=…`).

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

**Before you post a log.** The log never has your Urmet login address, a password or a request's
token. The address is replaced by `<login>` wherever it would stand (the camera account the add-on
creates for itself has it in its name, and that name is left out whole). Nor does it have an address on
the internet or a phone's push token: at `debug`, Urmet's replies name the public address they see
the add-on at and list the phones signed in to your account, each with its own address and the
token that wakes it, and those are replaced by `<public address>` and `<push token>`. What the log
does have is what describes your installation: the names of your entrances and cameras, the ids
of your places and addresses on your own network. The names of the intercom's SIP accounts are what
it takes to call them, so they are replaced too, by `<channel account>`, `<OUT account>` (a 2Voice
station's MAC address, however it is written), `<instance account>`, `<camera account>` and, for an
Ipercom place, `<gateway account>` (where its requests go); a second place's read
`<channel account 2>`, and so on. Read the log over before you post it.

## How it works

Pure Node SIP-over-TLS over one persistent connection: REGISTER → `get_gateway_sip_address_req`
(dynamic gateway) → `configuration_read/residentDoors` (entrances) → `open_door_req`. Door-open
needs no media. The connection is reused for all requests (Flexisip only trusts requests on the
registered connection).

Video (when enabled) reuses that control plane to place camera calls (`call_device_req`, routed to a
single shared dedicated account via the split-account trick - one video call at a time) but hands
the actual media to an embedded **liblinphone** receiver - the only stack that makes the panel's
relay stream. Like the official app, which plays the panel's picture and sound as two separate
streams, the receiver relays them to **go2rtc** as two separate streams with their own timing: the
video exactly as the panel sent it, the sound as Opus. Nothing combines or re-encodes them on the
way, so a pause in one never holds up the other.
