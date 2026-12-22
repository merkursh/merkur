fn map_request(nonce: &[u8; 12]) -> u8 {
    nonce[0]
}

pub fn helper() -> u8 {
    map_request(&[1u8; 12]) // $ Alert
}
