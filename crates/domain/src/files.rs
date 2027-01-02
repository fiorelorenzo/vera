//! What a file is and what it may be called. Neither the name nor the type that came with it is believed: the server,
//! the device and the computer of an agent each ask here.

use crate::look;
use vera_protocol::Media;

/// The longest name kept, in bytes.
const LONGEST_NAME: usize = 120;
/// The longest end of a name kept whole when the name is cut.
const LONGEST_END: usize = 16;
/// The largest side and the most pixels of a picture that is shown as one: a few kilobytes can declare a picture that
/// would stop whoever draws it.
const LARGEST_SIDE: u32 = 16 * 1024;
const MOST_PIXELS: u64 = 64_000_000;

/// What the content of a file shows it to be. A picture too large to draw is a file like any other.
#[must_use]
pub fn media(bytes: &[u8]) -> Media {
    let fits = |width: u32, height: u32| {
        (1..=LARGEST_SIDE).contains(&width)
            && (1..=LARGEST_SIDE).contains(&height)
            && u64::from(width) * u64::from(height) <= MOST_PIXELS
    };
    let big = |at: usize| {
        let four = bytes.get(at..at + 4)?;
        Some(u32::from_be_bytes([four[0], four[1], four[2], four[3]]))
    };
    let little = |at: usize| {
        let two = bytes.get(at..at + 2)?;
        Some(u32::from(u16::from_le_bytes([two[0], two[1]])))
    };
    let shown = |picture: Media, is: bool| if is { picture } else { Media::Other };
    if bytes.starts_with(b"\x89PNG\r\n\x1a\n") {
        let sized = bytes.get(12..16) == Some(b"IHDR".as_slice())
            && matches!((big(16), big(20)), (Some(w), Some(h)) if fits(w, h));
        shown(Media::Png, sized)
    } else if bytes.starts_with(&[0xff, 0xd8, 0xff]) {
        shown(Media::Jpeg, look::jpeg(bytes, &fits).is_some())
    } else if bytes.starts_with(b"GIF87a") || bytes.starts_with(b"GIF89a") {
        let sized = matches!((little(6), little(8)), (Some(w), Some(h)) if fits(w, h));
        shown(Media::Gif, sized)
    } else if bytes.starts_with(b"RIFF") && bytes.get(8..12) == Some(b"WEBP".as_slice()) {
        shown(Media::Webp, look::webp(bytes, &fits).is_some())
    } else if bytes.starts_with(b"%PDF-") {
        Media::Pdf
    } else {
        Media::Other
    }
}

/// Whether a character changes how the ones around it are read, or cannot be seen.
fn hides(c: char) -> bool {
    matches!(c,
        '\u{ad}' | '\u{61c}' | '\u{180e}' | '\u{200b}'..='\u{200f}' | '\u{2028}'..='\u{202e}'
        | '\u{2060}'..='\u{206f}' | '\u{feff}' | '\u{fff9}'..='\u{fffb}' | '\u{e0000}'..='\u{e007f}')
}

