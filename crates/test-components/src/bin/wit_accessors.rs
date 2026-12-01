mod bindings {
    use super::Component;
    wit_bindgen::generate!({
        inline: r#"
            package test:accessors;

            interface properties {
                value: set(v: u32) -> result<_, string>;
                value: get() -> result<u32, string>;
                read-only: get() -> string;
                resource counter {
                    constructor(initial: u32);
                    count: get() -> u32;
                    count: set(v: u32);
                    max-count: static get() -> u32;
                    max-count: static set(v: u32);
                }
            }

            world exercise {
                resource gauge {
                    constructor();
                    reading: get() -> u32;
                    reading: set(v: u32);
                }
                export sample: func(value: u32) -> u32;
                import properties;
                export properties;
                import host-value: get() -> u32;
                import host-value: set(v: u32);
                export guest-value: get() -> u32;
                export guest-value: set(v: u32);
            }
        "#,
        generate_all,
    });
    export!(Component);
}

use bindings::exports::test::accessors::properties::{Guest, GuestCounter};
use bindings::test::accessors::properties as host;

struct Component;

// Each exported resource owns a distinct host resource.
struct Counter(host::Counter);

impl Guest for Component {
    type Counter = Counter;

    fn value() -> Result<u32, String> {
        host::value()
    }

    fn set_value(value: u32) -> Result<(), String> {
        host::set_value(value)
    }

    fn read_only() -> String {
        host::read_only()
    }
}

impl GuestCounter for Counter {
    fn new(initial: u32) -> Self {
        Self(host::Counter::new(initial))
    }

    fn count(&self) -> u32 {
        self.0.count()
    }

    fn set_count(&self, value: u32) {
        self.0.set_count(value);
    }

    fn max_count() -> u32 {
        host::Counter::max_count()
    }

    fn set_max_count(value: u32) {
        host::Counter::set_max_count(value);
    }
}

impl bindings::Guest for Component {
    fn sample(value: u32) -> u32 {
        let gauge = bindings::Gauge::new();
        gauge.set_reading(value);
        gauge.reading()
    }

    fn guest_value() -> u32 {
        bindings::host_value()
    }

    fn set_guest_value(value: u32) {
        bindings::set_host_value(value);
    }
}

fn main() {}
