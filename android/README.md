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

Write down the phone models, the distance and how long connecting took. Those are real results for the deck.

If they do not connect within a minute, open **Not connecting? Screenshot this** on both phones. It says what failed.

## Limits

Test build, not for real emergencies. Needs Google Play services. Not yet connected to the ABHEDYA server.
The app must stay open. Range is that of Bluetooth and Wi-Fi, usually tens of metres.
