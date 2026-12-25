//! Pure safe-Rust incremental RFC 6455 WebSocket frame decoder for passive tap inspection.
//!
//! Never modifies or blocks the forwarded TCP byte stream; strictly caps frame count and
//! per-frame preview payload size to keep memory usage bounded.

use base64::engine::general_purpose::STANDARD as BASE64_STD;
use base64::Engine;
use chrono::Utc;

use crate::capture::types::CapturedWsFrame;

/// Maximum frames retained per WebSocket connection.
pub const MAX_CAPTURED_WS_FRAMES: usize = 200;
/// Maximum payload bytes retained inside a single frame preview.
pub const MAX_WS_FRAME_PREVIEW_BYTES: usize = 16 * 1024;
/// Maximum buffered bytes before abandoning incremental parse on malformed streams.
const MAX_PARSE_BUFFER_BYTES: usize = 2 * 1024 * 1024;

/// Incremental single-direction RFC 6455 frame parser.
#[derive(Debug)]
pub struct WsFrameParser {
    direction: &'static str,
    buf: Vec<u8>,
    failed: bool,
}

impl WsFrameParser {
    #[must_use]
    pub fn new(direction: &'static str) -> Self {
        Self {
            direction,
            buf: Vec::new(),
            failed: false,
        }
    }

    /// Feeds raw bytes from the stream and appends decoded frames into `out` (up to `MAX_CAPTURED_WS_FRAMES`).
    pub fn push(&mut self, chunk: &[u8], out: &mut Vec<CapturedWsFrame>, next_seq: &mut u64) {
        if self.failed || out.len() >= MAX_CAPTURED_WS_FRAMES || chunk.is_empty() {
            return;
        }
        if self.buf.len().saturating_add(chunk.len()) > MAX_PARSE_BUFFER_BYTES {
            self.failed = true;
            self.buf.clear();
            return;
        }
        self.buf.extend_from_slice(chunk);

        loop {
            if out.len() >= MAX_CAPTURED_WS_FRAMES || self.buf.len() < 2 {
                break;
            }
            let b0 = self.buf[0];
            let b1 = self.buf[1];
            let opcode_num = b0 & 0x0f;
            let masked = (b1 & 0x80) != 0;
            let mut offset: usize = 2;

            let payload_len: u64 = match b1 & 0x7f {
                126 => {
                    if self.buf.len() < offset + 2 {
                        break;
                    }
                    let len = u16::from_be_bytes([self.buf[offset], self.buf[offset + 1]]) as u64;
                    offset += 2;
                    len
                }
                127 => {
                    if self.buf.len() < offset + 8 {
                        break;
                    }
                    let bytes: [u8; 8] = match self.buf[offset..offset + 8].try_into() {
                        Ok(arr) => arr,
                        Err(_) => {
                            self.failed = true;
                            self.buf.clear();
                            return;
                        }
                    };
                    let len = u64::from_be_bytes(bytes);
                    if (len & (1u64 << 63)) != 0 || len > 64 * 1024 * 1024 {
                        self.failed = true;
                        self.buf.clear();
                        return;
                    }
                    offset += 8;
                    len
                }
                short => u64::from(short),
            };

            let mask_key = if masked {
                if self.buf.len() < offset + 4 {
                    break;
                }
                let mk = [
                    self.buf[offset],
                    self.buf[offset + 1],
                    self.buf[offset + 2],
                    self.buf[offset + 3],
                ];
                offset += 4;
                Some(mk)
            } else {
                None
            };

            let total_len = match offset.checked_add(payload_len as usize) {
                Some(n) => n,
                None => {
                    self.failed = true;
                    self.buf.clear();
                    return;
                }
            };
            if self.buf.len() < total_len {
                break;
            }

            let raw_payload = &self.buf[offset..total_len];
            let decoded_len = raw_payload.len().min(MAX_WS_FRAME_PREVIEW_BYTES);
            let truncated = raw_payload.len() > MAX_WS_FRAME_PREVIEW_BYTES;
            let mut preview_bytes = raw_payload[..decoded_len].to_vec();
            if let Some(mk) = mask_key {
                for (idx, b) in preview_bytes.iter_mut().enumerate() {
                    *b ^= mk[idx % 4];
                }
            }

            let (opcode, is_binary_hint) = match opcode_num {
                0x0 => ("continuation", false),
                0x1 => ("text", false),
                0x2 => ("binary", true),
                0x8 => ("close", true),
                0x9 => ("ping", false),
                0xA => ("pong", false),
                _ => ("binary", true),
            };

            let (payload_preview, is_base64) = if is_binary_hint {
                (BASE64_STD.encode(&preview_bytes), true)
            } else {
                match String::from_utf8(preview_bytes) {
                    Ok(s) => (s, false),
                    Err(err) => (BASE64_STD.encode(err.into_bytes()), true),
                }
            };

            *next_seq = next_seq.saturating_add(1);
            out.push(CapturedWsFrame {
                seq: *next_seq,
                direction: self.direction.to_string(),
                opcode: opcode.to_string(),
                payload_preview,
                size_bytes: raw_payload.len(),
                is_base64,
                truncated,
                timestamp_ms: Utc::now().timestamp_millis(),
            });

            self.buf.drain(..total_len);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn encode_frame(opcode: u8, payload: &[u8], mask: Option<[u8; 4]>) -> Vec<u8> {
        let mut out = Vec::new();
        out.push(0x80 | (opcode & 0x0f));
        let mask_bit = if mask.is_some() { 0x80 } else { 0x00 };
        if payload.len() < 126 {
            out.push(mask_bit | payload.len() as u8);
        } else {
            out.push(mask_bit | 126);
            out.extend_from_slice(&(payload.len() as u16).to_be_bytes());
        }
        if let Some(mk) = mask {
            out.extend_from_slice(&mk);
            for (idx, b) in payload.iter().enumerate() {
                out.push(b ^ mk[idx % 4]);
            }
        } else {
            out.extend_from_slice(payload);
        }
        out
    }

    #[test]
    fn parses_masked_unmasked_split_and_capped_frames() {
        let mut client_parser = WsFrameParser::new("send");
        let mut server_parser = WsFrameParser::new("recv");
        let mut frames = Vec::new();
        let mut seq = 0u64;

        let masked = encode_frame(0x1, b"hello server", Some([0x12, 0x34, 0x56, 0x78]));
        client_parser.push(&masked[..5], &mut frames, &mut seq);
        assert!(frames.is_empty());
        client_parser.push(&masked[5..], &mut frames, &mut seq);
        assert_eq!(frames.len(), 1);
        assert_eq!(frames[0].direction, "send");
        assert_eq!(frames[0].opcode, "text");
        assert_eq!(frames[0].payload_preview, "hello server");

        let unmasked_bin = encode_frame(0x2, &[0xde, 0xad, 0xbe, 0xef], None);
        server_parser.push(&unmasked_bin, &mut frames, &mut seq);
        assert_eq!(frames.len(), 2);
        assert_eq!(frames[1].direction, "recv");
        assert_eq!(frames[1].opcode, "binary");
        assert!(frames[1].is_base64);

        // Enforce MAX_CAPTURED_WS_FRAMES cap
        for i in 0..220 {
            let f = encode_frame(0x1, format!("m{i}").as_bytes(), None);
            server_parser.push(&f, &mut frames, &mut seq);
        }
        assert_eq!(frames.len(), MAX_CAPTURED_WS_FRAMES);
    }
}
