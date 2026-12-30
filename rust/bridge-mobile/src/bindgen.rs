//! Writes the Kotlin and Swift sides: `cargo run -p bridge-mobile --features bindgen -- generate …`.
fn main() {
    uniffi::uniffi_bindgen_main();
}
