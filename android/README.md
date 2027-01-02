# SETU for Android

Phones share needs, people and boats over Bluetooth and Wi-Fi, with no internet. The app does not even ask for
internet permission. The rules live in [`packages/setu`](../packages/setu) and the screens in [`mobile`](../mobile);
this folder adds the radio ([Nearby Connections](https://developers.google.com/nearby/connections)) and encrypted storage.

## Get the app

GitHub builds it on every push that touches it: **Actions → SETU Android → the latest run → setu-debug**.
Or build it yourself: `npm ci && npx vite build -c mobile/vite.config.ts`, then open `android/` in Android Studio.
Version 0.1 had a different test key, so uninstall it before installing a later one. That erases its data.
Version 0.1 also never kept the radio on under Android 16; use 0.2 or later.

## Two-phone test

1. Install on both phones. Turn on airplane mode, then turn Bluetooth and Wi-Fi back on.
2. Phone 1: type a name, **Start a new team**. Phone 2: type a name, **Join a team**.
3. Check that both show the same code. Phone 2: **Codes match, join**. Phone 1: **Codes match, add this phone**.
4. Phone 1: register `Boat 1` under **Boats and supplies** and add a need, then **Hand to** phone 2. Phone 2 shows
   **With you: you can send it**.
5. Phone 2: **Turn radio off (test)**, then on the need **Send Boat 1 to this need**. Phone 1 has no send button
   for it and shows **Out on a job** once the phones meet again.
6. Mark a missing person differently on each phone while phone 2's radio is off. Phone 2: **Turn radio on**. Both
   must show **Two phones said different things while apart**.

Write down the phone models and the distance each time. **Field test** (bottom of the app) records how long
connecting and sharing took, the data sent and battery per hour: tap **Copy results** or screenshot it. In a test
team, **Add 50 test needs** on one phone times a large share.

## Carrier test (three phones)

1. Three phones in one team: control, Ravi and Asha. Take Asha's phone out of range of the control phone.
2. Ravi: **Carry news in my pocket**, lock the screen, walk to Asha, wait for a connection, walk back.
3. The control phone shows Asha's needs with **carrying news from Asha**. A boat handed to Asha goes back the same way.

## GPS and big screen

- **Add my GPS position** on a need works in airplane mode, outdoors. Other phones with a fix show the distance.
- **Big screen** (under the section buttons) is for a projector by screen mirroring. Check the screen code
  matches on every phone.

If they do not connect within a minute, open **Not connecting? Screenshot this** on both phones. It says what failed.

## Limits

Test build, not for real emergencies. Needs Google Play services. Not yet connected to the ABHEDYA server.
The app must stay open, or in carrier mode; whether the screens keep working with the screen off has not yet been
checked on a real phone. Range is that of Bluetooth and Wi-Fi, usually tens of metres.
