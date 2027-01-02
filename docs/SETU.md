# SETU: coordination with no server

सेतु, "bridge". ABHEDYA's outbox lets one phone wait for the server. SETU lets phones coordinate with
each other when there is no server, then passes what they recorded to ABHEDYA when any of them finds signal.

**Status:** the engine and the link layer (`packages/setu`) are working and tested. `/companion/practice/offline` runs
four phones inside one browser. The Android app ([`android`](../android), screens in [`mobile`](../mobile)) connects
real phones over Bluetooth and Wi-Fi. Version 0.2 connected two real phones in under a minute with no internet
(30 December 2026); range, battery and the features of 0.4 have not yet been measured on phones. The upload to ABHEDYA
is tested but not connected to the live app.

## How each requirement is met

| Requirement | How |
|---|---|
| Phones end the same | Each keeps an append-only log of signed entries. The screen is computed from the log, so the same entries give the same screen. |
| No lost updates | An edit names the values it replaces. Edits that had not seen each other are both kept and shown to a person. Clocks never decide. |
| No double allocation | Every unit has one holder. Only the holder can send it or hand it over, and it gives it up the moment it does. No agreement with other phones is needed. |
| Weak, short links | Phones compare how far their logs go and send only what is missing, oldest first. A cut meeting keeps what arrived. |
| Lost or seized phone | Storage is encrypted: with a Keystore key in the Android app, or a passphrase (PBKDF2, AES-GCM). Contact and medical details are encrypted to coordinators, so other phones carry but cannot read them. Links are encrypted; strangers and phones reported lost are refused. |
| Back to ABHEDYA | Key and content come from the signed entry, so two phones uploading the same need create one report. A changed story becomes a second report, which NIRIKSHA handles as usual. Only what someone entered is sent: no position means no coordinates (source `unverified`), typed coordinates are `manual`, and urgency, needs and district are never guessed. |

## Version 0.4

- **Carrier phone.** A volunteer walking between two camps carries news both ways: the phones at either end never
  meet. Tested in `setu-link.test.mjs` with a need one way and a boat hand-over the other. On Android, *Carry news in
  my pocket* keeps the radio running with the screen off (a foreground service with a notification). Messages say
  whose entries were carried ("from Ravi, carrying news from Asha").
- **GPS with no internet.** A need can carry the phone's own GPS fix and its accuracy. Other phones show how far and
  which way it is ("1.1 km north-west of you"), with no map download. ABHEDYA receives it as source `device` with
  `accuracyM`; typed coordinates stay `manual`.
- **Needs in order.** Waiting needs first (most people, then longest waiting), then those with a boat on the way, then
  finished ones. Only what someone typed is used: the number of people is a field of its own.
- **Closing a rescue.** The phone that sent the boat records how many were brought to safety and where; the boat
  is back with that phone at once. Two phones that close it differently while apart show both answers.
- **Idle boats.** A phone holding two or more boats, connected to a phone holding none, is offered a one-tap hand-over.
- **Big screen.** One phone's view in large type for a projector: boats promised twice (always 0), waiting, on the
  way, people rescued, each phone's last news, and a plan of needs with a GPS position. The screen code is the
  same on every phone that is in step.
- **Malayalam and quick needs.** Four large buttons for common needs, and Malayalam labels for the main screens.
  The Malayalam has not yet been checked by a native speaker.
- **Field test.** Connection time, sharing time, data each way and battery per hour, measured on the phone, with
  *Add 50 test needs* to time a large share. It keeps no names or needs.

## Tested

`node --test tests/setu.test.mjs tests/setu-link.test.mjs tests/setu-screens.test.mjs` runs 28 tests. The link tests drop the connection at different points, restart a phone and turn strangers away. The split-and-merge test plays 12 random stories (3 to 6 phones,
clocks up to an hour wrong, changing groups, links cut mid-message) and audits every phone. The same stories
run through a last-write-wins app as a control, which does lose updates and promise boats twice.

## Audit fixes (30 December 2026)

- A phone's entries must move forward in time. A tampered app can no longer date an entry before its own
  handover to take back a boat another phone already sent.
- If saving fails, the change is undone, so it is never shared and cannot be promised again after a restart.
- A phone added by a lost phone after the loss is refused once the loss is known, whichever news arrives first.
- A hello is not signed, so it no longer marks a phone as copied. Phones exchange signed entries instead, and
  only two different signed entries under one number count.
- Long messages are split by bytes, never in the middle of an emoji, so Kannada text fits Nearby's 32 KB limit.
  If a piece fails to send, the Android app drops the link and reconnects rather than leave a gap.

## Honest limits

- **Safety costs availability.** A phone that does not hold the boat cannot send it, even if the boat is idle.
  Spread stock across teams beforehand.
- **Stock on a lost phone is frozen.** Reissuing it while apart could promise it twice, so a person must find it.
- **The physical world can still disagree.** If two coordinators, apart, register the same boat, SETU flags the
  repeated tag when they meet but cannot prevent it.
- **Copied phones.** A phone cloned or restored from an old backup could spend its stock twice. It is noticed when
  the histories meet, not before; those phones will not agree until a person steps in.
- **Loss reports travel like other news.** Phones that have not heard it still trust the lost phone, and the
  phones it added after the loss.
- **A stolen control phone can still report others lost** or add stock until its own loss is known. Those
  entries are marked for a person to check, not undone.
- **Metadata is visible to members:** needs, places and names are readable on every enrolled phone.
- Encryption keys are long-lived: someone who records links and later takes an unlocked phone could read them.
- A short passphrase can be guessed. The log is never trimmed, so it grows for as long as the event lasts.
- The cryptography has not been independently reviewed.
