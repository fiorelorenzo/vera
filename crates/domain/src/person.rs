//! What a person calls themselves and their devices, and the language they read.

/// The longest name of a person, a team or a device.
pub const LONGEST_NAME: usize = 100;

/// The first language of a browser's `Accept-Language` that the product speaks, by the weight it gives each.
pub fn language(accept: Option<&str>) -> Option<&'static str> {
    let mut best = (0.0_f32, None);
    for part in accept.unwrap_or_default().split(',') {
        let mut pieces = part.split(';');
        let tag = pieces.next().unwrap_or_default().trim();
        let weight = pieces
            .find_map(|piece| piece.trim().strip_prefix("q=")?.parse().ok())
            .unwrap_or(1.0);
        let primary = tag.split('-').next().unwrap_or_default();
        if let Some(spoken) = ["it", "en"]
            .into_iter()
            .find(|code| primary.eq_ignore_ascii_case(code))
            && weight > best.0
        {
            best = (weight, Some(spoken));
        }
    }
    best.1
}

/// The name as it is kept, or nothing when it cannot be one. It goes into mails and pages: one line, and no character
/// that changes how the text around it reads.
pub fn name(given: &str) -> Option<&str> {
    let name = given.trim();
    let hidden = |c: char| {
        c.is_control()
            || matches!(c, '\u{200b}'..='\u{200f}' | '\u{2028}'..='\u{202e}' | '\u{2066}'..='\u{2069}')
    };
    let fits =
        !name.is_empty() && name.chars().count() <= LONGEST_NAME && !name.chars().any(hidden);
    fits.then_some(name)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_name_is_one_line_with_something_in_it() {
        assert_eq!(name("  Sara Riva "), Some("Sara Riva"));
        for wrong in [
            "",
            "   ",
            "Sara\nRiva",
            "Sara\u{202e}aviR",
            &"a".repeat(LONGEST_NAME + 1),
        ] {
            assert_eq!(name(wrong), None, "{wrong:?}");
        }
        assert!(name(&"è".repeat(LONGEST_NAME)).is_some());
    }
}
