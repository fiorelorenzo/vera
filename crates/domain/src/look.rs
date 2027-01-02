//! What may be kept as the look of an agent. Everybody who reads a conversation with it draws it, guests too, so a look
//! that would stop a screen, or fetch anything, is refused before it is kept.

use crate::person;
use base64::{Engine, prelude::BASE64_STANDARD};
use vera_protocol::{Figure, Look};

/// A mark is a letter or two, as drawn on the plate.
const MOST_MARK: usize = 2;
/// The largest side of a picture. A few kilobytes can declare a picture of billions of pixels, which whoever draws it
/// would try to hold: the faces are drawn at a few hundred at most.
const LARGEST_SIDE: u32 = 512;
/// A look is kept, written as JSON, in at most this many bytes, which the database holds too.
pub const LARGEST: usize = 4096;

/// Whether an agent may look like `look`.
#[must_use]
pub fn fits(look: &Look) -> bool {
    match &look.figure {
        Figure::Character(_) => true,
        Figure::Mark(mark) => {
            person::name(mark) == Some(mark.as_str()) && mark.chars().count() <= MOST_MARK
        }
        Figure::Picture(address) => address.len() <= LARGEST && picture(address),
    }
}

/// A `data:` address of a still WebP or JPEG whose every frame is small.
fn picture(address: &str) -> bool {
    let small = |width, height| {
        let fits = |side| (1..=LARGEST_SIDE).contains(&side);
        fits(width) && fits(height)
    };
    let read = |prefix: &str, sizes: fn(&[u8], &Fits<'_>) -> Option<()>| {
        let written = address.strip_prefix(prefix)?;
        sizes(&BASE64_STANDARD.decode(written).ok()?, &small)
    };
    read("data:image/webp;base64,", webp)
        .or_else(|| read("data:image/jpeg;base64,", jpeg))
        .is_some()
}

/// Whether a picture of this width and height can be drawn where it is wanted.
pub(crate) type Fits<'a> = dyn Fn(u32, u32) -> bool + 'a;

fn le(bytes: &[u8]) -> u32 {
    bytes
        .iter()
        .rev()
        .fold(0, |number, &byte| number << 8 | u32::from(byte))
}

/// Every chunk of a WebP that declares a size declares one that fits, there is a picture to draw, and none moves.
pub(crate) fn webp(bytes: &[u8], fits: &Fits<'_>) -> Option<()> {
    let mut rest = bytes
        .strip_prefix(b"RIFF")
        .and_then(|rest| rest.get(4..))
        .and_then(|rest| rest.strip_prefix(b"WEBP"))?;
    let mut drawn = false;
    while !rest.is_empty() {
        let (name, length) = (rest.get(..4)?, le(rest.get(4..8)?) as usize);
        let data = rest.get(8..8usize.checked_add(length)?)?;
        match name {
            b"VP8X" => {
                // The flag of an animation, then the canvas, one less than it is.
                if data.first()? & 0b10 != 0 {
                    return None;
                }
                fits(le(data.get(4..7)?) + 1, le(data.get(7..10)?) + 1).then_some(())?;
            }
            b"VP8 " => {
                // A still picture is a key frame, which starts with this code and then its size.
                if data.first()? & 1 != 0 || data.get(3..6)? != [0x9d, 0x01, 0x2a] {
                    return None;
                }
                fits(le(data.get(6..8)?) & 0x3fff, le(data.get(8..10)?) & 0x3fff).then_some(())?;
                drawn = true;
            }
            b"VP8L" => {
                if *data.first()? != 0x2f {
                    return None;
                }
                let both = le(data.get(1..5)?);
                fits((both & 0x3fff) + 1, ((both >> 14) & 0x3fff) + 1).then_some(())?;
                drawn = true;
            }
            b"ANIM" | b"ANMF" => return None,
            _ => {}
        }
        // A chunk of an odd length has a byte of padding after it.
        rest = rest.get(8 + length + length % 2..).unwrap_or_default();
    }
    drawn.then_some(())
}

