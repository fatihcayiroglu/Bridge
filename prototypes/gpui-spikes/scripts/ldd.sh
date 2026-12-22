source "$(dirname "$0")/env.sh"
for b in text-field-demo a11y-demo media-join screencast-probe; do
  f=/root/gpui-spikes/target/release/$b
  echo "== $b $(stat -c %s $f) bytes"
  ldd $f | awk '{print $1}' | grep -v -E "linux-vdso|ld-linux|libc.so|libm.so|libgcc_s|libpthread|libdl|librt" | while read l; do p=$(dpkg -S "$(ldd $f | grep "^\s*$l" | awk '{print $3}')" 2>/dev/null | cut -d: -f1 | head -1); echo "  $l ($p)"; done
done
echo "== dlopen'ed by gpui at runtime (not in ldd): libvulkan.so.1, libxkbcommon-x11, libwayland-*, libX11-xcb"
