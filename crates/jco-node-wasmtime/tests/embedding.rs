//! Verify that standalone Wasmtime linking uses the calling store's grants.

use jco_node_wasmtime::{Capability, InstanceTemplate, NodeCtx, add_to_linker, init_crypto};
use wasmtime::{
    Engine, Store,
    component::{Component, Linker},
};
use wasmtime_wasi::WasiCtx;
use wasmtime_wasi_tls::WasiTlsCtxBuilder;

#[tokio::test]
async fn console_color_depth_uses_the_calling_store() -> anyhow::Result<()> {
    init_crypto();
    let engine = Engine::default();
    let component = Component::new(
        &engine,
        wat::parse_str(
            r#"
            (component
              (type $console-type (instance
                (type $enum (enum "stdout" "stderr"))
                (export "output-destination" (type $destination (eq $enum)))
                (export "color-depth" (func (param "destination" $destination) (result u8)))))
              (import "jco:node/console@0.1.0" (instance $console (type $console-type)))
              (core func $color (canon lower (func $console "color-depth")))
              (core module $guest
                (import "host" "color-depth" (func $color (param i32) (result i32)))
                (func (export "probe") (result i32) (call $color (i32.const 0))))
              (core instance $guest (instantiate $guest
                (with "host" (instance (export "color-depth" (func $color))))))
              (func (export "probe") (result u8) (canon lift (core func $guest "probe"))))
            "#,
        )?,
    )?;
    let mut linker = Linker::new(&engine);
    wasmtime_wasi::p2::add_to_linker_async(&mut linker)?;
    add_to_linker(&mut linker, NodeCtx::view)?;
    let pre = linker.instantiate_pre(&component)?;

    for granted in [true, false] {
        let mut config = InstanceTemplate::default();
        config.environment.insert("FORCE_COLOR".into(), "3".into());
        if granted {
            config.grants.grant(Capability::Console);
        }

        let state = NodeCtx::new(&config, WasiCtx::builder().build(), WasiTlsCtxBuilder::new().build());
        let mut store = Store::new(&engine, state);
        let instance = pre.instantiate_async(&mut store).await?;
        let probe = instance.get_typed_func::<(), (u8,)>(&mut store, "probe")?;
        let result = probe.call_async(&mut store, ()).await;
        if granted {
            assert_eq!(result?, (24,));
        } else {
            let error = result.expect_err("console requires a grant");
            assert!(format!("{error:?}").contains("ERR_JCO_CONSOLE_ADAPTER_REQUIRED"), "{error:?}");
        }
    }
    Ok(())
}
