use crate::commands::auth::{configured_server_urls, DesktopAuthState};
use base64::Engine;
use reqwest::header::{HeaderMap, HeaderName, HeaderValue};
use serde::{Deserialize, Serialize};
use std::net::{Ipv4Addr, Ipv6Addr};
use std::str::FromStr;
use tauri::{AppHandle, State};

/// Cap native `http_fetch` request/response bodies at 64 MiB to prevent unbounded OOM.
pub const MAX_HTTP_BODY_BYTES: usize = 64 * 1024 * 1024;
const MAX_REDIRECT_HOPS: usize = 5;

fn url_origin(parsed: &url::Url) -> Option<String> {
    if !matches!(parsed.scheme(), "http" | "https") {
        return None;
    }
    let host = parsed.host_str()?;
    match parsed.port() {
        Some(port) => Some(format!("{}://{}:{}", parsed.scheme(), host.to_ascii_lowercase(), port)),
        None => Some(format!("{}://{}", parsed.scheme(), host.to_ascii_lowercase())),
    }
}

fn is_cloud_metadata_ipv4(ip: Ipv4Addr) -> bool {
    ip == Ipv4Addr::new(169, 254, 169, 254)
        || ip == Ipv4Addr::new(100, 100, 100, 200)
        || ip == Ipv4Addr::new(169, 254, 170, 2)
}

fn is_cloud_metadata_host(host: &url::Host<&str>) -> bool {
    match host {
        url::Host::Ipv4(ip) => is_cloud_metadata_ipv4(*ip),
        url::Host::Ipv6(ip) => {
            if let Some(mapped) = ip.to_ipv4_mapped() {
                return is_cloud_metadata_ipv4(mapped);
            }
            *ip == Ipv6Addr::new(0xfd00, 0x0ec2, 0, 0, 0, 0, 0, 0x0254)
        }
        url::Host::Domain(domain) => {
            let d = domain.trim_end_matches('.').to_ascii_lowercase();
            matches!(
                d.as_str(),
                "metadata.google.internal" | "metadata" | "instance-data"
            )
        }
    }
}

fn is_unspecified_host(host: &url::Host<&str>) -> bool {
    match host {
        url::Host::Ipv4(ip) => ip.is_unspecified(),
        url::Host::Ipv6(ip) => {
            if let Some(mapped) = ip.to_ipv4_mapped() {
                return mapped.is_unspecified();
            }
            ip.is_unspecified()
        }
        url::Host::Domain(_) => false,
    }
}

fn is_private_or_local_ipv4(ip: Ipv4Addr) -> bool {
    let octets = ip.octets();
    let is_cgnat = octets[0] == 100 && (octets[1] & 0xc0) == 64;
    ip.is_loopback()
        || ip.is_unspecified()
        || ip.is_private()
        || ip.is_link_local()
        || is_cgnat
}

fn is_local_or_private_host(host: &url::Host<&str>) -> bool {
    match host {
        url::Host::Ipv4(ip) => is_private_or_local_ipv4(*ip),
        url::Host::Ipv6(ip) => {
            if let Some(mapped) = ip.to_ipv4_mapped() {
                return is_private_or_local_ipv4(mapped);
            }
            let first = ip.segments()[0];
            ip.is_loopback()
                || ip.is_unspecified()
                || (first & 0xfe00) == 0xfc00
                || (first & 0xffc0) == 0xfe80
        }
        url::Host::Domain(domain) => {
            let d = domain.trim_end_matches('.').to_ascii_lowercase();
            d == "localhost" || d.ends_with(".localhost") || d.ends_with(".local")
        }
    }
}

pub fn validate_http_fetch_url(
    raw_url: &str,
    allowed_server_urls: &[String],
    allow_dev_local: bool,
) -> Result<url::Url, String> {
    let parsed = url::Url::parse(raw_url.trim()).map_err(|e| format!("Invalid URL: {e}"))?;
    match parsed.scheme() {
        "http" | "https" => {}
        other => return Err(format!("Unsupported URL scheme: {other}")),
    }
    if !parsed.username().is_empty() || parsed.password().is_some() {
        return Err("URLs with embedded credentials are not allowed".into());
    }
    let host = parsed
        .host()
        .ok_or_else(|| "URL must specify a valid host".to_string())?;

    if is_cloud_metadata_host(&host) {
        return Err("Blocked HTTP request to cloud metadata endpoint".into());
    }

    if is_local_or_private_host(&host) {
        let Some(target_origin) = url_origin(&parsed) else {
            return Err("Invalid URL origin".into());
        };
        let explicitly_allowed = allowed_server_urls.iter().any(|configured| {
            url::Url::parse(configured.trim())
                .ok()
                .and_then(|u| url_origin(&u))
                .as_deref()
                == Some(target_origin.as_str())
        });
        // Never allow 0.0.0.0 / :: via debug fallback unless explicitly configured.
        let dev_allowed = allow_dev_local && !is_unspecified_host(&host);
        if !explicitly_allowed && !dev_allowed {
            return Err(format!(
                "Blocked HTTP request to unconfigured local/private origin: {target_origin}"
            ));
        }
    }

    Ok(parsed)
}

