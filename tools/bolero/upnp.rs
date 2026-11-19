// Included from `merkur-traversal`'s `portmap::upnp::tests` under
// `cfg(merkur_fuzz)`: every parser here is private to that module, and each
// reads bytes any LAN device chose (an SSDP answer, a description, a SOAP reply).
use super::*;

mod seeds {
    include!("seeds.rs");
}

/// `inner` lies inside `outer`: a parser that returns a borrowed field never
/// invents or copies text.
fn within(outer: &str, inner: &str) -> bool {
    let start = outer.as_ptr() as usize;
    let at = inner.as_ptr() as usize;
    at >= start && at + inner.len() <= start + outer.len()
}

/// A path that goes into `POST {path} HTTP/1.1` and `GET {path} HTTP/1.1` as
/// one token: no whitespace or control byte can end the request line early or
/// start a header the gateway (or whatever address the description named)
/// would read as the client's.
fn request_line_token(path: &str) -> bool {
    path.starts_with('/')
        && !path
            .bytes()
            .any(|byte| byte.is_ascii_control() || byte == b' ')
}

fn chunked(body: &[u8], sizes: &[u8]) -> Vec<u8> {
    let mut out = Vec::with_capacity(body.len() * 2 + 8);
    let mut rest = body;
    let mut sizes = sizes.iter().cycle();
    while !rest.is_empty() {
        let size = usize::from(*sizes.next().unwrap_or(&7)).clamp(1, rest.len());
        out.extend_from_slice(format!("{size:x}\r\n").as_bytes());
        out.extend_from_slice(&rest[..size]);
        out.extend_from_slice(b"\r\n");
        rest = &rest[size..];
    }
    out.extend_from_slice(b"0\r\n\r\n");
    out
}

fn check(bytes: &[u8]) {
    let text = String::from_utf8_lossy(bytes);

    if let Some(location) = ssdp_location(bytes) {
        let raw = std::str::from_utf8(bytes).expect("an SSDP answer read as text");
        assert!(raw.starts_with("HTTP/1."));
        assert!(within(raw, location));
        assert!(!location.contains("\r\n"));
        assert_eq!(location, location.trim());
    }

    if let Some(body) = dechunk(bytes) {
        assert!(body.len() <= bytes.len());
    }
    // A chunked encoding of the input, cut where the input says, decodes back.
    let sizes = bytes.get(..bytes.len().min(8)).unwrap_or_default();
    assert_eq!(dechunk(&chunked(bytes, sizes)).as_deref(), Some(bytes));

    if let Some((status, body)) = split_response(bytes) {
        let head_end = bytes
            .windows(4)
            .position(|window| window == b"\r\n\r\n")
            .expect("a response has a head");
        let raw_body = &bytes[head_end + 4..];
        let head = std::str::from_utf8(&bytes[..head_end]).expect("a head read as text");
        assert!(head.contains(&status.to_string()));
        let chunked = header_value(head, "transfer-encoding")
            .is_some_and(|value| value.eq_ignore_ascii_case("chunked"));
        let decoded = if chunked {
            dechunk(raw_body).expect("an accepted chunked body dechunks")
        } else {
            raw_body.to_vec()
        };
        assert_eq!(body, String::from_utf8_lossy(&decoded));
    }

    for tag in [
        "errorCode",
        "NewExternalIPAddress",
        "serviceType",
        "controlURL",
    ] {
        if let Some(inner) = tag_text(&text, tag) {
            assert!(within(&text, inner));
            assert_eq!(inner, inner.trim());
            assert!(text.contains(&format!("</{tag}>")));
        }
    }

    if let Some(url) = std::str::from_utf8(bytes).ok().and_then(parse_http_url) {
        let raw = std::str::from_utf8(bytes).expect("checked above");
        assert!(raw.starts_with("http://"));
        assert!(url.path.starts_with('/'));
        assert!(raw["http://".len()..].starts_with(&url.host));
        // The authority and path are the URL's own text, read back unchanged.
        assert_eq!(
            parse_http_url(&format!("http://{}{}", url.host, url.path)),
            Some(url.clone())
        );
    }

    let gateway = parse_description(&location(), &text);
    for control in [&gateway.wan, &gateway.firewall6].into_iter().flatten() {
        assert!(
            [
                WAN_IP_CONNECTION_2,
                WAN_IP_CONNECTION_1,
                WAN_PPP_CONNECTION_1,
                LEGACY_WAN_IP_CONNECTION_1,
                LEGACY_WAN_PPP_CONNECTION_1,
                WAN_IPV6_FIREWALL_1,
            ]
            .contains(&control.service_type)
        );
        assert_eq!(
            gateway.firewall6.as_ref() == Some(control),
            control.service_type == WAN_IPV6_FIREWALL_1
        );
        assert!(
            !control
                .host
                .bytes()
                .any(|byte| byte.is_ascii_control() || byte == b' ')
        );
        assert!(
            request_line_token(&control.path),
            "control path {:?} would not stay one request-line token",
            control.path
        );
    }
}

