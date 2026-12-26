//! Inspect keys while deserializing, before an object can overwrite them.
use serde::de::{self, DeserializeSeed, Deserializer, MapAccess, SeqAccess, Visitor};
use serde_json::{Map, Value};
use std::fmt;

pub fn parse(text: &str) -> serde_json::Result<Value> {
    let mut stream = serde_json::Deserializer::from_str(text);
    let value = Depth(0).deserialize(&mut stream)?;
    stream.end()?;
    Ok(value)
}

#[derive(Clone, Copy)]
struct Depth(u8);

impl<'de> DeserializeSeed<'de> for Depth {
    type Value = Value;
    fn deserialize<D: Deserializer<'de>>(self, d: D) -> Result<Value, D::Error> {
        d.deserialize_any(self)
    }
}

impl<'de> Visitor<'de> for Depth {
    type Value = Value;
    fn expecting(&self, f: &mut fmt::Formatter) -> fmt::Result {
        f.write_str("a JSON value")
    }
    fn visit_unit<E>(self) -> Result<Value, E> {
        Ok(Value::Null)
    }
    fn visit_str<E>(self, v: &str) -> Result<Value, E> {
        Ok(v.into())
    }
    fn visit_bool<E>(self, v: bool) -> Result<Value, E> {
        Ok(v.into())
    }
    fn visit_i64<E>(self, v: i64) -> Result<Value, E> {
        Ok(v.into())
    }
    fn visit_u64<E>(self, v: u64) -> Result<Value, E> {
        Ok(v.into())
    }
    fn visit_f64<E: de::Error>(self, v: f64) -> Result<Value, E> {
        Ok(v.into())
    }
    fn visit_seq<A: SeqAccess<'de>>(self, mut seq: A) -> Result<Value, A::Error> {
        if self.0 >= 16 {
            return Err(de::Error::custom("depth"));
        }
        let mut values = vec![];
        while let Some(v) = seq.next_element_seed(Depth(self.0 + 1))? {
            values.push(v);
        }
        Ok(Value::Array(values))
    }
    fn visit_map<A: MapAccess<'de>>(self, mut map: A) -> Result<Value, A::Error> {
        if self.0 >= 16 {
            return Err(de::Error::custom("depth"));
        }
        let mut values = Map::new();
        while let Some(key) = map.next_key::<String>()? {
            if values.contains_key(&key) {
                return Err(de::Error::custom("duplicate key"));
            }
            values.insert(key, map.next_value_seed(Depth(self.0 + 1))?);
        }
        Ok(Value::Object(values))
    }
}

// The Node certificate probe has fractional milliseconds. The v1 wire
// format, including version numbers, accepts only integer tokens.
pub fn integers(value: &Value) -> bool {
    match value {
        Value::Number(n) => !n.is_f64(),
        Value::Object(map) => map.values().all(integers),
        Value::Array(items) => items.iter().all(integers),
        _ => true,
    }
}
