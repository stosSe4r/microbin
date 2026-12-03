use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

pub const MAX_ENVELOPE: usize = 4 * 1024 * 1024;

/// Versioned WebCrypto envelope. Only ciphertext and public KDF parameters reach the server.
#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct Envelope {
    pub v: u8,
    pub salt: String,
    pub nonce: String,
    pub manifest: String,
    pub delete_hash: String,
}

fn hex(value: &str, bytes: usize) -> bool {
    value.len() == bytes * 2 && value.bytes().all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
}

pub fn parse(bytes: &[u8]) -> Result<Envelope, &'static str> {
    if bytes.len() > MAX_ENVELOPE { return Err("Encrypted metadata too large"); }
    let value: Envelope = serde_json::from_slice(bytes).map_err(|_| "Invalid encrypted metadata")?;
    if value.v != 1 || !hex(&value.salt, 16) || !hex(&value.nonce, 8)
        || !hex(&value.delete_hash, 32) || value.manifest.len() < 32
        || value.manifest.len() % 2 != 0 || !hex(&value.manifest, value.manifest.len() / 2)
    { return Err("Unsupported encrypted metadata"); }
    Ok(value)
}

impl Envelope {
    pub fn can_remove(&self, token: &str) -> bool {
        if !hex(token, 32) { return false; }
        let hash = format!("{:x}", Sha256::digest(token.as_bytes()));
        hash.bytes().zip(self.delete_hash.bytes()).fold(0u8, |diff, (a,b)| diff | (a ^ b)) == 0
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn versioned_envelope_and_removal_capability() {
        let token = "ab".repeat(32);
        let value = serde_json::json!({"v":1,"salt":"aa".repeat(16),"nonce":"bb".repeat(8),"manifest":"cc".repeat(16),"delete_hash":format!("{:x}",Sha256::digest(token.as_bytes()))});
        let envelope = parse(value.to_string().as_bytes()).unwrap();
        assert!(envelope.can_remove(&token));
        assert!(!envelope.can_remove(&"cd".repeat(32)));
        let mut invalid = value.clone(); invalid["v"] = 2.into();
        assert!(parse(invalid.to_string().as_bytes()).is_err());
        invalid = value; invalid["password"] = "should never arrive".into();
        assert!(parse(invalid.to_string().as_bytes()).is_err());
    }
}
