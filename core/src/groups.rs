//! One libsignal Sender Key chain per sending device and group generation.
//! The caller keeps each serialized record in device-local storage, separate from
//! linked history and backups. Sender private keys must never move between devices.
use super::*;
use uuid::Uuid;

#[wasm_bindgen]
pub struct SenderChain {
    sender: ProtocolAddress,
    id: Uuid,
    store: InMemSenderKeyStore,
}

#[wasm_bindgen]
impl SenderChain {
    /// Only a sender creates a fresh chain. Export its distribution before encrypting.
    pub fn create(sender: &str, device: u32) -> R<SenderChain> {
        Ok(Self {
            sender: addr(sender, device)?,
            id: uuid::Builder::from_random_bytes(rand::random()).into_uuid(),
            store: InMemSenderKeyStore::new(),
        })
    }

    /// Accept a distribution delivered inside an authenticated pairwise Signal session.
    /// Never replace an existing record with a repeated distribution (it could rewind it).
    pub fn accept(sender: &str, device: u32, distribution: &[u8]) -> R<SenderChain> {
        let sender = addr(sender, device)?;
        let message = SenderKeyDistributionMessage::try_from(distribution).map_err(err)?;
        let id = message.distribution_id().map_err(err)?;
        let mut store = InMemSenderKeyStore::new();
        sync(process_sender_key_distribution_message(
            &sender, &message, &mut store,
        ))
        .map_err(err)?;
        Ok(Self { sender, id, store })
    }

    pub fn load(sender: &str, device: u32, id: &str, bytes: &[u8]) -> R<SenderChain> {
        let sender = addr(sender, device)?;
        let id = Uuid::parse_str(id).map_err(err)?;
        let record = SenderKeyRecord::deserialize(bytes).map_err(err)?;
        let mut store = InMemSenderKeyStore::new();
        sync(store.store_sender_key(&sender, id, &record)).map_err(err)?;
        Ok(Self { sender, id, store })
    }

    pub fn save(&mut self) -> R<Vec<u8>> {
        sync(self.store.load_sender_key(&self.sender, self.id))
            .map_err(err)?
            .ok_or_else(|| err("missing sender key"))?
            .serialize()
            .map_err(err)
    }

    #[wasm_bindgen(getter)]
    pub fn id(&self) -> String {
        self.id.to_string()
    }

    pub fn message_id(bytes: &[u8]) -> R<String> {
        Ok(SenderKeyMessage::try_from(bytes)
            .map_err(err)?
            .distribution_id()
            .to_string())
    }

    pub fn distribution(&mut self) -> R<Vec<u8>> {
        let d = sync(create_sender_key_distribution_message(
            &self.sender,
            self.id,
            &mut self.store,
            &mut rand::rng(),
        ))
        .map_err(err)?;
        Ok(d.serialized().to_vec())
    }

    pub fn encrypt(&mut self, plaintext: &[u8]) -> R<Vec<u8>> {
        let m = sync(group_encrypt(
            &mut self.store,
            &self.sender,
            self.id,
            plaintext,
            &mut rand::rng(),
        ))
        .map_err(err)?;
        Ok(m.serialized().to_vec())
    }

    pub fn decrypt(&mut self, ciphertext: &[u8]) -> R<Vec<u8>> {
        sync(group_decrypt(ciphertext, &mut self.store, &self.sender)).map_err(err)
    }
}

/// Unsealed routing data. The inner message still needs group_decrypt and
/// membership checks before any payload can be acted on.
#[wasm_bindgen(getter_with_clone)]
pub struct GroupEnvelope {
    pub sender: String,
    pub device: u32,
    pub group: String,
    pub ciphertext: Vec<u8>,
}

#[wasm_bindgen]
impl Account {
    /// Independently seal the same signed Sender Key ciphertext for each destination.
    /// The relay sees neither a shared group id nor identical ciphertexts.
    pub fn seal_group(
        &self,
        peer: &str,
        device: u32,
        group: &str,
        ciphertext: &[u8],
        cert: &[u8],
    ) -> R<Vec<u8>> {
        let content = UnidentifiedSenderMessageContent::new(
            CiphertextMessageType::SenderKey,
            SenderCertificate::deserialize(cert).map_err(err)?,
            ciphertext.to_vec(),
            ContentHint::Default,
            Some(group.as_bytes().to_vec()),
        )
        .map_err(err)?;
        sync(sealed_sender_encrypt_from_usmc(
            &addr(peer, device)?,
            &content,
            &self.st.ids,
            &mut rand::rng(),
        ))
        .map_err(err)
    }

