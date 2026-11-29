(component
  (type $f9 (flags "a" "b" "c" "d" "e" "f" "g" "h" "i"))
  (core module $M (func (export "junk") (result i32) (i32.const 0xffffff11)))
  (core instance $m (instantiate $M))
  (func $junk (result $f9) (canon lift (core func $m "junk")))
  (instance (export "flags")
    (export "f9" (type $f9))
    (export "junk" (func $junk))))
