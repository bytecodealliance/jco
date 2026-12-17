use anyhow::Result;
use xshell::{Shell, cmd};

/// Update the Component Model runtime that `js-component-bindgen` bundles into
/// generated bindings and the import mappings for its CLI preset. With
/// `check`, only report whether the committed files are out of date.
///
/// Builds never do this implicitly: which runtime the crate embeds is a decision
/// made by committing the files this command writes.
pub(crate) fn run(check: bool) -> Result<()> {
    let sh = Shell::new()?;
    let script = if check {
        "check:embedded-runtime"
    } else {
        "build:embedded-runtime"
    };
    cmd!(
        sh,
        "pnpm run --filter @bytecodealliance/jco-transpile {script}"
    )
    .run()?;
    Ok(())
}
