//! What changed since a data file of another version:
//! `cargo run -p vera-settings --example compare -- <before.json> [after.json]`.

use std::{env, error::Error, fs};

fn main() -> Result<(), Box<dyn Error>> {
    let data = concat!(env!("CARGO_MANIFEST_DIR"), "/data");
    let mut files = env::args().skip(1);
    let before = fs::read_to_string(
        files
            .next()
            .ok_or("give the data file of the old version")?,
    )?;
    let after = files
        .next()
        .unwrap_or_else(|| format!("{data}/omp-settings.json"));
    let classes = fs::read_to_string(format!("{data}/classification.jsonl"))?;
    print!(
        "{}",
        vera_settings::compare(&before, &fs::read_to_string(after)?, &classes)?
    );
    Ok(())
}
