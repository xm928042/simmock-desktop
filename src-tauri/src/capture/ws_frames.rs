//! Pure safe-Rust incremental RFC 6455 WebSocket frame decoder for passive tap inspection.
//!
//! Never modifies or blocks the forwarded TCP byte stream; strictly caps frame count and
//! per-frame preview payload size to keep memory usage bounded.

use std::io::Read;

use base64::engine::general_purpose::STANDARD as BASE64_STD;
use base64::Engine;
use chrono::Utc;
use flate2::read::DeflateDecoder;

use crate::capture::types::CapturedWsFrame;

/// Maximum frames retained per WebSocket connection.
pub const MAX_CAPTURED_WS_FRAMES: usize = 200;
/// Maximum payload bytes retained inside a single frame preview.
pub const MAX_WS_FRAME_PREVIEW_BYTES: usize = 16 * 1024;
/// Maximum RFC 6455 frame header length (`2 + 8 + 4`).
const MAX_FRAME_HEADER_BYTES: usize = 14;

#[derive(Debug)]
enum ParseState {
    ReadingHeader,
    ReadingPayload {
        opcode_num: u8,
        rsv1: bool,
        mask_key: Option<[u8; 4]>,
        total_len: u64,
        consumed: u64,
        preview: Vec<u8>,
    },
}

/// Streaming single-direction RFC 6455 frame parser.
///
/// Consumes arbitrarily large frames in O(N) time and O(`MAX_WS_FRAME_PREVIEW_BYTES`) memory
/// without buffering whole payloads or aborting on >2 MB binary frames.
#[derive(Debug)]
pub struct WsFrameParser {
    direction: &'static str,
    header_buf: [u8; MAX_FRAME_HEADER_BYTES],
    header_len: usize,
    state: ParseState,
    last_data_opcode: u8,
    failed: bool,
}

impl WsFrameParser {
    #[must_use]
    pub fn new(direction: &'static str) -> Self {
        Self {
            direction,
            header_buf: [0u8; MAX_FRAME_HEADER_BYTES],
            header_len: 0,
            state: ParseState::ReadingHeader,
            last_data_opcode: 0x2,
            failed: false,
        }
    }