/// Every frame a JPEG declares, up to its end, fits, and there is at least one.
pub(crate) fn jpeg(bytes: &[u8], fits: &Fits<'_>) -> Option<()> {
    let mut rest = bytes.strip_prefix(&[0xff, 0xd8])?;
    let mut framed = false;
    loop {
        // The next marker: in the compressed data a 0xff is followed by 0, or by a restart.
        let at = rest.windows(2).position(|pair| {
            pair[0] == 0xff && !matches!(pair[1], 0x00 | 0x01 | 0xd0..=0xd7 | 0xff)
        })?;
        let marker = rest[at + 1];
        rest = &rest[at + 2..];
        if marker == 0xd9 {
            return framed.then_some(());
        }
        let length = usize::from(u16::from_be_bytes([*rest.first()?, *rest.get(1)?]));
        let data = rest.get(2..length)?;
        match marker {
            // Sizes said later or in other ways than by a frame: none is needed.
            0xdc | 0xde | 0xdf => return None,
            // The frames. The others of this range hold tables.
            0xc0..=0xcf if !matches!(marker, 0xc4 | 0xc8 | 0xcc) => {
                let side = |at: usize| {
                    Some(u32::from(u16::from_be_bytes([
                        *data.get(at)?,
                        *data.get(at + 1)?,
                    ])))
                };
                fits(side(3)?, side(1)?).then_some(())?;
                framed = true;
            }
            _ => {}
        }
        rest = &rest[length..];
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use vera_protocol::{Character, Colour};

    fn look(figure: Figure) -> Look {
        Look {
            colour: Colour::Blue,
            figure,
        }
    }

    fn webp_of(chunks: &[(&[u8; 4], Vec<u8>)]) -> String {
        let mut body = b"WEBP".to_vec();
        for (name, data) in chunks {
            body.extend_from_slice(*name);
            body.extend_from_slice(&u32::try_from(data.len()).unwrap_or_default().to_le_bytes());
            body.extend_from_slice(data);
            if data.len() % 2 == 1 {
                body.push(0);
            }
        }
        let mut file = b"RIFF".to_vec();
        file.extend_from_slice(&u32::try_from(body.len()).unwrap_or_default().to_le_bytes());
        file.extend(body);
        format!("data:image/webp;base64,{}", BASE64_STANDARD.encode(file))
    }

    fn lossy(width: u16, height: u16) -> Vec<u8> {
        let mut data = vec![0x10, 0x02, 0x00, 0x9d, 0x01, 0x2a];
        data.extend_from_slice(&width.to_le_bytes());
        data.extend_from_slice(&height.to_le_bytes());
        data.extend_from_slice(&[0; 5]);
        data
    }

    fn canvas(flags: u8, width: u32, height: u32) -> Vec<u8> {
        let mut data = vec![flags, 0, 0, 0];
        data.extend_from_slice(&(width - 1).to_le_bytes()[..3]);
        data.extend_from_slice(&(height - 1).to_le_bytes()[..3]);
        data
    }

    fn jpeg_of(frames: &[(u16, u16)]) -> String {
        let mut file = vec![0xff, 0xd8, 0xff, 0xe0, 0x00, 0x04, 0x4a, 0x46];
        for (width, height) in frames {
            file.extend_from_slice(&[0xff, 0xc0, 0x00, 0x0b, 8]);
            file.extend_from_slice(&height.to_be_bytes());
            file.extend_from_slice(&width.to_be_bytes());
            file.extend_from_slice(&[1, 1, 0x11, 0]);
        }
        file.extend_from_slice(&[0xff, 0xda, 0x00, 0x02, 0x12, 0xff, 0x00, 0x34, 0xff, 0xd9]);
        format!("data:image/jpeg;base64,{}", BASE64_STANDARD.encode(file))
    }

    #[test]
    fn a_character_and_a_short_mark_are_looks() {
        assert!(fits(&look(Figure::Character(Character::Owl))));
        for mark in ["A", "Ld", "é", "7"] {
            assert!(fits(&look(Figure::Mark(mark.into()))), "{mark}");
        }
        for mark in ["", " ", " A", "Ada", "A\n", "\u{202e}", "A\u{200b}"] {
            assert!(!fits(&look(Figure::Mark(mark.into()))), "{mark:?}");
        }
    }

    #[test]
    fn a_small_still_picture_is_a_look() {
        for address in [
            webp_of(&[(b"VP8 ", lossy(96, 96))]),
            webp_of(&[
                (b"VP8X", canvas(0x10, 96, 96)),
                (b"ALPH", vec![0]),
                (b"VP8 ", lossy(96, 96)),
            ]),
            webp_of(&[(b"VP8L", vec![0x2f, 95, 0xc0, 0x17, 0])]),
            jpeg_of(&[(96, 96)]),
        ] {
            assert!(fits(&look(Figure::Picture(address.clone()))), "{address}");
        }
    }

    #[test]
    fn a_picture_that_would_stop_a_screen_or_fetch_anything_is_not() {
        for address in [
            // Small files that declare huge pictures.
            webp_of(&[(b"VP8 ", lossy(16_000, 16_000))]),
            webp_of(&[
                (b"VP8X", canvas(0, 100_000, 100_000)),
                (b"VP8 ", lossy(96, 96)),
            ]),
            webp_of(&[(b"VP8L", vec![0x2f, 0xff, 0xff, 0xff, 0x0f])]),
            jpeg_of(&[(65_535, 65_535)]),
            jpeg_of(&[(96, 96), (40_000, 40_000)]),
            // One that moves, and ones with nothing to draw.
            webp_of(&[(b"VP8X", canvas(0x02, 96, 96)), (b"ANIM", vec![0; 6])]),
            webp_of(&[(b"VP8X", canvas(0, 96, 96))]),
            jpeg_of(&[]),
            // Not what they say, or not a picture of these kinds, or from somewhere else.
            "data:image/webp;base64,AAAA".into(),
            "data:image/jpeg;base64,not base64".into(),
            "data:image/png;base64,iVBORw0KGgo=".into(),
            "data:image/svg+xml;base64,PHN2Zy8+".into(),
            "https://elsewhere.example/face.webp".into(),
            format!("data:image/jpeg;base64,{}", "A".repeat(5000)),
        ] {
            assert!(!fits(&look(Figure::Picture(address.clone()))), "{address}");
        }
    }
}
