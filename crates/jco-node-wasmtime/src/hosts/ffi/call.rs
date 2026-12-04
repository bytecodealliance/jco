//! Calling a native function: the types a signature may name, and laying a call out for the
//! platform's C calling convention with libffi.

use std::{
    ffi::{CString, c_void},
    sync::Arc,
};

use libffi::middle::{Arg, Cif, CodePtr, Type};

use super::failed;
use crate::bindings::jco::node::ffi::{Error, Signature, Value};

/// A native function the guest has declared, and how it said to call it.
pub(super) struct Function {
    address: usize,
    arguments: Vec<Kind>,
    returns: Kind,
    /// The library `address` points into.
    _library: Arc<libloading::Library>,
}

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub(super) enum Kind {
    Void,
    Bool,
    I8,
    U8,
    I16,
    U16,
    I32,
    U32,
    I64,
    U64,
    F32,
    F64,
    Pointer,
    /// A NUL-terminated string: passed from a guest string, returned as its address (as Node
    /// returns it).
    String,
}

impl Kind {
    fn parse(name: &str) -> Result<Self, Error> {
        Ok(match name {
            "void" => Kind::Void,
            "bool" => Kind::Bool,
            "int8" | "char" => Kind::I8,
            "uint8" => Kind::U8,
            "int16" => Kind::I16,
            "uint16" => Kind::U16,
            "int32" => Kind::I32,
            "uint32" => Kind::U32,
            "int64" => Kind::I64,
            "uint64" => Kind::U64,
            "float" | "float32" => Kind::F32,
            "double" | "float64" => Kind::F64,
            "pointer" => Kind::Pointer,
            "string" => Kind::String,
            other => return Err(Error::UnsupportedType(format!("{other} cannot cross the component boundary"))),
        })
    }

    /// A type `read` and `write` accept: the primitives Node has `get…`/`set…` accessors for.
    pub(super) fn primitive(name: &str) -> Result<Self, Error> {
        match Kind::parse(name) {
            Ok(kind) if !matches!(kind, Kind::Void | Kind::Bool | Kind::Pointer | Kind::String) => Ok(kind),
            _ => Err(Error::UnsupportedType(format!("{name} is not a primitive node:ffi can read or write"))),
        }
    }

    pub(super) fn is_float(self) -> bool {
        matches!(self, Kind::F32 | Kind::F64)
    }

    /// The C type libffi passes or returns a value of this kind as.
    fn c_type(self) -> Type {
        match self {
            Kind::Void => Type::void(),
            Kind::Bool | Kind::U8 => Type::u8(),
            Kind::I8 => Type::i8(),
            Kind::I16 => Type::i16(),
            Kind::U16 => Type::u16(),
            Kind::I32 => Type::i32(),
            Kind::U32 => Type::u32(),
            Kind::I64 => Type::i64(),
            Kind::U64 => Type::u64(),
            Kind::F32 => Type::f32(),
            Kind::F64 => Type::f64(),
            Kind::Pointer | Kind::String => Type::pointer(),
        }
    }
}

/// One argument, stored as the C type its kind is passed as. libffi reads it through a pointer
/// to this storage, at the width of the declared type.
#[derive(Clone, Copy)]
#[repr(C)]
union Slot {
    i8: i8,
    u8: u8,
    i16: i16,
    u16: u16,
    i32: i32,
    u32: u32,
    i64: i64,
    pointer: usize,
    f32: f32,
    f64: f64,
}

impl Function {
    /// A function at `address` in `library`, to be called as `signature` declares it.
    pub(super) fn define(
        address: usize,
        signature: &Signature,
        library: Arc<libloading::Library>,
    ) -> Result<Self, Error> {
        let arguments = signature.arguments.iter().map(|name| Kind::parse(name)).collect::<Result<Vec<_>, _>>()?;
        if arguments.contains(&Kind::Void) {
            return Err(Error::UnsupportedType("void is not an argument type".into()));
        }
        let function = Self { address, arguments, returns: Kind::parse(&signature.returns)?, _library: library };
        // Refuse a signature that cannot be laid out now rather than at each call.
        function.layout()?;
        Ok(function)
    }

