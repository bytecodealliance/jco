;; Nest the core module in a component so the generated bindings retain both
;; optional JSPI wrappers, even though the exports are synchronous.
(component
    (component $inner
        (core module $m
            (memory (export "mem") 1)
            (global $n (mut i32) (i32.const 0))
            (func (export "realloc") (param i32 i32 i32 i32) (result i32) i32.const 64)
            (func (export "len") (param i32 i32) (result i32) local.get 1)
            (func (export "count") (result i32) global.get $n)
            (func (export "post") (param i32) (global.set $n (i32.add (global.get $n) (i32.const 1)))))
        (core instance $i (instantiate $m))
        (func (export "len") (param "s" string) (result u32)
            (canon lift (core func $i "len") (memory (core memory $i "mem"))
                (realloc (core func $i "realloc")) (post-return (core func $i "post"))))
        (func (export "count") (result u32) (canon lift (core func $i "count"))))
    (instance $c (instantiate $inner))
    (export "len" (func $c "len"))
    (export "count" (func $c "count")))
