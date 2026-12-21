//! Minimal English-fallback stub for `icu_datetime` in Waffle coreutils.
//!
//! Only `uucore 0.12.0` (`sort -M`) and `uucore 0.13.0` (`date`, where `waffle-date`
//! already disables `uu_date`'s `i18n-datetime` feature in `crates/date/Cargo.toml`)
//! depend on `icu_datetime` in this workspace. Both follow the repository's
//! English-only datetime policy (`docs/sort.md`, `docs/date.md`).
//!
//! Every constructor returns `Err(DateTimeFormatterLoadError)`, so `uucore`'s
//! `get_locale_months_inner` cleanly falls back to built-in English `JAN..DEC`
//! without compiling or linking `icu_datetime_data`, world calendars, or
//! datetime formatting tables.

#![no_std]

use core::fmt;
use core::marker::PhantomData;
use icu_locale_core::Locale;

#[derive(Clone, Copy, Debug, Default, Eq, PartialEq)]
pub struct DateTimeFormatterPreferences;

impl From<Locale> for DateTimeFormatterPreferences {
    #[inline(always)]
    fn from(_locale: Locale) -> Self {
        Self
    }
}

impl From<&Locale> for DateTimeFormatterPreferences {
    #[inline(always)]
    fn from(_locale: &Locale) -> Self {
        Self
    }
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct DateTimeFormatterLoadError;

impl fmt::Display for DateTimeFormatterLoadError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("icu_datetime disabled for English-only fallback")
    }
}

#[derive(Clone, Copy, Debug, Default)]
pub struct FormattedDateTime;

impl fmt::Display for FormattedDateTime {
    fn fmt(&self, _f: &mut fmt::Formatter<'_>) -> fmt::Result {
        Ok(())
    }
}

pub mod fieldsets {
    #[derive(Clone, Copy, Debug, Default)]
    pub struct M;

    impl M {
        #[inline(always)]
        pub const fn short() -> Self {
            Self
        }

        #[inline(always)]
        pub const fn medium() -> Self {
            Self
        }

        #[inline(always)]
        pub const fn long() -> Self {
            Self
        }
    }

    #[derive(Clone, Copy, Debug, Default)]
    pub struct E;

    impl E {
        #[inline(always)]
        pub const fn short() -> Self {
            Self
        }

        #[inline(always)]
        pub const fn long() -> Self {
            Self
        }
    }
}

#[derive(Clone, Copy, Debug)]
pub struct DateTimeFormatter<FSet> {
    _fset: PhantomData<FSet>,
}

impl<FSet> DateTimeFormatter<FSet> {
    #[inline(always)]
    pub fn try_new(
        _prefs: DateTimeFormatterPreferences,
        _field_set: FSet,
    ) -> Result<Self, DateTimeFormatterLoadError> {
        Err(DateTimeFormatterLoadError)
    }

    #[inline(always)]
    pub fn format<I: ?Sized>(&self, _input: &I) -> FormattedDateTime {
        FormattedDateTime
    }
}

#[derive(Clone, Copy, Debug)]
pub struct FixedCalendarDateTimeFormatter<C, FSet> {
    _calendar: PhantomData<C>,
    _fset: PhantomData<FSet>,
}

impl<C, FSet> FixedCalendarDateTimeFormatter<C, FSet> {
    #[inline(always)]
    pub fn try_new(
        _prefs: DateTimeFormatterPreferences,
        _field_set: FSet,
    ) -> Result<Self, DateTimeFormatterLoadError> {
        Err(DateTimeFormatterLoadError)
    }

    #[inline(always)]
    pub fn into_formatter(self, _calendar: C) -> DateTimeFormatter<FSet> {
        DateTimeFormatter { _fset: PhantomData }
    }
}
