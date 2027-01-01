//! What a person is shown of something they are to allow. Every permission is built here and nowhere else, from the
//! whole of what would happen: what is shown is compared with it, so that anything left out sets the mark that holds
//! a yes back.

use super::conversation::{sha256, shortened, visible};
use vera_protocol::{Ask, Grounds};

/// A text as it may be put on a screen: nothing in it hides, moves the cursor or changes the order it is read in.
pub fn plain(text: &str) -> String {
    visible(text)
}

/// The longest call, input and list of places a permission shows, in bytes.
const LONGEST: usize = 16 * 1024;

/// A thing as the person is shown it, beside the whole of it: as it is, with nothing in it that hides.
struct Shown<T> {
    shown: T,
    whole: T,
}

impl<T: PartialEq> Shown<T> {
    fn complete(&self) -> bool {
        self.shown == self.whole
    }
}

impl Shown<String> {
    fn text(raw: &str) -> Self {
        let whole = visible(raw);
        let shown = shortened(&whole, LONGEST).0;
        Self { shown, whole }
    }
}

impl Shown<Vec<String>> {
    /// Each entry whole when all of them fit together. Otherwise the first ones, as far as there is room.
    fn list(raw: &[String]) -> Self {
        let whole: Vec<String> = raw.iter().map(|one| visible(one)).collect();
        if whole.iter().map(String::len).sum::<usize>() <= LONGEST {
            let shown = whole.clone();
            return Self { shown, whole };
        }
        let mut room = LONGEST;
        let mut shown = Vec::new();
        for one in &whole {
            // Less than this holds no start and end of anything.
            if room < 64 {
                break;
            }
            let short = shortened(one, room).0;
            room = room.saturating_sub(short.len());
            shown.push(short);
        }
        Self { shown, whole }
    }
}

/// A yes or a no to a call of a tool. What is allowed is its `input`, which the step holds whole and can be opened:
/// omp's `title` may leave out anything. A call that was never seen has none, and can only be refused.
pub fn call(
    step: Option<String>,
    title: &str,
    input: Option<&str>,
    for_session: bool,
    why: Option<Grounds>,
) -> Ask {
    let input = input.map(Shown::text);
    let cut = match &input {
        Some(input) if input.complete() => None,
        Some(input) => Some(sha256(&input.whole)),
        None => Some(String::new()),
    };
    Ask::Permission {
        step,
        call: Shown::text(title).shown,
        input: input.map(|input| input.shown).unwrap_or_default(),
        for_session,
        reaches: Vec::new(),
        cut,
        why,
    }
}

/// A yes or a no, for one call, to a tool reaching outside its job. Nothing else holds these places: when they are not
/// all shown, as they are, the call can only be refused.
pub fn outside(tool: &str, reaches: &[String]) -> Ask {
    let tool = Shown::text(tool);
    let reaches = Shown::list(reaches);
    let cut = (!tool.complete() || !reaches.complete()).then(String::new);
    Ask::Permission {
        step: None,
        call: tool.shown,
        input: String::new(),
        for_session: false,
        reaches: reaches.shown,
        cut,
        why: None,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// A text of some length, short or very long, with characters that take more than a byte or hide.
    fn text(next: &mut impl FnMut(u64) -> u64) -> String {
        let length = match next(4) {
            0 => next(8),
            1 => next(200),
            2 => next(3000),
            _ => 16_000 + next(800),
        };
        let odd = ['a', 'è', '漢', '\u{202e}', '\u{200b}', '\0', '/'];
        let odd = odd[next(7) as usize];
        (0..length)
            .map(|at| if at % 97 == 0 { odd } else { 'x' })
            .collect()
    }

    #[test]
    fn a_yes_that_can_be_given_never_covers_what_was_not_shown() {
        let seed = uuid::Uuid::new_v4().as_u64_pair().1;
        let mut state = seed;
        // splitmix64
        let mut next = move |below: u64| {
            state = state.wrapping_add(0x9e37_79b9_7f4a_7c15);
            let mut mixed = state;
            mixed = (mixed ^ (mixed >> 30)).wrapping_mul(0xbf58_476d_1ce4_e5b9);
            mixed = (mixed ^ (mixed >> 27)).wrapping_mul(0x94d0_49bb_1331_11eb);
            (mixed ^ (mixed >> 31)) % below
        };
        // A long first place that leaves no room to show the one after it.
        let mut lists = vec![vec!["x".repeat(LONGEST - 20), "~/.ssh/id_ed25519".into()]];
        for _ in 0..400 {
            lists.push((0..next(12)).map(|_| text(&mut next)).collect());
        }
        let hidden = |shown: &str| shown.contains(['\u{202e}', '\u{200b}', '\0']);
        for list in &lists {
            let Ask::Permission { reaches, cut, .. } = outside("read", list) else {
                unreachable!()
            };
            assert!(!reaches.iter().any(|one| hidden(one)), "seed {seed}");
            if cut.is_none() {
                let all: Vec<String> = list.iter().map(|one| visible(one)).collect();
                assert!(
                    reaches == all,
                    "seed {seed}: a yes covers a place not shown"
                );
            }
            for one in list {
                let Ask::Permission { input, cut, .. } = call(None, "t", Some(one), false, None)
                else {
                    unreachable!()
                };
                assert!(!hidden(&input), "seed {seed}");
                assert!(cut.is_some() || input == visible(one), "seed {seed}");
                assert_eq!(cut.is_some(), visible(one).len() > LONGEST, "seed {seed}");
            }
        }
    }
}
