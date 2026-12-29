use snow::{Builder, HandshakeState, TransportState};
use wasm_bindgen::prelude::*;
use zeroize::Zeroize;

const SUITE: &str = "Noise_XX_25519_AESGCM_SHA256";
const LIMIT: usize = 4096;
type Result<T> = std::result::Result<T, JsError>;

// One object per dedicated worker. No key export or persistent static identity.
#[wasm_bindgen]
pub struct Session {
    handshake: Option<HandshakeState>,
    transport: Option<TransportState>,
}

#[wasm_bindgen]
impl Session {
    #[wasm_bindgen(constructor)]
    pub fn new(initiator: bool, context: &[u8]) -> Result<Session> {
        let builder = Builder::new(SUITE.parse()?).prologue(context)?;
        let mut key = builder.generate_keypair()?;
        let b = builder.local_private_key(&key.private)?;
        let hs = if initiator {
            b.build_initiator()
        } else {
            b.build_responder()
        };
        key.private.zeroize();
        Ok(Self {
            handshake: Some(hs?),
            transport: None,
        })
    }

    pub fn write_step(&mut self) -> Result<Vec<u8>> {
        let hs = self.handshake.as_mut().ok_or(JsError::new("BAD_ORDER"))?;
        let mut out = vec![0; LIMIT];
        let len = hs.write_message(&[], &mut out)?;
        out.truncate(len);
        Ok(out)
    }

    pub fn read_step(&mut self, bytes: &[u8]) -> Result<()> {
        let hs = self.handshake.as_mut().ok_or(JsError::new("BAD_ORDER"))?;
        if bytes.len() > LIMIT || hs.read_message(bytes, &mut [0; LIMIT])? != 0 {
            return Err(JsError::new("BAD_FRAME"));
        }
        Ok(())
    }

    pub fn finish(&mut self) -> Result<Vec<u8>> {
        let hs = self.handshake.take().ok_or(JsError::new("BAD_ORDER"))?;
        let digest = hs.get_handshake_hash().to_vec();
        self.transport = Some(hs.into_transport_mode()?);
        Ok(digest)
    }

    pub fn seal(&mut self, bytes: &[u8]) -> Result<Vec<u8>> {
        let session = self.transport.as_mut().ok_or(JsError::new("BAD_ORDER"))?;
        let mut out = vec![0; LIMIT];
        let len = session.write_message(bytes, &mut out)?;
        out.truncate(len);
        Ok(out)
    }

    pub fn open(&mut self, bytes: &[u8]) -> Result<Vec<u8>> {
        let session = self.transport.as_mut().ok_or(JsError::new("BAD_ORDER"))?;
        let mut out = vec![0; LIMIT];
        let len = session.read_message(bytes, &mut out)?;
        out.truncate(len);
        Ok(out)
    }
}
