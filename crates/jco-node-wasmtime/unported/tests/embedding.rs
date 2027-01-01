//! A single linker can serve independent Wasmtime stores with different Node grants.

use jco_node_wasmtime::{Capability, InstanceTemplate, NodeCtx, add_to_linker, callbacks::Pump};
use wasmtime::{
    Engine, Store,
    component::{Component, Linker},
};
use wasmtime_wasi::WasiCtx;
use wasmtime_wasi_tls::WasiTlsCtxBuilder;

#[tokio::test]
async fn tls_availability_follows_the_calling_store() -> anyhow::Result<()> {
    jco_node_wasmtime::init_crypto();
    let engine = Engine::default();
    let component = Component::new(
        &engine,
        wat::parse_str(
            r#"
        (component
          (type $query (instance (export "is-available" (func (result bool)))))
          (import "jco:node/tls@0.1.0" (instance $node (type $query)))
          (import "wasi:tls/types@0.2.0-draft" (instance $wasi (type $query)))
          (core func $node-tls (canon lower (func $node "is-available")))
          (core func $wasi-tls (canon lower (func $wasi "is-available")))
          (core module $guest
            (import "host" "node" (func $node (result i32)))
            (import "host" "wasi" (func $wasi (result i32)))
            (func (export "probe") (result i32)
              (i32.or (i32.shl (call $node) (i32.const 1)) (call $wasi))))
          (core instance $guest (instantiate $guest
            (with "host" (instance (export "node" (func $node-tls)) (export "wasi" (func $wasi-tls))))))
          (func (export "probe") (result u32) (canon lift (core func $guest "probe"))))
    "#,
        )?,
    )?;
    let mut linker = Linker::new(&engine);
    wasmtime_wasi::p2::add_to_linker_async(&mut linker)?;
    add_to_linker(&mut linker, NodeCtx::view)?;
    let pre = linker.instantiate_pre(&component)?;

    for (grant_tls, expected) in [(false, 0), (true, 3)] {
        let mut config = InstanceTemplate::default();
        if grant_tls {
            config.grants.grant(Capability::Tls);
        }
        let state = NodeCtx::new(&config, WasiCtx::builder().build(), WasiTlsCtxBuilder::new().build());
        let mut store = Store::new(&engine, state);
        let instance = pre.instantiate_async(&mut store).await?;
        let probe = instance.get_typed_func::<(), (u32,)>(&mut store, "probe")?;
        assert_eq!(probe.call_async(&mut store, ()).await?, (expected,));

        let node = store.data().node.clone();
        let _pump = Pump::for_instance(&instance, node.clone())?;
        assert!(Pump::for_instance(&instance, node).is_err());
    }
    Ok(())
}
