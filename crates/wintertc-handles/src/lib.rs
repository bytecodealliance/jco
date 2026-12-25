//! State that the `jco-wintertc-*` components keep between calls, addressed by `u32` handles.
//!
//! The `jco:wintertc` interfaces use plain integers rather than WIT resources, so that every guest
//! toolchain maps them the same way.

use std::collections::BTreeMap;
use std::sync::{Mutex, MutexGuard, PoisonError};

/// Values by handle, for use in a `static`.
///
/// Not `thread_local!`: on wasm32-wasip3 thread-local storage belongs to the current task, so it
/// would be lost between export calls.
pub struct HandleTable<Value>(Mutex<Inner<Value>>);

struct Inner<Value> {
    values: BTreeMap<u32, Value>,
    last: u32,
}

impl<Value> HandleTable<Value> {
    pub const fn new() -> Self {
        HandleTable(Mutex::new(Inner {
            values: BTreeMap::new(),
            last: 0,
        }))
    }

    fn lock(&self) -> MutexGuard<'_, Inner<Value>> {
        self.0.lock().unwrap_or_else(PoisonError::into_inner)
    }

    /// Store `value` and return its handle, which is never 0 and not in use.
    pub fn insert(&self, value: Value) -> u32 {
        let mut inner = self.lock();
        loop {
            inner.last = inner.last.wrapping_add(1);
            let handle = inner.last;
            if handle != 0 && !inner.values.contains_key(&handle) {
                inner.values.insert(handle, value);
                return handle;
            }
        }
    }

    /// Take the value behind `handle` out of the table.
    pub fn remove(&self, handle: u32) -> Option<Value> {
        self.lock().values.remove(&handle)
    }

    /// Run `action` on the values behind `handles`, or return `None` if one is unknown. `action`
    /// must not use the table.
    pub fn with<const COUNT: usize, Output>(
        &self,
        handles: [u32; COUNT],
        action: impl FnOnce([&Value; COUNT]) -> Output,
    ) -> Option<Output> {
        let inner = self.lock();
        let values = handles.map(|handle| inner.values.get(&handle));
        if values.iter().any(Option::is_none) {
            return None;
        }
        Some(action(values.map(|value| value.expect("checked above"))))
    }
}

impl<Value> Default for HandleTable<Value> {
    fn default() -> Self {
        Self::new()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn stores_and_removes() {
        let table = HandleTable::new();
        let (first, second) = (table.insert("a"), table.insert("b"));
        assert_eq!(
            table.with([first, second], |[first, second]| format!(
                "{first}{second}"
            )),
            Some("ab".to_owned())
        );
        assert_eq!(table.remove(first), Some("a"));
        assert_eq!(table.remove(first), None);
        assert_eq!(table.with([second, first], |_| ()), None);
    }

    #[test]
    fn handles_skip_zero_and_live_ones_after_wrapping() {
        let table = HandleTable::new();
        assert_eq!(table.insert(()), 1);
        table.lock().last = u32::MAX - 1;
        assert_eq!(table.insert(()), u32::MAX);
        assert_eq!(table.insert(()), 2);
    }
}
