# ha-urmet-callme — developer notes

Unofficial Home Assistant **add-on** (`urmet_callme/`, the whole product) that drives an Urmet CallMe
intercom: door/gate unlock, doorbell events and, opt-in, the entrance cameras. It re-implements the
official app's cloud + SIP client (pure TypeScript) and embeds liblinphone for anything that needs
media (two small C helpers). Not affiliated with Urmet.

## Layout

```
urmet_callme/
  src/            TypeScript control plane (node:test unit tests live beside the modules)
  video-recv/     recv.c (Ipercom camera receiver), station.c (2Voice station helper: door, camera,
                  ring, announcements, microphone on the one call), lpcommon.h / h264tap.h /
                  talkout.h shared; campub.h (the camera publisher), h264rtp.h, and the two
                  cores, recvcore.h and stationcore.h (what each helper does with its call), are
                  plain C
  stream.sh       go2rtc exec target: hands go2rtc's address for the stream to the control plane
                  (which asks for the call) and waits for what becomes of it: it stays while the
                  call is up, or says why there is none and exits; no media passes through it
  talk.sh         go2rtc backchannel target (two-way audio): asks for open audio, then copies the
                  viewer's microphone (G.711 A-law) into the helper's microphone FIFO
  config.yaml     add-on manifest; version must match package.json and have a CHANGELOG section
  Dockerfile      Ubuntu 24.04 + node 22 + liblinphone + libopus + go2rtc + ffmpeg (announcement
                  clips only), single stage on purpose
  DOCS.md         user documentation (what the add-on exposes and why)
  nodesource.asc  NodeSource's signing key: the image's Node comes from their repository, checked
                  against it (no setup script)
  deploy-local.sh push a working tree to a Home Assistant box as a local add-on
.github/workflows CI (typecheck, tests, build, compile the helpers, version/changelog, shellcheck, and
                  a build of the image on both architectures that is not pushed); the release
                  (images, then the v<version> tag and the GitHub release) follows by itself once
                  CI has passed on main with a version in config.yaml that has no tag yet
reverse-engineering/  GIT-IGNORED: the official apps, their jadx output and the protocol notes
                  derived from them (Urmet's IP; see its README.md). Never commit, never copy from it.
```

## Modules (`urmet_callme/src`)

