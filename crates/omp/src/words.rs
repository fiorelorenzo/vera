//! omp takes meaning from some signs in a message: "@" opens a file, "^" picks a model, and addresses and "/skill:"
//! become links. An invisible joiner before each says "only text". The extension does the same, with the same list.

const JOINER: char = '\u{2060}';
const SIGNS: [&str; 4] = ["@", "^", "://", "/skill:"];

/// The words as omp holds them.
pub(crate) fn joined(text: &str) -> String {
    rewritten(text, |rest, out| {
        if let Some(sign) = sign(rest) {
            out.push(JOINER);
            out.push_str(sign);
            return Some(sign.len());
        }
        None
    })
}

/// The words as they were written: exactly the joiners [`joined`] put are taken out.
pub(crate) fn unjoined(text: &str) -> String {
    rewritten(text, |rest, out| {
        let sign = sign(rest.strip_prefix(JOINER)?)?;
        out.push_str(sign);
        Some(JOINER.len_utf8() + sign.len())
    })
}

fn sign(rest: &str) -> Option<&'static str> {
    SIGNS.into_iter().find(|sign| rest.starts_with(sign))
}

/// Goes through the text once: `at` writes what stands for the start of the rest and says how much of it that was.
fn rewritten(text: &str, at: impl Fn(&str, &mut String) -> Option<usize>) -> String {
    let mut out = String::with_capacity(text.len());
    let mut rest = text;
    while let Some(next) = rest.chars().next() {
        let taken = at(rest, &mut out).unwrap_or_else(|| {
            out.push(next);
            next.len_utf8()
        });
        rest = &rest[taken..];
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn what_was_joined_comes_back_as_written() {
        for text in [
            "read @a and ^b/c",
            "pr://5 and https://x/skill:y",
            "\u{2060}@ was here",
            "plain",
        ] {
            assert_eq!(unjoined(&joined(text)), text);
        }
        assert_eq!(joined("a@b://"), "a\u{2060}@b\u{2060}://");
    }
}