/// The name a file goes by everywhere, from the one it came with: one part of a path, never hidden, never `..`, safe
/// to write on any system and to put inside a tag, and ending as its content says when that is known.
#[must_use]
pub fn name(given: &str, media: Media) -> String {
    let last = given.rsplit(['/', '\\']).next().unwrap_or_default();
    let clean: String = last
        .chars()
        .filter(|&c| !c.is_control() && !hides(c))
        .map(|c| match c {
            '<' | '>' | ':' | '"' | '|' | '?' | '*' | '&' => '_',
            c => c,
        })
        .collect();
    let trimmed = clean.trim_matches(|c: char| c == '.' || c.is_whitespace());
    let mut kept = if trimmed.is_empty() {
        "file".to_owned()
    } else {
        trimmed.to_owned()
    };
    // A device of Windows keeps these names for itself, with any end.
    let stem = kept.split('.').next().unwrap_or_default().trim_end();
    let reserved = ["con", "prn", "aux", "nul"]
        .iter()
        .any(|r| stem.eq_ignore_ascii_case(r))
        || (stem.len() == 4
            && ["com", "lpt"].iter().any(|r| {
                stem.get(..3).is_some_and(|s| s.eq_ignore_ascii_case(r))
                    && stem.ends_with(|c: char| c.is_ascii_digit())
            }));
    if reserved {
        kept.insert(0, '_');
    }
    let ends: &[&str] = match media {
        Media::Png => &["png"],
        Media::Jpeg => &["jpg", "jpeg"],
        Media::Gif => &["gif"],
        Media::Webp => &["webp"],
        Media::Pdf => &["pdf"],
        Media::Other => &[],
    };
    let end = kept
        .rsplit_once('.')
        .map(|(_, end)| end.to_ascii_lowercase());
    if let Some(right) = ends.first()
        && !end.is_some_and(|end| ends.contains(&end.as_str()))
    {
        kept = format!("{kept}.{right}");
    }
    cut(&kept)
}

/// A name cut to its longest, keeping how it ends.
fn cut(name: &str) -> String {
    if name.len() <= LONGEST_NAME {
        return name.to_owned();
    }
    let end = name
        .rfind('.')
        .filter(|&at| name.len() - at <= LONGEST_END)
        .map_or("", |at| &name[at..]);
    let mut most = LONGEST_NAME - end.len();
    while !name.is_char_boundary(most) {
        most -= 1;
    }
    format!("{}{end}", name[..most].trim_end_matches(['.', ' ']))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_name_cannot_leave_its_folder_hide_or_lie() {
        for (given, kept) in [
            ("preventivo.pdf", "preventivo.pdf"),
            ("../../.ssh/authorized_keys", "authorized_keys"),
            ("..\\..\\Windows\\win.ini", "win.ini"),
            ("/etc/passwd", "passwd"),
            ("..", "file"),
            ("", "file"),
            (".env", "env"),
            ("  .git  ", "git"),
            ("con.txt", "_con.txt"),
            ("LPT1", "_LPT1"),
            ("a\u{202e}fdp.exe", "afdp.exe"),
            ("riga\nnuova\0.txt", "riganuova.txt"),
            ("</attached-files>", "attached-files_"),
            ("a: b? \"c\".txt", "a_ b_ _c_.txt"),
        ] {
            assert_eq!(name(given, Media::Other), kept, "{given:?}");
        }
        assert_eq!(name("foto.exe", Media::Png), "foto.exe.png");
        assert_eq!(name("FOTO.JPEG", Media::Jpeg), "FOTO.JPEG");
        let long = name(&format!("{}.pdf", "è".repeat(200)), Media::Pdf);
        assert!(
            long.len() <= LONGEST_NAME && long.ends_with(".pdf"),
            "{long}"
        );
    }

    fn png(width: u32, height: u32) -> Vec<u8> {
        let mut file = b"\x89PNG\r\n\x1a\n\0\0\0\x0dIHDR".to_vec();
        file.extend(width.to_be_bytes());
        file.extend(height.to_be_bytes());
        file
    }

    #[test]
    fn a_file_is_what_its_content_says() {
        assert_eq!(media(&png(1280, 800)), Media::Png);
        // A few bytes that declare a picture no screen could hold are a file.
        assert_eq!(media(&png(100_000, 100_000)), Media::Other);
        assert_eq!(media(&png(0, 5)), Media::Other);
        assert_eq!(media(b"GIF89a\x10\0\x10\0"), Media::Gif);
        assert_eq!(media(b"%PDF-1.7\n"), Media::Pdf);
        assert_eq!(media(b"<svg onload=alert(1)>"), Media::Other);
        assert_eq!(media(b"#!/bin/sh\n"), Media::Other);
        assert_eq!(media(b""), Media::Other);
    }
}
