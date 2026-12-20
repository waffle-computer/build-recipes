use super::{Crc, Digest, DigestOutput, CRC32B};
use crate::checksum::compute::{write_legacy_checksum, ChecksumComputeOptions, OutputFormat};
use crate::checksum::SizedAlgoKind;
use crate::line_ending::LineEnding;
use std::ffi::OsStr;

const BOUNDARY_CRC_CASES: [(usize, u32, u32); 5] = [
    (0, 4_294_967_295, 0),
    (255, 954_447_460, 2_067_223_234),
    (256, 1_859_239_205, 2_903_758_180),
    (65_535, 4_294_483_320, 1_607_062_472),
    (65_536, 542_231_168, 1_306_706_683),
];

fn deterministic_bytes(len: usize) -> Vec<u8> {
    (0..len)
        .map(|index| ((index.wrapping_mul(131)).wrapping_add(17) & 0xff) as u8)
        .collect()
}

fn crc_result(digest: &mut dyn Digest) -> u32 {
    match digest.result().expect("crc result") {
        DigestOutput::Crc(value) => value,
        other => panic!("unexpected digest output: {other:?}"),
    }
}

#[test]
fn posix_crc_and_crc32b_length_boundaries_match_gnu_cksum() {
    let mut posix = Crc::default();
    let mut iso_hdlc = CRC32B::default();

    for (len, expected_crc, expected_crc32b) in BOUNDARY_CRC_CASES {
        let payload = deterministic_bytes(len);

        posix.reset();
        posix.hash_update(&payload);
        assert_eq!(crc_result(&mut posix), expected_crc, "crc len={len}");

        iso_hdlc.reset();
        iso_hdlc.hash_update(&payload);
        assert_eq!(
            crc_result(&mut iso_hdlc),
            expected_crc32b,
            "crc32b len={len}"
        );
    }
}

#[test]
fn posix_crc_wide_u64_length_folding_matches_gnu_cksum() {
    // Leading zero bytes leave the POSIX CRC-32 state at its 0x0000_0000 initial value,
    // so seeding `size` directly matches feeding that many leading zero bytes to GNU cksum.
    let zero_cases: [(u64, u32); 3] = [
        (u64::from(u32::MAX), 955_982_468),
        (1_u64 << 32, 4_215_202_376),
        ((1_u64 << 32) + 1, 2_989_721_029),
    ];

    for (size, expected) in zero_cases {
        let mut crc = Crc::default();
        crc.size = size;
        assert_eq!(crc_result(&mut crc), expected, "zero payload size={size}");
        // Finalization must not mutate running state before reset.
        assert_eq!(
            crc_result(&mut crc),
            expected,
            "repeat finalize size={size}"
        );
    }

    // Non-zero suffix at exact 2^32 total byte length:
    // (head -c 4294967290 /dev/zero; printf 'Waffle') | cksum -> 3434328960 4294967296
    let mut crc = Crc::default();
    crc.size = (1_u64 << 32) - 6;
    crc.hash_update(b"Waffle");
    assert_eq!(crc.size, 1_u64 << 32);
    assert_eq!(crc_result(&mut crc), 3_434_328_960);

    // Reset must clear both CRC state and wide size back to 0.
    crc.reset();
    assert_eq!(crc.size, 0);
    assert_eq!(crc_result(&mut crc), 4_294_967_295);
}

#[test]
fn crc32b_streaming_raw_and_reset_match_gnu_cksum() {
    let payload = b"Waffle checksum\n";
    let mut single = CRC32B::default();
    single.hash_update(payload);
    let expected = 0x7f8b_3bc8_u32;
    assert_eq!(crc_result(&mut single), expected);

    let mut raw = Vec::new();
    single
        .result()
        .expect("crc32b result")
        .write_raw(&mut raw)
        .expect("write raw");
    assert_eq!(raw, [0x7f, 0x8b, 0x3b, 0xc8]);

    let mut chunked = CRC32B::default();
    for chunk in [
        &payload[..1],
        &payload[1..4],
        &payload[4..11],
        &payload[11..],
    ] {
        chunked.hash_update(chunk);
    }
    assert_eq!(crc_result(&mut chunked), expected);

    chunked.reset();
    chunked.hash_update(b"123456789");
    assert_eq!(crc_result(&mut chunked), 0xcbf4_3926);
}

#[test]
fn legacy_checksum_output_preserves_u64_lengths_above_u32_max() {
    let size = 1_u64 << 32;
    let cases = [
        (
            SizedAlgoKind::Crc,
            DigestOutput::Crc(4_215_202_376),
            "4215202376 4294967296 big.bin",
        ),
        (
            SizedAlgoKind::Crc32b,
            DigestOutput::Crc(0x7f8b_3bc8),
            "2139831240 4294967296 big.bin",
        ),
        (
            SizedAlgoKind::Sysv,
            DigestOutput::U16(0),
            "0 8388608 big.bin",
        ),
        (
            SizedAlgoKind::Bsd,
            DigestOutput::U16(0),
            "00000 4194304 big.bin",
        ),
    ];

    for (algo_kind, sum, expected) in cases {
        let options = ChecksumComputeOptions {
            algo_kind,
            output_format: OutputFormat::Legacy,
            line_ending: LineEnding::Newline,
        };
        let mut out = Vec::new();
        write_legacy_checksum(&mut out, &options, OsStr::new("big.bin"), &sum, size)
            .expect("format legacy checksum");
        assert_eq!(String::from_utf8(out).expect("utf8"), expected);
    }
}
