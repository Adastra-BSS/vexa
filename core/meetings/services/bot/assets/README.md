# core/meetings/services/bot/assets/

Static files the bot reads at runtime.

- `logo-camera.png`: the 640x360 frame the logo camera streams as the bot's video when
  `BOT_LOGO_CAMERA=true` (see `src/logo-camera.ts`). It is the default: a deployment shows its
  own picture by setting `BOT_LOGO_CAMERA_IMAGE` to a PNG as base64, with no change to this
  file or the image. Any PNG works, and the camera takes the image's own size.
- `logo-camera.svg`: the artwork `logo-camera.png` is made from - the icon at 210 px, centred on
  a 640x360 frame filled with the icon's own dark blue (`#212934`), so the tile is one dark
  picture rather than a bright patch in a dark-mode call. Not read at runtime; kept so the frame
  can be redrawn at another size.
