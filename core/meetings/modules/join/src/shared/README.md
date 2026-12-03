# join/src/shared — cross-platform join helpers

`escalation.ts` — `startDebugView`: opens the live debug lens (VNC pixels on Linux, CDP
control anywhere) so a human/agent can see and unblock a stuck join (e.g. a reCAPTCHA
block). Imports host symbols from `../_host` and Node builtins only.

`logo-camera.ts` — the logo camera switch (`BOT_LOGO_CAMERA`) as the join flows read it, and the
one list of platforms whose join leaves the camera on for it. The bot service installs the camera
for exactly that list.