    /// Feeds raw bytes from the stream and appends decoded frames into `out` (up to `MAX_CAPTURED_WS_FRAMES`).
    pub fn push(&mut self, chunk: &[u8], out: &mut Vec<CapturedWsFrame>, next_seq: &mut u64) {
        if self.failed || out.len() >= MAX_CAPTURED_WS_FRAMES || chunk.is_empty() {
            return;
        }
        let mut pos = 0usize;
        while pos < chunk.len() && !self.failed && out.len() < MAX_CAPTURED_WS_FRAMES {
            match &mut self.state {
                ParseState::ReadingHeader => {
                    let needed = if self.header_len < 2 {
                        2
                    } else {
                        let b1 = self.header_buf[1];
                        let ext = match b1 & 0x7f {
                            126 => 2,
                            127 => 8,
                            _ => 0,
                        };
                        let mask = if (b1 & 0x80) != 0 { 4 } else { 0 };
                        2 + ext + mask
                    };
                    let copy_len = (needed - self.header_len).min(chunk.len() - pos);
                    self.header_buf[self.header_len..self.header_len + copy_len]
                        .copy_from_slice(&chunk[pos..pos + copy_len]);
                    self.header_len += copy_len;
                    pos += copy_len;

                    if self.header_len < 2 {
                        break;
                    }
                    let b0 = self.header_buf[0];
                    let b1 = self.header_buf[1];
                    let ext = match b1 & 0x7f {
                        126 => 2,
                        127 => 8,
                        _ => 0,
                    };
                    let masked = (b1 & 0x80) != 0;
                    let mask_len = if masked { 4 } else { 0 };
                    let full_header_len = 2 + ext + mask_len;
                    if self.header_len < full_header_len {
                        continue;
                    }

                    let rsv1 = (b0 & 0x40) != 0;
                    let opcode_num = b0 & 0x0f;
                    let mut offset = 2usize;
                    let payload_len: u64 = match b1 & 0x7f {
                        126 => {
                            let len = u16::from_be_bytes([
                                self.header_buf[offset],
                                self.header_buf[offset + 1],
                            ]) as u64;
                            offset += 2;
                            len
                        }
                        127 => {
                            let bytes: [u8; 8] = self.header_buf[offset..offset + 8]
                                .try_into()
                                .unwrap_or([0; 8]);
                            let len = u64::from_be_bytes(bytes);
                            if (len & (1u64 << 63)) != 0 {
                                self.failed = true;
                                return;
                            }
                            offset += 8;
                            len
                        }
                        short => u64::from(short),
                    };
                    let mask_key = if masked {
                        let mk = [
                            self.header_buf[offset],
                            self.header_buf[offset + 1],
                            self.header_buf[offset + 2],
                            self.header_buf[offset + 3],
                        ];
                        Some(mk)
                    } else {
                        None
                    };
                    self.header_len = 0;

                    if payload_len == 0 {
                        self.emit_frame(opcode_num, rsv1, 0, Vec::new(), out, next_seq);
                    } else {
                        let cap = (payload_len as usize).min(MAX_WS_FRAME_PREVIEW_BYTES);
                        self.state = ParseState::ReadingPayload {
                            opcode_num,
                            rsv1,
                            mask_key,
                            total_len: payload_len,
                            consumed: 0,
                            preview: Vec::with_capacity(cap),
                        };
                    }
                }
                ParseState::ReadingPayload {
                    opcode_num,
                    rsv1,
                    mask_key,
                    total_len,
                    consumed,
                    preview,
                } => {
                    let remaining = (*total_len - *consumed) as usize;
                    let take = remaining.min(chunk.len() - pos);
                    let slice = &chunk[pos..pos + take];
                    if preview.len() < MAX_WS_FRAME_PREVIEW_BYTES {
                        let keep = take.min(MAX_WS_FRAME_PREVIEW_BYTES - preview.len());
                        let base_idx = *consumed;
                        if let Some(mk) = mask_key {
                            for (i, &b) in slice[..keep].iter().enumerate() {
                                let key_idx = ((base_idx + i as u64) & 3) as usize;
                                preview.push(b ^ mk[key_idx]);
                            }
                        } else {
                            preview.extend_from_slice(&slice[..keep]);
                        }
                    }
                    *consumed += take as u64;
                    pos += take;

                    if *consumed >= *total_len {
                        let op = *opcode_num;
                        let is_rsv1 = *rsv1;
                        let len = *total_len;
                        let bytes = std::mem::take(preview);
                        self.state = ParseState::ReadingHeader;
                        self.emit_frame(op, is_rsv1, len, bytes, out, next_seq);
                    }
                }
            }
        }
    }

    fn emit_frame(
        &mut self,
        opcode_num: u8,
        rsv1: bool,
        total_len: u64,
        mut preview_bytes: Vec<u8>,
        out: &mut Vec<CapturedWsFrame>,
        next_seq: &mut u64,
    ) {
        let mut truncated = total_len > MAX_WS_FRAME_PREVIEW_BYTES as u64;
        let effective_opcode = if opcode_num == 0x0 {
            self.last_data_opcode
        } else {
            if matches!(opcode_num, 0x1 | 0x2) {
                self.last_data_opcode = opcode_num;
            }
            opcode_num
        };

        // Best-effort RFC 7692 permessage-deflate preview decompression on un-truncated data frames.
        if rsv1 && !truncated && matches!(effective_opcode, 0x1 | 0x2) && !preview_bytes.is_empty() {
            let mut compressed = Vec::with_capacity(preview_bytes.len() + 4);
            compressed.extend_from_slice(&preview_bytes);
            compressed.extend_from_slice(&[0x00, 0x00, 0xff, 0xff]);
            let mut out_buf = Vec::new();
            let cap = MAX_WS_FRAME_PREVIEW_BYTES as u64;
            if DeflateDecoder::new(compressed.as_slice())
                .take(cap + 1)
                .read_to_end(&mut out_buf)
                .is_ok()
                && !out_buf.is_empty()
            {
                if out_buf.len() > MAX_WS_FRAME_PREVIEW_BYTES {
                    out_buf.truncate(MAX_WS_FRAME_PREVIEW_BYTES);
                    truncated = true;
                }
                preview_bytes = out_buf;
            }
        }

        let (opcode, is_binary_hint) = match opcode_num {
            0x0 => ("continuation", self.last_data_opcode != 0x1),
            0x1 => ("text", false),
            0x2 => ("binary", true),
            0x8 => ("close", false),
            0x9 => ("ping", false),
            0xA => ("pong", false),
            _ => ("binary", true),
        };

        let (payload_preview, is_base64) = if opcode_num == 0x8 {
            if preview_bytes.is_empty() {
                (String::new(), false)
            } else if preview_bytes.len() >= 2 {
                let code = u16::from_be_bytes([preview_bytes[0], preview_bytes[1]]);
                if preview_bytes.len() == 2 {
                    (code.to_string(), false)
                } else {
                    match std::str::from_utf8(&preview_bytes[2..]) {
                        Ok(reason) => (format!("{code} {reason}"), false),
                        Err(_) => (BASE64_STD.encode(&preview_bytes), true),
                    }
                }
            } else {
                (BASE64_STD.encode(&preview_bytes), true)
            }
        } else if is_binary_hint {
            (BASE64_STD.encode(&preview_bytes), true)
        } else {
            decode_utf8_preview_preserving_boundary(preview_bytes, truncated)
        };

        *next_seq = next_seq.saturating_add(1);
        out.push(CapturedWsFrame {
            seq: *next_seq,
            direction: self.direction.to_string(),
            opcode: opcode.to_string(),
            payload_preview,
            size_bytes: total_len as usize,
            is_base64,
            truncated,
            timestamp_ms: Utc::now().timestamp_millis(),
        });
    }
}