    /// The call's layout under the platform's C calling convention.
    fn layout(&self) -> Result<Cif, Error> {
        Cif::try_new(self.arguments.iter().map(|kind| kind.c_type()), self.returns.c_type())
            .map_err(|error| Error::UnsupportedType(format!("a native signature libffi cannot lay out: {error:?}")))
    }
}

/// The value as the bits of an integer argument of `kind`, extended as the C convention expects.
pub(super) fn integer(kind: Kind, value: &Value) -> Result<i64, Error> {
    let raw: i128 = match value {
        Value::Nothing => 0,
        Value::Boolean(value) => i128::from(*value),
        Value::Int8(value) => i128::from(*value),
        Value::Uint8(value) => i128::from(*value),
        Value::Int16(value) => i128::from(*value),
        Value::Uint16(value) => i128::from(*value),
        Value::Int32(value) => i128::from(*value),
        Value::Uint32(value) => i128::from(*value),
        Value::Int64(value) => i128::from(*value),
        Value::Uint64(value) => i128::from(*value),
        Value::Pointer(value) => i128::from(*value),
        Value::Float32(value) => *value as i128,
        Value::Float64(value) => *value as i128,
        Value::Text(_) => return Err(mismatch(kind)),
    };
    Ok(match kind {
        Kind::Bool => i64::from(raw != 0),
        Kind::I8 => i64::from(raw as i8),
        Kind::U8 => i64::from(raw as u8),
        Kind::I16 => i64::from(raw as i16),
        Kind::U16 => i64::from(raw as u16),
        Kind::I32 => i64::from(raw as i32),
        Kind::U32 => i64::from(raw as u32),
        _ => raw as i64,
    })
}

pub(super) fn float(kind: Kind, value: &Value) -> Result<f64, Error> {
    Ok(match value {
        Value::Float32(value) => f64::from(*value),
        Value::Float64(value) => *value,
        Value::Int8(value) => f64::from(*value),
        Value::Uint8(value) => f64::from(*value),
        Value::Int16(value) => f64::from(*value),
        Value::Uint16(value) => f64::from(*value),
        Value::Int32(value) => f64::from(*value),
        Value::Uint32(value) => f64::from(*value),
        Value::Int64(value) => *value as f64,
        Value::Uint64(value) => *value as f64,
        Value::Pointer(value) => *value as f64,
        Value::Boolean(value) => f64::from(u8::from(*value)),
        Value::Nothing => 0.0,
        Value::Text(_) => return Err(mismatch(kind)),
    })
}

fn mismatch(kind: Kind) -> Error {
    failed("ERR_INVALID_ARG_TYPE", format!("a string cannot be passed as {kind:?}"))
}

/// `value` as an argument of `kind`. A string passed by value is copied into `strings`, which
/// must outlive the call.
fn slot(kind: Kind, value: &Value, strings: &mut Vec<CString>) -> Result<Slot, Error> {
    if let (Kind::String, Value::Text(text)) = (kind, value) {
        let text = CString::new(text.as_str())
            .map_err(|_| failed("ERR_INVALID_ARG_VALUE", "a string argument cannot contain NUL"))?;
        // The buffer is on the heap, so the address holds when the `CString` moves into the list.
        let address = text.as_ptr() as usize;
        strings.push(text);
        return Ok(Slot { pointer: address });
    }
    Ok(match kind {
        Kind::F32 => Slot { f32: float(kind, value)? as f32 },
        Kind::F64 => Slot { f64: float(kind, value)? },
        Kind::Bool | Kind::U8 => Slot { u8: integer(kind, value)? as u8 },
        Kind::I8 => Slot { i8: integer(kind, value)? as i8 },
        Kind::I16 => Slot { i16: integer(kind, value)? as i16 },
        Kind::U16 => Slot { u16: integer(kind, value)? as u16 },
        Kind::I32 => Slot { i32: integer(kind, value)? as i32 },
        Kind::U32 => Slot { u32: integer(kind, value)? as u32 },
        Kind::Pointer | Kind::String => Slot { pointer: integer(kind, value)? as usize },
        _ => Slot { i64: integer(kind, value)? },
    })
}

