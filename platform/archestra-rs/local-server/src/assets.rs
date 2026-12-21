//! The pages, embedded at build time from `ARCHESTRA_LOCAL_UI_DIR` (see `build.rs`).
//!
//! A path that names no file gets `index.html`, so the pages route in the browser. A file
//! built beside its `.br` or `.gz` copy is sent compressed to a browser that takes it.

use axum::http::header::{ACCEPT_ENCODING, CACHE_CONTROL, CONTENT_ENCODING, CONTENT_TYPE, VARY};
use axum::http::{HeaderMap, HeaderValue, StatusCode, Uri};
use axum::response::{Html, IntoResponse, Response};

mod ui {
    include!(concat!(env!("OUT_DIR"), "/ui.rs"));
}

const NOT_BUILT: &str = "<!doctype html><meta charset=utf-8><title>Archestra</title><p>The Archestra pages were not built into this program: build them (pnpm --dir platform/frontend build:local) and build the program again with ARCHESTRA_LOCAL_UI_DIR set to the result.</p>\n";

/// Embedded files by path, sorted by it.
type Files = [(&'static str, &'static [u8])];

fn find(files: &Files, name: &str) -> Option<&'static [u8]> {
    files
        .binary_search_by(|(n, _)| (*n).cmp(name))
        .ok()
        .map(|i| files[i].1)
}

/// Any path outside `/api`.
pub(crate) async fn serve(uri: Uri, headers: HeaderMap) -> Response {
    answer(ui::FILES, uri.path(), &headers)
}

fn answer(files: &Files, path: &str, headers: &HeaderMap) -> Response {
    if files.is_empty() {
        return Html(NOT_BUILT).into_response();
    }
    let file = |name: &str| find(files, name);
    let path = path.trim_start_matches('/');
    let (name, fallback) = match path {
        "" => ("index.html", false),
        p if file(p).is_some() => (p, false),
        _ => ("index.html", true),
    };
    // A missing file with an extension is a missing file, not a page.
    if fallback
        && path
            .rsplit('/')
            .next()
            .is_some_and(|last| last.contains('.'))
    {
        return (StatusCode::NOT_FOUND, "Not found").into_response();
    }
    let accepts = headers
        .get(ACCEPT_ENCODING)
        .and_then(|v| v.to_str().ok())
        .unwrap_or("");
    let takes = |coding: &str| {
        accepts
            .split(',')
            .any(|c| c.split(';').next().is_some_and(|c| c.trim() == coding))
    };
    let compressed = [("br", "br"), ("gz", "gzip")]
        .into_iter()
        .filter(|(_, coding)| takes(coding))
        .find_map(|(ext, coding)| Some((file(&format!("{name}.{ext}"))?, coding)));
    let (body, encoding) = match compressed {
        Some((body, coding)) => (body, Some(coding)),
        None => (file(name).unwrap_or_default(), None),
    };
    let mut response = body.into_response();
    let out = response.headers_mut();
    out.insert(CONTENT_TYPE, HeaderValue::from_static(mime(name)));
    out.insert(VARY, HeaderValue::from_static("Accept-Encoding"));
    if let Some(coding) = encoding {
        out.insert(CONTENT_ENCODING, HeaderValue::from_static(coding));
    }
    // Built assets carry their hash in their name; the page shell does not.
    let cache = match name.starts_with("assets/") {
        true => "public, max-age=31536000, immutable",
        false => "no-store",
    };
    out.insert(CACHE_CONTROL, HeaderValue::from_static(cache));
    response
}

fn mime(name: &str) -> &'static str {
    match name.rsplit('.').next().unwrap_or("") {
        "html" => "text/html; charset=utf-8",
        "js" | "mjs" => "text/javascript; charset=utf-8",
        "css" => "text/css; charset=utf-8",
        "json" | "map" => "application/json",
        "svg" => "image/svg+xml",
        "png" => "image/png",
        "jpg" | "jpeg" => "image/jpeg",
        "webp" => "image/webp",
        "ico" => "image/x-icon",
        "woff2" => "font/woff2",
        "woff" => "font/woff",
        "wasm" => "application/wasm",
        "txt" => "text/plain; charset=utf-8",
        _ => "application/octet-stream",
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const FILES: &Files = &[
        ("assets/app-1a2b.js", b"js"),
        ("assets/app-1a2b.js.br", b"js-br"),
        ("assets/app-1a2b.js.gz", b"js-gz"),
        ("favicon.ico", b"ico"),
        ("index.html", b"<html>"),
    ];

    async fn get(path: &str, accept: &str) -> (StatusCode, HeaderMap, Vec<u8>) {
        let mut headers = HeaderMap::new();
        headers.insert(ACCEPT_ENCODING, accept.parse().unwrap());
        let response = answer(FILES, path, &headers);
        let (parts, body) = response.into_parts();
        let bytes = axum::body::to_bytes(body, 1 << 20).await.unwrap();
        (parts.status, parts.headers, bytes.to_vec())
    }

    #[tokio::test]
    async fn a_page_path_gets_the_shell_and_a_missing_file_does_not() {
        let (status, headers, body) = get("/nocturne/proposals/abc", "").await;
        assert_eq!(
            (status, body.as_slice()),
            (StatusCode::OK, b"<html>".as_slice())
        );
        assert_eq!(headers[CACHE_CONTROL], "no-store");
        assert_eq!(headers[CONTENT_TYPE], "text/html; charset=utf-8");
        let (status, _, _) = get("/assets/gone-9f9f.js", "").await;
        assert_eq!(status, StatusCode::NOT_FOUND);
        let (_, _, body) = get("/", "").await;
        assert_eq!(body, b"<html>");
    }

    #[tokio::test]
    async fn a_compressed_copy_goes_to_a_browser_that_takes_it() {
        let (_, headers, body) = get("/assets/app-1a2b.js", "gzip, deflate, br;q=1").await;
        assert_eq!(body, b"js-br");
        assert_eq!(headers[CONTENT_ENCODING], "br");
        assert_eq!(headers[CONTENT_TYPE], "text/javascript; charset=utf-8");
        assert_eq!(
            headers[CACHE_CONTROL],
            "public, max-age=31536000, immutable"
        );
        let (_, headers, body) = get("/assets/app-1a2b.js", "gzip").await;
        assert_eq!(body, b"js-gz");
        assert_eq!(headers[CONTENT_ENCODING], "gzip");
        let (_, headers, body) = get("/assets/app-1a2b.js", "identity, brotli").await;
        assert_eq!(body, b"js");
        assert!(!headers.contains_key(CONTENT_ENCODING));
        let (_, headers, _) = get("/favicon.ico", "br").await;
        assert!(
            !headers.contains_key(CONTENT_ENCODING),
            "no compressed copy of it"
        );
    }
}
