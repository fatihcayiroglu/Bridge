d=/mnt/c/Users/fatih/EVREN-Bridge-Dev/20261118-002730/prototypes/desktop-bench/gpui-app/vendor/gpui
echo "== dependencies of note"; grep -E '^(accesskit|image|resvg|cosmic-text|font-kit|calloop|wayland|x11rb|windows|blade|ashpd|naga|lyon)' "$d/Cargo.toml" | cut -c1-110
echo "== accessibility"; grep -rl -i "accesskit\|accessibility" "$d/src" | head -5; grep -rn -i "accesskit" "$d/src" | head -3
echo "== animated images"; grep -rn -i "gif\|AnimationFrame\|frame_delay" "$d/src/elements/img.rs" | head -6
echo "== video / surfaces"; grep -rln -i "surface\b\|CVPixelBuffer\|video" "$d/src/elements" | head -5; ls "$d/src/elements"
echo "== IME"; grep -rln -i "ime\b\|InputHandler\|text_input" "$d/src/platform" | head -5