pub(super) fn invoke(function: &Function, args: &[Value]) -> Result<Value, Error> {
    if args.len() != function.arguments.len() {
        return Err(failed(
            "ERR_INVALID_ARG_VALUE",
            format!("expected {} arguments, received {}", function.arguments.len(), args.len()),
        ));
    }
    let layout = function.layout()?;
    // Strings passed by value live until the call returns.
    let mut strings = Vec::new();
    let slots = function
        .arguments
        .iter()
        .zip(args)
        .map(|(kind, value)| slot(*kind, value, &mut strings))
        .collect::<Result<Vec<_>, _>>()?;
    let arguments: Vec<Arg> = slots.iter().map(Arg::new).collect();
    let code = CodePtr(function.address as *mut c_void);

    // SAFETY: `layout` and `arguments` describe the same signature, each slot holds a value of
    // its declared type, and the result is read as the declared return type. That the function
    // at `address` really has that signature is the guest's claim, which granting this
    // interface accepts; its library is kept loaded by the function itself.
    let result = unsafe {
        match function.returns {
            Kind::Void => {
                layout.call::<()>(code, &arguments);
                Value::Nothing
            }
            Kind::Bool => Value::Boolean(layout.call::<u8>(code, &arguments) != 0),
            Kind::I8 => Value::Int8(layout.call(code, &arguments)),
            Kind::U8 => Value::Uint8(layout.call(code, &arguments)),
            Kind::I16 => Value::Int16(layout.call(code, &arguments)),
            Kind::U16 => Value::Uint16(layout.call(code, &arguments)),
            Kind::I32 => Value::Int32(layout.call(code, &arguments)),
            Kind::U32 => Value::Uint32(layout.call(code, &arguments)),
            Kind::I64 => Value::Int64(layout.call(code, &arguments)),
            Kind::U64 => Value::Uint64(layout.call(code, &arguments)),
            Kind::F32 => Value::Float32(layout.call(code, &arguments)),
            Kind::F64 => Value::Float64(layout.call(code, &arguments)),
            Kind::Pointer | Kind::String => Value::Pointer(layout.call::<usize>(code, &arguments) as u64),
        }
    };
    drop(strings);
    Ok(result)
}

#[cfg(test)]
mod tests {
    use super::{
        super::{load, lookup},
        *,
    };

    fn function(address: usize, library: &Arc<libloading::Library>, arguments: &[&str], returns: &str) -> Function {
        let signature = Signature {
            arguments: arguments.iter().map(|name| (*name).to_owned()).collect(),
            returns: returns.to_owned(),
        };
        Function::define(address, &signature, library.clone()).unwrap()
    }

    /// A function of the process image: libc and libm, which the test binary links.
    fn define(name: &str, arguments: &[&str], returns: &str) -> Function {
        let image = Arc::new(load(None).unwrap());
        function(lookup(&image, name).unwrap(), &image, arguments, returns)
    }

    /// A function of this file, called through the same path as a looked-up one.
    fn local(address: usize, arguments: &[&str], returns: &str) -> Function {
        function(address, &Arc::new(load(None).unwrap()), arguments, returns)
    }

    #[test]
    fn calls_reach_libc_with_each_register_class() {
        let abs = define("abs", &["int32"], "int32");
        assert!(matches!(invoke(&abs, &[Value::Int32(-7)]).unwrap(), Value::Int32(7)));
        let fabs = define("fabs", &["double"], "double");
        assert!(matches!(invoke(&fabs, &[Value::Float64(-2.5)]).unwrap(), Value::Float64(v) if v == 2.5));
        let fabsf = define("fabsf", &["float"], "float");
        assert!(matches!(invoke(&fabsf, &[Value::Float32(-1.5)]).unwrap(), Value::Float32(v) if v == 1.5));
        let strlen = define("strlen", &["string"], "uint64");
        assert!(matches!(invoke(&strlen, &[Value::Text("hello".into())]).unwrap(), Value::Uint64(5)));
    }

