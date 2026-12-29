//! Small local security worker: owner-token checks and AES-256-GCM sealing.
use aes_gcm::aead::{Aead, AeadCore, KeyInit, OsRng};
use aes_gcm::{Aes256Gcm, Nonce};
use base64::{engine::general_purpose::STANDARD as B64, Engine};
use serde::Deserialize;
use serde_json::{json, Value};
use std::io::Read;
use subtle::ConstantTimeEq;
use tiny_http::{Method, Request, Response, Server};

#[derive(Deserialize)]
struct Config {
    bind: String,
    max_body_bytes: u64,
}

struct Secrets {
    token: String,
    cipher: Option<Aes256Gcm>,
}

fn token_ok(expected: &str, given: &str) -> bool {
    !expected.is_empty() && bool::from(expected.as_bytes().ct_eq(given.as_bytes()))
}

fn seal(cipher: &Aes256Gcm, text: &str) -> Option<Value> {
    let nonce = Aes256Gcm::generate_nonce(&mut OsRng);
    let data = cipher.encrypt(&nonce, text.as_bytes()).ok()?;
    Some(json!({ "iv": B64.encode(nonce), "data": B64.encode(data) }))
}

fn open(cipher: &Aes256Gcm, iv: &str, data: &str) -> Option<String> {
    let iv = B64.decode(iv).ok()?;
    if iv.len() != 12 {
        return None;
    }
    let plain = cipher
        .decrypt(Nonce::from_slice(&iv), B64.decode(data).ok()?.as_slice())
        .ok()?;
    String::from_utf8(plain).ok()
}

/// Returns (HTTP status, JSON body) for one request.
fn handle(secrets: &Secrets, path: &str, auth: &str, body: &Value) -> (u16, Value) {
    let field = |name: &str| body.get(name).and_then(Value::as_str).unwrap_or("");
    match path {
        "/health" => (200, json!({ "ok": true })),
        "/verify" => (200, json!({ "ok": token_ok(&secrets.token, field("token")) })),
        "/seal" | "/open" => {
            if !token_ok(&secrets.token, auth) {
                return (401, json!({ "error": "wrong token" }));
            }
            let Some(cipher) = &secrets.cipher else {
                return (503, json!({ "error": "ALTRON_WORKER_KEY not set" }));
            };
            let result = if path == "/seal" {
                seal(cipher, field("text"))
            } else {
                open(cipher, field("iv"), field("data")).map(|text| json!({ "text": text }))
            };
            match result {
                Some(value) => (200, value),
                None => (400, json!({ "error": "could not process" })),
            }
        }
        _ => (404, json!({ "error": "not found" })),
    }
}

fn serve(secrets: &Secrets, limit: u64, mut request: Request) {
    let auth = request
        .headers()
        .iter()
        .find(|h| h.field.equiv("X-Altron-Token"))
        .map(|h| h.value.as_str().to_string())
        .unwrap_or_default();
    let path = request.url().to_string();
    let mut raw = Vec::new();
    let read = request.as_reader().take(limit + 1).read_to_end(&mut raw);
    let (status, body) = if read.is_err() || raw.len() as u64 > limit {
        (413, json!({ "error": "body too large" }))
    } else if path != "/health" && *request.method() != Method::Post {
        (405, json!({ "error": "use POST" }))
    } else {
        let parsed = serde_json::from_slice(&raw).unwrap_or(Value::Null);
        handle(secrets, &path, &auth, &parsed)
    };
    let response = Response::from_string(body.to_string()).with_status_code(status);
    let _ = request.respond(response); // a dropped client is not an error
}

fn main() -> Result<(), Box<dyn std::error::Error + Send + Sync>> {
    let path = std::env::args().nth(1).unwrap_or_else(|| "config.toml".into());
    let config: Config = toml::from_str(&std::fs::read_to_string(path)?)?;
    let token = std::env::var("ALTRON_OWNER_TOKEN").unwrap_or_default();
    if token.is_empty() {
        return Err("Set ALTRON_OWNER_TOKEN".into());
    }
    let cipher = match std::env::var("ALTRON_WORKER_KEY") {
        Ok(key) => Some(
            Aes256Gcm::new_from_slice(&B64.decode(key.trim())?)
                .map_err(|_| "ALTRON_WORKER_KEY must be 32 bytes")?,
        ),
        Err(_) => None,
    };
    let secrets = Secrets { token, cipher };
    let server = Server::http(&config.bind)?;
    println!("core-worker listening on {}", config.bind);
    for request in server.incoming_requests() {
        serve(&secrets, config.max_body_bytes, request);
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn secrets() -> Secrets {
        Secrets {
            token: "t".into(),
            cipher: Some(Aes256Gcm::new_from_slice(&[7u8; 32]).unwrap()),
        }
    }

    #[test]
    fn verifies_token() {
        assert!(token_ok("abc", "abc"));
        assert!(!token_ok("abc", "abd"));
        assert!(!token_ok("", ""));
    }

    #[test]
    fn seals_and_opens() {
        let s = secrets();
        let (_, sealed) = handle(&s, "/seal", "t", &json!({ "text": "hello" }));
        let (status, opened) = handle(&s, "/open", "t", &sealed);
        assert_eq!((status, opened["text"].as_str()), (200, Some("hello")));
    }

    #[test]
    fn rejects_wrong_token() {
        assert_eq!(handle(&secrets(), "/seal", "x", &json!({})).0, 401);
    }
}
