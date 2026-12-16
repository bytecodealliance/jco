use std::borrow::Cow;
use std::collections::btree_map::{BTreeMap, Entry};

/// Generated files by name.
///
/// A file can borrow its contents, such as a core module the input component
/// embeds unchanged, so that it is not copied.
#[derive(Default)]
pub struct Files<'a> {
    files: BTreeMap<String, Cow<'a, [u8]>>,
}

impl<'a> Files<'a> {
    /// Append `contents` to the file `name`, creating it if it does not exist.
    pub fn push(&mut self, name: &str, contents: &[u8]) {
        match self.files.entry(name.to_owned()) {
            Entry::Vacant(entry) => {
                entry.insert(Cow::Owned(contents.to_owned()));
            }
            Entry::Occupied(ref mut entry) => {
                entry.get_mut().to_mut().extend_from_slice(contents);
            }
        }
    }

    /// Set the contents of the file `name`, without copying borrowed contents.
    pub fn insert(&mut self, name: &str, contents: Cow<'a, [u8]>) {
        self.files.insert(name.to_owned(), contents);
    }

    pub fn get(&self, name: &str) -> Option<&[u8]> {
        self.files.get(name).map(|data| data.as_ref())
    }

    pub fn get_size(&mut self, name: &str) -> Option<usize> {
        self.files.get(name).map(|data| data.len())
    }

    pub fn remove(&mut self, name: &str) -> Option<Cow<'a, [u8]>> {
        self.files.remove(name)
    }

    pub fn iter(&self) -> impl Iterator<Item = (&'_ str, &'_ [u8])> {
        self.files.iter().map(|p| (p.0.as_str(), p.1.as_ref()))
    }

    /// Consume the files in name order, keeping borrowed contents borrowed.
    pub fn into_entries(self) -> impl Iterator<Item = (String, Cow<'a, [u8]>)> {
        self.files.into_iter()
    }
}