    #[test]
    fn calls_mix_integer_and_floating_point_arguments() {
        // double ldexp(double, int), float ldexpf(float, int), double jn(int, double).
        let ldexp = define("ldexp", &["double", "int32"], "double");
        assert!(
            matches!(invoke(&ldexp, &[Value::Float64(1.5), Value::Int32(3)]).unwrap(), Value::Float64(v) if v == 12.0)
        );
        let ldexpf = define("ldexpf", &["float", "int32"], "float");
        assert!(
            matches!(invoke(&ldexpf, &[Value::Float32(0.75), Value::Int32(2)]).unwrap(), Value::Float32(v) if v == 3.0)
        );
        let jn = define("jn", &["int32", "double"], "double");
        assert!(matches!(invoke(&jn, &[Value::Int32(0), Value::Float64(0.0)]).unwrap(), Value::Float64(v) if v == 1.0));
        let fma = define("fma", &["double", "double", "double"], "double");
        let product = invoke(&fma, &[Value::Float64(2.0), Value::Float64(3.0), Value::Float64(4.0)]).unwrap();
        assert!(matches!(product, Value::Float64(v) if v == 10.0));

        // long strtol(const char *, char **, int): a string, a null pointer and an int.
        let strtol = define("strtol", &["string", "pointer", "int32"], "int64");
        let parsed = invoke(&strtol, &[Value::Text("-ff".into()), Value::Pointer(0), Value::Int32(16)]).unwrap();
        assert!(matches!(parsed, Value::Int64(-255)));
    }

    /// `syscall(SYS_mmap, …)` takes seven integer arguments, one more than x86-64 has integer
    /// registers, and the kernel refuses an offset that is not page-aligned: so the result
    /// shows whether the seventh, on the stack, arrived.
    #[cfg(target_os = "linux")]
    #[test]
    fn a_seventh_integer_argument_reaches_libc() {
        let syscall = define("syscall", &["int64", "pointer", "uint64", "int32", "int32", "int32", "int64"], "int64");
        let map = |offset: i64| {
            let arguments = [
                Value::Int64(libc::SYS_mmap),
                Value::Pointer(0),
                Value::Uint64(4096),
                Value::Int32(libc::PROT_READ),
                Value::Int32(libc::MAP_PRIVATE | libc::MAP_ANONYMOUS),
                Value::Int32(-1),
                Value::Int64(offset),
            ];
            match invoke(&syscall, &arguments).unwrap() {
                Value::Int64(address) => address,
                other => panic!("syscall returned {other:?}"),
            }
        };
        assert_eq!(map(1), -1);
        let mapped = map(0);
        assert!(mapped > 0);
        let munmap = define("munmap", &["pointer", "uint64"], "int32");
        assert!(matches!(
            invoke(&munmap, &[Value::Pointer(mapped as u64), Value::Uint64(4096)]).unwrap(),
            Value::Int32(0)
        ));
    }

    /// More integers than either supported convention has integer registers, each of a
    /// different width and weight, so a misplaced or mis-extended one changes the sum.
    extern "C" fn weigh(a: i8, b: u8, c: i16, d: u16, e: i32, f: u32, g: i64, h: u64, i: i32, j: i8, k: i64) -> i64 {
        i64::from(a)
            + 2 * i64::from(b)
            + 3 * i64::from(c)
            + 4 * i64::from(d)
            + 5 * i64::from(e)
            + 6 * i64::from(f)
            + 7 * g
            + 8 * h as i64
            + 9 * i64::from(i)
            + 10 * i64::from(j)
            + 11 * k
    }

