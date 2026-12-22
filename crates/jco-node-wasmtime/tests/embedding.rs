//! Verify that an embedder's own store type links, and that calls use the calling store's state.

use jco_node_wasmtime::{Capability, NodeCtx, NodeCtxView, NodeView, add_to_linker};
use wasmtime::{
    Engine, Store,
    component::{Component, Linker, ResourceTable},
};
use wasmtime_wasi::WasiCtx;

struct State {
    table: ResourceTable,
    wasi: WasiCtx,
    node: NodeCtx,
}

impl NodeView for State {
    fn node(&mut self) -> NodeCtxView<'_> {
        NodeCtxView { ctx: &mut self.node, wasi: &mut self.wasi, table: &mut self.table }
    }
}

#[tokio::test]
async fn console_color_depth_uses_the_calling_store() -> anyhow::Result<()> {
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
    add_to_linker(&mut linker)?;
    let pre = linker.instantiate_pre(&component)?;

    for granted in [true, false] {
        let mut node = NodeCtx::default();
        if granted {
            node.grants.grant(Capability::Console);
        }
        let wasi = WasiCtx::builder().env("FORCE_COLOR", "3").build();
        let state = State { table: ResourceTable::new(), wasi, node };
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