/// Minimised from `fuzz_upnp`'s crash, which spliced a CR LF into a fixture's
/// `controlURL`. A description names a control URL whose path carries a
/// line break and a header of its own, at an absolute address the device
/// chose: `soap` would write `POST /ctl` as the request line, then
/// `X-Injected: 1`, then the rest of its own request.
#[test]
fn fuzz_regression_control_url_request_line() {
    let description = "<root><URLBase>http://192.168.1.1:5000/</URLBase><service>\
        <serviceType>urn:schemas-upnp-org:service:WANIPConnection:1</serviceType>\
        <controlURL>http://127.0.0.1:8080/ctl HTTP/1.1\r\nX-Injected: 1\r\n\r\nGET /x</controlURL>\
        </service></root>";
    check(description.as_bytes());
}

#[test]
fn fuzz_upnp() {
    let seeds = vec![
        (
            "encoder-ssdp",
            b"HTTP/1.1 200 OK\r\nCACHE-CONTROL: max-age=120\r\nLOCATION: http://192.168.1.1:5000/rootDesc.xml\r\nST: urn:schemas-upnp-org:device:InternetGatewayDevice:1\r\n\r\n".to_vec(),
        ),
        (
            "encoder-soap-external",
            b"HTTP/1.1 200 OK\r\nContent-Type: text/xml\r\n\r\n<?xml version=\"1.0\"?><s:Envelope><s:Body><u:GetExternalIPAddressResponse><NewExternalIPAddress>203.0.113.7</NewExternalIPAddress></u:GetExternalIPAddressResponse></s:Body></s:Envelope>".to_vec(),
        ),
        (
            "encoder-soap-chunked-error",
            [
                &b"HTTP/1.1 500 Internal Server Error\r\nTransfer-Encoding: chunked\r\n\r\n"[..],
                &chunked(b"<s:Envelope><s:Body><s:Fault><detail><UPnPError><errorCode>718</errorCode></UPnPError></detail></s:Fault></s:Body></s:Envelope>", &[16, 40, 3]),
            ]
            .concat(),
        ),
        ("encoder-url", b"http://[fe80::1]:5000/ctl/IPConn".to_vec()),
        ("fixture-description-inline", DESCRIPTION.as_bytes().to_vec()),
        ("fixture-google-onhub", include_bytes!("../../packages/merkur-traversal/src/portmap/fixtures/google-onhub.xml").to_vec()),
        ("fixture-pfsense", include_bytes!("../../packages/merkur-traversal/src/portmap/fixtures/pfsense.xml").to_vec()),
        ("fixture-mikrotik", include_bytes!("../../packages/merkur-traversal/src/portmap/fixtures/mikrotik.xml").to_vec()),
    ];
    seeds::persist(&seeds);
    for (name, seed) in &seeds {
        check(seed);
        if name.starts_with("fixture") {
            assert!(
                parse_description(&location(), std::str::from_utf8(seed).expect("text"))
                    .wan
                    .is_some(),
                "{name}"
            );
        }
    }
    bolero::check!().with_max_len(16 * 1024).for_each(check);
}