#[derive(Clone)]
pub struct HttpClientState {
    pub client: reqwest::Client,
}

impl HttpClientState {
    pub fn new() -> Self {
        let redirect_policy = reqwest::redirect::Policy::custom(|attempt| {
            if attempt.previous().len() >= MAX_REDIRECT_HOPS {
                return attempt.error("Too many HTTP redirects");
            }
            let target = attempt.url();
            if !matches!(target.scheme(), "http" | "https") {
                return attempt.error("Unsupported redirect URL scheme");
            }
            let Some(host) = target.host() else {
                return attempt.error("Redirect target missing host");
            };
            if is_cloud_metadata_host(&host) {
                return attempt.error("Blocked redirect to cloud metadata endpoint");
            }
            if is_local_or_private_host(&host) {
                let prev_origin = attempt.previous().last().and_then(url_origin);
                let next_origin = url_origin(target);
                if prev_origin.is_none() || prev_origin != next_origin {
                    return attempt.error("Blocked cross-origin redirect to local/private host");
                }
            }
            attempt.follow()
        });

        let client = reqwest::Client::builder()
            .pool_max_idle_per_host(16)
            .redirect(redirect_policy)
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
/// bypasses WKWebView CORS & ITP restrictions and reuses a native HTTP/2 connection pool,
/// while enforcing SSRF protection against metadata & unconfigured local/private hosts.
#[tauri::command]
pub async fn http_fetch(
    app: AppHandle,
    auth: State<'_, DesktopAuthState>,
    state: State<'_, HttpClientState>,
    req: HttpFetchRequest,
) -> Result<HttpFetchResponse, String> {
    let allowed_servers = configured_server_urls(&app, &auth);
    let parsed = validate_http_fetch_url(&req.url, &allowed_servers, cfg!(debug_assertions))?;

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
        let max_b64_len = (MAX_HTTP_BODY_BYTES / 3 + 1) * 4;
        if b64.len() > max_b64_len {
            return Err(format!(
                "Request body exceeds {} MiB limit",
                MAX_HTTP_BODY_BYTES / (1024 * 1024)
            ));
        }
        let bytes = base64::engine::general_purpose::STANDARD
            .decode(b64)
            .map_err(|e| format!("Invalid base64 body: {e}"))?;
        if bytes.len() > MAX_HTTP_BODY_BYTES {
            return Err(format!(
                "Request body exceeds {} MiB limit",
                MAX_HTTP_BODY_BYTES / (1024 * 1024)
            ));
        }
        builder = builder.body(bytes);
    }

    let mut resp = builder
        .send()
        .await
        .map_err(|e| format!("HTTP request failed: {e}"))?;

    if let Some(content_len) = resp.content_length() {
        if content_len > MAX_HTTP_BODY_BYTES as u64 {
            return Err(format!(
                "HTTP response body ({content_len} bytes) exceeds {} MiB limit",
                MAX_HTTP_BODY_BYTES / (1024 * 1024)
            ));
        }
    }

    let status = resp.status().as_u16();
    let mut resp_headers = Vec::new();
    for (k, v) in resp.headers() {
        let lower = k.as_str().to_ascii_lowercase();
        // reqwest transparently decompresses gzip bodies; strip content-encoding/length
        if lower == "content-encoding" || lower == "content-length" || lower == "transfer-encoding"
        {
            continue;
        }
        if let Ok(val) = v.to_str() {
            resp_headers.push((k.as_str().to_string(), val.to_string()));
        }
    }

    let initial_cap = resp
        .content_length()
        .map(|l| (l as usize).min(MAX_HTTP_BODY_BYTES))
        .unwrap_or(0);
    let mut body_bytes = Vec::with_capacity(initial_cap);
    while let Some(chunk) = resp
        .chunk()
        .await
        .map_err(|e| format!("Failed to read HTTP response body: {e}"))?
    {
        if body_bytes.len().saturating_add(chunk.len()) > MAX_HTTP_BODY_BYTES {
            return Err(format!(
                "HTTP response body exceeds {} MiB limit",
                MAX_HTTP_BODY_BYTES / (1024 * 1024)
            ));
        }
        body_bytes.extend_from_slice(&chunk);
    }
    let body_base64 = base64::engine::general_purpose::STANDARD.encode(&body_bytes);

    Ok(HttpFetchResponse {
        status,
        headers: resp_headers,
        body_base64,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn blocks_cloud_metadata_endpoints_unconditionally() {
        let configured = vec![
            "http://169.254.169.254".to_string(),
            "http://100.100.100.200".to_string(),
            "http://metadata.google.internal".to_string(),
        ];
        for bad in [
            "http://169.254.169.254/latest/meta-data/",
            "http://100.100.100.200/latest/meta-data/",
            "http://169.254.170.2/v2/credentials",
            "http://metadata.google.internal/computeMetadata/v1/",
            "http://metadata.google.internal./computeMetadata/v1/",
            "http://[::ffff:169.254.169.254]/latest/meta-data/",
            "http://[::ffff:100.100.100.200]/latest/meta-data/",
            "http://[fd00:ec2::254]/latest/meta-data/",
        ] {
            assert!(
                validate_http_fetch_url(bad, &configured, false).is_err(),
                "expected {bad} to be blocked in release mode"
            );
            assert!(
                validate_http_fetch_url(bad, &configured, true).is_err(),
                "expected {bad} to be blocked even in debug mode"
            );
        }
    }

    #[test]
    fn blocks_unconfigured_local_and_private_hosts_but_allows_exact_configured_origin() {
        let empty: Vec<String> = Vec::new();
        for local in [
            "http://127.0.0.1:7891/api/bots",
            "http://127.0.0.2:8080/internal",
            "http://localhost:4000/api/instance",
            "http://sub.localhost:4000/api/instance",
            "http://[::1]:4000/api/instance",
            "http://0.0.0.0:4000/api/instance",
            "http://192.168.1.50:4000/api/instance",
            "http://10.0.0.12:8080/admin",
            "http://172.16.5.4/secret",
            "http://169.254.10.20/link-local",
            "http://[fe80::1]/link-local",
            "http://[fd12:3456::1]:8080/ula",
        ] {
            assert!(
                validate_http_fetch_url(local, &empty, false).is_err(),
                "expected unconfigured local/private URL {local} to be blocked"
            );
        }

        // Even in dev mode, 0.0.0.0 and :: remain blocked when unconfigured
        assert!(validate_http_fetch_url("http://0.0.0.0:4000/api", &empty, true).is_err());
        assert!(validate_http_fetch_url("http://[::]:4000/api", &empty, true).is_err());
        assert!(validate_http_fetch_url("http://localhost:4000/api", &empty, true).is_ok());

        // Exact configured origin is permitted, while neighboring ports/hosts stay blocked!
        let configured = vec![
            "http://localhost:4000".to_string(),
            "http://192.168.1.50:8443".to_string(),
        ];
        assert!(
            validate_http_fetch_url("http://localhost:4000/api/instance", &configured, false)
                .is_ok()
        );
        assert!(
            validate_http_fetch_url(
                "http://192.168.1.50:8443/api/auth/get-session",
                &configured,
                false
            )
            .is_ok()
        );
        // Different port or loopback IP alias must STILL be blocked!
        assert!(
            validate_http_fetch_url("http://localhost:7891/api/bots", &configured, false).is_err()
        );
        assert!(
            validate_http_fetch_url("http://127.0.0.1:4000/api/instance", &configured, false)
                .is_err()
        );
    }

    #[test]
    fn allows_public_server_probing_and_rejects_bad_schemes_or_credentials() {
        let empty: Vec<String> = Vec::new();
        assert!(
            validate_http_fetch_url("https://bubai.app/api/instance", &empty, false).is_ok()
        );
        assert!(
            validate_http_fetch_url(
                "https://team.example.org:8443/api/auth/sign-in/email",
                &empty,
                false
            )
            .is_ok()
        );
        for invalid in [
            "file:///etc/passwd",
            "ftp://example.com/file",
            "https://user:secret@bubai.app/api/instance",
        ] {
            assert!(
                validate_http_fetch_url(invalid, &empty, false).is_err(),
                "expected {invalid} to be rejected"
            );
        }
    }
}