| Module | Role |
|---|---|
| `index.ts` | composition root: wiring, the broker first (Home Assistant's, asked for until the Supervisor has one), the two ends of a run (a stop request; a login refused at a reconnect), both through one ordered stop of what is running; the places' activations last, once everything else is up, and then the Ipercom places the start went on without, asked again (`lateEntrances`) |
| `config.ts` | the options, typed, each checked against the schema's bounds whichever source it came from (the Supervisor's file; the environment outside Home Assistant): a value that does not pass is replaced by its default and named in the log (`readOptions`), never shown when it is a login, a password or the broker's address; the broker the options name, as the MQTT client is handed it: the parts of its address, and the login beside them (`optionsBroker`; MQTT.js parses no address of ours: its parser threw on a `%` in a password and misread WebSocket addresses that pass the check, and either ended the add-on at every start) |
| `supervisor.ts` | the Supervisor as the add-on reaches it: its socket wherever it offers one, the token only where it does not (`supervisorApi`, `apiRequest`), Home Assistant's API behind it (`homeAssistantApi`, for announcements), and Home Assistant's broker, or the Supervisor's own words for why there is none (`brokerOf`) |
| `cameras.ts` | the cameras of both families: which come up and in which order (`startCameras`), and the entities that exist only with cameras (`publishCameraEntities`: announce, hang up, microphone, next camera) |
| `startup.ts`, `maintenance.ts`, `ingress.ts` | the first connect, tried until it works or the login is refused (`firstConnect`), which needs one Ipercom place's list of entrances, an empty one included, or none at all with a 2Voice place (`ipercomEntrances`: a place that does not answer is started without its entrances, and asked for them again once the add-on runs, with growing pauses up to ten minutes, until it answers: `lateEntrances`, which then hands over its entrances, and its activations where the start could not tell yet; never its cameras, whose order is people's dashboards), the 2Voice entrances that are opened by message (`twoVoiceEntrances`) and the places' activations (`placeActivations`), neither of which can fail the start; the 25 s maintenance tick, one pass at a time, ended by a refused login (`keepMaintained`); the ingress panel, served to Home Assistant's proxy only: go2rtc's UI, and one sentence (`notice`) while the add-on is not working |
| `cloud.ts` | Urmet cloud HTTP: login (and, when it fails, the cloud's reason: `LoginRefusedError`), `sipdata`, `get_my_devices`, unique account creation |
| `urmetCrypto.ts`, `token.ts`, `query.ts` | the `sipdata` cipher, the MESSAGE token, the MESSAGE body |
| `sipClient.ts` | one TLS socket per account: REGISTER, out-of-dialog MESSAGE (a request is done at its delivery and its reply read when it comes, `sendRequest`; a reply that reached another account is matched like one that came here, `acceptReply`; a body that is no JSON object, or a field that is not text, is nobody's: anyone can send an account a MESSAGE, and a throw in the socket's handler ends the add-on), inbound INVITE ring-only; a challenge is answered with the algorithm it names (`answerChallenge`); a message is read within bounds (`MAX_HEAD`, `MAX_BODY`, a Content-Length of digits only: past them the connection is dropped and the next pass makes a new one), header names in their short form as the full ones, and `_start`/`_raw` are set after a sender's headers |
| `callme.ts` | the session: cloud login, instance SIP account, places (updated in place on reconnect), SIP registration and its maintenance pass (`maintain`); thin by-place-id delegates to the three below |
| `place.ts`, `ipercom.ts`, `doorbell.ts`, `stationDiscovery.ts` | the place model and `familyOf`, and what a place's own software version lets it be asked by message, as in the app (`offersActivations`, `twoVoiceDoorRequests`); the Ipercom gateway MESSAGE protocol (resolve, doors, activations, devices, open, activate, call/cancel and the place's answer to those, `placeAnswer`, which never throws: it is read where nothing waits for a rejection), whose door and activation requests also serve 1760 2Voice stations on new firmware (sent to the OUT account); per-place doorbell listeners; the phase-B place the cloud does not list (introduction, census, ring) |
| `twoVoiceStation.ts` | 2Voice: one persistent `station` helper per place; door/gate/ready/announce and, with video, the camera on its single call |
| `video.ts` | Ipercom camera service: shared account B, `recv`, one slot (`holder`) and one explicit call state (`requested` / `answered` / `live`); what a viewer asks (`view`), what the place answers (`readAnswer`), what recv reports (`onRecvLine`) |
| `cameraPipeline.ts`, `go2rtc.ts`, `go2rtcGate.ts`, `helperProtocol.ts` | what a camera is to the rest of the add-on, whichever family serves it (`Camera`, `CameraService`: `video.ts` and `twoVoiceStation.ts` are both behind it); the one go2rtc and the one control endpoint for all of them (`CameraPipeline`, `controlHandler`), the check of the address a camera is published to, the FIFOs of announcements and the microphone, what a camera service does to the system (`HelperProcs`), the hardened go2rtc config (and, with `two_way_audio`, its backchannel source per stream), the helper stdin/stdout alphabet of both helpers; the API port, which is the add-on's filter in front of go2rtc's API, itself on a unix socket only (`refusal`; what a WebSocket's client sends: `ClientFrames`; `startGate`) |
| `announce.ts` | announcements (TTS or URL → talk FIFO), one at a time per helper, in the order they were asked for (`queueUp`); every clip is fetched here (an audio URL by `fetchAudio`, which refuses the host's own and Home Assistant's internal addresses at every hop) and piped to ffmpeg |
| `mqtt.ts`, `micSwitch.ts` | MQTT discovery entities and command routing (`publishEntity`; a command is a message sent now, never one the broker kept), and whether anything can be started at a place right now (`reportPlaces`); what a viewer's microphone gets on an Ipercom call (the per-camera microphone switches themselves are held by the services, see the rule below) |
| `util.ts`, `proc.ts`, `logger.ts`, `station.ts` | pure helpers (what went wrong, in words: `reasonOf`), child-process helpers (a media helper's start: `spawnHelper`, which catches its stdin's errors: a command written as a helper ends would otherwise end the add-on; a start that threw, and whether another can go better: `startFailure`; what a child is given: `childEnv`; its output: `relayToLog`), logging, learned stations |

## Rules that are not obvious from the code

- **Mimic the official app.** Before designing any call/DTMF/media behaviour, read the call site and
  the UI gating in the decompiled Uin (CallMe Five) app and copy it:
  `reverse-engineering/PROTOCOL-UIN.md` is the item-by-item comparison,
  `reverse-engineering/callme/callme-five-2.3.0/sources/com/urmet/` the source. The 4.5.4 app there
  is the legacy client; use it only for phase-B behaviour. 2.4.0 is there too, but its class names
  are minified away: 2.3.0 stays the one to read (the command names, the model codes and the
  firmware thresholds are the same in both). That goes for safeguards too: what the intercom and the
  cloud send is taken as the app takes it, and a check the app does not make (who may call, which
  message counts, which panel a camera call may come from) is not added on our own. Two of the
  2026-12 security pass (an introduction taken only while one is awaited, a 2Voice ring held only
  from the station's account) were reverted for that. The departures that stand are deliberate, each
  measured or proven on hardware and explained where it is made: an Ipercom camera call answered
  with its audio open and tones in the call's sound only (both below); a 2Voice "next camera" on a
  call whose audio is open places the call again (`st_redial` in `stationcore.h`: the station
  ignores a `3` after the `4`, where Uin keeps sending `3`); and a 2Voice call carries the legacy
  app's headers (`op_place` in `station.c`: `auto_insertion: true` on a door call, `mac` for a
  phase-B station), which a 1760/16 answers, where Uin calls the device the place lists
  (`get_available_devices_req`; the OUT account where it names no address) with a JSON `Subject` and
  `mac` on every 2Voice call. Uin's form waits for a station to try it on.
- **Wire identities are pinned.** `stableUuid` seeds (`urmet-callme:`, `urmet-opendoor:`, `urmet-recv:`)
  are the registrar bindings of the running processes; changing one makes a restart add a binding
  instead of replacing it. The tests pin them.
- **One call per 2Voice station.** The camera call *is* the door call, so one `station` process per
  place owns it and serves door, camera, ring and announcements on it; never spawn a second
  liblinphone process against a 2Voice station.
- **What a 2Voice call does is decided in `stationcore.h`, and only there.** Which call to place,
  which tone to send and when is a state machine that knows no liblinphone, no clock and no file;
  `station.c` is the rest: it queues what liblinphone reports (a report can come from inside what
  the core has just asked for; none is dropped: liblinphone holds at most ten calls and turns away
  the rest itself, a ring dropped was left ringing out of the core's sight, and a lost end left the
  core holding a call or a ring that was gone) and turns the core's ops into liblinphone calls.
  Nobody who works
  on this add-on owns a station, so `test/stationcore_test.c` and `test/station_check.mjs` are all
  the testing this logic gets: a change to it goes into the core, with a test. What the core
  holds: presses and camera switches go out in the order they were asked for (a press opens the
  entrance the station shows), one tone at a time (the media library takes 100 ms to send a tone
  and drops one that comes meanwhile, while liblinphone reports it sent); what waits for a call
  gets that call or is told that it failed, and nothing is left over for a later call, where a
  press would open a door long after it was made; nor does a press wait for its turn for longer
  than `press_wait_ms` (30 s, behind a row of camera switches): it is then given up and said to have
  failed, before the control plane stops waiting for it (45 s), by whatever finds it first
  (`st_send_due` gives up before it sends: a command, which comes in the round before the tick,
  found such a press at the head and sent it). The control plane takes the answers
  of a kind in the order of its commands and sends at most `STATION_QUEUE` presses and switches,
  counting those it no longer waits for: the helper answers them in their turn, and one that found
  the queue full was answered ahead of them. A call that is due again is not placed into a
  ring, and the camera or a pre-warm never answers one. An answered ring is the visitor's call: like
  a camera call it is kept while its picture may still come (its keyframe window, anew at its media
  and for a viewer who comes back), where a camera call placed for the viewer's next try would not
  be theirs; a viewer who comes back while a call with a picture is up gets that call's picture,
  whatever ring is held beside it. The `4` that opens the entrance's sound counts only once the
  call took it (one that was refused is tried again on that call, `audio_retry_ms`), and an
  announcement's call that sends no digit (`announce_open_audio` off) does not stand in for the
  `4` the camera or the microphone needs; switching the microphone on is a use of the call, and with only a held ring it answers
  the ring and does nothing else (no call is placed for it); an `M` that finds nothing to talk on
  lets nothing through. The viewer's voice is held back from
  the helper's start until an `M`: a helper started again is told nothing of the switch, which
  reads off by then, and its first call with sound (a press that answers a ring) would otherwise
  carry a microphone that was already on its way. It is held back again when a call ends (unless
  the call is placed again for a camera switch, where the view goes on, and again when that call
  is given up, a ring having come meanwhile): the control plane's `Q` comes later, after the
  camera's end has reached it. The core looks at the media threads' state
  itself, at every command and every tick (`ops->look`): handed a copy once a round, it took the
  keyframe of the call before for the first of a call whose media had just come up.
- **A 2Voice station is learned as the legacy app learns it.** For an account whose devices the
  cloud does not list, `stationDiscovery.ts` learns the station (the OUT account) from the devices
  themselves: an introduction names it whenever it comes, asked for or not, as 4.5.4 takes every
  `introduction_resp` (`UCFMessageManager`). The app learns no station from a ring; here a ring
  names one only while none is known and only a caller whose account is a MAC, and the census (the
  account's REGISTER bindings, `deviceCandidates`) leaves out the add-on's own helper's binding
  (`stationHelperUuid`), which the app, having no helper, never sees. The app hands the name on
  inside its own process; the add-on hands it to the helper as an argument, and Node throws at the
  start for one with a NUL in it or of 128 KiB: that ended the add-on, and at every start, the
  station being kept. Such a name is taken all the same, as the app takes it, and the helper is not
  started with it: the next station learned starts it (`startFailure` in `proc.ts`).
- **What the camera helper does with a panel's call is decided in `recvcore.h`, and only there.**
  The same split as for 2Voice: the call, the held ring, an announcement, the viewer's microphone
  and who is watching are a state machine that knows no liblinphone, no clock and no file;
  `recv.c` queues what liblinphone reports (a message is dropped once 32 reports wait; a ring, a
  call, and what is said of the call in hand or the held ring, its media and its end, never are:
  liblinphone holds at most ten calls and turns away the rest itself, and a ring or a call dropped
  was left ringing out of the core's sight) and turns the core's ops into liblinphone calls. A
  change to what the helper does goes into the core, with a test (`test/recvcore_test.c`); a
  change to how it does it is held by `test/recv_check.mjs`, which also runs the helper the way
  the add-on does with two-way audio (answered with its audio open, the microphone's sound checked
  at the panel's end). What the core holds: one call at a time (a second is declined: answering
  it would put the first on hold at the panel, for minutes), and a call answered whose media has
  not started in `setup_ms` (20 s) is ended, like the 2Voice helper's (`CALL hangup its media did
  not start`): the control plane reuses a call in hand, and would wait on it again; the microphone is held back at the
  start of every call, whatever the call before left, and at its end; nothing of one call is left
  for the next (an announcement, a microphone's wish, a keyframe still to be asked for, the time
  nobody watched); no keyframe is asked for while the call's audio is being opened (the request
  would keep the re-INVITE out); a ring on view and a camera call to another panel run side by
  side, and the viewer gets the one they came to. In `recv.c`'s loop the commands are read before
  the round's reports are handed over: the control plane names the viewer and then asks for the
  call, and a call that comes in the same round must find the name. Only the call takes the
  sound: the clip's FIFO and the microphone's are one each for the process, and a FIFO's reader
  takes whatever is written into it, so a ring on view read part of a clip, or of the viewer's
  voice, meant for the call beside it, and the end of a clip it took ended the announcement. Every
  call of recv's captures silence from the quiet card (`lpcommon.h`), which opens neither FIFO,
  and `recv.c` gives the call it answers the card that reads them (`lp_give_sound`, before the
  answer: liblinphone keeps it with the call, through the re-INVITE that opens its audio and the
  answer of a ring that was on view). `recv_check.mjs` holds it: a ring on view reads neither FIFO
  until it is answered, and hears none of the clip of a camera call beside it. The 2Voice helper,
  one call at a time, keeps the card that reads them as its default.
- **Tones go out in the call's sound, and only there.** liblinphone 5.2.0 ignores the tone mode
  that is set before the core is started, so every release has sent its tones as RFC 2833 events
  in the audio stream and never as SIP INFO, whatever the code said. The official apps send both
  (Uin) or INFO alone (the legacy app); stations have been seen to act on what the add-on sends.
  `lp_create_core` now sets that mode after the start, where it takes, and `station_check.mjs`
  holds it (a tone in the sound, none as a request). Do not change it to the apps' way without a
  station to try it on: it changes what a station gets for every door press.
  One owner has tried both ways at once (1760/16, fw 1.6.0-4): it acted on each, and the door
  opened twice.
- **A 2Voice call's first door or gate tone waits for the station's sound.** The station connects
  the entrance panel some time after the call's media is up, and a tone sent before that is lost,
  while liblinphone reports it sent and the press reads as done. Up to 1.6.1 the tone went out at
  the media: on that 1760/16 one at +0.05 s opened nothing and one at +3 s opened. The app never
  meets this: its door slider comes only once the call is answered, so its tone is seconds later.
  So the core holds the first `1` or `2` of every call it places or answers until `tone_after_audio_ms`
  (500) after the station's first audio packet (`audio_recv`, 1-2 s into the call there), and
  `first_tone_ms` (3 s) after the media at the latest, for a station that sends no sound
  (`door_tone_from_ms` in `stationcore.h`; the options `door_open_2voice_tone_after_audio` and
  `door_open_2voice_tone_max_wait`). It holds back those two only, never the `3` or the `4`, and
  not a press on a call that has been up for longer. Do not take the wait out to make a press
  faster: `first_tone_waits` in `stationcore_test.c` holds it, but no stand-in shows a door that
  stays shut. The way to an instant press is a call already up (keep-alive, "… ready").
- **The library makes no sound of its own.** liblinphone is a phone: it rings for a call that comes
  in (a file, decoded for as long as the call rings), plays a busy tone for one that is refused
  and two beeps at a call's end, all of it on the playback device, which in the helpers is the tap
  on the way to the camera's viewer. A 2Voice viewer is connected before the station's call and
  stays while one is placed again, and got those tones (measured against the stand-in; 1.6.0 and
  before). `lp_create_core` switches the ring, the ringback and the tone indications off, after
  the start, where settings take (see the tone mode above); `station_check.mjs` holds that a
  viewer gets no sound while no call's media is up. A new liblinphone gets that check run before
  anything else.
- **A stream's number is in people's dashboards.** A card names its camera `urmet_cam_<i>`, and
  `i` is the camera's place in the list `startCameras` (`cameras.ts`) hands the pipeline: the
  Ipercom service's cameras first (the panels of each place in the order the place lists them),
  then one per 2Voice place. Keep that order, and add a new kind of camera at the end: an account
  with both families got its 2Voice cameras in 1.6.1, behind the Ipercom ones it already had
  cards for.
- **A call's media has ports of its own.** Left to itself liblinphone takes every call's sound on
  port 7078 and its picture on 9078. The add-on runs a helper for the Ipercom cameras and one per
  2Voice place, all on the host's network, and two of them with a call each at the same time bound
  the same two ports (the library opens them shared): measured against two stand-in panels, the
  two viewers got each other's camera, or one of them nothing. `lp_create_core` asks for ports
  picked at random, as the app does (`CallMeSdk.makeLinphoneCoreConfiguration`), after the start,
  where settings take; `recv_check.mjs` holds it with two helpers and a call each at once. Never
  pin a media port: nothing outside the helper needs to know it (the call's answer names it).
- **Entity ids are retained MQTT state.** `publishEntity` uids (`urmet_<place>_<door>_<kind>`, …) must
  stay stable across releases; `clearStaleDiscovery` purges ids older builds used. An entity whose
  option is off (`OPTIONAL_KINDS` in `mqtt.ts`) is not published, and is taken out by asking the
  broker what it holds (`removeRuledOut`), and only when the options rule it out: never because a
  feature failed to start, which would cost the user's customisations of an entity that comes back
  at the next start. A new entity that depends on an option gets a kind there, with an id ending no
  other entity of its component shares (the tests check that no run removes what it published). The
  other way round, nothing the broker keeps is a command: a press published with the retain flag
  is handed over at every subscribe, so the bridge would press it again at every start and every
  reconnect (a door opened with nobody there). Only a message sent now reaches a handler, and not
  an empty one, which is how a kept message is cleared.
- **A place that only receives calls is left alone.** The cloud's `flags` bit 0 (`isPowerDown`,
  `Place.receivesOnly`) marks an intercom without a power supply of its own. The app gives such a
  place no capability to call (`PlaceData.mapInteractionAvailability`, `CapabilitiesUtils`,
  `CallsService.autoInsertion`) and shows it as uncontactable, so no call is ever started to one: a
  2Voice helper is told at its start and its core places none (`receives_only` in `stationcore.h`,
  the one place a call is placed from), and the Ipercom camera service asks for none (`placeCall` in
  `video.ts`). Every entity that takes commands lists its place's availability beside the add-on's
  (`publishEntity` and `placeTopic` in `mqtt.ts`), and that is "offline" for such a place except
  while its 2Voice helper holds a ring (`reachable`): the ring the station makes itself is the one
  call it can be had on, as on the app's screen for a call that comes in. It is "offline" too for a
  place a reconnect no longer finds in the cloud's list, whose entities stay (see the rule above)
  and come back when the place is listed again. The lists (entrances,
  cameras) are still read at the start, so that the entities exist and are back when the cloud says
  otherwise, but the start does not depend on such a place's answer (`ipercomEntrances`: it gets
  the usual 15 s, and without one the place has no entrances and the start goes on; it is not asked
  again later, `lateEntrances`, and on Ipercom it then has no doorbell either: the doorbells are
  its entrances'); the flag
  itself is read again only at a reconnect. Activations are the exception, as
  in the app, whose capability for them comes only with a lookup it never makes at such a place
  (`BrokerInfoRefresher.perform`): `offersActivations` is false there, so none are asked for, and
  a press of one published before the flag came is not sent, ring or not (`IpercomGateway.activate`
  checks the capability at every press, as `CompositeActivationService.trigger` does). A new
  entity that takes commands gets all this by going through `publishEntity`: never give one an
  `availability_topic` of its own (Home Assistant takes that or the list, not both). Nobody here
  has such an installation; `stationcore_test.c`, `station_check.mjs` and the unit tests are what
  holds it.
- **A request is never repeated on a doubt.** `IpercomGateway.toPlace` is the app's message broker
  rule (`AutoRenewableBroker`): a request goes out again only when it was not delivered to an
  Ipercom place's gateway AND a fresh lookup names a different gateway. A reply that does not come
  (the request was delivered) or a refusal fails the press. Do not add a retry around a door open
  or an activation: it can open the door twice, or late, or switch something twice.
- **Only a refused login stops the add-on.** The first connect is tried again for as long as it
  takes (`firstConnect`, `startup.ts`), and so is a lost connection, at every maintenance pass
  (`keepMaintained`, `maintenance.ts`); that is the add-on's own rule, the app has a person to
  press "log in" again. Both end only on `LoginRefusedError`, and `cloud.ts` raises that only on
  the cloud's own answer to the question the app asks after a failed login (`exit_code` 1, 2 or 3),
  never on a status: the cloud answers a refused login with a redirect, like a session that is not
  ready yet, and it has answered a correct login with HTTP 500. Keep it that way round: anything
  not proven a refusal is retried, or one bad hour at Urmet leaves the add-on down until someone
  restarts it. After a refusal the add-on idles (`idle` in `index.ts`) instead of exiting, so that
  a Supervisor watchdog does not send the same login again; a running add-on first stops what it
  runs, as for a shutdown, so that its entities read unavailable (`standDown`). A start can
  therefore last for hours, so the stop request is handled from the top of `main()`: one handler,
  which just exits with 0 until the ordered shutdown takes its place, before the first helper
  starts. A process that SIGTERM's default action ends (143) is a failed add-on to the Supervisor.
  Tried again for as long as it takes, every attempt needs an end of its own: one that hangs holds
  every later one (a pass waits for the one before), so a SIP connection that is not up within
  20 s fails (`CONNECT_MS`, `sipClient.ts`: a server that took the connection and never answered
  it was waited for without end). The broker is asked again the same way: MQTT.js gives up after a
  refused connection unless told otherwise (`reconnectOnConnackError`), and a run of the same
  failure is one line in the log (`FailureLog`). A retry line says what went wrong with
  `reasonOf` (`util.ts`): Node's error for a name with two addresses that both failed has no
  message of its own.
- **Helper protocol.** A helper and the control plane talk over the helper's stdin and stdout and
  nothing else: a command per line one way, what happened the other way, in the order it happened
  (`RESULT`/`RING`/`CAMERA`, and recv's `CALL`/`TALK`/`MESSAGE`). No signal, file or HTTP request
  beside them: two channels have no order in common, and recv's report of its own hang-up once
  arrived behind the next camera's request and cancelled it. Every command that can fail has a
  line that says so (a ring's picture: `RING shown`, `dark` or `gone`), and recv reports a call
  from the moment it takes it (`CALL answered`, `RING answered`) to its `CALL over`, so each line
  belongs to one call; a call that no request is waiting for is hung up (`onCallAnswered`). The
  alphabet is defined once in `helperProtocol.ts`, documented in each helper's usage text and held
  by `video-recv/test/recv_check.mjs` against the compiled helper; keep the three in step. A
  machine line is a whole line, and stdout has the helper's own lines only, each of them one line:
  liblinphone's go to stderr (`lp_log_to_stderr` in `lpcommon.h`, the first thing each helper does;
  one fixed warning at the library's load comes before it), and `slog`/`rlog` turn every line break
  their arguments carry into a space. Their arguments carry what the far end says (a reason phrase,
  in which belle-sip takes a bare line feed): matched anywhere in a line, a station's refusal
  answered a press, and a line feed in one began a line of its own. Both checks hold it (a refusal
  with line breaks in it; no library line on stdout).
- **The place answers a camera request, and the answer is read.** An Ipercom place answers
  `call_device_req` before its panel calls: accepted, or refused with a result (busy,
  unreachable...). The answer goes to the request's `response_uri`, which is the camera account, so
  recv hands it on (`MESSAGE`) and the session matches it by its id (`SipClient.acceptReply`), as
  the app has one receiver for the messages of all its accounts. `readAnswer` in `video.ts` is the
  app's two states (`CallStateCallMeBack`, `CallStateWaitingForSipIncomingCall`): a refusal ends
  the attempt at once, an accepted request gives the panel 25 s to call, 15 s of silence end it,
  and a call that comes outruns whatever the answer says. There is no second try (the app has
  none; go2rtc asks again for a viewer whose picture was running), and the caller is not compared
  with the camera asked for (the app has an error for that and never raises it). `/call` is held
  until the outcome, so that the reason reaches the viewer through stream.sh and go2rtc, whose API
  is open on the LAN: a `ViewResult`'s `why` is fixed words and the place's result as a number
  (`placeAnswer`), never an error's message (that can name the gateway) nor text out of the reply
  (where the log no longer knows a piece of an account name for one).
- **A clip belongs to the call it was asked for.** An Ipercom announcement holds the one camera
  call (`TalkHold` in `video.ts`) from its request until recv says it is over or that call is
  gone, and when the hold ends the two that may still wait are told. recv: a `T` with no call up
  waits for the next call it answers, so an `H` with no call up gives that announcement up
  (`talkLost`), or the next camera's call is opened for the clip. The clip's writer: ffmpeg blocks
  in its open of the pipe until a call's audio opens it, so a clip that no call has taken is
  stopped (`TalkCall.over`, `announce.ts`), or the next call plays it, at another panel. Stopped
  with SIGKILL (`stopWriter`), never SIGTERM: ffmpeg's SIGTERM handler on Linux has SA_RESTART, so
  a writer in that open goes back to waiting after a SIGTERM (the image's ffmpeg 6.1 survived three
  and left at the fourth signal, more than the add-on ever sent one writer; the macOS one leaves at
  once, so only a stand-in that ignores SIGTERM can test it). Do not
  release the hold anywhere without going through `clearTalk`.
- **Announcements play in turn.** The announcements of one helper (one talk FIFO; on Ipercom all
  cameras share it, as they share the one call) play one after another, in the order they were asked
  for, each to its end (`queueUp` in `announce.ts`). The next one asks for its call only once the
  one before is over: on Ipercom when its hold ends (recv's `TALK done`, its call gone, or the
  backstop), on 2Voice once its clip is all in the pipe (the station tells no end; the next clip
  follows it in the FIFO), and at once when no call took the one before's clip (nothing of it is on
  a call; on Ipercom the next one's request takes its hold over). A 2Voice station tells no failure,
  so there "no call took it" is known only when `LIMITS.startMs` stops the writer (50 s); a writer
  whose source fails ends at once on both. How a writer ended is read at its `close`, never its
  `exit`, which can come before the last of its output. Its place in line is taken at the request,
  and at most `MAX_WAITING` wait; its clip is rendered and fetched only at its turn, and before its
  call is asked for: what waits holds no clip (each can be `MAX_CLIP_BYTES`), and a clip that cannot
  be had leaves a ring to the visitor and the camera to its viewer. Never let a newer one replace or
  overtake one in line: with replacing, of a quick second and third message only the first and the
  last were heard (box test, 2026-12-15). Every wait of the line has an end (`LIMITS`: a writer no
  call takes the clip from, or one stuck at it, is stopped; a target that never says the call is
  over is waited for 60 s), and `announce()` never rejects: the line holds every later announcement
  of the helper, and nobody waits for an announcement (`mqtt.ts`), so a rejection would go unhandled
  and end the add-on. recv still tells clips apart for a `T` that comes while a clip plays (a hold
  that the backstop gave up on), where the two clips follow each other in the FIFO or run into one
  and the clip that ends next can be either one's: it takes the end of a clip that was under way
  when an announcement was asked for (playing, just ended, announced by its `P` and still held back
  by the warm-up, `announce_ipercom_delay`, or one the announcement before it was itself still
  waiting out) as an earlier one's (`talk_earlier` in `recvcore.h`), until it is told that this
  one's own clip is on its way (`P`, sent when its ffmpeg first reports: `TalkCall.begun`). Taken
  for the newer one's, the first clip's end ended that announcement before its clip played.
- **Live audio is never queued.** The microphone path (talk.sh → FIFO → `talkout.h` MicIn) has no
  ffmpeg and drops a backlog instead of playing it late; a clip (announcement) is the opposite, paced
  by the full pipe. Don't route one through the other's FIFO. talk.sh must also never exit quickly:
  go2rtc restarts a backchannel producer immediately, with no back-off.
- **The camera is relayed, not processed.** The official app plays the panel's video and sound as
  two independent RTP streams. The helpers do the same towards go2rtc (`campub.h`): the H.264
  packets go on as received with the panel's timestamps, the decoded sound as Opus, each on its own
  clock, and the browser's WebRTC stack plays them. Never put a muxer, a transcoder or a shared
  timeline back in between: an ffmpeg there held the sound whenever the panel paused its video
  (about 2 s every time the audio of a running call is opened) and released it late. Sound is Opus
  on purpose: go2rtc repacks G.711 into 128 ms packets with timestamps of its own for browsers,
  which put the picture 0.3 s behind the sound (measured; `campub.h` has the numbers).
- **The microphone switch is the call's.** Like the app's microphone button it has no state of its
  own: every camera call (2Voice: every view) starts with it off, it takes "on" only while that
  camera is being viewed, and it goes off with the call, or when a viewer comes anew to a call still
  up (`micGone` in `video.ts` and `twoVoiceStation.ts`, which reports it to MQTT, and tells the
  2Voice helper to hold the voice back: its call can outlive the picture). Do not persist it
  or give it a default of "on": nobody may open a camera and find the microphone live.
- **Ipercom: no re-INVITE in the middle of a view.** The panels seen so far run liblinphone 3.x
  (2017, `belle-sip/1.6.1` in their User-Agent): a changed stream direction restarts ALL their
  streams (measured: no sound for 1.4 s, no video for 2.4 s). So with two-way audio the camera call
  is answered with its audio open (`two_way_audio_open_at_start`, default on) and the microphone is
  muted in the helper. This is a deliberate departure from the Android app, which answers listen-only
  and re-INVITEs; `recv.c` `config()` has the measurements. Do not "fix" it back.
- **The publish address is go2rtc's own.** It travels go2rtc → stream.sh → `/call` → helper, and
  go2rtc's API was open on the LAN until 1.6.1 (now behind the add-on's filter, see below), so each
  of the three checks that it is `rtsp://127.0.0.1:<a
  port>/<name>`, and the control plane, the only one of them that knows the embedded go2rtc's
  port, also that the port is that one (`publishAddress` in `cameraPipeline.ts`), before a helper
  is told anything. Keep all three.
- **The panel serves Home Assistant's proxy only.** The ingress page has no login of its own:
  Home Assistant's is the only one, and it holds only while nobody can walk around the proxy. The
  add-on is host-networked, so the page's port is on every interface; `ingress.ts` therefore
  serves one peer, the Supervisor (`172.30.32.2`, the rule of Home Assistant's guide "Add a web
  interface with ingress"), and refuses every other, requests and WebSocket upgrades alike. The
  API port is open on the LAN on purpose (the dashboard card needs it; see the next rule). That is
  no reason to open the panel too, and a new handler on its server asks `stranger` first. What the
  panel passes on to go2rtc goes through the API port's own `refusal` (`go2rtcGate.ts`).
- **go2rtc's API is not on the network.** The card cannot send a password, and go2rtc's API, open
  on the LAN, let anyone replace or remove a stream (PUT/PATCH/DELETE, `name` beside `src`), push
  into one (`dst`) or have go2rtc fetch an address of their choosing (a source address as `src`).
  So go2rtc's API listens on a unix socket only (`GO2RTC_API_SOCKET`, `api.listen` empty), and the
  API port is `go2rtcGate.ts`: it passes on only what the WebRTC card and go2rtc's stream pages
  use (`RULES`), only for the add-on's streams (`OWN_STREAM`, `urmet_cam_<n>`), with a query of
  known parameters and no body, and refuses everything else, a WebSocket upgrade included. Not
  the plain offer (`POST /api/webrtc`), which `go2rtc.ts` does not even register: go2rtc 1.9.14
  made the sender of an offer whose media only go to go2rtc a source of the stream it named
  (measured), where the card and the pages signal over `/api/ws`, on which `src` makes a viewer.
  An upgrade it passes on gets nothing of the client's through until go2rtc has switched over
  (`forwardUpgrade`): go2rtc 1.9.14 answers a handshake it refuses and then reads the connection on
  as HTTP, so a request written behind the handshake reached the API unfiltered (measured). And
  once it is open, what the client sends is read frame by frame (`ClientFrames`): a message goes
  on only of a kind the card and the pages send (`webrtc/offer`, `webrtc/candidate`, `mse`, `mp4`,
  `mjpeg`, `hls`), with text or nothing as its value, written anew (go2rtc's JSON reader takes a
  name in any case and the last of two), and anything else closes the connection: go2rtc 1.9.14
  takes an offer as JSON (`webrtc`) with ICE servers of the sender's choosing in it and sends them
  STUN or TURN requests from this machine (measured), wherever they are. A message in pieces holds
  its bytes and never its count of pieces: a client may send empty pieces without end. No extension
  is asked for on the client's behalf (compression would hide the messages).
  RTSP listens on 127.0.0.1 only. Something new the card needs goes into `RULES`, with a test,
  never by opening the API; `go2rtc.ts`'s hardening (modules, `allow_paths`, exec) stays behind it.
- **The login stays out of the log.** People post the log (DOCS.md asks for a `debug` one), so it
  never has the login address, a password, a part of one, or a token made from one. The address
  cannot be left to the lines: the accounts the add-on creates carry it in their names
  (`cfwunique_<address>_<expiry>`), and those are in requests, replies and SIP messages that the
  log shows on purpose. So `logger.ts` replaces it where every line passes (`fitForLog`), in every
  form it travels in, and a helper's output is piped and passed on through the same filter
  (`relayToLog` in `proc.ts`, the stdout loops of `video.ts` and `twoVoiceStation.ts`), never
  inherited. go2rtc's is inherited: it knows no account. Nothing catches a password, so no line is
  handed one: the request that creates an account has the password in its path and is logged
  without it (`shown` in `cloud.ts`), and a request's body is logged without its token. A helper
  gets its account and password as arguments, which Node prints with an error of the child that
  nobody listens for (and then ends the add-on): every child has an `error` listener that uses the
  message only (`whenGone` in `proc.ts` for recv). Nor does the log name a SIP account: its name is
  what it takes to call it or message it. Each is handed to `keepAccountOutOfLogs` where the add-on
  learns it (`callme.ts`, `place.ts`, `cloud.ts`, `video.ts`, `stationDiscovery.ts`, `ipercom.ts`), a
  MAC-shaped one in every way it is written, and is replaced by a label that names no place
  (`<OUT account 2>`): a place's id can be made of the MAC a 2Voice station's account is named after.
  It is handed over before a line names it: `sipClient.ts` writes a message to the log once it has read
  it (`dispatch`, and `acceptReply` for one a media helper hands on), and whole: a line cut short can
  end inside a name, and what is left of it is not matched; and the bindings of a REGISTER's reply
  reach the station discovery before the reply is written (`onBindings`); a station that rings while
  none is known is handed over before the ring's line. Nor is an announcement's address shown with its
  query (`shownUrl`, `announce.ts`): a signed address has its key there.
  An Ipercom gateway is named in the place's answer (`sip_address`), which `debug` writes before the
  add-on reads it, so `fitForLog` replaces a name in that field in the line that has it, and
  `ipercom.ts` keeps it once it has read the answer (`resolveGateway`). The field teaches the filter
  nothing: any MESSAGE can have one, as many as are sent, and the names kept from them took the room
  of the add-on's own, whose latest then went into the log. An introduction names a station, as
  long as the message and as many as are sent, so the filter's pattern holds 256 names of at most 512 characters, the latest eight past it are
  replaced as they are written, and `keepAccountOutOfLogs` never throws: V8 refuses a pattern past
  limits of its own, and the throw ended the add-on wherever a line was written (and at every start
  for a station, which is kept).
- **A posted log locates nobody.** The registrar's replies, which `debug` writes whole, name the
  public address it sees the add-on at (`received=`, the add-on's own Contact) and list every phone
  on the account with the address it registered from and its push token. So `fitForLog` also
  replaces every public address (IPv4 outside the private and reserved ranges, IPv6 global
  unicast, an IPv4 written as IPv6 with `::ffff:` in either notation, also with a port written
  right after it unbracketed, where the port's colon kept it from being matched) and every push token (`pn-prid`, `pn-tok`: the add-on registers for no push,
  so each is a phone's). Private addresses stay: they locate nothing, and a LAN problem is read
  from them. The SIP client writes an IPv6 address in brackets, as SIP has it (`hostPort`).
  go2rtc's lines do not pass the filter (see above); none has shown an address.
- **Secrets stay in the control plane.** A command line is readable by every process on the machine,
  and an environment is inherited by whatever a child starts. So no token goes on a command line
  (every clip, a spoken one behind Home Assistant's API as well as an audio URL, is fetched by
  `announce.ts` and handed to ffmpeg on standard input), and every child is started with `childEnv`
  (`proc.ts`), the environment without Home Assistant's token, the Supervisor's sockets (a request
  on one needs no token at all) and the logins. The two helpers still get their SIP account and
  password as arguments: that is theirs to hold, and the reason their start is never reported with
  more than the error's message.
- **The Supervisor is reached on its socket.** Since 2026.11.1 the Supervisor gives each add-on a
  socket of its own (`SUPERVISOR_SOCKET`, `/run/supervisor/api/supervisor.sock`), on which the
  socket says who is asking, and it logs every add-on that still calls `http://supervisor` with
  the token (a local add-on gets a Repairs entry): the token is to be switched off by default and
  then that way removed. `supervisor.ts` takes the socket wherever it is offered and the token only
  where it is not (an older Supervisor), never one after the other: a socket that is offered and
  does not answer is the Supervisor's fault, and the log says so. Home Assistant's API (a spoken
  announcement) is reached the same way, at `/core`. Every request to either goes through
  `apiRequest`; never put a `fetch("http://supervisor...")` back.
- **Home Assistant's broker is waited for.** A broker the options do not name is the Supervisor's
  MQTT service, and the start asks for it until there is one (`brokerOf` through `firstConnect`,
  `index.ts`), with the Supervisor's answer in the log and on the panel. It used to be asked once:
  after the Supervisor updated itself to 2026.12.2 on 2026-12-11 it had no broker (Mosquitto
  running all along, its registration gone; a restart of Mosquitto registers it again), and every
  add-on started from then on ran without MQTT, every entity unavailable, saying "no MQTT
  configured". Without a broker the add-on shows nothing at all, so nothing else is started before
  it has one.
- **Every connection checks the server's certificate.** The control plane's always did (Node's TLS
  and `fetch`). The helpers' is switched on in `lp_create_core` (`lpcommon.h`): chain and name,
  against the system's bundle. A helper has two connections and neither ends at a panel: the
  registration's, and one a call opens for its own requests (keyframe request, door tone, BYE) to
  the node its Record-Route names (`sips:sip1.urmet.com` or `sip2`); the same certificate, for
  `*.urmet.com`, answers both. The bundle is named outright (`LP_ROOT_CA`): Ubuntu's liblinphone
  looks for one of its own where the package does not put it, loads nothing and then accepts no
  server at all, which reads as "verification does not work here". Do not switch the checks off
  for that, and keep `ca-certificates` in the image. An announcement's address is fetched by the
  control plane (`fetchAudio`, `announce.ts`), never by ffmpeg, which reads the clip on standard
  input and is allowed no other protocol: ffmpeg checked no certificate unless told to, and it
  followed a redirect anywhere. Node's TLS checks the certificate, and every address the fetch
  connects to, a redirect's included, is checked after its name is resolved (`refusedAddress`: the
  host itself, link-local, Home Assistant's internal network except Home Assistant itself).
  `video-recv/test/tls_check.sh` holds the helpers' checks and the bundle.
- **Versioning.** `config.yaml` and `package.json` versions must match and `CHANGELOG.md` must have a
  `## <version>` section (CI enforces it). Changing options/schema needs a version bump for the
  Supervisor to pick the schema up. Merging a version bump publishes it (`builder.yml`), with the
  CHANGELOG section as the release's text: bump only what is ready to go out, and never tag by hand (a
  version that has its tag is not built).

## Build, test, deploy

```bash
cd urmet_callme && npm ci
npm run typecheck   # tsc over src/ including the tests
npm test            # node:test unit tests (src/**/*.test.ts)
npm run build       # dist/ as the image builds it
```

`video-recv/test/mic_test.c` unit-tests the live microphone reader (plain C, Linux FIFO semantics, so
run it in a container: its header has the command; CI runs it). `video-recv/test/h264rtp_test.c`
and `campub_test.c` unit-test the camera relay (which packets go to the viewer; the publisher,
against a stand-in for go2rtc; plain C, the latter needs libopus; same place for the commands, CI
runs them). `video-recv/test/stationcore_test.c` unit-tests the 2Voice call logic and
`recvcore_test.c` the Ipercom camera helper's (plain C, they run anywhere, their headers have the
commands): a test says what happens (a command, a ring, the call's media, time passing) and what
the core then did to the call and told the control plane.
`video-recv/test/tls_check.sh` runs the two compiled helpers against a stand-in server
with one good certificate and three bad ones, and the good one again with the system's bundle taken
away. `video-recv/test/helpers_check.sh` runs both compiled
helpers through whole calls: `standin.mjs` plays Urmet's server, a panel or a station with its RTP
and go2rtc's RTSP end; `recv_check.mjs` walks every command and every line of the helper protocol
(a ring held, shown, answered; a call answered, watched, left alone, without a picture; two
cameras at once; the microphone on a call answered open; two helpers with a call each), and
`station_check.mjs` does the same for the 2Voice helper and also holds what it puts on the wire
(its calls, their headers and offers, its tones and their order). Both scripts change the
system's certificate bundle while they run, so run them only in a container (their headers have the
commands) or leave them to CI; the second also needs `mediastreamer2-plugin-openh264` and `nodejs`
there (without the plugin a camera call is answered with its video inactive).

The C helpers need `liblinphone-dev` and `libopus-dev` (Ubuntu 24.04); CI compiles them, or use Docker locally:
`docker run --rm -v "$PWD/video-recv:/s" ubuntu:24.04 sh -c 'apt-get update -qq && apt-get install -y -qq build-essential liblinphone-dev libopus-dev >/dev/null && cc -O2 -Wall /s/recv.c -llinphone -lbctoolbox -lbellesip -lmediastreamer -lortp -lopus -o /tmp/recv && cc -O2 -Wall /s/station.c -llinphone -lbctoolbox -lbellesip -lmediastreamer -lortp -lopus -o /tmp/station'`.

Testing on real hardware: `deploy-local.sh` (it detects `/local_apps` vs `/addons`). On the HA Green,
stop the store add-on first (it reclaims the go2rtc ports on every Supervisor restart) and prove the
new image is live by grepping the add-on log for a line only the new code prints; `ha apps update` at
an unchanged version is a no-op, use `ha apps rebuild`.
