mod bindings {
    use super::Component;
    wit_bindgen::generate!({
        world: "async-wait-then-import-hang",
        with: {
            "wasi:clocks/types@0.3.0": generate,
            "wasi:clocks/monotonic-clock@0.3.0": generate,
        },
    });
    export!(Component);
}

use bindings::wasi::clocks0_3_0::monotonic_clock;

struct Component;

impl bindings::Guest for Component {
    async fn run() -> u32 {
        // A 1-second wait forces a suspend and resume.
        monotonic_clock::wait_for(1_000_000_000).await;
        bindings::load().await
    }
}

// Stub only to ensure this works as a binary
fn main() {}
