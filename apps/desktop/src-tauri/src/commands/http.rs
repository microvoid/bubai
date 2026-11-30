use base64::Engine;
use reqwest::header::{HeaderMap, HeaderName, HeaderValue};
use serde::{Deserialize, Serialize};
use std::str::FromStr;
use tauri::State;

#[derive(Clone)]
pub struct HttpClientState {
    pub client: reqwest::Client,
}

impl HttpClientState {
    pub fn new() -> Self {
        let client = reqwest::Client::builder()
            .pool_max_idle_per_host(16)
            .build()
            .expect("failed to build reqwest client");
        Self { client }
    }
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HttpFetchRequest {
    pub url: String,
    pub method: String,
    pub headers: Vec<(String, String)>,
    pub body_base64: Option<String>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct HttpFetchResponse {
    pub status: u16,
    pub headers: Vec<(String, String)>,
    pub body_base64: String,
}

/// Native Rust HTTP transport via `reqwest` (Buzz-style):
/// bypasses WKWebView CORS & ITP restrictions and reuses a native HTTP/2 connection pool.
#[tauri::command]
pub async fn http_fetch(
    state: State<'_, HttpClientState>,
    req: HttpFetchRequest,
) -> Result<HttpFetchResponse, String> {
    let parsed = url::Url::parse(&req.url).map_err(|e| format!("Invalid URL: {e}"))?;
    match parsed.scheme() {
        "http" | "https" => {}
        other => return Err(format!("Unsupported URL scheme: {other}")),
    }

    let method = reqwest::Method::from_str(&req.method.to_uppercase())
        .map_err(|e| format!("Invalid HTTP method: {e}"))?;

    let mut headers = HeaderMap::new();
    for (k, v) in &req.headers {
        let lower = k.to_ascii_lowercase();
        if lower == "host" || lower == "content-length" || lower == "origin" {
            continue;
        }
        if let (Ok(name), Ok(val)) = (
            HeaderName::from_bytes(k.as_bytes()),
            HeaderValue::from_str(v),
        ) {
            headers.append(name, val);
        }
    }

    let mut builder = state.client.request(method, parsed).headers(headers);
    if let Some(b64) = req.body_base64 {
        let bytes = base64::engine::general_purpose::STANDARD
            .decode(b64)
            .map_err(|e| format!("Invalid base64 body: {e}"))?;
        builder = builder.body(bytes);
    }

    let resp = builder
        .send()
        .await
        .map_err(|e| format!("HTTP request failed: {e}"))?;

    let status = resp.status().as_u16();
    let mut resp_headers = Vec::new();
    for (k, v) in resp.headers() {
        let lower = k.as_str().to_ascii_lowercase();
        // reqwest transparently decompresses gzip bodies; strip content-encoding/length
        if lower == "content-encoding" || lower == "content-length" || lower == "transfer-encoding" {
            continue;
        }
        if let Ok(val) = v.to_str() {
            resp_headers.push((k.as_str().to_string(), val.to_string()));
        }
    }

    let body_bytes = resp
        .bytes()
        .await
        .map_err(|e| format!("Failed to read HTTP response body: {e}"))?;
    let body_base64 = base64::engine::general_purpose::STANDARD.encode(&body_bytes);

    Ok(HttpFetchResponse {
        status,
        headers: resp_headers,
        body_base64,
    })
}
