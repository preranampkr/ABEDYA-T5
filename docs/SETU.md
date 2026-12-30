# SETU: coordination with no server

सेतु, "bridge". ABHEDYA's outbox lets one phone wait for the server. SETU lets phones coordinate with
each other when there is no server, then passes what they recorded to ABHEDYA when any of them finds signal.

**Status:** the engine and the link layer (`packages/setu`) are working and tested. `/companion/practice/offline` runs
four phones inside one browser. The Android app ([`android`](../android), screens in [`mobile`](../mobile)) connects
real phones over Bluetooth and Wi-Fi; **it has not been tested on real phones yet**. The upload to ABHEDYA is tested
but not connected to the live app.

## How each requirement is met

| Requirement | How |
|---|---|
| Phones end the same | Each keeps an append-only log of signed entries. The screen is computed from the log, so the same entries give the same screen. |
| No lost updates | An edit names the values it replaces. Edits that had not seen each other are both kept and shown to a person. Clocks never decide. |
| No double allocation | Every unit has one holder. Only the holder can send it or hand it over, and it gives it up the moment it does. No agreement with other phones is needed. |
| Weak, short links | Phones compare how far their logs go and send only what is missing, oldest first. A cut meeting keeps what arrived. |
| Lost or seized phone | Storage is encrypted: with a Keystore key in the Android app, or a passphrase (PBKDF2, AES-GCM). Contact and medical details are encrypted to coordinators, so other phones carry but cannot read them. Links are encrypted; strangers and phones reported lost are refused. |
| Back to ABHEDYA | Key and content come from the signed entry, so two phones uploading the same need create one report. A changed story becomes a second report, which NIRIKSHA handles as usual. |

## Tested

`node --test tests/setu.test.mjs tests/setu-link.test.mjs` runs 17 tests. The link tests drop the connection at different points, restart a phone and turn strangers away. The split-and-merge test plays 12 random stories (3 to 6 phones,
clocks up to an hour wrong, changing groups, links cut mid-message) and audits every phone. The same stories
run through a last-write-wins app as a control, which does lose updates and promise boats twice.

## Honest limits

- **Safety costs availability.** A phone that does not hold the boat cannot send it, even if the boat is idle.
  Spread stock across teams beforehand.
- **Stock on a lost phone is frozen.** Reissuing it while apart could promise it twice, so a person must find it.
- **The physical world can still disagree.** If two coordinators, apart, register the same boat, SETU flags the
  repeated tag when they meet but cannot prevent it.
- **Copied phones.** A phone cloned or restored from an old backup could spend its stock twice. It is noticed when
  the histories meet, not before; those phones will not agree until a person steps in.
- **Loss reports travel like other news.** Phones that have not heard it still trust the lost phone.
- **Metadata is visible to members:** needs, places and names are readable on every enrolled phone.
- Encryption keys are long-lived: someone who records links and later takes an unlocked phone could read them.
- A short passphrase can be guessed. The log is never trimmed, so it grows for as long as the event lasts.
- The cryptography has not been independently reviewed.