    #[test]
    fn integer_arguments_past_the_registers_arrive_in_order() {
        let kinds =
            ["int8", "uint8", "int16", "uint16", "int32", "uint32", "int64", "uint64", "int32", "int8", "int64"];
        let weigh = local(weigh as *const () as usize, &kinds, "int64");
        let arguments = [
            Value::Int8(-1),
            Value::Uint8(200),
            Value::Int16(-300),
            Value::Uint16(60_000),
            Value::Int32(-70_000),
            Value::Uint32(4_000_000_000),
            Value::Int64(-5_000_000_000),
            Value::Uint64(6_000_000_000),
            Value::Int32(-9),
            Value::Int8(-10),
            Value::Int64(11),
        ];
        let expected = super::tests::weigh(
            -1,
            200,
            -300,
            60_000,
            -70_000,
            4_000_000_000,
            -5_000_000_000,
            6_000_000_000,
            -9,
            -10,
            11,
        );
        assert!(matches!(invoke(&weigh, &arguments).unwrap(), Value::Int64(sum) if sum == expected));
    }

    /// Nine of each class, interleaved: past the registers of both classes on both conventions.
    #[allow(clippy::too_many_arguments)]
    extern "C" fn blend(
        a: i32,
        r: f64,
        b: i64,
        s: f32,
        c: u8,
        t: f64,
        d: i16,
        u: f32,
        e: i64,
        v: f64,
        f: u32,
        w: f64,
        g: i32,
        x: f32,
        h: i64,
        y: f64,
        i: i8,
        z: f64,
    ) -> f64 {
        let integers = [i64::from(a), b, i64::from(c), i64::from(d), e, i64::from(f), i64::from(g), h, i64::from(i)];
        let floats = [r, f64::from(s), t, f64::from(u), v, w, f64::from(x), y, z];
        let weighted =
            |values: &[f64]| values.iter().zip(1..).map(|(value, weight)| value * f64::from(weight)).sum::<f64>();
        weighted(&integers.map(|value| value as f64)) + 100.0 * weighted(&floats)
    }

    #[test]
    fn mixed_arguments_past_the_registers_arrive_in_order() {
        let kinds = [
            "int32", "double", "int64", "float", "uint8", "double", "int16", "float", "int64", "double", "uint32",
            "double", "int32", "float", "int64", "double", "int8", "double",
        ];
        let blend = local(blend as *const () as usize, &kinds, "double");
        let arguments = [
            Value::Int32(-1),
            Value::Float64(0.5),
            Value::Int64(2),
            Value::Float32(1.5),
            Value::Uint8(3),
            Value::Float64(-2.5),
            Value::Int16(-4),
            Value::Float32(3.5),
            Value::Int64(5),
            Value::Float64(4.5),
            Value::Uint32(6),
            Value::Float64(-5.5),
            Value::Int32(-7),
            Value::Float32(6.5),
            Value::Int64(8),
            Value::Float64(7.5),
            Value::Int8(-9),
            Value::Float64(8.5),
        ];
        let expected =
            super::tests::blend(-1, 0.5, 2, 1.5, 3, -2.5, -4, 3.5, 5, 4.5, 6, -5.5, -7, 6.5, 8, 7.5, -9, 8.5);
        assert!(matches!(invoke(&blend, &arguments).unwrap(), Value::Float64(sum) if sum == expected));
    }

    #[test]
    fn narrow_results_are_read_at_their_own_width() {
        extern "C" fn narrow(value: i64) -> i8 {
            value as i8
        }
        extern "C" fn truth(value: i32) -> bool {
            value > 0
        }
        let narrow = local(narrow as *const () as usize, &["int64"], "int8");
        assert!(matches!(invoke(&narrow, &[Value::Int64(0x1234_56ff)]).unwrap(), Value::Int8(-1)));
        let truth = local(truth as *const () as usize, &["int32"], "bool");
        assert!(matches!(invoke(&truth, &[Value::Int32(5)]).unwrap(), Value::Boolean(true)));
        assert!(matches!(invoke(&truth, &[Value::Int32(-5)]).unwrap(), Value::Boolean(false)));
    }

    #[test]
    fn mismatched_arguments_are_refused_before_the_call() {
        let fabs = define("fabs", &["double"], "double");
        assert!(invoke(&fabs, &[Value::Text("1.5".into())]).is_err());
        assert!(invoke(&fabs, &[]).is_err());
        let abs = define("abs", &["int32"], "int32");
        assert!(invoke(&abs, &[Value::Text("1".into())]).is_err());
    }
}
