#!/bin/bash
# Collect Debian's chromium with every library it loads, its own glibc included, into one directory
# that runs on another distribution. Runs in the Dockerfile's acs-chromium stage.
#
# The loader is written into each binary instead of started in front of it, because chromium starts its
# child processes from /proc/self/exe. DT_RPATH rather than DT_RUNPATH, because only the former also
# applies to the libraries of libraries.
set -euo pipefail

TARGET="$1"
LIB="${TARGET}/lib"
mkdir -p "${LIB}"
cp -a /usr/lib/chromium/. "${TARGET}/"

mapfile -t BINARIES < <(find "${TARGET}" -maxdepth 1 -type f \( -name '*.so*' -o -perm -u+x \) -exec sh -c 'head -c 4 "$1" | grep -q ELF' _ {} \; -print)
# NSS opens these by name while running, so no binary lists them.
NSS_DIR="$(dirname "$(ldconfig -p | awk '/libnss3\.so /{print $NF; exit}')")"
NSS=("${NSS_DIR}"/libsoftokn3.so "${NSS_DIR}"/libfreebl3.so "${NSS_DIR}"/libfreeblpriv3.so)

for file in "${NSS[@]}"; do cp -L "${file}" "${LIB}/"; done
ldd "${BINARIES[@]}" "${NSS[@]}" | awk '$2 == "=>" && $3 ~ /^\// {print $3}' | sort -u | while read -r library; do
  case "${library}" in "${TARGET}"/*) ;; *) cp -Ln "${library}" "${LIB}/" ;; esac
done
LOADER="$(patchelf --print-interpreter "${TARGET}/chromium")"
cp -L "${LOADER}" "${LIB}/"

for file in "${BINARIES[@]}"; do
  patchelf --force-rpath --set-rpath '$ORIGIN:$ORIGIN/lib' "${file}"
  if patchelf --print-interpreter "${file}" >/dev/null 2>&1; then
    patchelf --set-interpreter "${LIB}/$(basename "${LOADER}")" "${file}"
  fi
done
for file in "${LIB}"/*; do
  # glibc's own parts are left as built: the loader finds them beside the rest.
  case "$(basename "${file}")" in ld-linux*|libc.so*|libm.so*|libdl.so*|libpthread.so*|librt.so*|libresolv.so*) ;;
    *) patchelf --force-rpath --set-rpath '$ORIGIN' "${file}" ;;
  esac
done
cp /usr/share/doc/chromium/copyright "${TARGET}/LICENSE.chromium"
