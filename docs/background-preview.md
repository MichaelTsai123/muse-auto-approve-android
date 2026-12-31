# App-owned WebView background monitor (experimental)

This isolated preview retains the existing Muse DOM scanner and Kotlin
ApprovalPolicy, including its default trust rules, rate limits, dry-run,
manual purchase/destructive/unknown behavior, and existing "Always allow"
preference. It does not automate the official app or use Accessibility to click.

1. Sign in to this app's own WebView.
2. Enable auto-approval after accepting the original risk prompt. Select the
   existing trust/approval mode and inspect the pending list.
3. Open the approval panel to expose cards from other chats, as in the
   original foreground mode.
4. Settings → Background monitoring (experimental). Android 13+ requires
   notifications: grant permission and turn the setting on again.
5. Keep the persistent notification visible. A report within 20 seconds
   indicates only that the page scanner responded, not that a server-side
   approval succeeded.
6. Test a single harmless approval, then home screen + screen on, then
   screen off. Check recent scan reports, and verify that a disallowed
   approval remains manual. Test normal foreground use after ending the
   service. Confirm stopping via notification removes future background
   clicks. Emergency stop and switching auto-approval off should also stop
   monitoring, within the next native 5-second tick.
7. Stop from the notification or Settings. Background monitoring must be
   started again after force-stop, process death, or reboot.

Implementation keeps a single WebView, policy engine, settings, handled-ID
store and history, shared between the activity and foreground service. All
JS evaluation goes through the main looper rather than View.post(), which
can queue indefinitely on detached views. In the background the service
explicitly lays out the detached view and requests the existing JS scan on
a native interval. It uses a foreground service of type specialUse and
does not request a wake lock, disable Doze or turn on the display.

**Limits:** this does not implement a new global approvals opener; it scans
whatever the existing script can see in the current loaded WebView. Native
service ticks and WebView rendering/networking may still be suspended by
Android or vendor battery restrictions, especially on a locked screen. No
guarantee of processing hidden, non-rendered approvals. User device tests
are required for foreground/background handoff, app recents removal, lock
screen, and stop actions. Never share cookies or credentials in reports.