    pub fn unseal_group(&self, data: &[u8], trust_root: &[u8], now_ms: f64) -> R<GroupEnvelope> {
        let content = sync(sealed_sender_decrypt_to_usmc(data, &self.st.ids)).map_err(err)?;
        let trust = PublicKey::deserialize(trust_root).map_err(err)?;
        let cert = content.sender().map_err(err)?;
        let sender = cert.sender_uuid().map_err(err)?;
        if content.msg_type().map_err(err)? != CiphertextMessageType::SenderKey
            || !cert
                .validate(&trust, Timestamp::from_epoch_millis(now_ms as u64))
                .map_err(err)?
            || sender == self.id
            || id_key(sender).map_err(err)?.public_key() != &cert.key().map_err(err)?
        {
            return Err(err("invalid sealed group sender"));
        }
        let group = content
            .group_id()
            .map_err(err)?
            .ok_or_else(|| err("missing group"))?;
        Ok(GroupEnvelope {
            sender: sender.to_owned(),
            device: cert.sender_device_id().map_err(err)?.into(),
            group: std::str::from_utf8(group).map_err(err)?.to_owned(),
            ciphertext: content.contents().map_err(err)?.to_vec(),
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn share_once_forward_only_and_survive_restart() {
        let mut tx = SenderChain::create("alice", 2).unwrap();
        let initial = tx.distribution().unwrap();
        let mut bob = SenderChain::accept("alice", 2, &initial).unwrap();
        let one = tx.encrypt(b"one").unwrap();
        let mut tx = SenderChain::load("alice", 2, &tx.id(), &tx.save().unwrap()).unwrap();
        let mut carol = SenderChain::accept("alice", 2, &tx.distribution().unwrap()).unwrap();
        let two = tx.encrypt(b"two").unwrap();
        assert_eq!(SenderChain::message_id(&two).unwrap(), tx.id());
        assert!(carol.decrypt(&one).is_err());
        assert_eq!(carol.decrypt(&two).unwrap(), b"two");
        assert_eq!(bob.decrypt(&two).unwrap(), b"two");
        let mut bob = SenderChain::load("alice", 2, &bob.id(), &bob.save().unwrap()).unwrap();
        assert_eq!(bob.decrypt(&one).unwrap(), b"one");
        assert!(bob.decrypt(&one).is_err());
        assert!(bob.encrypt(b"impersonate").is_err());
        let mut next = SenderChain::create("alice", 2).unwrap();
        let mut rx = SenderChain::accept("alice", 2, &next.distribution().unwrap()).unwrap();
        let three = next.encrypt(b"three").unwrap();
        assert!(bob.decrypt(&three).is_err());
        let mut tampered = three.clone();
        *tampered.last_mut().unwrap() ^= 1;
        assert!(rx.decrypt(&tampered).is_err());
        assert_eq!(rx.decrypt(&three).unwrap(), b"three");
    }

    #[test]
    fn sealed_group_envelopes_require_a_valid_sender_and_an_intended_recipient() {
        let alice = Account::create(&new_mnemonic(), 1.0).unwrap();
        let bob = Account::create(&new_mnemonic(), 1.0).unwrap();
        let carol = Account::create(&new_mnemonic(), 1.0).unwrap();
        let (root, trust) = sealed::new_trust_root();
        let (server, key) = sealed::server_certificate(&root, 1).unwrap();
        let cert = sealed::sender_certificate(&server, &key, &alice.id(), 1, 100).unwrap();
        let mut tx = SenderChain::create(&alice.id(), 1).unwrap();
        let mut rx = SenderChain::accept(&alice.id(), 1, &tx.distribution().unwrap()).unwrap();
        let m = tx.encrypt(b"hello").unwrap();
        let a = alice.seal_group(&bob.id(), 1, "group", &m, &cert).unwrap();
        let b = alice.seal_group(&bob.id(), 1, "group", &m, &cert).unwrap();
        assert_ne!(a, b);
        assert!(carol.unseal_group(&a, &trust, 50.0).is_err());
        assert!(bob.unseal_group(&a, &trust, 101.0).is_err());
        assert!(
            bob.unseal_group(&a, &sealed::new_trust_root().1, 50.0)
                .is_err()
        );
        let forged = sealed::sender_certificate(&server, &key, &carol.id(), 1, 100).unwrap();
        assert!(
            bob.unseal_group(
                &alice
                    .seal_group(&bob.id(), 1, "group", &m, &forged)
                    .unwrap(),
                &trust,
                50.0
            )
            .is_err()
        );
        let opened = bob.unseal_group(&a, &trust, 50.0).unwrap();
        assert_eq!(
            (opened.sender, opened.device, opened.group.as_str()),
            (alice.id(), 1, "group")
        );
        assert_eq!(rx.decrypt(&opened.ciphertext).unwrap(), b"hello");
    }
}