fn decode_utf8_preview_preserving_boundary(bytes: Vec<u8>, truncated: bool) -> (String, bool) {
    match String::from_utf8(bytes) {
        Ok(s) => (s, false),
        Err(err) => {
            let utf8_err = err.utf8_error();
            if truncated && utf8_err.error_len().is_none() && utf8_err.valid_up_to() > 0 {
                let raw = err.into_bytes();
                let valid = utf8_err.valid_up_to();
                if let Ok(s) = String::from_utf8(raw[..valid].to_vec()) {
                    return (s, false);
                }
                return (BASE64_STD.encode(&raw), true);
            }
            (BASE64_STD.encode(err.into_bytes()), true)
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

    #[test]
    fn streams_oversized_frame_decodes_close_and_trims_utf8_boundary() {
        let mut parser = WsFrameParser::new("recv");
        let mut frames = Vec::new();
        let mut seq = 0u64;

        // 1. Frame > 2 MB streams without buffering or poisoning parser state.
        let large_len: u64 = 3 * 1024 * 1024;
        let mut hdr = vec![0x82, 127];
        hdr.extend_from_slice(&large_len.to_be_bytes());
        parser.push(&hdr, &mut frames, &mut seq);
        let chunk = vec![0xABu8; 64 * 1024];
        for _ in 0..(large_len as usize / chunk.len()) {
            parser.push(&chunk, &mut frames, &mut seq);
        }
        assert_eq!(frames.len(), 1);
        assert_eq!(frames[0].size_bytes, large_len as usize);
        assert!(frames[0].truncated);

        // 2. Subsequent Close frame decodes status code and UTF-8 reason.
        let mut close_payload = 1000u16.to_be_bytes().to_vec();
        close_payload.extend_from_slice(b"bye");
        let close_frame = encode_frame(0x8, &close_payload, None);
        parser.push(&close_frame, &mut frames, &mut seq);
        assert_eq!(frames.len(), 2);
        assert_eq!(frames[1].opcode, "close");
        assert!(!frames[1].is_base64);
        assert_eq!(frames[1].payload_preview, "1000 bye");

        // 3. Truncated multi-byte UTF-8 text frame stays UTF-8 text instead of Base64.
        let mut utf8_payload = "a".repeat(MAX_WS_FRAME_PREVIEW_BYTES - 1).into_bytes();
        utf8_payload.extend_from_slice("中".as_bytes()); // 3 bytes crossing 16KB boundary
        let utf8_frame = encode_frame(0x1, &utf8_payload, None);
        parser.push(&utf8_frame, &mut frames, &mut seq);
        assert_eq!(frames.len(), 3);
        assert!(frames[2].truncated);
        assert!(!frames[2].is_base64);
        assert_eq!(frames[2].payload_preview.len(), MAX_WS_FRAME_PREVIEW_BYTES - 1);
    }
}
