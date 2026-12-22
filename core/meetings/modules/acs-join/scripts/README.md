# scripts - @vexa/acs-join checks

- `check-isolation.js`: every import is intra-package, a builtin or a declared dependency.
- `check-sdk-pins.mjs`: the ACS SDKs are pinned exactly, and declared and imported in this package only.
