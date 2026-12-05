# Mobile background behaviour

Shared generation runs on the network, so leaving the app never stops it. The
app keeps a list of unfinished jobs; when it returns to the foreground (or is
relaunched after the OS killed it) the chat resumes each stream from the
coordinator's event log, so no output is lost or regenerated.

| | Android | iOS |
|---|---|---|
| Unfinished shared job | Continues on the network | Continues on the network |
| Periodic check | `expo-background-task` (WorkManager), ≥15 min, OS-scheduled | `expo-background-task` (BGTaskScheduler), OS decides when, may not run for hours |
| Completion notice | Local notification from the periodic check | Same, when iOS grants a window |
| Local (on-device) generation | Stops if the app is backgrounded long enough to be killed; marked "Stopped" | Stops when suspended (seconds); marked "Stopped" |

We do **not** keep the app alive artificially and do not run contribution in
the background (phone contribution isn't implemented). A foreground service
for Android phone contribution, and server push (APNs/FCM) for instant
completion notices, are planned; push needs credentials that aren't
configured.

The app requires a development build (`expo prebuild` / EAS) because llama.rn
is a native module; it does not run in Expo Go.
