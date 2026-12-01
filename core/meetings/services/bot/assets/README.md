# core/meetings/services/bot/assets/

Static files the bot reads at runtime.

- `logo-camera.png`: the 640x360 frame the logo camera streams as the bot's video when
  `BOT_LOGO_CAMERA=true` (see `src/logo-camera.ts`). Replace it to change the bot's picture; any
  PNG works, and the camera takes the image's own size.
