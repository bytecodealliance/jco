(module
  (import "host" "memory" (memory 1))
  (export "memory" (memory 0))
  (func (export "_initialize") (i32.store (i32.const 0) (i32.const 1234))))
