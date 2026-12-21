//! Key transparency for usernames. An account id is its key, so the one thing the server could lie
//! about is which id a @username means. It therefore publishes every claim and release of a username
//! in an append-only log that all clients hold and check (web/src/directory.ts).
//!
//! An entry is 64 bytes: `index` (which name, as a VRF output, so the log can't be searched for names)
//! and `commit` (which id, hidden behind a nonce; the empty id means "released"). The log's head is a
//! hash chain over the entries, starting from the VRF public key, so two clients with the same head
//! hold the same log under the same key.

use sha2::{Digest, Sha256};
use vrf_r255::{Proof, PublicKey, SecretKey};
use wasm_bindgen::prelude::*;

pub const ENTRY: usize = 64;

fn hash(parts: &[&[u8]]) -> [u8; 32] {
    let mut h = Sha256::new();
    for p in parts {
        h.update(p);
    }
    h.finalize().into()
}

/// A VRF secret key from 32 random bytes.
pub fn secret(mut random: [u8; 32]) -> [u8; 32] {
    random[31] &= 0x0f; // below the group order, so always a canonical scalar
    random
}
fn load(secret: &[u8]) -> Option<SecretKey> {
    SecretKey::from_bytes(secret.try_into().ok()?).into()
}
pub fn public(secret: &[u8]) -> Option<[u8; 32]> {
    Some(PublicKey::from(load(secret)?).to_bytes())
}
/// The index of `name`, and the proof that it's the only one this key gives it.
pub fn prove(secret: &[u8], name: &str) -> Option<([u8; 32], [u8; 80])> {
    let sk = load(secret)?;
    let proof = sk.prove(name.as_bytes());
    Some((index(&PublicKey::from(sk), name, &proof)?, proof.to_bytes()))
}
fn index(pk: &PublicKey, name: &str, proof: &Proof) -> Option<[u8; 32]> {
    let out: Option<[u8; 64]> = pk.verify(name.as_bytes(), proof).into();
    out?[..32].try_into().ok()
}
pub fn commit(nonce: &[u8; 32], id: &str) -> [u8; 32] {
    hash(&[b"fog-kt-id-v1", nonce, id.as_bytes()])
}
/// The head of an empty log under this VRF key.
pub fn genesis(public: &[u8]) -> [u8; 32] {
    hash(&[b"fog-kt-v1", public])
}
/// The head after appending `entries` (whole entries only).
pub fn extend(head: [u8; 32], entries: &[u8]) -> [u8; 32] {
    entries.chunks_exact(ENTRY).fold(head, |h, e| hash(&[b"fog-kt-log-v1", &h, e]))
}

/// Check the server's proof for `name` and get its index in the log.
#[wasm_bindgen]
pub fn kt_index(public: &[u8], name: &str, proof: &[u8]) -> Result<Vec<u8>, JsError> {
    let bad = || JsError::new("bad proof");
    let pk = PublicKey::from_bytes(public.try_into().map_err(|_| bad())?).ok_or_else(bad)?;
    let proof = Proof::from_bytes(proof.try_into().map_err(|_| bad())?).ok_or_else(bad)?;
    Ok(index(&pk, name, &proof).ok_or_else(bad)?.to_vec())
}
#[wasm_bindgen]
pub fn kt_commit(nonce: &[u8], id: &str) -> Result<Vec<u8>, JsError> {
    Ok(commit(nonce.try_into().map_err(|_| JsError::new("bad nonce"))?, id).to_vec())
}
#[wasm_bindgen]
pub fn kt_genesis(public: &[u8]) -> Vec<u8> {
    genesis(public).to_vec()
}
#[wasm_bindgen]
pub fn kt_extend(head: &[u8], entries: &[u8]) -> Result<Vec<u8>, JsError> {
    if entries.len() % ENTRY != 0 {
        return Err(JsError::new("bad entries"));
    }
    Ok(extend(head.try_into().map_err(|_| JsError::new("bad head"))?, entries).to_vec())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_name_has_one_provable_index() {
        let sk = secret([0xff; 32]);
        let pk = PublicKey::from_bytes(public(&sk).unwrap()).unwrap();
        let (bob, proof) = prove(&sk, "bob").unwrap();
        let parsed = Proof::from_bytes(proof).unwrap();
        assert_eq!(index(&pk, "bob", &parsed), Some(bob));
        assert_eq!(prove(&sk, "bob").unwrap().0, bob, "stable");
        assert_ne!(prove(&sk, "bab").unwrap().0, bob);
        assert_eq!(index(&pk, "bab", &parsed), None, "a proof is for one name");
        let other = PublicKey::from_bytes(public(&secret([7; 32])).unwrap()).unwrap();
        assert_eq!(index(&other, "bob", &parsed), None, "and one key");
        let mut bent = proof;
        bent[40] ^= 1;
        assert!(Proof::from_bytes(bent).and_then(|p| index(&pk, "bob", &p)).is_none());
    }

    #[test]
    fn heads_pin_every_entry_and_its_place() {
        let (a, b) = ([1u8; ENTRY], [2u8; ENTRY]);
        let start = genesis(&[9; 32]);
        let both = [a, b].concat();
        assert_eq!(extend(start, &both), extend(extend(start, &a), &b), "in one go or in pages");
        assert_ne!(extend(start, &both), extend(start, &[b, a].concat()), "order");
        assert_ne!(extend(start, &both), extend(genesis(&[8; 32]), &both), "key");
        assert_ne!(commit(&[0; 32], "bob"), commit(&[0; 32], ""));
        assert_ne!(commit(&[0; 32], "bob"), commit(&[1; 32], "bob"));
    }
}
