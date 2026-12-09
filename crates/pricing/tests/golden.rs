//! Golden vectors for the TypeScript twin of this crate
//! (`clients/buffer/src/mark.ts`), which must reproduce every number in
//! `fixtures/golden.json` within its `tolerance`.
//!
//! ```sh
//! GENERATE_FIXTURES=1 cargo test -p pricing --test golden
//! ```
//! rewrites the file; without the variable the test fails when it is stale.

use pricing::{black76, mark};

fn build() -> String {
    let mut out = String::from("{\n  \"tolerance\": 1e-9,\n  \"normCdf\": [\n");
    let xs = [
        -9.0, -7.2, -7.0, -3.0, -1.96, -0.5, 0.0, 0.1, 1.0, 2.5, 7.05, 7.1, 12.0,
    ];
    let rows: Vec<String> = xs
        .iter()
        .map(|&x| format!("    [{x:?}, {:?}]", black76::norm_cdf(x)))
        .collect();
    out += &rows.join(",\n");

    out += "\n  ],\n  \"black76\": [\n";
    let mut rows = vec![];
    for (forward, strike) in [(1.0, 1.0), (1.0, 0.9), (1.0, 1.12), (0.7, 0.9), (1.4, 1.12)] {
        for (vol, t) in [
            (0.8, 30.0 / 365.0),
            (0.45, 7.0 / 365.0),
            (1.6, 0.001),
            (0.8, 0.0),
        ] {
            rows.push(format!(
                "    {{\"forward\": {forward:?}, \"strike\": {strike:?}, \"vol\": {vol:?}, \"t\": {t:?}, \"call\": {:?}, \"put\": {:?}, \"callDelta\": {:?}}}",
                black76::call(forward, strike, vol, t),
                black76::put(forward, strike, vol, t),
                black76::call_delta(forward, strike, vol, t),
            ));
        }
    }
    out += &rows.join(",\n");

    out += "\n  ],\n  \"mark\": [\n";
    let mut rows = vec![];
    for (buffer, cap) in [(0.05, 0.21), (0.10, 0.112), (0.20, 0.064)] {
        for q in [0.0, 0.55, 0.9, 0.97, 1.0, 1.05, 1.112, 1.6] {
            for (vol, drift, t) in [
                (0.8, 0.0, 30.0 / 365.0),
                (0.5, 0.25, 6.5 / 365.0),
                (1.2, -0.4, 1.0 / 8760.0),
                (0.8, 0.1, 0.0),
            ] {
                rows.push(format!(
                    "    {{\"q\": {q:?}, \"buffer\": {buffer:?}, \"cap\": {cap:?}, \"vol\": {vol:?}, \"drift\": {drift:?}, \"t\": {t:?}, \"mark\": {:?}, \"delta\": {:?}, \"payoff\": {:?}}}",
                    mark::mark(q, buffer, cap, vol, drift, t),
                    mark::delta(q, buffer, cap, vol, drift, t),
                    mark::payoff(q, buffer, cap),
                ));
            }
        }
    }
    out += &rows.join(",\n");
    out += "\n  ]\n}\n";
    out
}

#[test]
fn golden_vectors_are_current() {
    let json = build();
    let path = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("fixtures/golden.json");
    if std::env::var("GENERATE_FIXTURES").is_ok() {
        std::fs::write(&path, json).unwrap();
        return;
    }
    let committed = std::fs::read_to_string(&path).expect("run with GENERATE_FIXTURES=1 first");
    assert!(
        committed == json,
        "crates/pricing/fixtures/golden.json is stale: rerun with GENERATE_FIXTURES=1"
    );
}
